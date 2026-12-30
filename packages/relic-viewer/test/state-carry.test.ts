/**
 * The owner's carry: a private relik's new version starts empty, and the
 * owner's visit moves the earlier values to it.
 */

import { describe, expect, test } from 'bun:test';
import {
  canonicalStateKey,
  deriveStateKeys,
  type StateEpochView,
  openState,
  sealState,
  type StateRecord,
} from '@relic/format/state';
import { createApp } from '../../relic-server/src/app.ts';
import { DEFAULT_CONFIG } from '../../relic-server/src/config.ts';
import { sha256Hex } from '../../relic-server/src/gcs.ts';
import { MemoryStorage } from '../../relic-server/src/storage.ts';
import { MemoryStore } from '../../relic-server/src/store.ts';
import {
  grant,
  GRANTEE_ID,
  identity,
  NOW,
  OWNER_EMAIL,
  privateRelic,
  RECIPIENT_A,
  RECIPIENT_B,
  RELIC_ID,
  seal,
  wrap,
} from '../../relic-server/test/private-fixtures.ts';
import { carryState } from '../src/state/carry.ts';
import { createStateClient, type StateClient } from '../src/state/client.ts';

const ORIGIN = new URL(DEFAULT_CONFIG.serviceOrigin).origin;
const READER = 'reader@example.com';
const AUTHOR = 'first@example.com';
const keyOf = (version: number) => new Uint8Array(16).fill(version);

const RECORD: StateRecord = { v: 1, kind: 'state', key: 'vote', value: 'yes' };

/** A private relik on version 2, its reader granted that version only, with one value saved on version 1. */
async function service() {
  const store = new MemoryStore();
  const storage = new MemoryStorage();
  storage.put(RELIC_ID, new Uint8Array([1]));
  const app = createApp({ store, storage, now: () => NOW });
  await store.createIdentity(identity());
  await store.createIdentity(
    identity({
      identityId: GRANTEE_ID,
      email: READER,
      address: READER,
      kemPublicKey: 'reader-kem',
      kemKeyId: RECIPIENT_B,
    })
  );
  await store.putRelic(privateRelic({ version: 2, sealedVersion: 2 }));
  for (const version of [1, 2]) {
    await store.putSeal(seal(version));
    await store.putWrap(wrap(RECIPIENT_A, version));
  }
  await store.putWrap(wrap(RECIPIENT_B, 2));
  await store.putGrant({ ...grant(), versions: [2] });

  const sealed = await sealState(
    await deriveStateKeys(keyOf(1)),
    { relicId: RELIC_ID, epoch: 1 },
    RECORD
  );
  await store.mergeState(RELIC_ID, 1, () => ({
    relicId: RELIC_ID,
    epoch: 1,
    rev: 5,
    complete: true,
    entries: {
      [sealed.slot]: {
        rev: 5,
        author: AUTHOR,
        updatedAt: NOW - 1000,
        version: 1,
        ciphertext: sealed.ciphertext,
      },
    },
  }));

  const open = async (
    email: string,
    options: { owner?: boolean; keys?: readonly number[] } = {}
  ): Promise<StateClient> => {
    const token = `session-${email}`;
    await store.putSession({
      tokenHash: await sha256Hex(token),
      email,
      createdAt: NOW,
      expiresAt: NOW + 3_600_000,
    });
    const fetch = (async (url: string, init?: RequestInit) =>
      app.fetch(
        new Request(url, {
          ...init,
          headers: {
            ...(init?.headers as object),
            origin: ORIGIN,
            cookie: `relic_session=${token}`,
          },
        })
      )) as typeof globalThis.fetch;
    const client = createStateClient({
      relicId: RELIC_ID,
      deps: { fetch, serviceOrigin: ORIGIN },
      private: true,
      owner: options.owner ?? false,
      version: 2,
      keyFor: async (version) => {
        if (options.keys?.includes(version) === false) {
          throw new Error('no wrap for this version');
        }
        return keyOf(version);
      },
    });
    await client.load();
    return client;
  };
  return { open, store };
}

describe('the owner carries saved values to the current version', () => {
  test('a reader of the new version only then sees it, with its author', async () => {
    const app = await service();
    const owner = await app.open(OWNER_EMAIL, { owner: true });
    const key = canonicalStateKey(RECORD);
    // The carry runs behind the first load, then the client reads again.
    const { promise, resolve } = Promise.withResolvers<void>();
    const check = () => {
      if (owner.snapshot().values.get(key)?.epoch === 2) resolve();
    };
    owner.subscribe(check);
    check();
    await promise;
    // The same save in a new epoch is not somebody changing it.
    expect([...owner.snapshot().changed]).toEqual([]);

    const reader = await app.open(READER, { keys: [2] });
    const seen = reader.snapshot().values.get(key);
    expect(seen?.record).toEqual(RECORD);
    expect(seen?.author).toBe(AUTHOR);
    expect(seen?.updatedAt).toBe(NOW - 1000);
    expect(reader.snapshot().olderHidden).toBe(false);

    const doc = await app.store.readState(RELIC_ID, 2);
    const [slot, row] = Object.entries(doc!.entries)[0]!;
    const opened = await openState(
      await deriveStateKeys(keyOf(2)),
      { relicId: RELIC_ID, epoch: 2, slot },
      row.ciphertext
    );
    expect(opened).toEqual(RECORD);
    owner.dispose();
    reader.dispose();
  });

  test('a key that cannot be had sends nothing, so the version stays incomplete', async () => {
    const earlier: StateEpochView = {
      epoch: 1,
      rev: 5,
      complete: true,
      entries: {
        AAAAAAAAAAAAAAAAAAAAAA: {
          rev: 5,
          author: AUTHOR,
          updatedAt: NOW,
          version: 1,
          ciphertext: 'A'.repeat(60),
        },
      },
    };
    let sent = 0;
    const done = await carryState({
      relicId: RELIC_ID,
      version: 2,
      reset: 0,
      epochs: [earlier],
      keysFor: async (version) => {
        if (version === 1) throw new Error('no wrap for this version');
        return deriveStateKeys(keyOf(version));
      },
      send: async () => {
        sent += 1;
        return new Response();
      },
    });

    expect(done).toBe(false);
    expect(sent).toBe(0);
  });
});
