import { describe, expect, test } from 'bun:test';
import type { StateEpochView, StateWriteResult } from '@relic/format/state';
import { createApp, type RelicApp } from '../src/app.ts';
import { DEFAULT_CONFIG, type RelicConfig } from '../src/config.ts';
import { sha256Hex } from '../src/gcs.ts';
import { MemoryStorage } from '../src/storage.ts';
import {
  MemoryStore,
  type RelicRow,
  type RelicStore,
  type StateDoc,
} from '../src/store.ts';
import { type FakeGcs, fakeGcs, storeOn } from './fake-gcs.ts';
import {
  DAY,
  GRANTEE_ID,
  grant,
  identity,
  NOW,
  OWNER_EMAIL,
  privateRelic,
  RECIPIENT_A,
  RECIPIENT_B,
  RELIC_ID,
  relic,
  seal,
  wrap,
} from './private-fixtures.ts';

const ORIGIN = new URL(DEFAULT_CONFIG.serviceOrigin).origin;
const PUBLISH_TOKEN = 'publish-token';
const PROOF_BYTES = new Uint8Array(32).fill(7);
const PROOF = Buffer.from(PROOF_BYTES).toString('base64url');
const OPERATOR = new Map([['jason', 'operator-secret']]);
const READER = 'reader@example.com';
const STATE_OBJECTS = `m/state/${RELIC_ID}/`;

function slot(index: number): string {
  const bytes = new Uint8Array(16);
  new DataView(bytes.buffer).setUint32(0, index);
  return Buffer.from(bytes).toString('base64url');
}

/** The service cannot read a value, so any base64url of a sealed length will do. */
function sealed(label: string): string {
  return label.padEnd(60, 'A');
}

let ops = 0;
function change(index: number, label = `value-${index}`, base_rev = 0) {
  ops += 1;
  return {
    slot: slot(index),
    base_rev,
    ciphertext: sealed(label),
    op: `test-change-${String(ops).padStart(8, '0')}`,
  };
}

/**
 * Every member any state, takedown or problem response is asserted on. A test
 * reads only what the response it asked for carries.
 */
interface Body {
  readonly unchanged: boolean;
  readonly code: string;
  readonly cursor: string;
  readonly current_version: number;
  readonly older_hidden: boolean;
  readonly can_write: boolean;
  readonly epochs: readonly StateEpochView[];
  readonly results: readonly StateWriteResult[];
  readonly cleared: number;
  readonly carried: number;
  readonly state_deleted: number;
}

interface Reply {
  readonly status: number;
  readonly body: Body;
}

/**
 * One bucket behind several app instances. A memory store is one instance by
 * construction, so every "instance" shares it.
 */
const backends: readonly {
  readonly name: string;
  readonly make: () => { stores: RelicStore[]; fake?: FakeGcs };
}[] = [
  {
    name: 'MemoryStore',
    make: () => {
      const store = new MemoryStore();
      return { stores: [store, store, store, store] };
    },
  },
  {
    name: 'gcsStore over the fake bucket',
    make: () => {
      const fake = fakeGcs();
      return { stores: [0, 1, 2, 3].map(() => storeOn(fake)), fake };
    },
  },
];

function harness(
  make: (typeof backends)[number]['make'],
  config: Partial<RelicConfig> = {}
) {
  const { stores, fake } = make();
  const store = stores[0]!;
  // A takedown refuses a relik with no bytes to hash.
  const storage = new MemoryStorage();
  storage.put(RELIC_ID, new Uint8Array([1, 2, 3]));
  let clock = NOW;
  const apps: RelicApp[] = stores.map((each) =>
    createApp({
      store: each,
      storage,
      config,
      now: () => clock,
      operatorTokens: OPERATOR,
    })
  );

  async function call(
    path: string,
    body: unknown,
    options: {
      cookie?: string | undefined;
      origin?: string | null;
      app?: number;
      method?: string;
      headers?: Record<string, string>;
    } = {}
  ): Promise<Reply> {
    const headers = new Headers(options.headers);
    headers.set('content-type', 'application/json');
    if (options.origin !== null) {
      headers.set('origin', options.origin ?? ORIGIN);
    }
    if (options.cookie !== undefined) headers.set('cookie', options.cookie);
    const response = await apps[options.app ?? 0]!.fetch(
      new Request(`${ORIGIN}${path}`, {
        method: options.method ?? 'POST',
        headers,
        ...(options.method === 'DELETE' ? {} : { body: JSON.stringify(body) }),
      })
    );
    const text = await response.text();
    return {
      status: response.status,
      body: text.startsWith('{') ? (JSON.parse(text) as Body) : ({} as Body),
    };
  }

  async function signIn(email: string): Promise<string> {
    const token = `session-${email}`;
    await store.putSession({
      tokenHash: await sha256Hex(token),
      email,
      createdAt: NOW,
      expiresAt: NOW + DAY,
    });
    return `relic_session=${token}`;
  }

  const base = `/api/relics/${RELIC_ID}/state`;
  return {
    store,
    stores,
    fake,
    call,
    signIn,
    /** Lets time pass, which revisions rely on to stay unique. */
    tick: () => {
      clock += 1;
    },
    save: (
      cookie: string | undefined,
      writes: unknown[],
      extra: Record<string, unknown> = {},
      options: { app?: number; origin?: string | null } = {}
    ) =>
      call(
        base,
        {
          version: 1,
          reset: 0,
          account: cookie?.slice('relic_session=session-'.length) ?? READER,
          share_proof: PROOF,
          writes,
          ...extra,
        },
        { cookie, ...options }
      ),
    list: (body: unknown = { share_proof: PROOF }, cookie?: string) =>
      call(`${base}/list`, body, { cookie }),
    takedown: () =>
      call(`/api/relics/${RELIC_ID}`, undefined, {
        method: 'DELETE',
        headers: { authorization: 'Bearer operator-secret' },
      }),
    async linkRelik(overrides: Partial<RelicRow> = {}) {
      await store.putRelic(
        relic({
          publishTokenHash: await sha256Hex(PUBLISH_TOKEN),
          shareVerifier: await sha256Hex(PROOF_BYTES),
          ...overrides,
        })
      );
    },
    /** Sealed up to `version`, with the reader granted the listed versions. */
    async privateRelik(version: number, readerVersions: number[]) {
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
      await store.putRelic(
        privateRelic({
          version,
          sealedVersion: version,
          publishTokenHash: await sha256Hex(PUBLISH_TOKEN),
        })
      );
      for (let each = 1; each <= version; each++) {
        await store.putSeal(seal(each));
        await store.putWrap(wrap(RECIPIENT_A, each));
        if (readerVersions.includes(each)) {
          await store.putWrap(wrap(RECIPIENT_B, each));
        }
      }
      await store.putGrant({ ...grant(), versions: readerVersions });
    },
  };
}

function doc(epoch: number, entries: StateDoc['entries'] = {}): StateDoc {
  return { relicId: RELIC_ID, epoch, rev: 5, complete: true, entries };
}

function row(label: string, author: string, updatedAt: number) {
  return {
    rev: 5,
    author,
    updatedAt,
    version: 1,
    ciphertext: sealed(label),
  };
}

for (const backend of backends) {
  describe(`shared state on ${backend.name}`, () => {
    test('twenty simultaneous writers to different slots all persist', async () => {
      const app = harness(backend.make);
      await app.linkRelik();
      const writers = await Promise.all(
        Array.from({ length: 20 }, (_, i) => app.signIn(`r${i}@example.com`))
      );
      const replies = await Promise.all(
        writers.map((cookie, i) =>
          app.save(cookie, [change(i)], {}, { app: i % 4 })
        )
      );
      for (const reply of replies) {
        expect(reply.status).toBe(200);
        expect(reply.body.results[0]!.status).toBe('saved');
      }
      const listed = await app.list();
      const epoch = listed.body.epochs[0]!;
      expect(epoch.epoch).toBe(0);
      expect(epoch.complete).toBe(true);
      expect(Object.keys(epoch.entries)).toHaveLength(20);
      expect(epoch.entries[slot(3)]).toMatchObject({
        author: 'r3@example.com',
        updatedAt: NOW,
        version: 1,
        ciphertext: sealed('value-3'),
      });
      expect(listed.body.can_write).toBe(false);
    });

    test('two writers to one slot give one saved and one conflict', async () => {
      const app = harness(backend.make);
      await app.linkRelik();
      const first = await app.signIn('one@example.com');
      const second = await app.signIn('two@example.com');
      const replies = await Promise.all([
        app.save(first, [change(1, 'from-one')], {}, { app: 0 }),
        app.save(second, [change(1, 'from-two')], {}, { app: 1 }),
      ]);
      const results = replies.map((reply) => reply.body.results[0]!);
      expect(results.map((result) => result.status).sort()).toEqual([
        'conflict',
        'saved',
      ]);
      // The loser is handed the value that won.
      expect(results[0]!.entry).toEqual(results[1]!.entry);

      const held = results[0]!.entry!.rev;
      const next = await app.save(second, [change(1, 'retry', held)]);
      expect(next.body.results[0]!.status).toBe('saved');
      expect(next.body.results[0]!.entry!.rev).toBeGreaterThan(held);
    });

    test('a write racing a takedown leaves no document', async () => {
      const app = harness(backend.make);
      await app.linkRelik();
      const cookie = await app.signIn(READER);
      await app.save(cookie, [change(1)]);
      const [, removed] = await Promise.all([
        app.save(cookie, [change(2)], {}, { app: 1 }),
        app.takedown(),
      ]);
      expect(removed.status).toBe(200);
      expect(removed.body.state_deleted).toBeGreaterThanOrEqual(0);
      expect(await app.store.readState(RELIC_ID, 0)).toBeUndefined();
      const after = await app.save(cookie, [change(3)]);
      expect(after.body.code).toBe('relic_removed');
      expect(await app.store.readState(RELIC_ID, 0)).toBeUndefined();
    });

    test.each(['owner delete', 'version delete'])(
      'a write racing an %s leaves no document',
      async (kind) => {
        const app = harness(backend.make);
        await app.privateRelik(2, []);
        // The route's order: fence first, then delete the documents.
        const remove = async () => {
          if (kind === 'owner delete') {
            await app.store.putTombstone({
              kind: 'owner',
              id: RELIC_ID,
              deletedAt: NOW,
            });
            await app.store.deleteState(RELIC_ID);
          } else {
            await app.store.updateRelic(RELIC_ID, (held) => ({
              ...held,
              deletedVersions: [1],
            }));
            await app.store.deleteState(RELIC_ID, 1);
          }
        };
        // The bucket lets the delete land between the read and the upload.
        // Memory cannot interleave, so there the write simply arrives after.
        if (app.fake === undefined) await remove();
        else app.fake.beforeNextUpload(`${STATE_OBJECTS}1.json`, remove);
        await expect(
          app.store.mergeState(RELIC_ID, 1, () => doc(1))
        ).rejects.toMatchObject({
          code: kind === 'owner delete' ? 'relic_removed' : 'version_deleted',
        });
        expect(await app.store.listStateEpochs(RELIC_ID)).toEqual([]);
      }
    );

    test('clearing erases every value, and an old revision cannot overwrite a new one', async () => {
      const app = harness(backend.make);
      await app.linkRelik();
      const cookie = await app.signIn(READER);
      const first = await app.save(cookie, [change(1)]);
      const stale = first.body.results[0]!.entry!.rev;
      const listed = await app.list();

      app.tick();
      const cleared = await app.call(
        `/api/relics/${RELIC_ID}/state/clear`,
        { publish_token: PUBLISH_TOKEN },
        { origin: null }
      );
      expect<object>(cleared.body).toEqual({ cleared: 1, reset: 1 });
      expect(await app.store.listStateEpochs(RELIC_ID)).toEqual([]);
      const conflict = await app.save(cookie, [change(1, 'late', stale)], {
        reset: 1,
      });
      expect(conflict.body.results[0]!).toEqual({
        slot: slot(1),
        status: 'conflict',
        entry: null,
      });

      await app.save(cookie, [change(1, 'fresh')], { reset: 1 });
      const again = await app.list({
        share_proof: PROOF,
        since: listed.body.cursor,
      });
      expect(again.body.unchanged).toBeUndefined();

      const stranger = await app.call(
        `/api/relics/${RELIC_ID}/state/clear`,
        {},
        { cookie }
      );
      expect(stranger.body.code).toBe('owner_required');
    });

    test('a poll with the current cursor returns unchanged, and any save changes it', async () => {
      const app = harness(backend.make);
      await app.linkRelik();
      const cookie = await app.signIn(READER);
      const empty = await app.list();
      expect(empty.body.epochs).toEqual([]);
      const signedIn = await app.list({ share_proof: PROOF }, cookie);
      expect(signedIn.body.can_write).toBe(true);
      expect(
        (await app.list({ share_proof: PROOF, since: empty.body.cursor }))
          .body as object
      ).toEqual({ unchanged: true, cursor: empty.body.cursor });
      await app.save(cookie, [change(1)]);
      const changed = await app.list({
        share_proof: PROOF,
        since: empty.body.cursor,
      });
      expect(changed.body.current_version).toBe(1);
      expect(Object.keys(changed.body.epochs[0]!.entries)).toEqual([slot(1)]);
      const agent = await app.list({ publish_token: PUBLISH_TOKEN });
      expect(agent.status).toBe(200);
      expect(agent.body.can_write).toBe(false);
    });

    test('refuses a publish token, a foreign origin, a missing proof and a signed-out save', async () => {
      const app = harness(backend.make);
      await app.linkRelik();
      const cookie = await app.signIn(READER);
      const writes = [change(1)];
      const cases: [Promise<Reply>, number, string][] = [
        [
          app.save(cookie, writes, { publish_token: PUBLISH_TOKEN }),
          400,
          'invalid_state',
        ],
        [
          app.save(
            undefined,
            writes,
            { publish_token: PUBLISH_TOKEN },
            {
              origin: null,
            }
          ),
          400,
          'invalid_statement',
        ],
        [
          app.save(cookie, writes, {}, { origin: 'https://evil.example' }),
          400,
          'invalid_statement',
        ],
        [
          app.save(cookie, writes, { share_proof: undefined }),
          400,
          'invalid_state',
        ],
        [
          app.save(cookie, writes, {
            share_proof: Buffer.alloc(32, 1).toString('base64url'),
          }),
          403,
          'invalid_share_proof',
        ],
        [app.save(undefined, writes), 401, 'sign_in_required'],
        [app.save(cookie, writes, { version: 2 }), 409, 'state_version_stale'],
        [app.list({}), 400, 'invalid_state'],
        [app.list({ publish_token: 'wrong' }), 403, 'invalid_publish_token'],
      ];
      for (const [reply, status, code] of cases) {
        const { status: got, body } = await reply;
        expect([got, body.code]).toEqual([status, code]);
      }
      expect(await app.store.readState(RELIC_ID, 0)).toBeUndefined();
    });

    test('refuses malformed writes', async () => {
      const app = harness(backend.make);
      await app.linkRelik();
      const cookie = await app.signIn(READER);
      for (const writes of [
        [],
        [change(1), change(1)],
        Array.from({ length: 26 }, (_, i) => change(i)),
        [{ ...change(1), slot: 'field-name' }],
        [{ ...change(1), base_rev: -1 }],
        [{ ...change(1), ciphertext: 'short' }],
        [{ ...change(1), ciphertext: 'A'.repeat(10_961) }],
        [{ ...change(1), author: 'someone@example.com' }],
      ]) {
        const reply = await app.save(cookie, writes);
        expect(reply.body.code).toBe('invalid_state');
      }
      expect(await app.store.readState(RELIC_ID, 0)).toBeUndefined();
    });

    test('the comments switch closes saving to everyone but the owner', async () => {
      const app = harness(backend.make);
      await app.store.createIdentity(identity());
      await app.linkRelik({
        ownerIdentityId: identity().identityId,
        settings: {
          comments: false,
          suggestions: true,
          notifications: true,
        },
      });
      const reader = await app.signIn(READER);
      const refused = await app.save(reader, [change(1)]);
      expect([refused.status, refused.body.code]).toEqual([
        409,
        'state_closed',
      ]);
      expect(
        (await app.list({ share_proof: PROOF }, reader)).body.can_write
      ).toBe(false);
      const owner = await app.signIn(OWNER_EMAIL);
      expect((await app.save(owner, [change(1)])).status).toBe(200);
      // Closed saving still shows what is there, as closed comments do.
      const closed = await app.list({ share_proof: PROOF }, reader);
      expect(closed.body.can_write).toBe(false);
      expect(Object.keys(closed.body.epochs[0]!.entries)).toEqual([slot(1)]);
      expect(
        (await app.list({ share_proof: PROOF }, owner)).body.can_write
      ).toBe(true);
      const cleared = await app.call(
        `/api/relics/${RELIC_ID}/state/clear`,
        {},
        { cookie: owner }
      );
      expect<object>(cleared.body).toEqual({ cleared: 1, reset: 1 });
    });

    test('a full document refuses a new slot and still takes a change', async () => {
      const app = harness(backend.make);
      await app.linkRelik();
      const cookie = await app.signIn(READER);
      await app.store.mergeState(RELIC_ID, 0, () =>
        doc(
          0,
          Object.fromEntries(
            Array.from({ length: 500 }, (_, i) => [
              slot(i),
              row(`v${i}`, READER, NOW),
            ])
          )
        )
      );
      const added = await app.save(cookie, [change(500)]);
      expect([added.status, added.body.code]).toEqual([409, 'state_full']);
      const changed = await app.save(cookie, [change(1, 'next', 5)]);
      expect(changed.body.results[0]!.status).toBe('saved');
    });

    test('a public copy has no saved state', async () => {
      const app = harness(backend.make);
      await app.linkRelik({ access: 'public_copy' });
      const cookie = await app.signIn(READER);
      for (const reply of [
        await app.save(cookie, [change(1)]),
        await app.list(),
      ]) {
        expect(reply.body.code).toBe('public_copy_unsupported');
      }
    });

    test('a revoked reader can neither read nor save', async () => {
      const app = harness(backend.make);
      await app.privateRelik(1, [1]);
      const cookie = await app.signIn(READER);
      const save = () => app.save(cookie, [change(1)], { version: 1 });
      expect((await save()).body.results[0]!.status).toBe('saved');
      await app.store.updateGrant(RELIC_ID, GRANTEE_ID, (held) => ({
        ...held,
        revokedAt: NOW,
      }));
      for (const reply of [await save(), await app.list({}, cookie)]) {
        expect([reply.status, reply.body.code]).toEqual([
          403,
          'private_access_denied',
        ]);
      }
    });

    test('a carry keeps author and time and never overwrites a newer value', async () => {
      const app = harness(backend.make);
      await app.privateRelik(2, [2]);
      const reader = await app.signIn(READER);
      const owner = await app.signIn(OWNER_EMAIL);
      await app.store.mergeState(RELIC_ID, 1, () => ({
        ...doc(1, {
          [slot(1)]: row('old-one', 'first@example.com', NOW - 2000),
          [slot(2)]: row('old-two', 'first@example.com', NOW - 1000),
        }),
      }));
      const newer = await app.save(reader, [change(12, 'newer')], {
        version: 2,
      });
      expect(newer.body.results[0]!.status).toBe('saved');

      const before = await app.list({}, reader);
      expect(before.body.older_hidden).toBe(true);
      expect(before.body.epochs.map((e: StateEpochView) => e.epoch)).toEqual([
        2,
      ]);
      expect(before.body.epochs[0]!.complete).toBe(false);
      const all = await app.list({}, owner);
      expect(all.body.older_hidden).toBe(false);
      expect(all.body.epochs.map((e: StateEpochView) => e.epoch)).toEqual([
        2, 1,
      ]);

      const entry = (from: number, to: number) => ({
        slot: slot(to),
        ciphertext: sealed(`resealed-${from}`),
        from_epoch: 1,
        from_slot: slot(from),
        from_rev: 5,
      });
      const carry = (entries: unknown[], extra = {}) =>
        app.call(`/api/relics/${RELIC_ID}/state/carry`, {
          version: 2,
          reset: 0,
          entries,
          publish_token: PUBLISH_TOKEN,
          ...extra,
        });

      const forged = await carry([
        { ...entry(1, 11), author: 'forged@example.com', updatedAt: NOW },
      ]);
      expect(forged.body.code).toBe('invalid_state');
      const moved = await carry([{ ...entry(1, 11), from_rev: 4 }]);
      expect(moved.body.code).toBe('state_busy');
      expect((await carry([entry(1, 11)], { version: 1 })).body.code).toBe(
        'state_version_stale'
      );

      const carried = await carry([entry(1, 11), entry(2, 12)]);
      expect(carried.body.carried).toBe(1);
      const after = await app.list({}, reader);
      expect(after.body.older_hidden).toBe(false);
      const current = after.body.epochs[0]!;
      expect(current.complete).toBe(true);
      expect(current.entries[slot(11)]).toMatchObject({
        author: 'first@example.com',
        updatedAt: NOW - 2000,
        version: 1,
        ciphertext: sealed('resealed-1'),
      });
      expect(current.entries[slot(12)]).toMatchObject({
        author: READER,
        ciphertext: sealed('newer'),
      });
      expect(
        (await app.list({}, owner)).body.epochs.map(
          (e: StateEpochView) => e.epoch
        )
      ).toEqual([2]);
    });

    const clearAll = (app: ReturnType<typeof harness>) =>
      app.call(
        `/api/relics/${RELIC_ID}/state/clear`,
        { publish_token: PUBLISH_TOKEN },
        { origin: null }
      );

    test('a save made before a clear is refused, new slot or not', async () => {
      const app = harness(backend.make);
      await app.linkRelik();
      const cookie = await app.signIn(READER);
      await app.save(cookie, [change(1)]);
      await clearAll(app);
      const late = await app.save(cookie, [change(1)]);
      expect([late.status, late.body.code]).toEqual([409, 'state_reset']);
      expect(await app.store.listStateEpochs(RELIC_ID)).toEqual([]);
      const listed = await app.list();
      expect((listed.body as unknown as { reset: number }).reset).toBe(1);
    });

    test('a save is refused when the cookie is not who agreed to it', async () => {
      const app = harness(backend.make);
      await app.linkRelik();
      const cookie = await app.signIn(READER);
      const reply = await app.save(cookie, [change(1)], {
        account: 'first@example.com',
      });
      expect([reply.status, reply.body.code]).toEqual([
        409,
        'state_account_changed',
      ]);
      expect(await app.store.readState(RELIC_ID, 0)).toBeUndefined();
    });

    test('a change sent again after a lost reply is saved once', async () => {
      const app = harness(backend.make);
      await app.linkRelik();
      const cookie = await app.signIn(READER);
      const other = await app.signIn('other@example.com');
      const first = change(1, 'mine');
      const held = (await app.save(cookie, [first])).body.results[0]!.entry!;

      const again = await app.save(cookie, [first]);
      expect(again.body.results[0]!).toEqual({
        slot: slot(1),
        status: 'saved',
        entry: held,
      });

      // The next change replaces the one that may not have arrived.
      const second = { ...change(1, 'next'), replaces: [first.op] };
      expect((await app.save(cookie, [second])).body.results[0]!.status).toBe(
        'saved'
      );

      // Someone else's change on top is a conflict, and a resend of an old
      // change still counts as saved without overwriting theirs.
      const theirs = (await app.save(cookie, [change(2)])).body;
      expect(theirs.results[0]!.status).toBe('saved');
      const rev = (await app.list()).body.epochs[0]!.entries[slot(1)]!.rev;
      app.tick();
      await app.save(other, [change(1, 'theirs', rev)]);
      const late = await app.save(cookie, [first]);
      expect(late.body.results[0]!.status).toBe('saved');
      expect(late.body.results[0]!.entry!.ciphertext).toBe(sealed('theirs'));
      const stale = await app.save(cookie, [
        { ...change(1, 'clobber'), replaces: [second.op] },
      ]);
      expect(stale.body.results[0]!.status).toBe('conflict');
    });

    test('an incomplete version leaves room for what is still to be carried', async () => {
      const app = harness(backend.make);
      await app.privateRelik(2, [2]);
      const reader = await app.signIn(READER);
      await app.store.mergeState(RELIC_ID, 1, () =>
        doc(
          1,
          Object.fromEntries(
            Array.from({ length: 500 }, (_, i) => [
              slot(i),
              row(`v${i}`, READER, NOW - 500 + i),
            ])
          )
        )
      );
      const added = await app.save(reader, [change(600)], { version: 2 });
      expect([added.status, added.body.code]).toEqual([409, 'state_full']);
    });

    test('a carry over the cap takes the newest and completes', async () => {
      const app = harness(backend.make);
      await app.privateRelik(2, [2]);
      await app.store.mergeState(RELIC_ID, 1, () =>
        doc(
          1,
          Object.fromEntries(
            Array.from({ length: 500 }, (_, i) => [
              slot(i),
              row(`v${i}`, READER, NOW - 500 + i),
            ])
          )
        )
      );
      // Written on the new version before a gate kept room.
      await app.store.mergeState(RELIC_ID, 2, () => ({
        ...doc(2, { [slot(900)]: row('new', READER, NOW) }),
        complete: false,
      }));
      const carried = await app.call(`/api/relics/${RELIC_ID}/state/carry`, {
        version: 2,
        reset: 0,
        publish_token: PUBLISH_TOKEN,
        entries: Array.from({ length: 500 }, (_, i) => ({
          slot: slot(1000 + i),
          ciphertext: sealed(`resealed-${i}`),
          from_epoch: 1,
          from_slot: slot(i),
          from_rev: 5,
        })),
      });
      expect([carried.status, carried.body.carried]).toEqual([200, 499]);
      const after = (await app.store.readState(RELIC_ID, 2))!;
      expect(after.complete).toBe(true);
      // The oldest is the one left with its version.
      expect(after.entries[slot(1000)]).toBeUndefined();
      expect(after.entries[slot(1001)]).toBeDefined();
    });

    test('a value saved on a deleted version is not shown, wherever it is', async () => {
      const app = harness(backend.make);
      await app.privateRelik(3, []);
      await app.store.mergeState(RELIC_ID, 3, () =>
        doc(3, {
          [slot(1)]: row('from-one', READER, NOW),
          [slot(2)]: { ...row('from-three', READER, NOW), version: 3 },
        })
      );
      await app.store.updateRelic(RELIC_ID, (held) => ({
        ...held,
        deletedVersions: [1],
      }));
      const listed = await app.list({ publish_token: PUBLISH_TOKEN });
      expect(Object.keys(listed.body.epochs[0]!.entries)).toEqual([slot(2)]);
    });

    test('a reader without the current version cannot save to it', async () => {
      const app = harness(backend.make);
      await app.privateRelik(2, [1]);
      const cookie = await app.signIn(READER);
      const reply = await app.save(cookie, [change(1)], { version: 2 });
      expect(reply.body.code).toBe('private_access_denied');
      expect(await app.store.listStateEpochs(RELIC_ID)).toEqual([]);
    });
  });
}

describe('shared state in the bucket', () => {
  const gcs = backends[1]!.make;
  const stateObjects = (fake: FakeGcs) =>
    [...fake.objects.keys()].filter((name) => name.startsWith(STATE_OBJECTS));

  test('a clear that lands mid-write leaves nothing behind', async () => {
    const app = harness(gcs);
    await app.linkRelik();
    const cookie = await app.signIn(READER);
    app.fake!.beforeNextUpload(`${STATE_OBJECTS}0.json`, async () => {
      await app.call(
        `/api/relics/${RELIC_ID}/state/clear`,
        { publish_token: PUBLISH_TOKEN },
        { origin: null }
      );
    });
    const reply = await app.save(cookie, [change(1)]);
    expect(reply.body.code).toBe('state_reset');
    expect((await app.list()).body.epochs).toEqual([]);
    expect((await app.store.readState(RELIC_ID, 0))?.entries ?? {}).toEqual({});
  });

  test('a clear that lands mid-carry leaves nothing behind', async () => {
    const app = harness(gcs);
    await app.privateRelik(2, [2]);
    await app.store.mergeState(RELIC_ID, 1, () =>
      doc(1, { [slot(1)]: row('old', READER, NOW) })
    );
    app.fake!.beforeNextUpload(`${STATE_OBJECTS}2.json`, async () => {
      await app.call(
        `/api/relics/${RELIC_ID}/state/clear`,
        { publish_token: PUBLISH_TOKEN },
        { origin: null }
      );
    });
    const reply = await app.call(`/api/relics/${RELIC_ID}/state/carry`, {
      version: 2,
      reset: 0,
      publish_token: PUBLISH_TOKEN,
      entries: [
        {
          slot: slot(11),
          ciphertext: sealed('resealed'),
          from_epoch: 1,
          from_slot: slot(1),
          from_rev: 5,
        },
      ],
    });
    expect(reply.body.code).toBe('state_reset');
    expect((await app.store.readState(RELIC_ID, 2))?.entries ?? {}).toEqual({});
  });

  test.each([
    [
      'a new version',
      'state_version_stale',
      (row: RelicRow) => ({ ...row, version: 2 }),
    ],
    [
      'closing comments',
      'state_closed',
      (row: RelicRow) => ({
        ...row,
        settings: {
          comments: false,
          suggestions: true,
          notifications: true,
        },
      }),
    ],
  ])(
    '%s that lands mid-write takes the save back',
    async (_, code, change_) => {
      const app = harness(gcs);
      await app.linkRelik();
      const cookie = await app.signIn(READER);
      const first = await app.save(cookie, [change(1, 'before')]);
      const rev = first.body.results[0]!.entry!.rev;
      app.fake!.beforeNextUpload(`${STATE_OBJECTS}0.json`, async () => {
        await app.stores[1]!.updateRelic(RELIC_ID, change_);
      });
      app.tick();
      const reply = await app.save(cookie, [
        change(1, 'after', rev),
        change(2, 'added'),
      ]);
      expect(reply.body.code).toBe(code);
      const { entries } = (await app.store.readState(RELIC_ID, 0))!;
      expect(Object.keys(entries)).toEqual([slot(1)]);
      expect(entries[slot(1)]!.ciphertext).toBe(sealed('before'));
    }
  );

  test('a revocation that lands mid-write takes the save back', async () => {
    const app = harness(gcs);
    await app.privateRelik(1, [1]);
    const cookie = await app.signIn(READER);
    app.fake!.beforeNextUpload(`${STATE_OBJECTS}1.json`, async () => {
      await app.stores[1]!.updateGrant(RELIC_ID, GRANTEE_ID, (held) => ({
        ...held,
        revokedAt: NOW,
      }));
    });
    const reply = await app.save(cookie, [change(1)]);
    expect(reply.body.code).toBe('private_access_denied');
    expect((await app.store.readState(RELIC_ID, 1))?.entries ?? {}).toEqual({});
  });

  test('a takedown that lands mid-write leaves no document', async () => {
    const app = harness(gcs);
    const fake = app.fake!;
    await app.linkRelik();
    const cookie = await app.signIn(READER);
    fake.beforeNextUpload(`${STATE_OBJECTS}0.json`, async () => {
      expect((await app.takedown()).status).toBe(200);
    });
    const reply = await app.save(cookie, [change(1)]);
    expect(reply.body.code).toBe('relic_removed');
    expect(stateObjects(fake)).toEqual([]);
  });

  test('saved values expire with a finite relik and follow its lifetime', async () => {
    const app = harness(gcs);
    const fake = app.fake!;
    await app.linkRelik({ expiresAt: NOW + DAY });
    const cookie = await app.signIn(READER);
    await app.save(cookie, [change(1)]);
    const name = `${STATE_OBJECTS}0.json`;
    expect(fake.objects.get(name)?.customTime).toBe(
      new Date(NOW + DAY).toISOString()
    );
    await app.store.syncPublicSigningLifetime(RELIC_ID, NOW + 3 * DAY);
    expect(fake.objects.get(name)?.customTime).toBe(
      new Date(NOW + 3 * DAY).toISOString()
    );
    await app.store.extendPrivateLifetime(RELIC_ID, NOW + 9 * DAY);
    expect(fake.objects.get(name)?.customTime).toBe(
      new Date(NOW + 9 * DAY).toISOString()
    );
  });

  test('a document another instance keeps rewriting reports busy', async () => {
    const app = harness(gcs);
    const fake = app.fake!;
    await app.linkRelik();
    const cookie = await app.signIn(READER);
    await app.save(cookie, [change(1)]);
    let lost = 0;
    const rival = app.stores[1]!;
    const interfere = () =>
      fake.beforeNextReplace(`${STATE_OBJECTS}0.json`, async () => {
        lost += 1;
        await rival.mergeState(RELIC_ID, 0, (held) => ({
          ...held!,
          rev: held!.rev + 1,
        }));
        interfere();
      });
    interfere();
    const reply = await app.save(cookie, [change(2)]);
    expect([reply.status, reply.body.code]).toEqual([503, 'state_busy']);
    expect(lost).toBe(8);
  });
});
