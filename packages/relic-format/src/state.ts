/**
 * Shared state: the values readers save against a relik (a ticked task, a
 * filled field, a `relik.state` key), sealed so the service only ever holds
 * ciphertext under an opaque slot.
 *
 * Two keys come from the relik's content key with HKDF-SHA256 and an empty
 * salt. One seals records with AES-128-GCM, the other turns a canonical key
 * into its slot with HMAC-SHA256, so field names and task text never reach the
 * service. The additional data binds a ciphertext to its relik, epoch and slot,
 * so the service cannot move a value. It can still serve an older value for the
 * same slot, which is an accepted limit.
 */

import { RelicFormatError } from './errors.ts';
import { isRecord } from './guards.ts';
import { entryPathRule } from './multi.ts';
import { decodeBase64url, encodeBase64url } from './private.ts';
import { sha256Hex } from './sha256.ts';

export const STATE_NONCE_BYTES = 12;
/** Cap on a record's UTF-8 JSON before sealing. */
export const STATE_RECORD_LIMIT_BYTES = 8192;
/** Base64url length of a nonce, a record at the cap and the GCM tag. */
export const STATE_CIPHERTEXT_LIMIT_CHARS = 10_960;
/** Cap on a canonical key. Longer task keys are hashed, others are refused. */
export const STATE_KEY_LIMIT_BYTES = 512;
export const STATE_ENTRIES_PER_EPOCH = 500;
export const STATE_EPOCH_CIPHERTEXT_LIMIT_CHARS = 512 * 1024;
export const STATE_WRITES_PER_REQUEST = 25;
export const STATE_REQUEST_LIMIT_BYTES = 300 * 1024;
/** One change's own id, the same however often it is sent. */
export const STATE_OP_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
/** How many ids a value remembers, to recognise a save whose reply was lost. */
export const STATE_OPS_KEPT = 8;
/** 16 bytes as unpadded base64url, in canonical form. */
export const STATE_SLOT_PATTERN = /^[A-Za-z0-9_-]{21}[AQgw]$/;

const SLOT_BYTES = 16;
const TAG_BYTES = 16;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** A sealed record that is not shaped like a record, or is over a cap. */
export class MalformedStateError extends RelicFormatError {
  override readonly name = 'MalformedStateError';
}

/** A wrong key, another relik, epoch or slot, or a tampered value. */
export class StateDecryptFailedError extends RelicFormatError {
  override readonly name = 'StateDecryptFailedError';
  constructor() {
    super('saved value could not be opened');
  }
}

export type StateJson =
  | null
  | boolean
  | number
  | string
  | readonly StateJson[]
  | { readonly [key: string]: StateJson };

/** A markdown task list item. `path` is `''` for a single file. */
export interface TaskStateIdentity {
  readonly kind: 'task';
  readonly path: string;
  readonly section: string;
  readonly text: string;
  readonly nth: number;
}

/** A named HTML form control, or one radio group. */
export interface FieldStateIdentity {
  readonly kind: 'field';
  readonly path: string;
  readonly form: string;
  readonly name: string;
  /** A checkbox's explicit `value`; null for every other control. */
  readonly option: string | null;
  readonly nth: number;
}

/** A `relik.state` key. Keys span the whole relik. */
export interface ValueStateIdentity {
  readonly kind: 'state';
  readonly key: string;
}

export type StateIdentity =
  | TaskStateIdentity
  | FieldStateIdentity
  | ValueStateIdentity;

export type TaskStateRecord = TaskStateIdentity & {
  readonly v: 1;
  readonly value: boolean;
  /** The source marker when saved. A changed source marker wins. */
  readonly base: boolean;
};

export type FieldStateRecord = FieldStateIdentity & {
  readonly v: 1;
  readonly value: string | boolean | readonly string[];
};

export type ValueStateRecord = ValueStateIdentity & {
  readonly v: 1;
  readonly value: StateJson;
};

export type StateRecord = TaskStateRecord | FieldStateRecord | ValueStateRecord;

/** One saved value as the service stores and lists it. */
export interface StateRow {
  readonly rev: number;
  readonly author: string;
  /** The app server's clock, epoch milliseconds. */
  readonly updatedAt: number;
  /** The relik version it was saved on. */
  readonly version: number;
  readonly ciphertext: string;
  /** The ids of the latest changes to this value, its own last. */
  readonly ops?: readonly string[];
}

/** One epoch of the list response. Epoch 0 is a link relik. */
export interface StateEpochView {
  readonly epoch: number;
  readonly rev: number;
  readonly complete: boolean;
  readonly entries: Readonly<Record<string, StateRow>>;
}

export type StateListResponse =
  | { readonly unchanged: true; readonly cursor: string }
  | {
      readonly relic_id: string;
      readonly current_version: number;
      /** Rises each time the values are cleared. Saves and carries name it. */
      readonly reset: number;
      readonly cursor: string;
      readonly older_hidden: boolean;
      readonly can_write: boolean;
      readonly epochs: readonly StateEpochView[];
    };

export interface StateWrite {
  readonly slot: string;
  /** The `rev` this change was made against; 0 for a new slot. */
  readonly base_rev: number;
  readonly ciphertext: string;
  readonly op: string;
  /**
   * Ids of this writer's earlier changes that may or may not have arrived. If
   * one of them is what the slot holds, this replaces it without a conflict.
   */
  readonly replaces?: readonly string[];
}

export interface StateWriteResult {
  readonly slot: string;
  readonly status: 'saved' | 'conflict';
  /** The row now stored; null when the slot holds nothing. */
  readonly entry: StateRow | null;
}

export interface StateWriteResponse {
  readonly cursor: string;
  readonly results: readonly StateWriteResult[];
}

export interface StateCarryEntry {
  readonly slot: string;
  readonly ciphertext: string;
  readonly from_epoch: number;
  readonly from_slot: string;
  readonly from_rev: number;
}

export interface StateCarryResponse {
  readonly cursor: string;
  readonly carried: number;
}

export interface StateClearResponse {
  readonly cleared: number;
  readonly reset: number;
}

export interface StateKeys {
  readonly seal: CryptoKey;
  readonly slot: CryptoKey;
}

/** Where a sealed value lives. */
export interface StateContext {
  readonly relicId: string;
  /** 0 for a link relik, the version number for a private one. */
  readonly epoch: number;
}

/** Task and section text as compared: NFC with whitespace collapsed. */
export function normalizeStateText(text: string): string {
  return text.normalize('NFC').replace(/\s+/g, ' ').trim();
}

/**
 * The string a slot is derived from. A task key over the cap is replaced by
 * its hash, so it still has a slot but cannot be matched after a move. A field
 * or state key over the cap is refused.
 */
export function canonicalStateKey(identity: StateIdentity): string {
  const key = JSON.stringify(
    identity.kind === 'task'
      ? [
          'task',
          identity.path,
          normalizeStateText(identity.section),
          normalizeStateText(identity.text),
          identity.nth,
        ]
      : identity.kind === 'field'
        ? [
            'field',
            identity.path,
            identity.form,
            identity.name,
            identity.option,
            identity.nth,
          ]
        : ['state', identity.key]
  );
  const bytes = encoder.encode(key);
  if (bytes.length <= STATE_KEY_LIMIT_BYTES) return key;
  if (identity.kind === 'task') {
    return JSON.stringify(['task-sha256', sha256Hex(bytes)]);
  }
  throw new MalformedStateError(
    `saved ${identity.kind} key is ${bytes.length} bytes, over the ` +
      `${STATE_KEY_LIMIT_BYTES} byte cap`
  );
}

/** Derive the sealing and slot keys from a relik's (or version's) content key. */
export async function deriveStateKeys(
  contentKey: Uint8Array
): Promise<StateKeys> {
  const material = await crypto.subtle.importKey(
    'raw',
    buffer(contentKey),
    'HKDF',
    false,
    ['deriveBits']
  );
  const derive = (info: string, bits: number) =>
    crypto.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array(0),
        info: encoder.encode(info),
      },
      material,
      bits
    );
  const [sealBits, slotBits] = await Promise.all([
    derive('relic/state/v1', 128),
    derive('relic/state-slot/v1', 256),
  ]);
  const [seal, slot] = await Promise.all([
    crypto.subtle.importKey('raw', sealBits, 'AES-GCM', false, [
      'encrypt',
      'decrypt',
    ]),
    crypto.subtle.importKey(
      'raw',
      slotBits,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    ),
  ]);
  return { seal, slot };
}

export async function stateSlot(
  keys: StateKeys,
  identity: StateIdentity
): Promise<string> {
  const mac = await crypto.subtle.sign(
    'HMAC',
    keys.slot,
    encoder.encode(canonicalStateKey(identity))
  );
  return encodeBase64url(new Uint8Array(mac, 0, SLOT_BYTES));
}

/** Validate and seal one record, returning the slot it belongs in. */
export async function sealState(
  keys: StateKeys,
  context: StateContext,
  record: StateRecord
): Promise<{ readonly slot: string; readonly ciphertext: string }> {
  // Parse what will actually be written, so a value JSON drops is refused.
  const json = JSON.stringify(record);
  const encoded = encoder.encode(json);
  if (encoded.length > STATE_RECORD_LIMIT_BYTES) {
    throw new MalformedStateError(
      `saved value is ${encoded.length} bytes, over the ` +
        `${STATE_RECORD_LIMIT_BYTES} byte cap`
    );
  }
  const validated = parseStateRecord(JSON.parse(json) as unknown);
  const slot = await stateSlot(keys, validated);
  const nonce = crypto.getRandomValues(new Uint8Array(STATE_NONCE_BYTES));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: nonce,
        additionalData: additionalData(context, slot),
      },
      keys.seal,
      encoded
    )
  );
  const framed = new Uint8Array(nonce.length + sealed.length);
  framed.set(nonce);
  framed.set(sealed, nonce.length);
  return { slot, ciphertext: encodeBase64url(framed) };
}

/**
 * Open one value. It must authenticate for exactly this relik, epoch and slot,
 * and the record inside must be the one that slot names.
 */
export async function openState(
  keys: StateKeys,
  context: StateContext & { readonly slot: string },
  ciphertext: string
): Promise<StateRecord> {
  if (ciphertext.length > STATE_CIPHERTEXT_LIMIT_CHARS) {
    throw new MalformedStateError('saved value is over the ciphertext cap');
  }
  let opened: Uint8Array;
  try {
    const framed = decodeBase64url(ciphertext);
    if (framed.length < STATE_NONCE_BYTES + TAG_BYTES) {
      throw new StateDecryptFailedError();
    }
    opened = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: buffer(framed.subarray(0, STATE_NONCE_BYTES)),
          additionalData: additionalData(context, context.slot),
        },
        keys.seal,
        buffer(framed.subarray(STATE_NONCE_BYTES))
      )
    );
  } catch {
    throw new StateDecryptFailedError();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(opened));
  } catch {
    throw new MalformedStateError('saved value is not valid JSON');
  }
  const record = parseStateRecord(parsed);
  if ((await stateSlot(keys, record)) !== context.slot) {
    throw new MalformedStateError('saved value does not belong to its slot');
  }
  return record;
}

/**
 * Move one value from one version's key to another's. A private relik has a
 * key per version, so both the ciphertext and the slot change.
 */
export async function resealState(
  from: StateContext & {
    readonly keys: StateKeys;
    readonly slot: string;
    readonly ciphertext: string;
  },
  to: { readonly keys: StateKeys; readonly epoch: number }
): Promise<{
  readonly slot: string;
  readonly ciphertext: string;
  readonly record: StateRecord;
}> {
  const record = await openState(from.keys, from, from.ciphertext);
  const sealed = await sealState(
    to.keys,
    { relicId: from.relicId, epoch: to.epoch },
    record
  );
  return { ...sealed, record };
}

/**
 * What `version` of a private relik is missing: every value held only by an
 * earlier epoch, sealed again for it. `epochs` is the list response, newest
 * value winning. `undefined` when there is nothing to carry. A value that does
 * not open with its epoch's key opens for nobody, so it is left behind. A key
 * that cannot be had rejects, because a carry marks the version complete.
 *
 * No more than the version has room for: the most recently saved go first, and
 * the rest stay with their own version.
 */
export async function stateCarryEntries(input: {
  readonly relicId: string;
  readonly version: number;
  readonly epochs: readonly StateEpochView[];
  readonly keysFor: (epoch: number) => Promise<StateKeys>;
}): Promise<StateCarryEntry[] | undefined> {
  const { relicId, version } = input;
  const current = input.epochs.find((doc) => doc.epoch === version);
  const earlier = input.epochs
    .filter((doc) => doc.epoch < version)
    .sort((a, b) => b.epoch - a.epoch);
  if (current?.complete === true || earlier.length === 0) return undefined;

  const to = { keys: await input.keysFor(version), epoch: version };
  // A slot is its key's, so a slot already taken holds a newer value.
  const taken = new Set(Object.keys(current?.entries ?? {}));
  const found: { entry: StateCarryEntry; savedAt: number }[] = [];
  for (const { epoch, entries } of earlier) {
    const rows = Object.entries(entries);
    if (rows.length === 0) continue;
    const keys = await input.keysFor(epoch);
    const sealed = await Promise.all(
      rows.map(async ([slot, row]) => {
        const from = { relicId, epoch, slot, keys };
        try {
          const moved = await resealState(
            { ...from, ciphertext: row.ciphertext },
            to
          );
          return {
            entry: {
              slot: moved.slot,
              ciphertext: moved.ciphertext,
              from_epoch: epoch,
              from_slot: slot,
              from_rev: row.rev,
            },
            savedAt: row.updatedAt,
          };
        } catch {
          return undefined;
        }
      })
    );
    for (const value of sealed) {
      if (value === undefined || taken.has(value.entry.slot)) continue;
      taken.add(value.entry.slot);
      found.push(value);
    }
  }
  const held = Object.values(current?.entries ?? {});
  let count = held.length;
  let chars = held.reduce((total, row) => total + row.ciphertext.length, 0);
  const carried: StateCarryEntry[] = [];
  for (const { entry } of found.sort((a, b) => b.savedAt - a.savedAt)) {
    if (
      count + 1 > STATE_ENTRIES_PER_EPOCH ||
      chars + entry.ciphertext.length > STATE_EPOCH_CIPHERTEXT_LIMIT_CHARS
    ) {
      continue;
    }
    count += 1;
    chars += entry.ciphertext.length;
    carried.push(entry);
  }
  return carried;
}

/** Strictly validate a decoded record. Unknown fields are refused. */
export function parseStateRecord(value: unknown): StateRecord {
  if (!isRecord(value) || Array.isArray(value) || value['v'] !== 1) {
    throw new MalformedStateError('saved value is not a version 1 record');
  }
  switch (value['kind']) {
    case 'task':
      expectFields(value, [
        'v',
        'kind',
        'path',
        'section',
        'text',
        'nth',
        'value',
        'base',
      ]);
      expectPath(value['path']);
      expect(typeof value['section'] === 'string', 'section');
      expect(typeof value['text'] === 'string', 'text');
      expect(isCount(value['nth']), 'nth');
      expect(typeof value['value'] === 'boolean', 'value');
      expect(typeof value['base'] === 'boolean', 'base');
      break;
    case 'field': {
      expectFields(value, [
        'v',
        'kind',
        'path',
        'form',
        'name',
        'option',
        'nth',
        'value',
      ]);
      expectPath(value['path']);
      expect(typeof value['form'] === 'string', 'form');
      expect(typeof value['name'] === 'string' && value['name'] !== '', 'name');
      expect(
        value['option'] === null || typeof value['option'] === 'string',
        'option'
      );
      expect(isCount(value['nth']), 'nth');
      const saved = value['value'];
      expect(
        typeof saved === 'string' ||
          typeof saved === 'boolean' ||
          (Array.isArray(saved) && saved.every((v) => typeof v === 'string')),
        'value'
      );
      break;
    }
    case 'state':
      expectFields(value, ['v', 'kind', 'key', 'value']);
      expect(typeof value['key'] === 'string', 'key');
      break;
    default:
      throw new MalformedStateError('saved value has an unknown kind');
  }
  const record = value as unknown as StateRecord;
  // Refuses a field or state key over the cap.
  canonicalStateKey(record);
  if (
    encoder.encode(JSON.stringify(record)).length > STATE_RECORD_LIMIT_BYTES
  ) {
    throw new MalformedStateError('saved value is over the record cap');
  }
  return record;
}

/** Every listed field present and no other. */
function expectFields(
  value: Record<string, unknown>,
  fields: readonly string[]
): void {
  expect(
    Object.keys(value).length === fields.length &&
      fields.every((field) => Object.hasOwn(value, field)),
    'field set'
  );
}

function expect(condition: boolean, field: string): void {
  if (!condition) {
    throw new MalformedStateError(`saved value has an invalid ${field}`);
  }
}

function expectPath(path: unknown): void {
  expect(
    typeof path === 'string' &&
      (path === '' || entryPathRule(path) === undefined),
    'path'
  );
}

function isCount(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function additionalData(
  context: StateContext,
  slot: string
): Uint8Array<ArrayBuffer> {
  return encoder.encode(
    `relic/state/v1\n${context.relicId}\n${context.epoch}\n${slot}`
  );
}

function buffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes as Uint8Array<ArrayBuffer>;
}
