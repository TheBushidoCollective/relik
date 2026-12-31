/**
 * A QR encoder for the one thing the viewer puts in a code: a short link a
 * person scans to authorize a browser. Byte mode, error correction level M,
 * versions 1 to 10 (up to 213 bytes). ISO/IEC 18004.
 */

export interface QrCode {
  readonly version: number;
  /** Modules on a side, without the quiet zone. */
  readonly size: number;
  readonly mask: number;
  /** `modules[y][x]`: true is dark. */
  readonly modules: readonly (readonly boolean[])[];
}

/** Level M, per version: [total codewords, EC codewords per block, blocks]. */
const VERSIONS: readonly (readonly [number, number, number])[] = [
  [26, 10, 1],
  [44, 16, 1],
  [70, 26, 1],
  [100, 18, 2],
  [134, 24, 2],
  [172, 16, 4],
  [196, 18, 4],
  [242, 22, 4],
  [292, 22, 5],
  [346, 26, 5],
];

const ALIGNMENT: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

/** The format bits' error correction level field for M. */
const LEVEL_M = 0;
const QUIET = 4;

/** GF(256) with the QR polynomial x^8 + x^4 + x^3 + x^2 + 1. */
function multiply(a: number, b: number): number {
  let product = 0;
  for (let i = 7; i >= 0; i--) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    product ^= ((b >>> i) & 1) * a;
  }
  return product & 0xff;
}

/** The Reed-Solomon generator of `degree`, highest coefficient (1) left out. */
function generator(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = multiply(result[j] ?? 0, root) ^ (result[j + 1] ?? 0);
    }
    root = multiply(root, 2);
  }
  return result;
}

/** The error-correction codewords of one block. */
export function reedSolomon(data: Uint8Array, degree: number): Uint8Array {
  const divisor = generator(degree);
  const result = new Uint8Array(degree);
  for (const byte of data) {
    const factor = byte ^ (result[0] ?? 0);
    result.copyWithin(0, 1);
    result[degree - 1] = 0;
    for (let i = 0; i < degree; i++) {
      result[i] = (result[i] ?? 0) ^ multiply(divisor[i] ?? 0, factor);
    }
  }
  return result;
}

/** Header, payload and padding, filled to the version's data capacity. */
function dataCodewords(
  bytes: Uint8Array,
  version: number,
  capacity: number
): Uint8Array {
  const out = new Uint8Array(capacity);
  let bit = 0;
  const push = (value: number, width: number): void => {
    for (let i = width - 1; i >= 0; i--) {
      out[bit >>> 3] =
        (out[bit >>> 3] ?? 0) | (((value >>> i) & 1) << (7 - (bit & 7)));
      bit++;
    }
  };
  push(0b0100, 4);
  push(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) push(byte, 8);
  push(0, Math.min(4, capacity * 8 - bit));
  for (let i = Math.ceil(bit / 8), pad = 0; i < capacity; i++, pad++) {
    out[i] = pad % 2 === 0 ? 0xec : 0x11;
  }
  return out;
}

/** Splits the data into blocks, adds each block's EC, and interleaves both. */
function interleave(data: Uint8Array, version: number): Uint8Array {
  const [total, ecLength, blocks] = VERSIONS[version - 1] ?? [0, 0, 1];
  const short = Math.floor(data.length / blocks);
  const long = data.length % blocks;
  const dataBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < blocks; i++) {
    const length = short + (i >= blocks - long ? 1 : 0);
    dataBlocks.push(data.subarray(offset, offset + length));
    offset += length;
  }
  const ecBlocks = dataBlocks.map((block) => reedSolomon(block, ecLength));
  const out = new Uint8Array(total);
  let at = 0;
  for (let i = 0; i <= short; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) out[at++] = block[i] ?? 0;
    }
  }
  for (let i = 0; i < ecLength; i++) {
    for (const block of ecBlocks) out[at++] = block[i] ?? 0;
  }
  return out;
}

interface Grid {
  readonly size: number;
  readonly dark: Uint8Array;
  /** Function patterns and format areas, which data and masks skip. */
  readonly reserved: Uint8Array;
}

function set(grid: Grid, x: number, y: number, dark: boolean): void {
  grid.dark[y * grid.size + x] = dark ? 1 : 0;
  grid.reserved[y * grid.size + x] = 1;
}

function drawFunctionPatterns(grid: Grid, version: number): void {
  const { size } = grid;
  // Timing patterns.
  for (let i = 0; i < size; i++) {
    set(grid, 6, i, i % 2 === 0);
    set(grid, i, 6, i % 2 === 0);
  }
  // Finder patterns with their separators.
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || x >= size || y < 0 || y >= size) continue;
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        set(grid, x, y, ring !== 2 && ring !== 4);
      }
    }
  }
  // Alignment patterns, except where a finder already is.
  const centers = ALIGNMENT[version - 1] ?? [];
  const last = centers.length - 1;
  for (const [i, cy] of centers.entries()) {
    for (const [j, cx] of centers.entries()) {
      if ((i === 0 && j === 0) || (i === 0 && j === last)) continue;
      if (i === last && j === 0) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          set(
            grid,
            cx + dx,
            cy + dy,
            Math.max(Math.abs(dx), Math.abs(dy)) !== 1
          );
        }
      }
    }
  }
  drawFormat(grid, 0);
  if (version >= 7) {
    let remainder = version;
    for (let i = 0; i < 12; i++) {
      remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
    }
    const bits = (version << 12) | remainder;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(grid, a, b, dark);
      set(grid, b, a, dark);
    }
  }
}

/** The 15 format bits for level M and a mask, BCH protected and masked. */
export function formatBits(mask: number): number {
  const data = (LEVEL_M << 3) | mask;
  let remainder = data;
  for (let i = 0; i < 10; i++) {
    remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
  }
  return ((data << 10) | remainder) ^ 0x5412;
}

function drawFormat(grid: Grid, mask: number): void {
  const bits = formatBits(mask);
  const at = (i: number): boolean => ((bits >>> i) & 1) === 1;
  const { size } = grid;
  for (let i = 0; i <= 5; i++) set(grid, 8, i, at(i));
  set(grid, 8, 7, at(6));
  set(grid, 8, 8, at(7));
  set(grid, 7, 8, at(8));
  for (let i = 9; i < 15; i++) set(grid, 14 - i, 8, at(i));
  for (let i = 0; i < 8; i++) set(grid, size - 1 - i, 8, at(i));
  for (let i = 8; i < 15; i++) set(grid, 8, size - 15 + i, at(i));
  set(grid, 8, size - 8, true);
}

/** Places the codeword bits in the two-module columns, bottom right first. */
function drawCodewords(grid: Grid, codewords: Uint8Array): void {
  const { size } = grid;
  let bit = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - step : step;
        if (grid.reserved[y * size + x] === 1) continue;
        const byte = codewords[bit >>> 3] ?? 0;
        grid.dark[y * size + x] = (byte >>> (7 - (bit & 7))) & 1;
        bit++;
      }
    }
  }
}

const MASKS: readonly ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** Applies a mask to the data modules. Applying it twice undoes it. */
function applyMask(grid: Grid, mask: number): void {
  const invert = MASKS[mask] ?? (() => false);
  const { size } = grid;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      if (grid.reserved[i] !== 1 && invert(x, y)) {
        grid.dark[i] = (grid.dark[i] ?? 0) ^ 1;
      }
    }
  }
}

/** The standard's four penalties: the lower the score, the easier to scan. */
function penalty(grid: Grid): number {
  const { size, dark } = grid;
  let score = 0;
  let total = 0;
  const finder = [1, 0, 1, 1, 1, 0, 1];
  for (let axis = 0; axis < 2; axis++) {
    for (let a = 0; a < size; a++) {
      const line = Array.from({ length: size }, (_, b) =>
        axis === 0 ? (dark[a * size + b] ?? 0) : (dark[b * size + a] ?? 0)
      );
      let run = 1;
      for (let b = 1; b <= size; b++) {
        if (b < size && line[b] === line[b - 1]) {
          run++;
          continue;
        }
        if (run >= 5) score += run - 2;
        run = 1;
      }
      for (let b = 0; b + 7 <= size; b++) {
        if (!finder.every((value, k) => line[b + k] === value)) continue;
        const light = (from: number): boolean =>
          [0, 1, 2, 3].every((k) => (line[from + k] ?? 0) === 0);
        if (light(b - 4) || light(b + 7)) score += 40;
      }
    }
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const value = dark[y * size + x] ?? 0;
      total += value;
      if (
        x + 1 < size &&
        y + 1 < size &&
        value === dark[y * size + x + 1] &&
        value === dark[(y + 1) * size + x] &&
        value === dark[(y + 1) * size + x + 1]
      ) {
        score += 3;
      }
    }
  }
  const cells = size * size;
  score += Math.floor(Math.abs(total * 20 - cells * 10) / cells) * 10;
  return score;
}

/** Encodes text as UTF-8 bytes in the smallest level-M version that holds it. */
export function encodeQr(text: string): QrCode {
  const bytes = new TextEncoder().encode(text);
  let version = 0;
  let capacity = 0;
  for (const [index, [total, ec, blocks]] of VERSIONS.entries()) {
    const data = total - ec * blocks;
    const header = index + 1 < 10 ? 12 : 20;
    if (bytes.length * 8 + header <= data * 8) {
      version = index + 1;
      capacity = data;
      break;
    }
  }
  if (version === 0) throw new RangeError('too long for a QR code');
  const size = 17 + 4 * version;
  const grid: Grid = {
    size,
    dark: new Uint8Array(size * size),
    reserved: new Uint8Array(size * size),
  };
  drawFunctionPatterns(grid, version);
  drawCodewords(
    grid,
    interleave(dataCodewords(bytes, version, capacity), version)
  );
  let mask = 0;
  let best = Number.POSITIVE_INFINITY;
  for (let candidate = 0; candidate < MASKS.length; candidate++) {
    applyMask(grid, candidate);
    drawFormat(grid, candidate);
    const score = penalty(grid);
    if (score < best) {
      best = score;
      mask = candidate;
    }
    applyMask(grid, candidate);
  }
  applyMask(grid, mask);
  drawFormat(grid, mask);
  return {
    version,
    size,
    mask,
    modules: Array.from({ length: size }, (_, y) =>
      Array.from({ length: size }, (_, x) => grid.dark[y * size + x] === 1)
    ),
  };
}

/** The dark modules as one SVG path, offset by the quiet zone. */
export function qrPath(code: QrCode): string {
  let path = '';
  for (const [y, row] of code.modules.entries()) {
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue;
      let width = 1;
      while (row[x + width]) width++;
      path += `M${x + QUIET} ${y + QUIET}h${width}v1h-${width}z`;
      x += width - 1;
    }
  }
  return path;
}

/**
 * The code as an SVG with its four-module quiet zone. Black on white in every
 * theme: many cameras cannot read a light-on-dark code.
 */
export function qrSvg(code: QrCode, label: string): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const side = code.size + 2 * QUIET;
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${side} ${side}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  svg.setAttribute('shape-rendering', 'crispEdges');
  const ground = document.createElementNS(ns, 'rect');
  ground.setAttribute('width', String(side));
  ground.setAttribute('height', String(side));
  ground.setAttribute('fill', '#fff');
  const modules = document.createElementNS(ns, 'path');
  modules.setAttribute('d', qrPath(code));
  modules.setAttribute('fill', '#000');
  svg.append(ground, modules);
  return svg;
}
