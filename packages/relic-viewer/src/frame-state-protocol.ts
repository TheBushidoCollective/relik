/**
 * Shared state across the frame boundary, on the port the frame's own document
 * transferred. See docs/plans/shared-state/plan.md, section 3.6.
 *
 * Frame to page: `relic:state-uses` once, then `relic:state-set` per change.
 * Page to frame: `relic:state-values` and `relic:state-result`.
 *
 * Author code shares the frame's realm and can forge anything the frame sends,
 * so the guards here only bound shape and size. Values cross as JSON strings
 * whose length is checked before anything parses them. No name, address or
 * time of another reader has a field to travel in.
 */

import {
  STATE_KEY_LIMIT_BYTES,
  STATE_RECORD_LIMIT_BYTES,
} from '@relic/format/state';

/** `field` is a named HTML control, `state` a `relik.state` key. */
export type FrameStateKind = 'field' | 'state';

export interface FrameStateUsesMessage {
  readonly type: 'relic:state-uses';
}

export interface FrameStateSetMessage {
  readonly type: 'relic:state-set';
  /** Numbers this change, so a late result for an older one is ignored. */
  readonly op: number;
  readonly kind: FrameStateKind;
  /** The `relik.state` key, or {@link frameFieldKey} for a field. */
  readonly key: string;
  readonly json: string;
  /** A typed field, whose conflict is never resolved without the reader. */
  readonly text?: true;
  /** JSON of the saved value that field showed before the reader typed. */
  readonly seen?: string;
}

export interface FrameStateEntry {
  readonly kind: FrameStateKind;
  readonly key: string;
  readonly json: string;
}

export interface FrameStateValuesMessage {
  readonly type: 'relic:state-values';
  /** True when a saved value missing from `entries` no longer exists. */
  readonly full: boolean;
  readonly writable: boolean;
  readonly entries: readonly FrameStateEntry[];
}

export interface FrameStateResultMessage {
  readonly type: 'relic:state-result';
  readonly op: number;
  /** `local`: the change stays in this page and was not saved. */
  readonly status: 'saved' | 'conflict' | 'local';
  /** The value now saved, when it is not the one sent. */
  readonly json?: string;
}

/** A field's identity inside one file, as the `key` of a field message. */
export interface FrameFieldKey {
  readonly form: string;
  readonly name: string;
  readonly option: string | null;
  readonly nth: number;
}

export function frameFieldKey({
  form,
  name,
  option,
  nth,
}: FrameFieldKey): string {
  return JSON.stringify([form, name, option, nth]);
}

export function parseFrameFieldKey(key: string): FrameFieldKey | undefined {
  let parts: unknown;
  try {
    parts = JSON.parse(key);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parts) || parts.length !== 4) return undefined;
  const [form, name, option, nth] = parts as unknown[];
  if (
    typeof form !== 'string' ||
    typeof name !== 'string' ||
    (option !== null && typeof option !== 'string') ||
    !isCount(nth)
  )
    return undefined;
  return { form, name, option, nth };
}

export function isFrameStateUsesMessage(
  data: unknown
): data is FrameStateUsesMessage {
  return typeOf(data) === 'relic:state-uses';
}

export function isFrameStateSetMessage(
  data: unknown
): data is FrameStateSetMessage {
  if (typeOf(data) !== 'relic:state-set') return false;
  const { op, kind, key, json, text, seen } = data as Record<string, unknown>;
  return (
    isCount(op) &&
    isKind(kind) &&
    // A string over either cap in characters is over it in bytes too.
    typeof key === 'string' &&
    key.length <= STATE_KEY_LIMIT_BYTES &&
    typeof json === 'string' &&
    json.length <= STATE_RECORD_LIMIT_BYTES &&
    (text === undefined || text === true) &&
    (seen === undefined ||
      (typeof seen === 'string' && seen.length <= STATE_RECORD_LIMIT_BYTES))
  );
}

export function isFrameStateValuesMessage(
  data: unknown
): data is FrameStateValuesMessage {
  if (typeOf(data) !== 'relic:state-values') return false;
  const { full, writable, entries } = data as Record<string, unknown>;
  return (
    typeof full === 'boolean' &&
    typeof writable === 'boolean' &&
    Array.isArray(entries) &&
    entries.every(
      (entry: Partial<FrameStateEntry> | null) =>
        entry !== null &&
        typeof entry === 'object' &&
        isKind(entry.kind) &&
        typeof entry.key === 'string' &&
        typeof entry.json === 'string'
    )
  );
}

export function isFrameStateResultMessage(
  data: unknown
): data is FrameStateResultMessage {
  if (typeOf(data) !== 'relic:state-result') return false;
  const { op, status, json } = data as Record<string, unknown>;
  return (
    isCount(op) &&
    (status === 'saved' || status === 'conflict' || status === 'local') &&
    (json === undefined || typeof json === 'string')
  );
}

function typeOf(data: unknown): unknown {
  return typeof data === 'object' && data !== null && 'type' in data
    ? data.type
    : undefined;
}

function isKind(kind: unknown): kind is FrameStateKind {
  return kind === 'field' || kind === 'state';
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}
