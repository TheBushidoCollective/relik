import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  deriveKek,
  encodeBase64url,
  encryptIdentityBundle,
  generateIdentityKeys,
  type IdentityStateJSON,
} from '@relic/format/private';
import { unlock } from '../src/private/keys.ts';
import {
  forgetRemembered,
  rememberIdentity,
  resumeIdentity,
} from '../src/private/resume-store.ts';
import type { ViewerDeps } from '../src/viewer.ts';

const ORIGIN = 'https://relik.test';
const RELIC = '01234567890123456789012345';
const EXPIRY = '2026-12-08T12:00:00.000Z';

// This fake serializes transactions and clones records like IndexedDB. The
// existing browser proof exercises the same operations against native IndexedDB.
class MemoryRequest {
  result: unknown;
  onsuccess: (() => void) | null = null;
}

class MemoryTransaction {
  readonly pending: (() => void)[] = [];
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;

  constructor(private readonly db: MemoryIndexedDB) {}

  objectStore(): {
    get: (key: string) => MemoryRequest;
    put: (value: { relicId: string }) => MemoryRequest;
    delete: (key: string) => MemoryRequest;
  } {
    const request = (operation: () => unknown): MemoryRequest => {
      const result = new MemoryRequest();
      this.pending.push(() => {
        result.result = operation();
        result.onsuccess?.();
      });
      return result;
    };
    return {
      get: (key) => request(() => structuredClone(this.db.rows.get(key))),
      put: (value) =>
        request(() => {
          this.db.rows.set(value.relicId, structuredClone(value));
          return value.relicId;
        }),
      delete: (key) =>
        request(() => {
          this.db.rows.delete(key);
          return undefined;
        }),
    };
  }

  run(): void {
    try {
      while (this.pending.length > 0) this.pending.shift()?.();
      this.oncomplete?.();
      const after = this.db.afterTransaction;
      this.db.afterTransaction = undefined;
      after?.();
    } catch {
      this.onabort?.();
    }
  }
}

class MemoryIndexedDB {
  readonly rows = new Map<string, unknown>();
  afterTransaction: (() => void) | undefined;
  private tail = Promise.resolve();

  open(): unknown {
    const request = {
      result: {
        createObjectStore() {},
        transaction: () => {
          const tx = new MemoryTransaction(this);
          this.tail = this.tail.then(() => tx.run());
          return tx;
        },
        close() {},
      },
      onupgradeneeded: null as (() => void) | null,
      onsuccess: null as (() => void) | null,
      onerror: null as (() => void) | null,
      onblocked: null as (() => void) | null,
    };
    queueMicrotask(() => request.onsuccess?.());
    return request;
  }
}

function savedKey(identityId: string): string {
  return JSON.stringify([RELIC, identityId]);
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
}

async function person(): Promise<TestPerson> {
  const keys = await generateIdentityKeys();
  const rawId = crypto.getRandomValues(new Uint8Array(32));
  const prf = crypto.getRandomValues(new Uint8Array(32));
  const credentialId = encodeBase64url(rawId);
  const encryptedBundle = await encryptIdentityBundle(
    await deriveKek(prf, rawId),
    keys,
    rawId
  );
  const state: IdentityStateJSON = {
    identity: {
      identity_id: keys.identityId,
      email: `${keys.identityId}@example.com`,
      kem_public_key: encodeBase64url(keys.kemPublicKey),
      sig_public_key: encodeBase64url(keys.sigPublicKey),
      created_at: EXPIRY,
      retired_at: null,
      credentials: [
        {
          credential_id: credentialId,
          encrypted_bundle: encryptedBundle,
          bound_at: EXPIRY,
        },
      ],
      recovery: null,
      access_log_retention_days: 1,
      recipients_epoch: 0,
    },
    passkeys: [{ credential_id: credentialId, bound: true }],
  };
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
  const seed = encodeBase64url(crypto.getRandomValues(new Uint8Array(32)));
  const fetch = (async () =>
    Response.json({
      seed,
      expires_at: EXPIRY,
    })) as unknown as typeof globalThis.fetch;
  return {
    state,
    deps: {
      serviceOrigin: ORIGIN,
      locationHref: `${ORIGIN}/r`,
      keyVault: { remember() {}, recall: () => undefined, forget() {} },
      fetch,
      credentials: { get: async () => credential, create: async () => null },
    },
  };
}

async function remember(reader: TestPerson): Promise<void> {
  const identity = await unlock(reader.deps, reader.state, undefined, true);
  await rememberIdentity(reader.deps, RELIC, 1, identity);
}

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
  test('keeps independent unlocks for the same relik and forgets only the named identity', async () => {
    const a = await person();
    const b = await person();
    const aId = a.state.identity!.identity_id;
    const bId = b.state.identity!.identity_id;
    await remember(a);
    await remember(b);
    expect((await resumeIdentity(a.deps, RELIC, 2, a.state))?.identityId).toBe(
      aId
    );
    expect((await resumeIdentity(b.deps, RELIC, 2, b.state))?.identityId).toBe(
      bId
    );
    await forgetRemembered(RELIC, bId);
    expect(await resumeIdentity(b.deps, RELIC, 2, b.state)).toBeUndefined();
    expect((await resumeIdentity(a.deps, RELIC, 2, a.state))?.identityId).toBe(
      aId
    );
  });

  test('a mismatched record cannot be erased by the wrong account', async () => {
    const a = await person();
    const b = await person();
    const aId = a.state.identity!.identity_id;
    const bId = b.state.identity!.identity_id;
    await remember(a);
    const misplaced = savedRecord(db, aId);
    misplaced.relicId = savedKey(bId);
    db.rows.set(savedKey(bId), misplaced);
    expect(await resumeIdentity(b.deps, RELIC, 1, b.state)).toBeUndefined();
    await forgetRemembered(RELIC, bId);
    expect(db.rows.get(savedKey(bId))).toEqual(misplaced);
    expect((await resumeIdentity(a.deps, RELIC, 1, a.state))?.identityId).toBe(
      aId
    );
  });

  test('migrates a legacy record only for its owner', async () => {
    const a = await person();
    const b = await person();
    const aId = a.state.identity!.identity_id;
    const bId = b.state.identity!.identity_id;
    await remember(a);
    const legacy = savedRecord(db, aId);
    legacy.relicId = RELIC;
    delete legacy.revision;
    db.rows.delete(savedKey(aId));
    db.rows.set(RELIC, legacy);
    await forgetRemembered(RELIC, bId);
    expect(await resumeIdentity(b.deps, RELIC, 1, b.state)).toBeUndefined();
    expect(db.rows.has(RELIC)).toBe(true);
    expect((await resumeIdentity(a.deps, RELIC, 1, a.state))?.identityId).toBe(
      aId
    );
    expect(db.rows.has(RELIC)).toBe(false);
    expect(typeof savedRecord(db, aId).revision).toBe('string');
  });

  test('a legacy record cannot overwrite a newer saved unlock', async () => {
    const a = await person();
    const id = a.state.identity!.identity_id;
    await remember(a);
    const legacy = savedRecord(db, id);
    legacy.relicId = RELIC;
    delete legacy.revision;
    await remember(a);
    const latest = savedRecord(db, id);
    db.rows.set(RELIC, legacy);
    expect((await resumeIdentity(a.deps, RELIC, 1, a.state))?.identityId).toBe(
      id
    );
    expect(savedRecord(db, id).revision).toBe(latest.revision);
    await forgetRemembered(RELIC, id);
    expect(db.rows.has(RELIC)).toBe(false);
    expect(db.rows.has(savedKey(id))).toBe(false);
  });

  test('a stale corrupt ciphertext cannot erase a replacement saved by another tab', async () => {
    const a = await person();
    const id = a.state.identity!.identity_id;
    await remember(a);
    const corrupt = savedRecord(db, id);
    corrupt.ciphertext = new Uint8Array([1]).buffer;
    db.rows.set(savedKey(id), corrupt);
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
    const stale = resumeIdentity(delayed, RELIC, 1, a.state);
    await entered.promise;
    await remember(a);
    const replacement = savedRecord(db, id);
    expect(replacement.revision).not.toBe(corrupt.revision);
    release.resolve();
    expect(await stale).toBeUndefined();
    expect(savedRecord(db, id).revision).toBe(replacement.revision);
    expect((await resumeIdentity(a.deps, RELIC, 1, a.state))?.identityId).toBe(
      id
    );
  });

  test('a stale invalid record cannot erase a replacement after its read transaction', async () => {
    const a = await person();
    const id = a.state.identity!.identity_id;
    await remember(a);
    const invalid = savedRecord(db, id);
    invalid.ciphertext = 'invalid';
    await remember(a);
    const replacement = savedRecord(db, id);
    db.rows.set(savedKey(id), invalid);
    db.afterTransaction = () => db.rows.set(savedKey(id), replacement);
    expect(await resumeIdentity(a.deps, RELIC, 1, a.state)).toBeUndefined();
    expect(savedRecord(db, id).revision).toBe(replacement.revision);
    expect((await resumeIdentity(a.deps, RELIC, 1, a.state))?.identityId).toBe(
      id
    );
  });

  test('missing or unavailable storage falls back to a cache miss', async () => {
    const a = await person();
    const id = a.state.identity!.identity_id;
    await remember(a);
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: undefined,
    });
    expect(await resumeIdentity(a.deps, RELIC, 1, a.state)).toBeUndefined();
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: db,
    });
    expect((await resumeIdentity(a.deps, RELIC, 1, a.state))?.identityId).toBe(
      id
    );
    db.rows.clear();
    expect(await resumeIdentity(a.deps, RELIC, 1, a.state)).toBeUndefined();
    await remember(a);
    expect((await resumeIdentity(a.deps, RELIC, 1, a.state))?.identityId).toBe(
      id
    );
  });

  test('accepts a server-authorized seed even when the client clock is ahead', async () => {
    const a = await person();
    const id = a.state.identity!.identity_id;
    const skewed = {
      ...a,
      deps: { ...a.deps, now: () => Date.parse(EXPIRY) + 86_400_000 },
    };
    await remember(skewed);
    expect(
      (await resumeIdentity(skewed.deps, RELIC, 1, a.state))?.identityId
    ).toBe(id);
  });

  test('rejects malformed gate responses and preserves the saved unlock on refusal', async () => {
    const a = await person();
    const id = a.state.identity!.identity_id;
    await remember(a);
    const malformed = {
      ...a.deps,
      fetch: (async () =>
        Response.json({
          seed: 'bad',
          expires_at: 'bad',
        })) as unknown as typeof fetch,
    };
    await expect(
      resumeIdentity(malformed, RELIC, 1, a.state)
    ).rejects.toMatchObject({ code: 'invalid_resume_response' });
    const malformedSeed = {
      ...a.deps,
      fetch: (async () =>
        Response.json({
          seed: 'bad',
          expires_at: EXPIRY,
        })) as unknown as typeof fetch,
    };
    await expect(
      resumeIdentity(malformedSeed, RELIC, 1, a.state)
    ).rejects.toMatchObject({ code: 'invalid_resume_response' });
    const denied = {
      ...a.deps,
      fetch: (async () =>
        Response.json(
          { code: 'private_access_denied' },
          { status: 403 }
        )) as unknown as typeof fetch,
    };
    await expect(
      resumeIdentity(denied, RELIC, 1, a.state)
    ).rejects.toMatchObject({ code: 'private_access_denied', status: 403 });
    expect((await resumeIdentity(a.deps, RELIC, 1, a.state))?.identityId).toBe(
      id
    );
  });
});
