/**
 * The 3MF reader, run only inside the parse worker. A 3MF is an untrusted ZIP
 * of XML, so every limit is enforced on the bytes actually inflated, XML is
 * scanned as it streams rather than decoded whole, and geometry lives in typed
 * arrays. Nothing but numbers and fixed warning codes leaves this module.
 *
 * Colour comes from core `basematerials`, the materials `colorgroup`, and the
 * filament assignment Bambu Studio, OrcaSlicer and PrusaSlicer store beside
 * the model. Painted triangles and textures are not drawn, and say so.
 */
import {
  indexZipStreaming,
  type StreamingZipIndex,
} from '@relic/format/zip-index';
import {
  ModelParseError,
  type ModelBounds,
  type ModelDraw,
  type ModelErrorCode,
  type ModelWarning,
  type ParsedModel,
} from './model-parse.ts';

export const MODEL_3MF_LIMITS = {
  maxBytes: 32 * 1024 * 1024,
  /** Distinct triangles held in memory. */
  maxTriangles: 2_000_000,
  /** Triangles on screen, counting every placed copy of a mesh. */
  maxDrawnTriangles: 16_000_000,
  maxSourceVertices: 3_000_000,
  /** Every byte inflated, across all parts and slicer settings. */
  maxXmlBytes: 192 * 1024 * 1024,
  maxEntries: 10_000,
  maxTagBytes: 64 * 1024,
  maxConfigBytes: 4 * 1024 * 1024,
  maxParts: 1_000,
  maxInstances: 10_000,
  maxDepth: 32,
  /** Objects, property groups, references and slicer settings elements. */
  maxResources: 100_000,
  /** A scanned model may name a color per vertex. */
  maxColors: 1_000_000,
} as const;
export type Model3mfLimits = {
  readonly [K in keyof typeof MODEL_3MF_LIMITS]: number;
};

const CORE = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
const MATERIAL =
  'http://schemas.microsoft.com/3dmanufacturing/material/2015/02';
const PRODUCTION =
  'http://schemas.microsoft.com/3dmanufacturing/production/2015/06';
const ROOT_RELATION =
  'http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel';
const DEFAULT_ROOT = '3D/3dmodel.model';
const RELATIONSHIPS =
  'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES =
  'http://schemas.openxmlformats.org/package/2006/content-types';
const MODEL_TYPE = 'application/vnd.ms-package.3dmanufacturing-3dmodel+xml';
/** Placements further out than this are rebased so Float32 keeps them apart. */
const REBASE_BEYOND = 4096;

const UNITS: Readonly<Record<string, number>> = {
  micron: 0.001,
  millimeter: 1,
  centimeter: 10,
  inch: 25.4,
  foot: 304.8,
  meter: 1000,
};

const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const UNSIGNED = /^\d{1,9}$/;

function fail(code: ModelErrorCode): never {
  throw new ModelParseError(code);
}

function real(value: string | undefined): number {
  if (value === undefined || !NUMBER.test(value)) return fail('invalid-data');
  const result = Number(value);
  return Number.isFinite(result) ? result : fail('invalid-data');
}

function count(value: string | undefined): number {
  if (value === undefined || !UNSIGNED.test(value)) return fail('invalid-data');
  return Number(value);
}

// XML

type Attributes = Record<string, string>;

interface XmlHandler {
  open(name: string, attributes: Attributes): void;
  close(): void;
}

/** A whole tag: quoted values may hold `>`, and no tag holds `<`. */
const TAG = /<[^<>"']*(?:(?:"[^"<]*"|'[^'<]*')[^<>"']*)*>/y;
const TAG_NAME = /^[^\s/<>"'=]+/;
const ATTRIBUTE = /\s+([^\s/<>"'=]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
const ENTITY = /&(?:(amp|lt|gt|quot|apos)|#(\d{1,7})|#x([0-9a-fA-F]{1,6}));|&/g;
const NAMED: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

const XML_SPACE = /^[ \t\r\n]*$/;
const utf8 = new TextEncoder();

/** Whether `text` is more than `limit` bytes of UTF-8, encoding only if close. */
function exceedsBytes(text: string, limit: number): boolean {
  if (text.length * 3 <= limit) return false;
  return text.length > limit || utf8.encode(text).length > limit;
}

/** The XML 1.0 `Char` production. */
function isXmlChar(code: number): boolean {
  return (
    code === 9 ||
    code === 10 ||
    code === 13 ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

function decodeEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(ENTITY, (_match, named, decimal, hex) => {
    if (named) return NAMED[named as string]!;
    const code = decimal ? Number(decimal) : Number.parseInt(hex ?? '', 16);
    // A bare or custom entity would need a DTD, and DTDs are refused.
    if (!isXmlChar(code)) return fail('invalid-data');
    return String.fromCodePoint(code);
  });
}

/**
 * A streaming scanner for element tags. Text inside the root element is
 * discarded, outside it only whitespace is allowed, a DTD is refused, so there
 * is no entity expansion, and only one unfinished tag is ever held.
 */
class XmlScanner {
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private readonly stack: string[] = [];
  private pending = '';
  private skipUntil: string | undefined;
  private rooted = false;

  constructor(
    private readonly handler: XmlHandler,
    private readonly maxTagBytes: number
  ) {}

  push(chunk: Uint8Array): void {
    this.scan(this.decode(chunk, true));
  }

  end(): void {
    this.scan(this.decode(new Uint8Array(), false));
    if (
      !this.rooted ||
      this.stack.length > 0 ||
      this.skipUntil !== undefined ||
      this.pending.includes('<')
    )
      fail('invalid-data');
  }

  private decode(chunk: Uint8Array, stream: boolean): string {
    try {
      return this.decoder.decode(chunk, { stream });
    } catch {
      return fail('invalid-data');
    }
  }

  private scan(piece: string): void {
    const text = this.pending === '' ? piece : this.pending + piece;
    let position = 0;
    while (position < text.length) {
      if (this.skipUntil !== undefined) {
        const found = text.indexOf(this.skipUntil, position);
        if (found < 0) {
          position = Math.max(
            position,
            text.length - this.skipUntil.length + 1
          );
          break;
        }
        position = found + this.skipUntil.length;
        this.skipUntil = undefined;
        continue;
      }
      const start = text.indexOf('<', position);
      if (
        this.stack.length === 0 &&
        !XML_SPACE.test(text.slice(position, start < 0 ? text.length : start))
      )
        fail('invalid-data');
      if (start < 0) {
        position = text.length;
        break;
      }
      position = start;
      const second = text.charCodeAt(start + 1);
      if (second === 33 /* ! */) {
        if (text.startsWith('<!--', start)) {
          this.skipUntil = '-->';
          position = start + 4;
          continue;
        }
        if (text.startsWith('<![CDATA[', start)) {
          if (this.stack.length === 0) fail('invalid-data');
          this.skipUntil = ']]>';
          position = start + 9;
          continue;
        }
        if (text.length - start >= 9) fail('invalid-data');
        break;
      }
      if (second === 63 /* ? */) {
        this.skipUntil = '?>';
        position = start + 2;
        continue;
      }
      TAG.lastIndex = start;
      const match = TAG.exec(text);
      // An unfinished tag is measured below, once, as what is held over.
      if (!match) break;
      const tag = match[0];
      if (exceedsBytes(tag, this.maxTagBytes)) fail('limit-exceeded');
      this.element(tag);
      position = start + tag.length;
    }
    this.pending = text.slice(position);
    if (exceedsBytes(this.pending, this.maxTagBytes)) fail('limit-exceeded');
  }

  private element(tag: string): void {
    if (tag.charCodeAt(1) === 47 /* / */) {
      if (this.stack.pop() !== tag.slice(2, -1).trimEnd()) fail('invalid-data');
      this.handler.close();
      return;
    }
    const empty = tag.charCodeAt(tag.length - 2) === 47;
    const body = tag.slice(1, empty ? -2 : -1);
    const name = TAG_NAME.exec(body)?.[0];
    if (!name) fail('invalid-data');
    const attributes: Attributes = Object.create(null) as Attributes;
    let end = name.length;
    ATTRIBUTE.lastIndex = end;
    for (
      let match = ATTRIBUTE.exec(body);
      match;
      match = ATTRIBUTE.exec(body)
    ) {
      const key = match[1]!;
      if (key in attributes) fail('invalid-data');
      attributes[key] = decodeEntities(match[2] ?? match[3]!);
      end = ATTRIBUTE.lastIndex;
    }
    if (body.slice(end).trim() !== '') fail('invalid-data');
    if (this.stack.length === 0) {
      if (this.rooted) fail('invalid-data');
      this.rooted = true;
    }
    if (this.stack.length >= 64) fail('limit-exceeded');
    this.handler.open(name, attributes);
    if (empty) this.handler.close();
    else this.stack.push(name);
  }
}

// Package

/** Streams parts and holds the one budget on inflated bytes. */
class Package {
  private inflated = 0;
  private readonly lowered = new Map<string, string>();

  constructor(
    private readonly zip: StreamingZipIndex,
    private readonly limits: Model3mfLimits
  ) {
    for (const name of zip.entries.keys()) {
      const folded = name.toLowerCase();
      // Two spellings of one part name leave no right answer.
      if (this.lowered.has(folded)) fail('invalid-data');
      this.lowered.set(folded, name);
    }
  }

  /** OPC part names are case-insensitive and written with a leading slash. */
  find(path: string): string | undefined {
    return this.lowered.get(path.replace(/^\/+/, '').toLowerCase());
  }

  private async stream(
    name: string,
    onChunk: (chunk: Uint8Array) => void
  ): Promise<void> {
    const declared = this.zip.entries.get(name)!.size;
    if (declared > this.limits.maxXmlBytes - this.inflated)
      fail('limit-exceeded');
    const result = await this.zip.stream(name, (chunk) => {
      this.inflated += chunk.length;
      if (this.inflated > this.limits.maxXmlBytes) fail('limit-exceeded');
      onChunk(chunk);
    });
    if (!result.ok) fail('invalid-data');
  }

  async xml(name: string, handler: XmlHandler): Promise<void> {
    const scanner = new XmlScanner(handler, this.limits.maxTagBytes);
    await this.stream(name, (chunk) => scanner.push(chunk));
    scanner.end();
  }

  /** A small whole text file, or nothing when it is too large to bother with. */
  async text(name: string): Promise<string | undefined> {
    const size = this.zip.entries.get(name)!.size;
    if (size > this.limits.maxConfigBytes) return undefined;
    const bytes = new Uint8Array(size);
    let offset = 0;
    await this.stream(name, (chunk) => {
      bytes.set(chunk, offset);
      offset += chunk.length;
    });
    return new TextDecoder().decode(bytes);
  }
}

// Model parts

type Color = readonly [number, number, number];

function linear(channel: number): number {
  const value = channel / 255;
  return Math.round(
    (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4) *
      65535
  );
}

function color(value: string | undefined): Color | undefined {
  const match = /^#([0-9a-fA-F]{6})(?:[0-9a-fA-F]{2})?$/.exec(value ?? '');
  if (!match) return undefined;
  const rgb = Number.parseInt(match[1]!, 16);
  return [linear(rgb >> 16), linear((rgb >> 8) & 255), linear(rgb & 255)];
}

/** The neutral grey an STL is drawn in, for faces a colored file leaves bare. */
const PLAIN = color('#969e9d')!;

/** 3x3 rotation and scale by rows, then translation: the 3MF matrix order. */
type Transform = readonly number[];

const IDENTITY: Transform = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];

function transform(value: string | undefined, unit: number): Transform {
  if (value === undefined) return IDENTITY;
  const parts = value.trim().split(/\s+/, 13);
  if (parts.length !== 12) fail('invalid-data');
  return parts.map((part, index) =>
    index < 9 ? real(part) : real(part) * unit
  );
}

/** `first` applied to a point, then `then`. */
function compose(first: Transform, then: Transform): Transform {
  const result = new Array<number>(12);
  for (let row = 0; row < 4; row++)
    for (let column = 0; column < 3; column++)
      result[row * 3 + column] =
        first[row * 3]! * then[column]! +
        first[row * 3 + 1]! * then[3 + column]! +
        first[row * 3 + 2]! * then[6 + column]! +
        (row === 3 ? then[9 + column]! : 0);
  return result;
}

type Typed = Float32Array | Uint32Array | Int32Array;

function room<T extends Typed>(array: T, needed: number): T {
  if (needed <= array.length) return array;
  const Kind = array.constructor as new (length: number) => T;
  const next = new Kind(Math.max(needed, array.length * 2, 192));
  next.set(array);
  return next;
}

interface Mesh {
  /** Millimetres, three per vertex. */
  vertices: Float32Array;
  vertexCount: number;
  /** Three vertex indices per triangle. */
  triangles: Uint32Array;
  triangleCount: number;
  /** pid, p1, p2, p3 per triangle, -1 for unset. Absent until one is set. */
  properties: Int32Array | undefined;
  painted: boolean;
}

interface Reference {
  readonly part: string;
  readonly object: number;
  readonly transform: Transform;
}

interface ObjectResource {
  readonly pid: number;
  readonly pindex: number;
  mesh?: Mesh;
  components?: Reference[];
}

/** A property group: its colors, or nothing when it cannot be drawn. */
type Group = Color[] | null;

interface Part {
  readonly objects: Map<number, ObjectResource>;
  readonly groups: Map<number, Group>;
  readonly build: Reference[];
}

interface Totals {
  vertices: number;
  triangles: number;
  resources: number;
  colors: number;
  /** Parts referenced by components or build items. */
  readonly wanted: Set<string>;
}

type Node =
  | 'document'
  | 'model'
  | 'resources'
  | 'object'
  | 'mesh'
  | 'vertices'
  | 'triangles'
  | 'components'
  | 'basematerials'
  | 'colorgroup'
  | 'build'
  | 'other';

class ModelPartReader implements XmlHandler {
  readonly part: Part = { objects: new Map(), groups: new Map(), build: [] };
  private readonly stack: Node[] = ['document'];
  private readonly namespaces = new Map<string, string>();
  /** Bindings to put back when the element that made them closes. */
  private readonly shadowed: {
    readonly depth: number;
    readonly prefix: string;
    readonly previous: string | undefined;
  }[] = [];
  private unit = 1;
  private current: ObjectResource | undefined;
  private mesh: Mesh | undefined;
  private group: Color[] = [];

  constructor(
    private readonly path: string,
    private readonly pack: Package,
    private readonly totals: Totals,
    private readonly limits: Model3mfLimits
  ) {}

  open(name: string, attributes: Attributes): void {
    const parent = this.stack[this.stack.length - 1]!;
    // Vertices and triangles are nearly every element, so while the default
    // namespace is plainly core they skip namespace resolution.
    if (
      (parent === 'vertices' && name === 'vertex') ||
      (parent === 'triangles' && name === 'triangle')
    ) {
      const space = this.namespaces.get('');
      if (
        attributes['xmlns'] === undefined &&
        (space === CORE || space === undefined)
      ) {
        if (parent === 'vertices') this.vertex(attributes);
        else this.triangle(attributes);
        this.stack.push('other');
        return;
      }
    }
    for (const key in attributes) {
      if (key !== 'xmlns' && !key.startsWith('xmlns:')) continue;
      const prefix = key.slice(6);
      this.shadowed.push({
        depth: this.stack.length,
        prefix,
        previous: this.namespaces.get(prefix),
      });
      this.namespaces.set(prefix, attributes[key]!);
    }
    this.stack.push(this.child(parent, name, attributes));
  }

  close(): void {
    const node = this.stack.pop();
    while (this.shadowed.at(-1)?.depth === this.stack.length) {
      const { prefix, previous } = this.shadowed.pop()!;
      if (previous === undefined) this.namespaces.delete(prefix);
      else this.namespaces.set(prefix, previous);
    }
    if (node === 'object') {
      const object = this.current!;
      if (!object.mesh === !object.components) fail('invalid-data');
      this.current = undefined;
    }
    if (node === 'mesh') this.mesh = undefined;
  }

  private child(parent: Node, name: string, attributes: Attributes): Node {
    const colon = name.indexOf(':');
    const prefix = colon < 0 ? '' : name.slice(0, colon);
    const local = name.slice(colon + 1);
    const space = this.namespaces.get(prefix);
    const core = space === CORE || (prefix === '' && space === undefined);
    if (parent === 'document') {
      if (!core || local !== 'model') fail('invalid-data');
      this.header(attributes);
      return 'model';
    }
    if (
      parent === 'resources' &&
      space === MATERIAL &&
      local === 'colorgroup'
    ) {
      this.group = this.declare(attributes, []);
      return 'colorgroup';
    }
    if (parent === 'colorgroup' && space === MATERIAL && local === 'color') {
      this.add(attributes['color']);
      return 'other';
    }
    if (parent === 'resources' && space === MATERIAL) {
      if (attributes['id'] !== undefined) this.declare(attributes, null);
      return 'other';
    }
    if (!core) return 'other';
    switch (`${parent}/${local}`) {
      case 'model/resources':
        return 'resources';
      case 'model/build':
        return 'build';
      case 'resources/object':
        this.object(attributes);
        return 'object';
      case 'resources/basematerials':
        this.group = this.declare(attributes, []);
        return 'basematerials';
      case 'basematerials/base':
        this.add(attributes['displaycolor']);
        return 'other';
      case 'object/mesh':
        if (this.current!.mesh || this.current!.components)
          fail('invalid-data');
        this.mesh = {
          vertices: new Float32Array(0),
          vertexCount: 0,
          triangles: new Uint32Array(0),
          triangleCount: 0,
          properties: undefined,
          painted: false,
        };
        this.current!.mesh = this.mesh;
        return 'mesh';
      case 'vertices/vertex':
        this.vertex(attributes);
        return 'other';
      case 'triangles/triangle':
        this.triangle(attributes);
        return 'other';
      case 'mesh/vertices':
        return 'vertices';
      case 'mesh/triangles':
        return 'triangles';
      case 'object/components':
        if (this.current!.mesh || this.current!.components)
          fail('invalid-data');
        this.current!.components = [];
        return 'components';
      case 'components/component':
        this.current!.components!.push(this.reference(attributes));
        return 'other';
      case 'build/item':
        this.part.build.push(this.reference(attributes));
        return 'other';
      default:
        return 'other';
    }
  }

  private header(attributes: Attributes): void {
    const unit = attributes['unit'] ?? 'millimeter';
    if (!Object.hasOwn(UNITS, unit)) fail('invalid-data');
    this.unit = UNITS[unit]!;
    // An extension the file says it needs, and this reader lacks, is refused.
    for (const prefix of (attributes['requiredextensions'] ?? '')
      .split(/\s+/)
      .filter(Boolean)) {
      const space = this.namespaces.get(prefix);
      if (space !== PRODUCTION && space !== MATERIAL && space !== CORE)
        fail('unsupported-geometry');
    }
  }

  private resource(): void {
    if (++this.totals.resources > this.limits.maxResources)
      fail('limit-exceeded');
  }

  private declare<T extends Group>(attributes: Attributes, group: T): T {
    this.resource();
    const id = count(attributes['id']);
    if (this.part.groups.has(id) || this.part.objects.has(id))
      fail('invalid-data');
    this.part.groups.set(id, group);
    return group;
  }

  private add(value: string | undefined): void {
    if (++this.totals.colors > this.limits.maxColors) fail('limit-exceeded');
    this.group.push(color(value) ?? fail('invalid-data'));
  }

  private object(attributes: Attributes): void {
    this.resource();
    const id = count(attributes['id']);
    if (this.part.groups.has(id) || this.part.objects.has(id))
      fail('invalid-data');
    this.current = {
      pid: attributes['pid'] === undefined ? -1 : count(attributes['pid']),
      pindex:
        attributes['pindex'] === undefined ? 0 : count(attributes['pindex']),
    };
    this.part.objects.set(id, this.current);
  }

  private reference(attributes: Attributes): Reference {
    this.resource();
    let part = this.path;
    for (const key in attributes) {
      const colon = key.indexOf(':');
      if (
        colon > 0 &&
        key.slice(colon + 1) === 'path' &&
        this.namespaces.get(key.slice(0, colon)) === PRODUCTION
      ) {
        part = this.pack.find(attributes[key]!) ?? fail('invalid-data');
        this.totals.wanted.add(part);
      }
    }
    return {
      part,
      object: count(attributes['objectid']),
      transform: transform(attributes['transform'], this.unit),
    };
  }

  private vertex(attributes: Attributes): void {
    const mesh = this.mesh!;
    if (++this.totals.vertices > this.limits.maxSourceVertices)
      fail('limit-exceeded');
    const offset = mesh.vertexCount++ * 3;
    mesh.vertices = room(mesh.vertices, offset + 3);
    mesh.vertices[offset] = real(attributes['x']) * this.unit;
    mesh.vertices[offset + 1] = real(attributes['y']) * this.unit;
    mesh.vertices[offset + 2] = real(attributes['z']) * this.unit;
    if (
      !Number.isFinite(mesh.vertices[offset]) ||
      !Number.isFinite(mesh.vertices[offset + 1]) ||
      !Number.isFinite(mesh.vertices[offset + 2])
    )
      fail('invalid-data');
  }

  private triangle(attributes: Attributes): void {
    const mesh = this.mesh!;
    if (++this.totals.triangles > this.limits.maxTriangles)
      fail('limit-exceeded');
    const index = mesh.triangleCount++;
    const offset = index * 3;
    mesh.triangles = room(mesh.triangles, offset + 3);
    const v1 = count(attributes['v1']);
    const v2 = count(attributes['v2']);
    const v3 = count(attributes['v3']);
    if (
      v1 >= mesh.vertexCount ||
      v2 >= mesh.vertexCount ||
      v3 >= mesh.vertexCount
    )
      fail('invalid-data');
    mesh.triangles[offset] = v1;
    mesh.triangles[offset + 1] = v2;
    mesh.triangles[offset + 2] = v3;
    if (
      attributes['paint_color'] !== undefined ||
      attributes['slic3rpe:mmu_segmentation'] !== undefined
    )
      mesh.painted = true;
    const pid = attributes['pid'];
    const p1 = attributes['p1'];
    if (pid === undefined && p1 === undefined && !mesh.properties) return;
    const start = index * 4;
    const before = mesh.properties?.length ?? 0;
    mesh.properties = room(mesh.properties ?? new Int32Array(0), start + 4);
    // Triangles before the first property, and unused capacity, are unset.
    mesh.properties.fill(-1, before);
    mesh.properties[start] = pid === undefined ? -1 : count(pid);
    for (let corner = 1; corner <= 3; corner++) {
      const value = attributes[`p${corner}`];
      mesh.properties[start + corner] = value === undefined ? -1 : count(value);
    }
  }
}

// Slicer settings

interface Volume {
  readonly first: number;
  readonly last: number;
  extruder: number | undefined;
  hidden: boolean;
}

/** One object's volumes, indexed once however often the object is placed. */
interface Volumes {
  /** The drawn volumes, in triangle order. */
  readonly drawn: readonly Volume[];
  /** Triangle ranges left out, merged, each with the count hidden before it. */
  readonly hidden: readonly {
    readonly first: number;
    readonly end: number;
    readonly before: number;
  }[];
  readonly colored: boolean;
}

const NO_VOLUMES: Volumes = { drawn: [], hidden: [], colored: false };

/** Overlapping volumes contradict each other, so all of them are dropped. */
function indexVolumes(volumes: Volume[]): Volumes {
  // Shapes are keyed by this object, so copies without volumes share one.
  if (volumes.length === 0) return NO_VOLUMES;
  volumes.sort((a, b) => a.first - b.first);
  const drawn: Volume[] = [];
  const hidden: { first: number; end: number; before: number }[] = [];
  let colored = false;
  let total = 0;
  let previous = -1;
  for (const volume of volumes) {
    const { first, last } = volume;
    if (first <= previous) return NO_VOLUMES;
    previous = last;
    if (!volume.hidden) {
      drawn.push(volume);
      colored ||= volume.extruder !== undefined;
      continue;
    }
    const run = hidden.at(-1);
    if (run?.end === first) run.end = last + 1;
    else hidden.push({ first, end: last + 1, before: total });
    total += last + 1 - first;
  }
  return { drawn, hidden, colored };
}

interface Assignment {
  extruder: number | undefined;
  /** Bambu and Orca: one per component, keyed by the component's object id. */
  readonly parts: Map<
    number,
    { extruder: number | undefined; hidden: boolean }
  >;
  /** PrusaSlicer: triangle ranges inside one merged mesh. */
  volumes: Volumes;
}

interface Slicer {
  readonly filaments: (Color | undefined)[];
  readonly objects: Map<number, Assignment>;
}

const PRUSA_HIDDEN: readonly string[] = [
  'ParameterModifier',
  'NegativeVolume',
  'SupportBlocker',
  'SupportEnforcer',
];

function optional(value: string | undefined): number | undefined {
  return value !== undefined && UNSIGNED.test(value) && Number(value) > 0
    ? Number(value)
    : undefined;
}

class AssignmentReader implements XmlHandler {
  readonly objects = new Map<number, Assignment>();
  private readonly stack: string[] = [];
  private object: Assignment | undefined;
  private volumes: Volume[] = [];
  private part:
    | { extruder: number | undefined; hidden: boolean }
    | Volume
    | undefined;
  private seen = 0;

  constructor(private readonly limit: number) {}

  open(name: string, attributes: Attributes): void {
    this.stack.push(name);
    if (++this.seen > this.limit) fail('limit-exceeded');
    const id = UNSIGNED.test(attributes['id'] ?? '')
      ? Number(attributes['id'])
      : undefined;
    if (name === 'object' && this.stack.length === 2 && id !== undefined) {
      this.object = {
        extruder: undefined,
        parts: new Map(),
        volumes: NO_VOLUMES,
      };
      this.volumes = [];
      this.objects.set(id, this.object);
    } else if (name === 'part' && this.object && id !== undefined) {
      const subtype = attributes['subtype'];
      const part = {
        extruder: undefined,
        hidden: subtype !== undefined && subtype !== 'normal_part',
      };
      this.object.parts.set(id, part);
      this.part = part;
    } else if (name === 'volume' && this.object) {
      const first = Number(attributes['firstid']);
      const last = Number(attributes['lastid']);
      if (Number.isSafeInteger(first) && first >= 0 && last >= first) {
        const volume = { first, last, extruder: undefined, hidden: false };
        this.volumes.push(volume);
        this.part = volume;
      }
    } else if (name === 'metadata' && this.object) {
      const target = this.part ?? this.object;
      const { key, value } = attributes;
      if (key === 'extruder') target.extruder = optional(value);
      if (key === 'volume_type' && this.part)
        this.part.hidden = PRUSA_HIDDEN.includes(value ?? '');
    }
  }

  close(): void {
    const name = this.stack.pop();
    if (name === 'object' && this.object) {
      this.object.volumes = indexVolumes(this.volumes);
      this.object = undefined;
    }
    if (name === 'part' || name === 'volume') this.part = undefined;
  }
}

function prusaColors(config: string): (Color | undefined)[] {
  const list = (key: string) =>
    (new RegExp(`^; ${key} = (.*)$`, 'm').exec(config)?.[1] ?? '')
      .split(';')
      .slice(0, 256)
      .map((value) => color(value.trim().replace(/"/g, '')));
  const extruders = list('extruder_colour');
  return extruders.some(Boolean) ? extruders : list('filament_colour');
}

function bambuColors(config: string): (Color | undefined)[] {
  const settings: unknown = JSON.parse(config);
  if (
    typeof settings !== 'object' ||
    settings === null ||
    !('filament_colour' in settings) ||
    !Array.isArray(settings.filament_colour)
  )
    return [];
  return settings.filament_colour
    .slice(0, 256)
    .map((entry) => color(typeof entry === 'string' ? entry : undefined));
}

/** Color assignments are a courtesy: unreadable ones leave the model grey. */
async function slicerSettings(
  pack: Package,
  limits: Model3mfLimits
): Promise<Slicer | undefined> {
  for (const [assignments, colors, parse] of [
    [
      'Metadata/model_settings.config',
      'Metadata/project_settings.config',
      bambuColors,
    ],
    [
      'Metadata/Slic3r_PE_model.config',
      'Metadata/Slic3r_PE.config',
      prusaColors,
    ],
  ] as const) {
    const assignmentName = pack.find(assignments);
    if (!assignmentName) continue;
    try {
      const reader = new AssignmentReader(limits.maxResources);
      await pack.xml(assignmentName, reader);
      const colorName = pack.find(colors);
      const config = colorName ? await pack.text(colorName) : undefined;
      return {
        filaments: config === undefined ? [] : parse(config),
        objects: reader.objects,
      };
    } catch (error) {
      if (error instanceof ModelParseError && error.code === 'limit-exceeded')
        throw error;
      return undefined;
    }
  }
  return undefined;
}

// Assembly

/** One geometry, drawn once per placement. Copies of a mesh share it. */
interface Shape {
  readonly mesh: Mesh;
  readonly part: Part;
  readonly object: ObjectResource;
  /** Set only when faces carry their own colors, so it is baked in. */
  readonly filament: Color | undefined;
  readonly baked: boolean;
  readonly volumes: Volumes;
  readonly copies: {
    readonly transform: Transform;
    readonly filament: Color | undefined;
  }[];
}

function flatten(
  parts: ReadonlyMap<string, Part>,
  root: Part,
  slicer: Slicer | undefined,
  limits: Model3mfLimits,
  warnings: Set<ModelWarning>
): Shape[] {
  const shapes = new Map<Mesh, Shape[]>();
  const active = new Set<ObjectResource>();
  let visits = 0;

  function place(
    part: Part,
    object: ObjectResource,
    mesh: Mesh,
    transform: Transform,
    filament: Color | undefined,
    volumes: Volumes
  ): void {
    const baked =
      object.pid >= 0 || mesh.properties !== undefined || volumes.colored;
    const base = baked ? filament : undefined;
    let known = shapes.get(mesh);
    if (!known) {
      known = [];
      shapes.set(mesh, known);
    }
    let shape = known.find(
      (other) => other.volumes === volumes && other.filament === base
    );
    if (!shape) {
      shape = {
        mesh,
        part,
        object,
        filament: base,
        baked,
        volumes,
        copies: [],
      };
      known.push(shape);
    }
    shape.copies.push({ transform, filament: baked ? undefined : filament });
  }

  function visit(
    reference: Reference,
    placed: Transform,
    extruder: number | undefined,
    assignment: Assignment | undefined,
    depth: number
  ): void {
    if (++visits > limits.maxInstances) fail('limit-exceeded');
    const part = parts.get(reference.part);
    const object = part?.objects.get(reference.object);
    if (!part || !object || active.has(object)) fail('invalid-data');
    if (depth > limits.maxDepth) fail('limit-exceeded');
    // Slicer part settings name the direct children of a build object, or the
    // object itself when it holds its own mesh.
    const named =
      depth === 1 || (depth === 0 && object.mesh)
        ? assignment?.parts.get(reference.object)
        : undefined;
    if (named?.hidden) {
      warnings.add('helpers-hidden');
      return;
    }
    const used = named?.extruder ?? extruder;
    if (object.mesh) {
      place(
        part,
        object,
        object.mesh,
        placed,
        used === undefined ? undefined : slicer?.filaments[used - 1],
        assignment?.volumes ?? NO_VOLUMES
      );
      return;
    }
    active.add(object);
    for (const child of object.components!)
      visit(
        child,
        compose(child.transform, placed),
        used,
        assignment,
        depth + 1
      );
    active.delete(object);
  }

  for (const item of root.build) {
    const assignment = slicer?.objects.get(item.object);
    visit(
      item,
      item.transform,
      assignment ? (assignment.extruder ?? 1) : undefined,
      assignment,
      0
    );
  }
  return [...shapes.values()].flat();
}

/** Triangles of a shape that are drawn: hidden volumes are left out. */
function visibleTriangles(shape: Shape, warnings: Set<ModelWarning>): number {
  const { triangleCount } = shape.mesh;
  const { hidden } = shape.volumes;
  // Find the last run that starts inside the mesh.
  let low = 0;
  let high = hidden.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (hidden[middle]!.first < triangleCount) low = middle + 1;
    else high = middle;
  }
  const run = hidden[low - 1];
  if (!run) return triangleCount;
  warnings.add('helpers-hidden');
  return (
    triangleCount - run.before - (Math.min(run.end, triangleCount) - run.first)
  );
}

/** Floats per placed copy: the 3x4 placement, then its linear color. */
const PLACEMENT = 15;
const WHITE: Color = [65535, 65535, 65535];

function emit(
  shapes: readonly Shape[],
  filaments: readonly (Color | undefined)[],
  limits: Model3mfLimits,
  warnings: Set<ModelWarning>
): Omit<ParsedModel, 'warnings' | 'unit'> {
  const sizes: number[] = [];
  let stored = 0;
  let drawn = 0;
  let copies = 0;
  for (const shape of shapes) {
    const size = visibleTriangles(shape, warnings);
    sizes.push(size);
    if (size === 0) continue;
    stored += size;
    drawn += size * shape.copies.length;
    copies += shape.copies.length;
    if (stored > limits.maxTriangles || drawn > limits.maxDrawnTriangles)
      fail('limit-exceeded');
  }
  if (stored === 0) fail('invalid-data');

  const positions = new Float32Array(stored * 9);
  const placements = new Float32Array(copies * PLACEMENT);
  const draws: ModelDraw[] = [];
  // White wherever a copy supplies the color; baked faces write their own.
  const colors = shapes.some((shape) => shape.baked)
    ? new Uint16Array(stored * 9).fill(65535)
    : undefined;
  let tinted = shapes.some((shape) =>
    shape.copies.some((copy) => copy.filament !== undefined)
  );
  const bounds: ModelBounds = {
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
  };
  const corners: (Color | undefined)[] = [undefined, undefined, undefined];
  let output = 0;
  let placement = 0;
  let drawable = false;

  for (const [index, shape] of shapes.entries()) {
    if (sizes[index] === 0) continue;
    const { mesh, part, object } = shape;
    const { drawn: volumes, hidden } = shape.volumes;
    if (mesh.painted) warnings.add('paint-ignored');
    const start = output;
    let next = 0;

    // Walk only the gaps between hidden runs, so the work is what is drawn.
    for (let gap = 0; gap <= hidden.length; gap++) {
      const from = gap === 0 ? 0 : hidden[gap - 1]!.end;
      if (from >= mesh.triangleCount) break;
      const to = Math.min(
        hidden[gap]?.first ?? mesh.triangleCount,
        mesh.triangleCount
      );
      for (let triangle = from; triangle < to; triangle++) {
        while (next < volumes.length && volumes[next]!.last < triangle) next++;

        if (shape.baked) {
          const volume = volumes[next];
          const base =
            volume && volume.first <= triangle && volume.extruder
              ? filaments[volume.extruder - 1]
              : shape.filament;
          corners[0] = corners[1] = corners[2] = base;
          const properties = mesh.properties;
          const at = triangle * 4;
          let pid = properties ? properties[at]! : -1;
          let p1 = properties ? properties[at + 1]! : -1;
          if (pid < 0) pid = object.pid;
          if (p1 < 0) p1 = pid === object.pid ? object.pindex : 0;
          if (pid >= 0) {
            const group = part.groups.get(pid);
            if (group === undefined) fail('invalid-data');
            if (group === null) warnings.add('materials-ignored');
            else
              for (let corner = 0; corner < 3; corner++) {
                const own =
                  properties && corner > 0 ? properties[at + 1 + corner]! : -1;
                corners[corner] =
                  group[own < 0 ? p1 : own] ?? fail('invalid-data');
              }
          }
          tinted ||= corners[0] !== undefined;
        }

        for (let corner = 0; corner < 3; corner++, output += 3) {
          const vertex = mesh.triangles[triangle * 3 + corner]! * 3;
          positions[output] = mesh.vertices[vertex]!;
          positions[output + 1] = mesh.vertices[vertex + 1]!;
          positions[output + 2] = mesh.vertices[vertex + 2]!;
          // An unbaked shape takes its color from each copy, so stays white.
          if (shape.baked) colors!.set(corners[corner] ?? PLAIN, output);
        }
        drawable ||= hasArea(positions, output - 9);
      }
    }

    draws.push({
      start: start / 3,
      count: (output - start) / 3,
      copies: shape.copies.length,
    });
    for (const { transform, filament } of shape.copies) {
      placements.set(transform, placement);
      const tint = shape.baked ? WHITE : (filament ?? PLAIN);
      for (let channel = 0; channel < 3; channel++)
        placements[placement + 12 + channel] = tint[channel]! / 65535;
      extend(bounds, positions, start, output, transform);
      placement += PLACEMENT;
    }
  }
  if (!drawable) fail('invalid-data');
  rebase(shapes, sizes, placements, bounds);
  return {
    positions,
    bounds,
    draws,
    placements,
    tinted,
    ...(tinted && colors && { colors }),
  };
}

/**
 * Bounds are summed in double precision but placements upload as Float32, which
 * would merge copies set far from the origin. Such a scene is moved home, with
 * translations subtracted before they are rounded.
 */
function rebase(
  shapes: readonly Shape[],
  sizes: readonly number[],
  placements: Float32Array,
  bounds: ModelBounds
): void {
  const origin = bounds.min.map((low, axis) => {
    const middle = (low + bounds.max[axis]!) / 2;
    return Math.abs(middle) > REBASE_BEYOND ? middle : 0;
  });
  if (origin.every((value) => value === 0)) return;
  let placement = 0;
  for (const [index, shape] of shapes.entries()) {
    if (sizes[index] === 0) continue;
    for (const { transform } of shape.copies) {
      for (let axis = 0; axis < 3; axis++)
        placements[placement + 9 + axis] = transform[9 + axis]! - origin[axis]!;
      placement += PLACEMENT;
    }
  }
  const moved = (point: ModelBounds['min']) =>
    point.map((value, axis) => value - origin[axis]!) as ModelBounds['min'];
  bounds.min = moved(bounds.min);
  bounds.max = moved(bounds.max);
}

/** Grow the bounds by one placed copy of a range of positions. */
function extend(
  bounds: ModelBounds,
  positions: Float32Array,
  start: number,
  end: number,
  m: Transform
): void {
  const a = m[0]!,
    b = m[1]!,
    c = m[2]!,
    d = m[3]!,
    e = m[4]!,
    f = m[5]!,
    g = m[6]!,
    h = m[7]!,
    i = m[8]!,
    x = m[9]!,
    y = m[10]!,
    z = m[11]!;
  let [minX, minY, minZ] = bounds.min;
  let [maxX, maxY, maxZ] = bounds.max;
  for (let at = start; at < end; at += 3) {
    const px = positions[at]!;
    const py = positions[at + 1]!;
    const pz = positions[at + 2]!;
    const u = px * a + py * d + pz * g + x;
    const v = px * b + py * e + pz * h + y;
    const w = px * c + py * f + pz * i + z;
    if (u < minX) minX = u;
    if (u > maxX) maxX = u;
    if (v < minY) minY = v;
    if (v > maxY) maxY = v;
    if (w < minZ) minZ = w;
    if (w > maxZ) maxZ = w;
  }
  bounds.min = [minX, minY, minZ];
  bounds.max = [maxX, maxY, maxZ];
  if (![...bounds.min, ...bounds.max].every(Number.isFinite))
    fail('invalid-data');
}
function hasArea(positions: Float32Array, i: number): boolean {
  const ax = positions[i + 3]! - positions[i]!;
  const ay = positions[i + 4]! - positions[i + 1]!;
  const az = positions[i + 5]! - positions[i + 2]!;
  const bx = positions[i + 6]! - positions[i]!;
  const by = positions[i + 7]! - positions[i + 1]!;
  const bz = positions[i + 8]! - positions[i + 2]!;
  return (
    ay * bz - az * by !== 0 ||
    az * bx - ax * bz !== 0 ||
    ax * by - ay * bx !== 0
  );
}

/**
 * Reads the records of one OPC metadata part: the direct children of a `root`
 * element, both in `space`. Anything else in the file is not a record.
 */
async function records(
  pack: Package,
  name: string,
  space: string,
  root: string,
  record: (local: string, attributes: Attributes) => void
): Promise<void> {
  let depth = 0;
  let outer: Attributes = {};
  await pack.xml(name, {
    open(tag, attributes) {
      const colon = tag.indexOf(':');
      const binding = colon < 0 ? 'xmlns' : `xmlns:${tag.slice(0, colon)}`;
      const local = tag.slice(colon + 1);
      const own = attributes[binding];
      if (depth === 0) {
        if (local !== root || own !== space) fail('invalid-data');
        outer = attributes;
      } else if (depth === 1 && (own ?? outer[binding]) === space)
        record(local, attributes);
      depth++;
    },
    close() {
      depth--;
    },
  });
}

/** A relationship target resolved against the package root. */
function resolveTarget(target: string): string {
  if (/^[a-z][a-z0-9+.-]*:|^\/\/|[?#\\]/i.test(target)) fail('invalid-data');
  const path: string[] = [];
  for (const segment of target.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment !== '..') path.push(segment);
    else if (path.pop() === undefined) fail('invalid-data');
  }
  return path.join('/');
}

async function rootPart(pack: Package): Promise<string> {
  let target: string | undefined;
  const relations = pack.find('_rels/.rels');
  if (relations)
    await records(
      pack,
      relations,
      RELATIONSHIPS,
      'Relationships',
      (local, attributes) => {
        if (local !== 'Relationship' || attributes['Type'] !== ROOT_RELATION)
          return;
        if (
          target !== undefined ||
          (attributes['TargetMode'] ?? 'Internal') !== 'Internal'
        )
          fail('invalid-data');
        target = resolveTarget(attributes['Target'] ?? fail('invalid-data'));
      }
    );
  return pack.find(target ?? DEFAULT_ROOT) ?? fail('invalid-data');
}

/** Refuses a part the package's own type manifest does not call a 3D model. */
async function modelTypes(
  pack: Package,
  limits: Model3mfLimits
): Promise<(path: string) => void> {
  const byExtension = new Map<string, string>();
  const byPart = new Map<string, string>();
  let seen = 0;
  await records(
    pack,
    pack.find('[Content_Types].xml') ?? fail('invalid-data'),
    CONTENT_TYPES,
    'Types',
    (local, attributes) => {
      if (++seen > limits.maxResources) fail('limit-exceeded');
      const type = attributes['ContentType'] ?? '';
      if (local === 'Default')
        byExtension.set((attributes['Extension'] ?? '').toLowerCase(), type);
      else if (local === 'Override')
        byPart.set(
          (attributes['PartName'] ?? '').replace(/^\/+/, '').toLowerCase(),
          type
        );
    }
  );
  return (path) => {
    const name = path.toLowerCase();
    const type =
      byPart.get(name) ??
      byExtension.get(name.slice(name.lastIndexOf('.') + 1));
    if (type !== MODEL_TYPE) fail('invalid-data');
  };
}

async function read(
  bytes: Uint8Array,
  limits: Model3mfLimits
): Promise<ParsedModel> {
  if (bytes.byteLength > limits.maxBytes) fail('limit-exceeded');
  // Only what is read is inflated and budgeted, so unread thumbnails and
  // sliced G-code of any size do not count.
  const indexed = await indexZipStreaming(bytes, {
    maxArchiveBytes: limits.maxBytes,
    maxEntries: limits.maxEntries,
    maxEntryBytes: Number.MAX_SAFE_INTEGER,
    maxTotalBytes: Number.MAX_SAFE_INTEGER,
  });
  if (!indexed.ok)
    return fail(
      [
        'too-many-entries',
        'directory-too-large',
        'entry-too-large',
        'total-too-large',
      ].includes(indexed.reason)
        ? 'limit-exceeded'
        : 'invalid-data'
    );
  const pack = new Package(indexed.index, limits);
  const root = await rootPart(pack);
  const requireModel = await modelTypes(pack, limits);

  const totals: Totals = {
    vertices: 0,
    triangles: 0,
    resources: 0,
    colors: 0,
    wanted: new Set([root]),
  };
  const parts = new Map<string, Part>();
  // The set grows while it is walked, which reaches every referenced part once.
  for (const path of totals.wanted) {
    if (parts.size >= limits.maxParts) fail('limit-exceeded');
    requireModel(path);
    const reader = new ModelPartReader(path, pack, totals, limits);
    await pack.xml(path, reader);
    parts.set(path, reader.part);
  }

  const slicer = await slicerSettings(pack, limits);
  const warnings = new Set<ModelWarning>();
  const shapes = flatten(parts, parts.get(root)!, slicer, limits, warnings);
  const geometry = emit(shapes, slicer?.filaments ?? [], limits, warnings);
  return { ...geometry, warnings: [...warnings], unit: 'mm' };
}

export async function parse3mf(
  bytes: Uint8Array,
  limits: Model3mfLimits = MODEL_3MF_LIMITS
): Promise<ParsedModel> {
  try {
    return await read(bytes, limits);
  } catch (error) {
    if (error instanceof ModelParseError) throw error;
    return fail('internal-error');
  }
}
