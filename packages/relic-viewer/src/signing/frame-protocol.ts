/** Messages exchanged with the opaque DOCX frame. This module has no runtime
 * dependency on the format package, so the same guards work on both sides. */

export interface SigningFrameRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface SigningFrameAnchor {
  readonly block: number;
  readonly offset: number;
  readonly sha256: string;
}

export interface SigningFrameMark {
  readonly name: string;
  readonly strokes: readonly (readonly number[])[] | null;
}

export type SigningFrameState =
  | 'mine'
  | 'other'
  | 'signed'
  | 'unverified'
  | 'withheld';

export interface SigningFrameBox {
  readonly index: number;
  readonly signer: number;
  readonly page: number;
  readonly rect: SigningFrameRect;
  readonly anchor?: SigningFrameAnchor;
  readonly state: SigningFrameState;
  /** Only a signature verified by the shell may carry a mark. */
  readonly mark?: SigningFrameMark;
  readonly caption?: string;
}

export interface SigningLayerMessage {
  readonly type: 'relic:signing-layer';
  readonly generation: number;
  readonly placementEpoch?: number;
  readonly editable: boolean;
  readonly signer: number;
  readonly boxes: readonly SigningFrameBox[];
}

export type SigningParentMessage =
  | SigningLayerMessage
  | { readonly type: 'relic:signing-arm'; readonly armed: boolean }
  | {
      readonly type: 'relic:signing-add';
      readonly signer: number;
      readonly page: number;
    }
  | { readonly type: 'relic:reveal-page'; readonly page: number };

/** A null page means neither the anchor nor the recorded page exists. */
export interface SigningPlacementResult {
  readonly index: number;
  readonly page: number | null;
  readonly anchored: boolean;
}

export type SigningFrameMessage =
  | {
      readonly type: 'relic:document-pages';
      readonly count: number;
      readonly current: number;
    }
  | {
      readonly type: 'relic:signing-placed';
      readonly placementEpoch?: number;
      readonly results: readonly SigningPlacementResult[];
    }
  | {
      readonly type: 'relic:signing-box-drawn';
      readonly generation: number;
      readonly signer: number;
      readonly page: number;
      readonly rect: SigningFrameRect;
      readonly anchor: SigningFrameAnchor;
    }
  | {
      readonly type: 'relic:signing-box-changed';
      readonly generation: number;
      readonly index: number;
      readonly page: number;
      readonly rect: SigningFrameRect;
      readonly anchor: SigningFrameAnchor;
    }
  | {
      readonly type: 'relic:signing-box-changed';
      readonly generation: number;
      readonly index: number;
      readonly removed: true;
    }
  | { readonly type: 'relic:signing-box-activate'; readonly index: number }
  | { readonly type: 'relic:print-done' };

const MAX_SIGNERS = 20;
const MAX_BOXES_PER_SIGNER = 20;
const MAX_BOXES = MAX_SIGNERS * MAX_BOXES_PER_SIGNER;
const MAX_PAGE = 10_000;
const MAX_BLOCK = 50_000;
const MAX_STROKES = 64;
const MAX_POINTS = 2_048;
const CONTROL_OR_BIDI = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const encoder = new TextEncoder();

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function integer(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

function page(value: unknown): value is number {
  return integer(value, 1, MAX_PAGE);
}

function signer(value: unknown): value is number {
  return integer(value, 0, MAX_SIGNERS - 1);
}

function generation(value: unknown): value is number {
  return integer(value, 0, Number.MAX_SAFE_INTEGER);
}

/** Matches isValidAnchorRect: finite positive area, within the page. */
export function isSigningFrameRect(value: unknown): value is SigningFrameRect {
  if (!record(value)) return false;
  const { x, y, w, h } = value;
  return (
    typeof x === 'number' &&
    Number.isFinite(x) &&
    x >= 0 &&
    x <= 1 &&
    typeof y === 'number' &&
    Number.isFinite(y) &&
    y >= 0 &&
    y <= 1 &&
    typeof w === 'number' &&
    Number.isFinite(w) &&
    w > 0 &&
    typeof h === 'number' &&
    Number.isFinite(h) &&
    h > 0 &&
    x + w <= 1.0001 &&
    y + h <= 1.0001
  );
}

export function isSigningFrameAnchor(
  value: unknown
): value is SigningFrameAnchor {
  if (!record(value)) return false;
  const { block, offset, sha256 } = value;
  return (
    integer(block, 0, MAX_BLOCK - 1) &&
    typeof offset === 'number' &&
    Number.isFinite(offset) &&
    offset >= -1 &&
    offset <= 1 &&
    Number(offset.toFixed(3)) === offset &&
    typeof sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(sha256)
  );
}

function isMark(value: unknown): value is SigningFrameMark {
  if (!record(value) || typeof value['name'] !== 'string') return false;
  const name = value['name'];
  if (
    name.length === 0 ||
    name.length > 128 ||
    encoder.encode(name).length > 128 ||
    CONTROL_OR_BIDI.test(name)
  )
    return false;
  const strokes = value['strokes'];
  if (strokes === null) return true;
  if (!Array.isArray(strokes) || strokes.length > MAX_STROKES) return false;
  let points = 0;
  for (const stroke of strokes) {
    if (!Array.isArray(stroke) || stroke.length < 2 || stroke.length % 2 !== 0)
      return false;
    points += stroke.length / 2;
    if (points > MAX_POINTS) return false;
    for (const coordinate of stroke) {
      if (
        typeof coordinate !== 'number' ||
        !Number.isFinite(coordinate) ||
        coordinate < 0 ||
        coordinate > 1 ||
        Number(coordinate.toFixed(3)) !== coordinate
      )
        return false;
    }
  }
  return true;
}

function isBox(value: unknown, boxCount: number): value is SigningFrameBox {
  if (
    !record(value) ||
    !integer(value['index'], 0, boxCount - 1) ||
    !signer(value['signer']) ||
    !page(value['page']) ||
    !isSigningFrameRect(value['rect']) ||
    (value['anchor'] !== undefined && !isSigningFrameAnchor(value['anchor']))
  )
    return false;
  const state = value['state'];
  if (
    state !== 'mine' &&
    state !== 'other' &&
    state !== 'signed' &&
    state !== 'unverified' &&
    state !== 'withheld'
  )
    return false;
  if (
    value['mark'] !== undefined &&
    (state !== 'signed' || !isMark(value['mark']))
  )
    return false;
  const caption = value['caption'];
  return (
    caption === undefined ||
    (typeof caption === 'string' &&
      caption.length <= 512 &&
      !CONTROL_OR_BIDI.test(caption))
  );
}

export function isSigningParentMessage(
  value: unknown
): value is SigningParentMessage {
  if (!record(value)) return false;
  switch (value['type']) {
    case 'relic:signing-layer': {
      const boxes = value['boxes'];
      if (
        typeof value['editable'] !== 'boolean' ||
        !generation(value['generation']) ||
        (value['placementEpoch'] !== undefined &&
          !generation(value['placementEpoch'])) ||
        !signer(value['signer']) ||
        !Array.isArray(boxes) ||
        boxes.length > MAX_BOXES
      )
        return false;
      const indices = new Set<number>();
      const counts = new Map<number, number>();
      for (const box of boxes) {
        if (!isBox(box, boxes.length) || indices.has(box.index)) return false;
        indices.add(box.index);
        const count = (counts.get(box.signer) ?? 0) + 1;
        if (count > MAX_BOXES_PER_SIGNER) return false;
        counts.set(box.signer, count);
      }
      return true;
    }
    case 'relic:signing-arm':
      return typeof value['armed'] === 'boolean';
    case 'relic:signing-add':
      return signer(value['signer']) && page(value['page']);
    case 'relic:reveal-page':
      return page(value['page']);
    default:
      return false;
  }
}

/** Check readiness and data from the authenticated parent channel. */
export function isSigningParentEvent(
  event: MessageEvent<unknown>,
  ready: boolean
): event is MessageEvent<SigningParentMessage> {
  return ready && isSigningParentMessage(event.data);
}

/** The current page count and box count are supplied by the shell, never by the sender. */
export function isSigningFrameMessage(
  value: unknown,
  pageCount: number,
  boxCount: number
): value is SigningFrameMessage {
  if (
    !record(value) ||
    !integer(pageCount, 0, MAX_PAGE) ||
    !integer(boxCount, 0, MAX_BOXES)
  )
    return false;
  const validPage = (n: unknown): n is number => integer(n, 1, pageCount);
  const validIndex = (n: unknown): n is number => integer(n, 0, boxCount - 1);
  switch (value['type']) {
    case 'relic:document-pages':
      return (
        page(value['count']) && integer(value['current'], 1, value['count'])
      );
    case 'relic:signing-placed': {
      const results = value['results'];
      if (
        value['placementEpoch'] !== undefined &&
        !generation(value['placementEpoch'])
      )
        return false;
      if (!Array.isArray(results) || results.length !== boxCount) return false;
      const seen = new Set<number>();
      for (const result of results) {
        if (
          !record(result) ||
          !validIndex(result['index']) ||
          seen.has(result['index']) ||
          typeof result['anchored'] !== 'boolean' ||
          !(
            validPage(result['page']) ||
            (result['page'] === null && result['anchored'] === false)
          )
        )
          return false;
        seen.add(result['index']);
      }
      return true;
    }
    case 'relic:signing-box-drawn':
      return (
        generation(value['generation']) &&
        signer(value['signer']) &&
        validPage(value['page']) &&
        isSigningFrameRect(value['rect']) &&
        isSigningFrameAnchor(value['anchor'])
      );
    case 'relic:signing-box-changed':
      if (!generation(value['generation']) || !validIndex(value['index']))
        return false;
      if (value['removed'] === true)
        return (
          value['page'] === undefined &&
          value['rect'] === undefined &&
          value['anchor'] === undefined
        );
      return (
        value['removed'] === undefined &&
        validPage(value['page']) &&
        isSigningFrameRect(value['rect']) &&
        isSigningFrameAnchor(value['anchor'])
      );
    case 'relic:signing-box-activate':
      return validIndex(value['index']);
    case 'relic:print-done':
      return true;
    default:
      return false;
  }
}

/** Check readiness and data from the authenticated frame channel. */
export function isSigningFrameEvent(
  event: MessageEvent<unknown>,
  ready: boolean,
  pageCount: number,
  boxCount: number
): event is MessageEvent<SigningFrameMessage> {
  return ready && isSigningFrameMessage(event.data, pageCount, boxCount);
}
