import { inflateSync } from 'node:zlib';

/**
 * Detects the cover defect where the page painted at the wrong scale: the real
 * card sits in the top-left quarter of the canvas with one flat colour around
 * it. A cover is published for strangers to see in link previews, so one that
 * shows this is refused and the generic card is used instead.
 *
 * The other three quarters must be one single flat colour, and something in the
 * top-left quarter must be cut off exactly at its right or bottom inner side. A
 * dark card shows that as an edge, white text crossing it included; a white
 * page shows it only as the few clipped glyphs. A correctly framed page that
 * stops short of the middle touches neither.
 */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const CUT_SHARE = 0.02;

interface Raster {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly data: Uint8Array;
}

function decodePng(bytes: Uint8Array): Raster | undefined {
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return undefined;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat: Uint8Array[] = [];
  for (let at = 8; at + 12 <= bytes.length; ) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(
      bytes[at + 4] ?? 0,
      bytes[at + 5] ?? 0,
      bytes[at + 6] ?? 0,
      bytes[at + 7] ?? 0
    );
    const body = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      const depth = body[8];
      const colorType = body[9];
      const interlace = body[12];
      if (depth !== 8 || interlace !== 0) return undefined;
      if (colorType === 2) channels = 3;
      else if (colorType === 6) channels = 4;
      else return undefined;
    } else if (type === 'IDAT') {
      idat.push(body);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  if (width === 0 || height === 0 || channels === 0) return undefined;

  const stride = width * channels;
  const total = idat.reduce((n, c) => n + c.length, 0);
  const joined = new Uint8Array(total);
  let pos = 0;
  for (const chunk of idat) {
    joined.set(chunk, pos);
    pos += chunk.length;
  }
  let raw: Uint8Array;
  try {
    raw = inflateSync(joined);
  } catch {
    return undefined;
  }
  if (raw.length < height * (stride + 1)) return undefined;

  const data = new Uint8Array(height * stride);
  for (let row = 0; row < height; row++) {
    const src = row * (stride + 1);
    const filter = raw[src] ?? 0;
    const out = row * stride;
    const prev = out - stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? (data[out + i - channels] ?? 0) : 0;
      const b = row > 0 ? (data[prev + i] ?? 0) : 0;
      const c = row > 0 && i >= channels ? (data[prev + i - channels] ?? 0) : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = b;
      else if (filter === 3) add = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) {
        return undefined;
      }
      data[out + i] = ((raw[src + 1 + i] ?? 0) + add) & 0xff;
    }
  }
  return { width, height, channels, data };
}

/**
 * Returns a description of the defect when the PNG shows the top-left-quarter
 * signature, or undefined when it does not or cannot be judged (a format other
 * than 8-bit RGB or RGBA, which Chrome does not produce for screenshots).
 */
export function findMisframedCover(png: Uint8Array): string | undefined {
  const raster = decodePng(png);
  if (!raster) return undefined;
  const { width, height, channels, data } = raster;
  const halfW = width >> 1;
  const halfH = height >> 1;
  if (halfW < 2 || halfH < 2) return undefined;

  const at = (x: number, y: number): number => (y * width + x) * channels;
  const same = (i: number, j: number): boolean => {
    for (let k = 0; k < channels; k++) {
      if (data[i + k] !== data[j + k]) return false;
    }
    return true;
  };

  // The other three quarters are one flat colour.
  const flat = at(width - 1, height - 1);
  for (let y = 0; y < height; y++) {
    const from = y < halfH ? halfW : 0;
    for (let x = from; x < width; x++) {
      if (y < halfH && x < halfW) continue;
      if (!same(at(x, y), flat)) return undefined;
    }
  }

  // Something in the top-left quarter is cut off at one of its inner sides.
  let rightEdge = 0;
  for (let y = 0; y < halfH; y++) {
    if (!same(at(halfW - 1, y), flat)) rightEdge++;
  }
  let bottomEdge = 0;
  for (let x = 0; x < halfW; x++) {
    if (!same(at(x, halfH - 1), flat)) bottomEdge++;
  }
  if (rightEdge / halfH < CUT_SHARE && bottomEdge / halfW < CUT_SHARE) {
    return undefined;
  }
  return `the page painted into the top-left ${halfW}x${halfH} of a ${width}x${height} canvas and left the rest one flat colour`;
}
