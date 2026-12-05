/**
 * Where a DOCX pin or region sits once the document is paginated.
 *
 * A pin or region is stored as unit coordinates of the scrolling document as it
 * was laid out before pagination. Pagination adds page gaps, headers, footers and
 * page padding, so the same coordinate would land on other text afterwards. This
 * module keeps the stored coordinate system. It maps a coordinate to the block it
 * lands on, keeps the same fraction through that block, and maps back the same
 * way, so a mark stays on the content it was placed on.
 *
 * Horizontal coordinates pass through unchanged, because pagination does not
 * change the page width. A coordinate in a gap between blocks keeps its distance
 * to the nearest block edge.
 */
import type { AnchorRect } from '@relic/format';
import type { FrameMarkPayload, RevealMarkMessage } from './annotate-frame.ts';
import { collectBlocks } from './document-blocks.ts';
import { documentSize } from './frame-geometry.ts';

export interface MarkPoint {
  readonly x: number;
  readonly y: number;
}

export interface DocxMarkSpace {
  /** The height, in pixels, that stored unit coordinates are measured against. */
  readonly legacyHeight: number;
  pointToCurrent(point: MarkPoint): MarkPoint;
  pointToLegacy(point: MarkPoint): MarkPoint;
  rectToCurrent(rect: AnchorRect): AnchorRect;
  rectToLegacy(rect: AnchorRect): AnchorRect;
}

type Interval = readonly [top: number, bottom: number];

/** The smallest extent a mapped rect keeps, so it still has area. */
const MIN_EXTENT = 1e-6;

/**
 * Read the blocks' geometry before paginateDocx moves anything. Undefined when
 * the document has no measurable size or no blocks, so marks keep their stored
 * coordinates.
 */
export function captureDocxMarkSpace(
  root: HTMLElement
): DocxMarkSpace | undefined {
  const doc = root.ownerDocument;
  const size = documentSize(doc);
  const snapshot = collectBlocks(root, 'docx');
  if (size === undefined || snapshot === null) return undefined;
  // A block with block children is a container. Only the innermost blocks are
  // disjoint in the flow, and the next block after a container sits inside it.
  const elements = snapshot.elements.filter((element, index, all) => {
    const next = all[index + 1];
    return next === undefined || !element.contains(next);
  });
  if (elements.length === 0) return undefined;
  const legacyHeight = size.height;
  const legacy = elements.map((element) => intervalOf(element, doc));

  function pointToCurrent(point: MarkPoint): MarkPoint {
    const height = documentSize(doc)?.height;
    if (height === undefined) return point;
    const current = elements.map((element) => intervalOf(element, doc));
    const y = mapY(point.y * legacyHeight, legacy, current) / height;
    return { x: point.x, y: Math.min(Math.max(y, 0), 1) };
  }

  function pointToLegacy(point: MarkPoint): MarkPoint {
    const height = documentSize(doc)?.height;
    if (height === undefined) return point;
    const current = elements.map((element) => intervalOf(element, doc));
    const y = mapY(point.y * height, current, legacy) / legacyHeight;
    return { x: point.x, y: Math.min(Math.max(y, 0), 1) };
  }

  return {
    legacyHeight,
    pointToCurrent,
    pointToLegacy,
    rectToCurrent: (rect) => mapRect(rect, pointToCurrent),
    rectToLegacy: (rect) => mapRect(rect, pointToLegacy),
  };
}

function intervalOf(element: Element, doc: Document): Interval {
  const box = element.getBoundingClientRect();
  const top = box.top + (doc.defaultView?.scrollY ?? 0);
  return [top, top + box.height];
}

/**
 * Map a height from one set of block intervals to the same blocks' intervals in
 * another. Inside a block the fraction is kept. In a gap the distance to the
 * nearest block edge is kept.
 */
function mapY(
  y: number,
  from: readonly Interval[],
  to: readonly Interval[]
): number {
  for (let i = 0; i < from.length; i++) {
    const [top, bottom] = from[i]!;
    if (y >= top && y <= bottom) {
      const [targetTop, targetBottom] = to[i]!;
      const fraction = bottom > top ? (y - top) / (bottom - top) : 0;
      return targetTop + fraction * (targetBottom - targetTop);
    }
  }
  let before = -1;
  let after = -1;
  for (let i = 0; i < from.length; i++) {
    const [top, bottom] = from[i]!;
    if (bottom < y) before = i;
    else if (top > y) {
      after = i;
      break;
    }
  }
  if (before < 0 && after < 0) return y;
  const beforeGap =
    before < 0 ? Number.POSITIVE_INFINITY : y - from[before]![1];
  const afterGap = after < 0 ? Number.POSITIVE_INFINITY : from[after]![0] - y;
  if (beforeGap <= afterGap) return to[before]![1] + beforeGap;
  return to[after]![0] - afterGap;
}

function mapRect(
  rect: AnchorRect,
  convert: (point: MarkPoint) => MarkPoint
): AnchorRect {
  const top = convert({ x: rect.x, y: rect.y }).y;
  const bottom = convert({ x: rect.x, y: rect.y + rect.h }).y;
  const y = Math.min(Math.max(Math.min(top, bottom), 0), 1 - MIN_EXTENT);
  const h = Math.min(Math.max(Math.abs(bottom - top), MIN_EXTENT), 1 - y);
  return { x: rect.x, y, w: rect.w, h };
}

/** A gesture on the frame, in unit coordinates of the document it shows. */
export type MarkGesture =
  | { readonly kind: 'point'; readonly x: number; readonly y: number }
  | { readonly kind: 'region'; readonly rect: AnchorRect };

/** A stored mark, converted to the coordinates the frame paints in. */
export function markForCurrentLayout(
  space: DocxMarkSpace | undefined,
  mark: FrameMarkPayload
): FrameMarkPayload {
  if (space === undefined) return mark;
  if (mark.kind === 'pin') return { ...mark, ...space.pointToCurrent(mark) };
  if (mark.kind === 'region') {
    return { ...mark, rect: space.rectToCurrent(mark.rect) };
  }
  return mark;
}

/** A reveal request, converted to the coordinates the frame paints in. */
export function revealForCurrentLayout(
  space: DocxMarkSpace | undefined,
  msg: RevealMarkMessage
): RevealMarkMessage {
  if (space === undefined) return msg;
  if (msg.kind === 'pin' && msg.point !== undefined) {
    return { ...msg, point: space.pointToCurrent(msg.point) };
  }
  if (msg.kind === 'region' && msg.rect !== undefined) {
    return { ...msg, rect: space.rectToCurrent(msg.rect) };
  }
  return msg;
}

/** A gesture the frame reports, converted to the coordinates stored marks use. */
export function gestureForStoredLayout(
  space: DocxMarkSpace | undefined,
  gesture: MarkGesture
): MarkGesture {
  if (space === undefined) return gesture;
  if (gesture.kind === 'region') {
    return { kind: 'region', rect: space.rectToLegacy(gesture.rect) };
  }
  return { kind: 'point', ...space.pointToLegacy(gesture) };
}
