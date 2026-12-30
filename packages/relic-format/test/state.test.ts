import { describe, expect, test } from 'bun:test';
import {
  canonicalStateKey,
  deriveStateKeys,
  MalformedStateError,
  openState,
  parseStateRecord,
  resealState,
  STATE_CIPHERTEXT_LIMIT_CHARS,
  STATE_RECORD_LIMIT_BYTES,
  STATE_SLOT_PATTERN,
  StateDecryptFailedError,
  type StateRecord,
  sealState,
  STATE_ENTRIES_PER_EPOCH,
  stateCarryEntries,
  stateSlot,
} from '../src/state.ts';

const contentKey = Uint8Array.from({ length: 16 }, (_, i) => i);
const relicId = '0123456789abcdefghjkmnpqrs';

/** Computed with node:crypto from section 3.2, with a nonce of twelve 7s. */
const VECTORS: {
  record: StateRecord;
  canonical: string;
  slot: string;
  ciphertext: string;
}[] = [
  {
    record: {
      v: 1,
      kind: 'task',
      path: '',
      section: 'Launch',
      text: 'Do X',
      nth: 0,
      value: true,
      base: false,
    },
    canonical: '["task","","Launch","Do X",0]',
    slot: 'LpTOK-uTykIUl8r0V0qqcw',
    ciphertext:
      'BwcHBwcHBwcHBwcHCF2m5_LlwGJV-uZuOU_bpeCOj8wDbNF6x6rYApgVBarjP7-uvoh4Wt17IvF1zdNVBegnKVbTa_GqRCLGlsrWXfFRypqmIPkD1fDXaORbzVCJ_STlmkePu9LRKVhatbi0K2EqmxoDJe9yCBLkFb-YpUfw',
  },
  {
    record: {
      v: 1,
      kind: 'field',
      path: 'a/b.html',
      form: 'signup',
      name: 'size',
      option: null,
      nth: 0,
      value: 'large',
    },
    canonical: '["field","a/b.html","signup","size",null,0]',
    slot: 'eNe4Tuqo0UHozBfqJ1WETA',
    ciphertext:
      'BwcHBwcHBwcHBwcHCF2m5_LlwGJV-uZuOU_bt-iYiIoNYoNr0raSGoAVSKfydLSuuos0VMU_AeJtgYofVK1iM0bbPf-yCAfE07DOU6BWxJemNutAh_Lfa_8c1QSI4z2slAuZsoOOO04eorWrO3lafG7NG4Y0Ra-WhLYF6R-PW2NhWp-95ri10w',
  },
  {
    record: { v: 1, kind: 'state', key: 'votes', value: { yes: 2 } },
    canonical: '["state","votes"]',
    slot: 'JgjOy5zjhH8VHuMR-pS2Tw',
    ciphertext:
      'BwcHBwcHBwcHBwcHCF2m5_LlwGJV-uZuOU_bovWckIsNYoNw1rvYAphBRvz1Kf729ZF3FJI8TKp7gclYVOY_b07W3LnuqDQ5-GSQLE-NkJ-XxQ',
  },
];

const context = { relicId, epoch: 0 };

describe('shared state sealing', () => {
  test('fixed vectors derive the same slot and open to the same record', async () => {
    const keys = await deriveStateKeys(contentKey);
    for (const vector of VECTORS) {
      expect(canonicalStateKey(vector.record)).toBe(vector.canonical);
      expect(await stateSlot(keys, vector.record)).toBe(vector.slot);
      expect(vector.slot).toMatch(STATE_SLOT_PATTERN);
      expect(
        await openState(
          keys,
          { ...context, slot: vector.slot },
          vector.ciphertext
        )
      ).toEqual(vector.record);
    }
  });

  test('a sealed value round trips under a fresh nonce', async () => {
    const keys = await deriveStateKeys(contentKey);
    const { record, slot, ciphertext } = VECTORS[0]!;
    const sealed = await sealState(keys, context, record);
    expect(sealed.slot).toBe(slot);
    expect(sealed.ciphertext).not.toBe(ciphertext);
    expect(
      await openState(keys, { ...context, slot }, sealed.ciphertext)
    ).toEqual(record);
  });

  test('a ciphertext moved to another slot, epoch, relik or key fails to open', async () => {
    const keys = await deriveStateKeys(contentKey);
    const other = await deriveStateKeys(new Uint8Array(16).fill(9));
    const { slot, ciphertext } = VECTORS[0]!;
    const moved = [
      () => openState(keys, { ...context, slot: VECTORS[1]!.slot }, ciphertext),
      () => openState(keys, { relicId, epoch: 1, slot }, ciphertext),
      () =>
        openState(
          keys,
          { relicId: `${relicId.slice(1)}a`, epoch: 0, slot },
          ciphertext
        ),
      () => openState(other, { ...context, slot }, ciphertext),
      () =>
        openState(keys, { ...context, slot }, `${ciphertext.slice(0, -4)}AAAA`),
    ];
    for (const attempt of moved) {
      await expect(attempt()).rejects.toBeInstanceOf(StateDecryptFailedError);
    }
  });

  test('a record sealed under another record\u2019s slot is refused', async () => {
    const keys = await deriveStateKeys(contentKey);
    const [task, field] = VECTORS;
    // A holder of the content key can forge the additional data.
    const nonce = new Uint8Array(12);
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: 'AES-GCM',
          iv: nonce,
          additionalData: new TextEncoder().encode(
            `relic/state/v1\n${relicId}\n0\n${field!.slot}`
          ),
        },
        keys.seal,
        new TextEncoder().encode(JSON.stringify(task!.record))
      )
    );
    const forged = Buffer.concat([nonce, sealed]).toString('base64url');
    await expect(
      openState(keys, { ...context, slot: field!.slot }, forged)
    ).rejects.toBeInstanceOf(MalformedStateError);
  });

  test('unknown, missing and mistyped fields are refused', async () => {
    const keys = await deriveStateKeys(contentKey);
    const [task, field, state] = VECTORS.map((v) => v.record);
    const { base: _base, ...noBase } = task as Extract<
      StateRecord,
      { kind: 'task' }
    >;
    const refused: unknown[] = [
      { ...task, extra: 1 },
      noBase,
      { ...task, v: 2 },
      { ...task, kind: 'note' },
      { ...task, value: 'yes' },
      { ...task, nth: -1 },
      { ...task, path: '../x' },
      { ...field, name: '' },
      { ...field, option: 3 },
      { ...field, value: 4 },
      { ...field, value: ['a', 1] },
      { ...state, value: undefined },
      { ...state, author: 'someone' },
    ];
    for (const record of refused) {
      await expect(
        sealState(keys, context, record as StateRecord)
      ).rejects.toBeInstanceOf(MalformedStateError);
    }
  });

  test('oversize records, keys and ciphertexts are refused', async () => {
    const keys = await deriveStateKeys(contentKey);
    const record = (length: number): StateRecord => ({
      v: 1,
      kind: 'state',
      key: 'k',
      value: 'x'.repeat(length),
    });
    const overhead = JSON.stringify(record(0)).length;
    const largest = record(STATE_RECORD_LIMIT_BYTES - overhead);
    const sealed = await sealState(keys, context, largest);
    expect(sealed.ciphertext.length).toBe(STATE_CIPHERTEXT_LIMIT_CHARS);

    const over = record(STATE_RECORD_LIMIT_BYTES - overhead + 1);
    expect(() => parseStateRecord(over)).toThrow(MalformedStateError);
    await expect(sealState(keys, context, over)).rejects.toBeInstanceOf(
      MalformedStateError
    );
    expect(() =>
      parseStateRecord({ v: 1, kind: 'state', key: 'k'.repeat(600), value: 1 })
    ).toThrow(MalformedStateError);
    await expect(
      openState(
        keys,
        { ...context, slot: sealed.slot },
        `${sealed.ciphertext}AAAA`
      )
    ).rejects.toBeInstanceOf(MalformedStateError);
  });

  test('a task key over the cap is hashed, and text is normalised for its slot', async () => {
    const keys = await deriveStateKeys(contentKey);
    const task = VECTORS[0]!.record as Extract<StateRecord, { kind: 'task' }>;
    const long = { ...task, text: 'word '.repeat(200) };
    expect(canonicalStateKey(long)).toMatch(
      /^\["task-sha256","[0-9a-f]{64}"]$/
    );
    const sealed = await sealState(keys, context, long);
    expect(
      await openState(
        keys,
        { ...context, slot: sealed.slot },
        sealed.ciphertext
      )
    ).toEqual(long);
    expect(await stateSlot(keys, { ...task, text: '  Do \n X ' })).toBe(
      VECTORS[0]!.slot
    );
  });

  test('reseal moves a value to another version key with a new slot', async () => {
    const from = await deriveStateKeys(contentKey);
    const to = await deriveStateKeys(new Uint8Array(16).fill(3));
    const { record, slot, ciphertext } = VECTORS[0]!;
    const moved = await resealState(
      { keys: from, relicId, epoch: 0, slot, ciphertext },
      { keys: to, epoch: 2 }
    );
    expect(moved.record).toEqual(record);
    expect(moved.slot).toBe(await stateSlot(to, record));
    expect(moved.slot).not.toBe(slot);
    expect(
      await openState(
        to,
        { relicId, epoch: 2, slot: moved.slot },
        moved.ciphertext
      )
    ).toEqual(record);
  });
});

describe('carrying to a new version', () => {
  test('takes the newest values that fit and leaves the rest', async () => {
    const keys = await deriveStateKeys(contentKey);
    const entries = Object.fromEntries(
      await Promise.all(
        Array.from({ length: STATE_ENTRIES_PER_EPOCH + 1 }, async (_, i) => {
          const { slot, ciphertext } = await sealState(
            keys,
            { relicId, epoch: 1 },
            { v: 1, kind: 'state', key: `k${i}`, value: i }
          );
          const row = {
            rev: i + 1,
            author: 'a@example.com',
            updatedAt: i,
            version: 1,
            ciphertext,
          };
          return [slot, row] as const;
        })
      )
    );
    const carried = await stateCarryEntries({
      relicId,
      version: 2,
      epochs: [{ epoch: 1, rev: 1, complete: true, entries }],
      keysFor: async () => keys,
    });
    expect(carried).toHaveLength(STATE_ENTRIES_PER_EPOCH);
    // The one saved first is the one that stays behind.
    expect(carried!.map((entry) => entry.from_rev)).not.toContain(1);
  });
});
