import {
  isSigningFrameMessage,
  isSigningParentMessage,
  type SigningFrameBox,
  type SigningLayerMessage,
  type SigningPlacementResult,
} from './frame-protocol.ts';
import {
  isSigningPrintSummary,
  type SigningPrintSummary,
} from './print-summary.ts';

const MAX_ENTRIES = 10_000;
const MAX_ENTRY_BYTES = 100 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;

export interface DocxPrintRenderMessage {
  readonly type: 'relic:docx-print-render';
  readonly entries: readonly (readonly [string, Uint8Array])[];
  readonly layer: SigningLayerMessage;
  readonly summary: SigningPrintSummary;
}

/** The print frame accepts document bytes and validated summary data, never code. */
export function isDocxPrintRenderMessage(
  value: unknown
): value is DocxPrintRenderMessage {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  const data = value as Record<string, unknown>;
  if (
    Object.keys(data).length !== 4 ||
    data['type'] !== 'relic:docx-print-render' ||
    !Array.isArray(data['entries']) ||
    data['entries'].length > MAX_ENTRIES ||
    !isSigningParentMessage(data['layer']) ||
    data['layer'].type !== 'relic:signing-layer' ||
    data['layer'].editable ||
    data['layer'].generation !== 0 ||
    !isSigningPrintSummary(data['summary'])
  )
    return false;
  const names = new Set<string>();
  let total = 0;
  for (const entry of data['entries']) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== 'string' ||
      names.has(entry[0]) ||
      !(entry[1] instanceof Uint8Array) ||
      entry[1].byteLength > MAX_ENTRY_BYTES
    )
      return false;
    names.add(entry[0]);
    total += entry[1].byteLength;
    if (total > MAX_TOTAL_BYTES) return false;
  }
  return true;
}

/** Every requested box must have its own confirmed content anchor. */
export function confirmedDocxPrintPlacements(
  results: unknown,
  pageCount: number,
  boxes: readonly SigningFrameBox[]
): results is readonly SigningPlacementResult[] {
  const message = { type: 'relic:signing-placed', results };
  if (!isSigningFrameMessage(message, pageCount, boxes.length)) return false;
  if (message.type !== 'relic:signing-placed') return false;
  const expected = new Map(boxes.map((box) => [box.index, box]));
  return message.results.every((result) => {
    const box = expected.get(result.index);
    return box?.anchor !== undefined && result.anchored && result.page !== null;
  });
}
