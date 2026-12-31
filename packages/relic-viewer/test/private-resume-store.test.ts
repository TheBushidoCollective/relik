import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  decodeBase64url,
  deriveKek,
  deriveRememberableKek,
  encodeBase64url,
  encryptIdentityBundle,
  generateIdentityKeys,
  type IdentityStateJSON,
} from '@relic/format/private';
import { unlock } from '../src/private/keys.ts';
import {
  rememberIdentity,
  resumeIdentity,
} from '../src/private/resume-store.ts';
import { MemoryIndexedDB } from './memory-indexeddb.ts';
import type { ViewerDeps } from '../src/viewer.ts';

const ORIGIN = 'https://relik.test';
const RELIC = '01234567890123456789012345';
const OTHER_RELIC = '99999999999999999999999999';
const IDENTITY_ROUTE = '/api/identity/read-resume';
const EXPIRY = '2026-12-08T12:00:00.000Z';

function savedKey(identityId: string): string {
  return JSON.stringify([identityId]);
}

function savedRecord(
  db: MemoryIndexedDB,
  identityId: string
): Record<string, unknown> {
  const record = db.rows.get(savedKey(identityId));
  expect(record).toBeDefined();
  return structuredClone(record) as Record<string, unknown>;
}

interface TestPerson {
  state: IdentityStateJSON;
  deps: ViewerDeps;
  id: string;
  rawId: Uint8Array<ArrayBuffer>;
  prf: Uint8Array<ArrayBuffer>;
  /** The paths the fake service was asked for a seed on, in order. */
  asked: string[];
  seedFor: (path: string) => string;
  keys: Awaited<ReturnType<typeof generateIdentityKeys>>;
}

/** One passkey bound to `keys`: what its authenticator holds and answers. */
async function passkeyFor(keys: TestPerson['keys']) {
  const rawId = crypto.getRandomValues(new Uint8Array(32));
  const prf = crypto.getRandomValues(new Uint8Array(32));
  const credentialId = encodeBase64url(rawId);
  const encryptedBundle = await encryptIdentityBundle(
    await deriveKek(prf, rawId),
    keys,
    rawId
  );
  const bytes = (text: string) => new TextEncoder().encode(text).buffer;
  const credential = {
    id: credentialId,
    rawId: rawId.buffer,
    type: 'public-key',
    response: {
      clientDataJSON: bytes('{"type":"webauthn.get"}'),
      authenticatorData: bytes('auth'),
      signature: bytes('sig'),
      userHandle: null,
    },
    getClientExtensionResults: () => ({
      prf: { results: { first: prf.buffer } },
    }),
  } as unknown as Credential;
  return {
    rawId,
    prf,
    credential,
    binding: {
      credential_id: credentialId,
      encrypted_bundle: encryptedBundle,
      bound_at: EXPIRY,
    },
  };
}

async function person(): Promise<TestPerson> {
  const keys = await generateIdentityKeys();
  const { rawId, prf, credential, binding } = await passkeyFor(keys);
  const credentialId = binding.credential_id;
  const state: IdentityStateJSON = {
    identity: {
      identity_id: keys.identityId,
      email: `${keys.identityId}@example.com`,
      kem_public_key: encodeBase64url(keys.kemPublicKey),
      sig_public_key: encodeBase64url(keys.sigPublicKey),
      created_at: EXPIRY,
      retired_at: null,
      credentials: [binding],
      recovery: null,
      access_log_retention_days: 1,
      recipients_epoch: 0,
    },
    passkeys: [{ credential_id: credentialId, bound: true }],
  };
  // Like the service: one seed per path, so each relik's differs.
  const seeds = new Map<string, string>();
  const seedFor = (path: string) => {
    const seed =
      seeds.get(path) ??
      encodeBase64url(crypto.getRandomValues(new Uint8Array(32)));
    seeds.set(path, seed);
    return seed;
  };
  const asked: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    const path = new URL(String(input), ORIGIN).pathname;
    asked.push(path);
    return Response.json({ seed: seedFor(path) });
  }) as unknown as typeof globalThis.fetch;
  return {
    state,
    id: keys.identityId,
    rawId,
    prf,
    asked,
    seedFor,
    keys,
    deps: {
      serviceOrigin: ORIGIN,
      locationHref: `${ORIGIN}/r`,
      keyVault: { remember() {}, recall: () => undefined, forget() {} },
      fetch,
      credentials: { get: async () => credential, create: async () => null },
    },
  };
}

/** The same person with a second bound passkey, and deps that tap it. */
async function secondPasskey(a: TestPerson): Promise<TestPerson> {
  const { rawId, prf, credential, binding } = await passkeyFor(a.keys);
  const identity = a.state.identity!;
  const state: IdentityStateJSON = {
    identity: { ...identity, credentials: [...identity.credentials, binding] },
    passkeys: [
      ...a.state.passkeys,
      { credential_id: binding.credential_id, bound: true },
    ],
  };
  return {
    ...a,
    state,
    rawId,
    prf,
    deps: {
      ...a.deps,
      credentials: { get: async () => credential, create: async () => null },
    },
  };
}

async function remember(reader: TestPerson): Promise<void> {
  const identity = await unlock(reader.deps, reader.state, undefined, true);
  await rememberIdentity(reader.deps, identity);
}

function relikRoute(relicId: string): string {
  return `/api/relics/${relicId}/read-resume`;
}

/** A record as the viewer saved it per relik, under `key`. */
async function saveEarlier(
  db: MemoryIndexedDB,
  reader: TestPerson,
  key: string,
  relicId = RELIC
): Promise<void> {
  const credentialId = encodeBase64url(reader.rawId);
  const localKey = await crypto.subtle.generateKey(
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign']
  );
  const wrapping = await crypto.subtle.importKey(
    'raw',
    await crypto.subtle.sign(
      'HMAC',
      localKey,
      new Uint8Array(decodeBase64url(reader.seedFor(relikRoute(relicId))))
    ),
    'AES-GCM',
    false,
    ['wrapKey']
  );
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.wrapKey(
    'raw',
    await deriveRememberableKek(reader.prf, reader.rawId),
    wrapping,
    {
      name: 'AES-GCM',
      iv: nonce,
      additionalData: new TextEncoder().encode(
        JSON.stringify([
          'relic/private-resume-record/v1',
          ORIGIN,
          relicId,
          reader.id,
          credentialId,
        ])
      ),
    }
  );
  db.rows.set(key, {
    relicId: key,
    identityId: reader.id,
    credentialId,
    localKey,
    nonce,
    ciphertext,
    revision: crypto.randomUUID(),
  });
}

const earlier = { relicId: RELIC, version: 1 };

const originalIndexedDB = Object.getOwnPropertyDescriptor(
  globalThis,
  'indexedDB'
);
let db: MemoryIndexedDB;

beforeEach(() => {
  db = new MemoryIndexedDB();
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: db,
  });
});

afterEach(() => {
  if (originalIndexedDB)
    Object.defineProperty(globalThis, 'indexedDB', originalIndexedDB);
  else Reflect.deleteProperty(globalThis, 'indexedDB');
});

describe('private resume storage', () => {
  test('one unlock opens any relik, asking only for the identity seed', async () => {
    const a = await person();
    await remember(a);
    a.asked.length = 0;
    for (const relicId of [RELIC, OTHER_RELIC]) {
      const opened = await resumeIdentity(a.deps, a.state, {
        relicId,
        version: 1,
      });
      expect(opened?.identityId).toBe(a.id);
    }
    expect((await resumeIdentity(a.deps, a.state))?.identityId).toBe(a.id);
    expect(a.asked).toEqual([IDENTITY_ROUTE, IDENTITY_ROUTE, IDENTITY_ROUTE]);
    expect([...db.rows.keys()]).toEqual([savedKey(a.id)]);
  });

  test('keeps independent unlocks for two identities in one browser', async () => {
    const a = await person();
    const b = await person();
    await remember(a);
    expect(await resumeIdentity(b.deps, b.state)).toBeUndefined();
    await remember(b);
    expect((await resumeIdentity(a.deps, a.state))?.identityId).toBe(a.id);
    expect((await resumeIdentity(b.deps, b.state))?.identityId).toBe(b.id);
  });

  test('a mismatched record is neither used nor erased by the wrong account', async () => {
    const a = await person();
    const b = await person();
    await remember(a);
    const misplaced = savedRecord(db, a.id);
    misplaced.relicId = savedKey(b.id);
    db.rows.set(savedKey(b.id), misplaced);
    expect(await resumeIdentity(b.deps, b.state)).toBeUndefined();
    expect(db.rows.get(savedKey(b.id))).toEqual(misplaced);
    expect((await resumeIdentity(a.deps, a.state))?.identityId).toBe(a.id);
  });

  test('removing the passkey ends the unlock without asking the service', async () => {
    const a = await person();
    await remember(a);
    a.asked.length = 0;
    const removed: IdentityStateJSON = {
      ...a.state,
      identity: { ...a.state.identity!, credentials: [] },
    };
    expect(await resumeIdentity(a.deps, removed)).toBeUndefined();
    expect(a.asked).toEqual([]);
    expect(db.rows.size).toBe(0);
  });

  test('removing one of two bound passkeys ends the unlock it made', async () => {
    const a = await person();
    const both = await secondPasskey(a);
    await remember(a);
    a.asked.length = 0;
    // The service drops the registered passkey but keeps the identity binding.
    const removed: IdentityStateJSON = {
      ...both.state,
      passkeys: both.state.passkeys.slice(1),
    };
    expect(await resumeIdentity(a.deps, removed)).toBeUndefined();
    expect(a.asked).toEqual([]);
    expect(db.rows.size).toBe(0);
  });

  test('the passkey prompt offers only bound passkeys that are still registered', async () => {
    const a = await person();
    const both = await secondPasskey(a);
    const offered: string[][] = [];
    const get = both.deps.credentials!.get;
    const deps: ViewerDeps = {
      ...both.deps,
      credentials: {
        ...both.deps.credentials!,
        get: (options) => {
          offered.push(
            [...(options?.publicKey?.allowCredentials ?? [])].map((item) =>
              encodeBase64url(new Uint8Array(item.id as ArrayBuffer))
            )
          );
          return get(options);
        },
      },
    };
    await unlock(deps, {
      ...both.state,
      passkeys: both.state.passkeys.slice(1),
    });
    expect(offered).toEqual([[encodeBase64url(both.rawId)]]);
  });

  test('a passkey removed between the state read and the seed forgets only that unlock', async () => {
    const a = await person();
    await remember(a);
    const deps: ViewerDeps = {
      ...a.deps,
      fetch: (async () =>
        Response.json(
          { code: 'passkey_not_bound' },
          { status: 409 }
        )) as unknown as typeof globalThis.fetch,
    };
    expect(await resumeIdentity(deps, a.state)).toBeUndefined();
    expect(db.rows.size).toBe(0);
  });

  test('a move from an earlier record never replaces a newer unlock from another tab', async () => {
    const a = await person();
    const b = await secondPasskey(a);
    await saveEarlier(db, a, JSON.stringify([RELIC, a.id]));
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const deps: ViewerDeps = {
      ...a.deps,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        // The move's last request before it writes.
        if (String(input).endsWith(IDENTITY_ROUTE)) {
          paused.resolve();
          await resume.promise;
        }
        return a.deps.fetch!(input, init);
      }) as typeof globalThis.fetch,
    };
    const moving = resumeIdentity(deps, b.state, earlier);
    await paused.promise;
    await remember(b);
    const fresh = savedRecord(db, a.id);
    resume.resolve();
    expect((await moving)?.identityId).toBe(a.id);
    expect(savedRecord(db, a.id)).toEqual(fresh);
    expect([...db.rows.keys()]).toEqual([savedKey(a.id)]);
  });

  for (const [form, key] of [
    ['relik and identity', (id: string) => JSON.stringify([RELIC, id])],
    ['relik alone', () => RELIC],
  ] as const) {
    test(`moves a record keyed by ${form} to the identity record`, async () => {
      const a = await person();
      await saveEarlier(db, a, key(a.id));
      // It can only move through its own relik, whose seed wrapped it.
      expect(await resumeIdentity(a.deps, a.state)).toBeUndefined();
      expect((await resumeIdentity(a.deps, a.state, earlier))?.identityId).toBe(
        a.id
      );
      expect(a.asked).toEqual([relikRoute(RELIC), IDENTITY_ROUTE]);
      expect([...db.rows.keys()]).toEqual([savedKey(a.id)]);
      expect((await resumeIdentity(a.deps, a.state))?.identityId).toBe(a.id);
    });
  }

  test('an earlier record moves only for its owner', async () => {
    const a = await person();
    const b = await person();
    await saveEarlier(db, a, RELIC);
    expect(await resumeIdentity(b.deps, b.state, earlier)).toBeUndefined();
    expect(b.asked).toEqual([]);
    expect(db.rows.has(RELIC)).toBe(true);
  });

  test('a refused relik keeps its earlier record', async () => {
    const a = await person();
    await saveEarlier(db, a, RELIC);
    const denied = {
      ...a.deps,
      fetch: (async () =>
        Response.json(
          { code: 'private_access_denied' },
          { status: 403 }
        )) as unknown as typeof fetch,
    };
    await expect(
      resumeIdentity(denied, a.state, earlier)
    ).rejects.toMatchObject({ code: 'private_access_denied', status: 403 });
    expect([...db.rows.keys()]).toEqual([RELIC]);
  });

  test('a move that cannot be saved still opens and keeps the earlier record', async () => {
    const a = await person();
    await saveEarlier(db, a, RELIC);
    const flaky = {
      ...a.deps,
      fetch: (async (...args: Parameters<typeof fetch>) =>
        String(args[0]).includes(IDENTITY_ROUTE)
          ? new Response(null, { status: 503 })
          : a.deps.fetch(...args)) as typeof fetch,
    };
    expect((await resumeIdentity(flaky, a.state, earlier))?.identityId).toBe(
      a.id
    );
    expect([...db.rows.keys()]).toEqual([RELIC]);
  });

  test('a new unlock drops only its own earlier records', async () => {
    const a = await person();
    const b = await person();
    await saveEarlier(db, a, JSON.stringify([RELIC, a.id]));
    await saveEarlier(db, b, JSON.stringify([RELIC, b.id]));
    await saveEarlier(db, a, OTHER_RELIC, OTHER_RELIC);
    await remember(a);
    expect([...db.rows.keys()].sort()).toEqual(
      [JSON.stringify([RELIC, b.id]), savedKey(a.id)].sort()
    );
  });

  test('a stale corrupt ciphertext cannot erase a replacement saved by another tab', async () => {
    const a = await person();
    await remember(a);
    const corrupt = savedRecord(db, a.id);
    corrupt.ciphertext = new Uint8Array([1]).buffer;
    db.rows.set(savedKey(a.id), corrupt);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const delayed = {
      ...a.deps,
      fetch: (async (...args: Parameters<typeof fetch>) => {
        entered.resolve();
        await release.promise;
        return a.deps.fetch(...args);
      }) as typeof fetch,
    };
    const stale = resumeIdentity(delayed, a.state);
    await entered.promise;
    await remember(a);
    const replacement = savedRecord(db, a.id);
    expect(replacement.revision).not.toBe(corrupt.revision);
    release.resolve();
    expect(await stale).toBeUndefined();
    expect(savedRecord(db, a.id).revision).toBe(replacement.revision);
    expect((await resumeIdentity(a.deps, a.state))?.identityId).toBe(a.id);
  });

  test('a stale invalid record cannot erase a replacement after its read transaction', async () => {
    const a = await person();
    await remember(a);
    const invalid = savedRecord(db, a.id);
    invalid.ciphertext = 'invalid';
    await remember(a);
    const replacement = savedRecord(db, a.id);
    db.rows.set(savedKey(a.id), invalid);
    db.afterTransaction = () => db.rows.set(savedKey(a.id), replacement);
    expect(await resumeIdentity(a.deps, a.state)).toBeUndefined();
    expect(savedRecord(db, a.id).revision).toBe(replacement.revision);
    expect((await resumeIdentity(a.deps, a.state))?.identityId).toBe(a.id);
  });

  test('missing or unavailable storage falls back to a cache miss', async () => {
    const a = await person();
    await remember(a);
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: undefined,
    });
    expect(await resumeIdentity(a.deps, a.state)).toBeUndefined();
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: db,
    });
    expect((await resumeIdentity(a.deps, a.state))?.identityId).toBe(a.id);
    db.rows.clear();
    expect(await resumeIdentity(a.deps, a.state)).toBeUndefined();
    await remember(a);
    expect((await resumeIdentity(a.deps, a.state))?.identityId).toBe(a.id);
  });

  test('rejects malformed gate responses and preserves the saved unlock on refusal', async () => {
    const a = await person();
    await remember(a);
    const malformed = {
      ...a.deps,
      fetch: (async () =>
        Response.json({ seed: 'bad' })) as unknown as typeof fetch,
    };
    await expect(resumeIdentity(malformed, a.state)).rejects.toMatchObject({
      code: 'invalid_resume_response',
    });
    const signedOut = {
      ...a.deps,
      fetch: (async () =>
        Response.json(
          { code: 'sign_in_required' },
          { status: 401 }
        )) as unknown as typeof fetch,
    };
    await expect(resumeIdentity(signedOut, a.state)).rejects.toMatchObject({
      status: 401,
    });
    expect((await resumeIdentity(a.deps, a.state))?.identityId).toBe(a.id);
  });
});
