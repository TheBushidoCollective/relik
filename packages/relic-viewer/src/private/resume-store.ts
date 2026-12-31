import {
  decodeBase64url,
  decryptIdentityBundle,
  type IdentityStateJSON,
} from '@relic/format/private';
import type { ViewerDeps } from '../viewer.ts';
import {
  liveBindings,
  boundBundle,
  postJson,
  PrivateRequestError,
  readField,
  takeResumeKek,
  type UnlockedIdentity,
  unlockedFrom,
} from './keys.ts';

const DATABASE = 'relik-private-resume';
const STORE = 'records';
const IDENTITY_SEED_PATH = '/api/identity/read-resume';

/**
 * One record per identity, so one unlock opens every relik that identity can
 * read. `relicId` is the store's key path: an identity record holds
 * `recordKey(identityId)` there. Records saved per relik by earlier viewers
 * move here the first time their relik opens.
 */
interface ResumeRecord {
  readonly relicId: string;
  readonly identityId: string;
  readonly credentialId: string;
  readonly localKey: CryptoKey;
  readonly nonce: Uint8Array;
  readonly ciphertext: ArrayBuffer;
  readonly revision?: string;
}

type StateIdentity = NonNullable<IdentityStateJSON['identity']>;

/** The relik an older record would have been saved under. */
export interface EarlierUnlock {
  readonly relicId: string;
  readonly version: number;
}

/** Storage failure is optional: the reader can still use a passkey. */
async function database(): Promise<IDBDatabase | undefined> {
  const { promise, resolve } = Promise.withResolvers<IDBDatabase | undefined>();
  let settled = false;
  try {
    const factory = globalThis.indexedDB;
    if (factory === undefined) return undefined;
    const request = factory.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE, { keyPath: 'relicId' });
    };
    request.onsuccess = () => {
      if (settled) request.result.close();
      else {
        settled = true;
        resolve(request.result);
      }
    };
    request.onerror = request.onblocked = () => {
      if (!settled) {
        settled = true;
        resolve(undefined);
      }
    };
  } catch {
    resolve(undefined);
  }
  return promise;
}

function recordKey(identityId: string): string {
  return JSON.stringify([identityId]);
}

async function recordOperation(
  mode: IDBTransactionMode,
  operation: (
    store: IDBObjectStore,
    setResult: (value: unknown) => void
  ) => void
): Promise<unknown> {
  const db = await database();
  if (db === undefined) return undefined;
  const { promise, resolve } = Promise.withResolvers<unknown>();
  try {
    const tx = db.transaction(STORE, mode);
    let result: unknown;
    tx.oncomplete = () => resolve(result);
    tx.onerror = tx.onabort = () => resolve(undefined);
    operation(tx.objectStore(STORE), (value) => {
      result = value;
    });
  } catch {
    resolve(undefined);
  }
  try {
    return await promise;
  } finally {
    db.close();
  }
}

function readRecord(key: string): Promise<unknown> {
  return recordOperation('readonly', (store, setResult) => {
    const request = store.get(key);
    request.onsuccess = () => setResult(request.result);
  });
}

function validRecord(
  value: unknown,
  key: string,
  state: IdentityStateJSON,
  identity: StateIdentity
): value is ResumeRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<ResumeRecord>;
  return (
    record.relicId === key &&
    record.identityId === identity.identity_id &&
    typeof record.credentialId === 'string' &&
    liveBindings(state).some(
      (item) => item.credential_id === record.credentialId
    ) &&
    record.localKey?.type === 'secret' &&
    record.localKey.extractable === false &&
    record.localKey.algorithm?.name === 'HMAC' &&
    Array.isArray(record.localKey.usages) &&
    record.localKey.usages.includes('sign') &&
    record.nonce instanceof Uint8Array &&
    record.nonce.length === 12 &&
    record.ciphertext instanceof ArrayBuffer
  );
}

/** A stale read must not erase an unlock saved by another tab. */
async function forgetIfUnchanged(
  identityId: string,
  value: unknown
): Promise<void> {
  const revision = readField(value, 'revision');
  if (typeof revision !== 'string') return;
  const key = recordKey(identityId);
  await recordOperation('readwrite', (store) => {
    const current = store.get(key);
    current.onsuccess = () => {
      if (
        readField(current.result, 'identityId') === identityId &&
        readField(current.result, 'revision') === revision
      ) {
        store.delete(key);
      }
    };
  });
}

/** What the wrapped key is bound to. An older record also names its relik. */
function context(
  deps: ViewerDeps,
  identityId: string,
  credentialId: string,
  relicId?: string
): Uint8Array<ArrayBuffer> {
  const origin = new URL(deps.serviceOrigin).origin;
  return new TextEncoder().encode(
    JSON.stringify(
      relicId === undefined
        ? ['relic/private-resume-record/v2', origin, identityId, credentialId]
        : [
            'relic/private-resume-record/v1',
            origin,
            relicId,
            identityId,
            credentialId,
          ]
    )
  );
}

async function gateSeed(
  deps: ViewerDeps,
  path: string,
  body: Record<string, unknown>
): Promise<Uint8Array> {
  const seed = readField(await postJson(deps, path, body), 'seed');
  if (typeof seed === 'string') {
    try {
      const decoded = decodeBase64url(seed);
      if (decoded.length === 32) return decoded;
    } catch {
      // A malformed gate response is a service error, not a local cache miss.
    }
  }
  throw new PrivateRequestError('invalid_resume_response', 0);
}

async function wrappingKey(
  localKey: CryptoKey,
  seed: Uint8Array
): Promise<CryptoKey> {
  const bytes = await crypto.subtle.sign(
    'HMAC',
    localKey,
    new Uint8Array(seed)
  );
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, [
    'wrapKey',
    'unwrapKey',
  ]);
}

async function unwrapKek(
  record: ResumeRecord,
  seed: Uint8Array,
  additionalData: Uint8Array<ArrayBuffer>,
  extractable: boolean
): Promise<CryptoKey> {
  return crypto.subtle.unwrapKey(
    'raw',
    record.ciphertext,
    await wrappingKey(record.localKey, seed),
    { name: 'AES-GCM', iv: new Uint8Array(record.nonce), additionalData },
    'AES-GCM',
    extractable,
    ['decrypt']
  );
}

async function identityFrom(
  kek: CryptoKey,
  identity: StateIdentity,
  credentialId: string
): Promise<UnlockedIdentity> {
  const keys = await decryptIdentityBundle(
    kek,
    boundBundle(identity, credentialId),
    identity.identity_id,
    decodeBase64url(credentialId)
  );
  return unlockedFrom(keys, identity.identity_id, identity.email, credentialId);
}

async function saveRecord(
  deps: ViewerDeps,
  identityId: string,
  credentialId: string,
  kek: CryptoKey,
  keepExisting = false
): Promise<void> {
  const seed = await gateSeed(deps, IDENTITY_SEED_PATH, {
    credential_id: credentialId,
  });
  const localKey = await crypto.subtle.generateKey(
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign']
  );
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.wrapKey(
    'raw',
    kek,
    await wrappingKey(localKey, seed),
    {
      name: 'AES-GCM',
      iv: nonce,
      additionalData: context(deps, identityId, credentialId),
    }
  );
  const record: ResumeRecord = {
    relicId: recordKey(identityId),
    identityId,
    credentialId,
    localKey,
    nonce,
    ciphertext,
    revision: crypto.randomUUID(),
  };
  await recordOperation('readwrite', (store) => {
    const current = store.get(record.relicId);
    current.onsuccess = () => {
      if (!keepExisting || current.result === undefined) store.put(record);
    };
    // This identity's per-relik records are now dead weight.
    const all = store.getAll();
    all.onsuccess = () => {
      for (const saved of all.result as unknown[]) {
        const key = readField(saved, 'relicId');
        if (
          typeof key === 'string' &&
          key !== record.relicId &&
          readField(saved, 'identityId') === identityId
        ) {
          store.delete(key);
        }
      }
    };
  });
}

/** Persist only after a passkey unlock. */
export async function rememberIdentity(
  deps: ViewerDeps,
  identity: UnlockedIdentity
): Promise<void> {
  const kek = takeResumeKek(identity);
  if (kek === undefined || typeof globalThis.indexedDB === 'undefined') return;
  await saveRecord(deps, identity.identityId, identity.credentialId, kek);
}

/** Open a per-relik record, then save it as the identity's one record. */
async function moveEarlier(
  deps: ViewerDeps,
  state: IdentityStateJSON,
  identity: StateIdentity,
  { relicId, version }: EarlierUnlock
): Promise<UnlockedIdentity | undefined> {
  for (const key of [
    JSON.stringify([relicId, identity.identity_id]),
    relicId,
  ]) {
    const value = await readRecord(key);
    if (readField(value, 'identityId') !== identity.identity_id) continue;
    const forget = () =>
      recordOperation('readwrite', (store) => {
        store.delete(key);
      });
    if (!validRecord(value, key, state, identity)) {
      await forget();
      return undefined;
    }
    // The old seed still needs this version's live access check.
    const seed = await gateSeed(
      deps,
      `/api/relics/${encodeURIComponent(relicId)}/read-resume`,
      { version, credential_id: value.credentialId }
    );
    let kek: CryptoKey;
    let unlocked: UnlockedIdentity;
    try {
      kek = await unwrapKek(
        value,
        seed,
        context(deps, identity.identity_id, value.credentialId, relicId),
        true
      );
      unlocked = await identityFrom(kek, identity, value.credentialId);
    } catch {
      await forget();
      return undefined;
    }
    // A failed move keeps the old record, which still opens this relik. An
    // unlock another tab saved while this one moved is newer, so it stays.
    await saveRecord(
      deps,
      identity.identity_id,
      value.credentialId,
      kek,
      true
    ).catch(() => {});
    return unlocked;
  }
  return undefined;
}

/**
 * The remembered unlock, gated on a live session and a passkey still bound to
 * this identity. Every relik it opens is still checked by its own key fetch.
 */
export async function resumeIdentity(
  deps: ViewerDeps,
  state: IdentityStateJSON,
  earlier?: EarlierUnlock
): Promise<UnlockedIdentity | undefined> {
  const identity = state.identity;
  if (identity === null) return undefined;
  const key = recordKey(identity.identity_id);
  const value = await readRecord(key);
  if (value === undefined) {
    return earlier === undefined
      ? undefined
      : moveEarlier(deps, state, identity, earlier);
  }
  if (
    !validRecord(value, key, state, identity) ||
    typeof value.revision !== 'string'
  ) {
    await forgetIfUnchanged(identity.identity_id, value);
    return undefined;
  }
  // Do not turn a network error or server refusal into an offline unlock.
  let seed: Uint8Array;
  try {
    seed = await gateSeed(deps, IDENTITY_SEED_PATH, {
      credential_id: value.credentialId,
    });
  } catch (error) {
    // The passkey was removed after the state was read: this unlock is over,
    // and the reader can tap another.
    if (
      !(error instanceof PrivateRequestError) ||
      error.code !== 'passkey_not_bound'
    ) {
      throw error;
    }
    await forgetIfUnchanged(identity.identity_id, value);
    return undefined;
  }
  try {
    const kek = await unwrapKek(
      value,
      seed,
      context(deps, identity.identity_id, value.credentialId),
      false
    );
    return await identityFrom(kek, identity, value.credentialId);
  } catch {
    await forgetIfUnchanged(identity.identity_id, value);
    return undefined;
  }
}
