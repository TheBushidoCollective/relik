import {
  decodeBase64url,
  decryptIdentityBundle,
  type IdentityStateJSON,
} from '@relic/format/private';
import type { ViewerDeps } from '../viewer.ts';
import {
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

interface ResumeRecord {
  readonly relicId: string;
  readonly identityId: string;
  readonly credentialId: string;
  readonly localKey: CryptoKey;
  readonly nonce: Uint8Array;
  readonly ciphertext: ArrayBuffer;
  readonly revision?: string;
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

function recordKey(relicId: string, identityId: string): string {
  return JSON.stringify([relicId, identityId]);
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

/** Forget only the currently verified identity's saved unlock. */
export async function forgetRemembered(
  relicId: string,
  identityId: string
): Promise<void> {
  await recordOperation('readwrite', (store) => {
    const current = store.get(recordKey(relicId, identityId));
    current.onsuccess = () => {
      if (readField(current.result, 'identityId') === identityId) {
        store.delete(recordKey(relicId, identityId));
      }
    };
    const legacy = store.get(relicId);
    legacy.onsuccess = () => {
      if (readField(legacy.result, 'identityId') === identityId) {
        store.delete(relicId);
      }
    };
  });
}

function validRecord(
  value: unknown,
  key: string,
  identityId: string
): value is ResumeRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<ResumeRecord>;
  return (
    record.relicId === key &&
    record.identityId === identityId &&
    typeof record.credentialId === 'string' &&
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

/** Move a legacy record only for its owner, without replacing a newer entry. */
async function readRecord(
  relicId: string,
  identityId: string
): Promise<unknown> {
  const key = recordKey(relicId, identityId);
  return recordOperation('readwrite', (store, setResult) => {
    const current = store.get(key);
    current.onsuccess = () => {
      if (current.result !== undefined) {
        setResult(current.result);
        return;
      }
      const legacy = store.get(relicId);
      legacy.onsuccess = () => {
        const value: unknown = legacy.result;
        if (readField(value, 'identityId') !== identityId) return;
        if (!validRecord(value, relicId, identityId)) {
          store.delete(relicId);
          return;
        }
        const migrated = {
          ...value,
          relicId: key,
          revision: crypto.randomUUID(),
        };
        store.put(migrated);
        store.delete(relicId);
        setResult(migrated);
      };
    };
  });
}

/** A stale read must not erase an unlock saved by another tab. */
async function forgetIfUnchanged(
  relicId: string,
  identityId: string,
  value: unknown
): Promise<void> {
  const revision = readField(value, 'revision');
  if (typeof revision !== 'string') return;
  const key = recordKey(relicId, identityId);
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

function context(
  deps: ViewerDeps,
  relicId: string,
  identityId: string,
  credentialId: string
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    JSON.stringify([
      'relic/private-resume-record/v1',
      new URL(deps.serviceOrigin).origin,
      relicId,
      identityId,
      credentialId,
    ])
  );
}

async function gateSeed(
  deps: ViewerDeps,
  relicId: string,
  version: number,
  credentialId: string
): Promise<Uint8Array> {
  const response = await postJson(
    deps,
    `/api/relics/${encodeURIComponent(relicId)}/read-resume`,
    { version, credential_id: credentialId }
  );
  const seed = readField(response, 'seed');
  const expires = readField(response, 'expires_at');
  if (
    typeof seed !== 'string' ||
    typeof expires !== 'string' ||
    !Number.isFinite(Date.parse(expires))
  ) {
    throw new PrivateRequestError('invalid_resume_response', 0);
  }
  try {
    const decoded = decodeBase64url(seed);
    if (decoded.length === 32) return decoded;
  } catch {
    // A malformed gate response is a service error, not a local cache miss.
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

/** Persist only after the passkey opened a verified version. */
export async function rememberIdentity(
  deps: ViewerDeps,
  relicId: string,
  version: number,
  identity: UnlockedIdentity
): Promise<void> {
  const kek = takeResumeKek(identity);
  if (kek === undefined || typeof globalThis.indexedDB === 'undefined') return;
  const seed = await gateSeed(deps, relicId, version, identity.credentialId);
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
      additionalData: context(
        deps,
        relicId,
        identity.identityId,
        identity.credentialId
      ),
    }
  );
  const record: ResumeRecord = {
    relicId: recordKey(relicId, identity.identityId),
    identityId: identity.identityId,
    credentialId: identity.credentialId,
    localKey,
    nonce,
    ciphertext,
    revision: crypto.randomUUID(),
  };
  await recordOperation('readwrite', (store) => {
    store.put(record);
    const legacy = store.get(relicId);
    legacy.onsuccess = () => {
      if (readField(legacy.result, 'identityId') === identity.identityId) {
        store.delete(relicId);
      }
    };
  });
}

/** A cached identity is usable only after this version's live access check. */
export async function resumeIdentity(
  deps: ViewerDeps,
  relicId: string,
  version: number,
  state: IdentityStateJSON
): Promise<UnlockedIdentity | undefined> {
  const identity = state.identity;
  if (identity === null) return undefined;
  const value = await readRecord(relicId, identity.identity_id);
  if (value === undefined) return undefined;
  if (
    !validRecord(
      value,
      recordKey(relicId, identity.identity_id),
      identity.identity_id
    ) ||
    typeof value.revision !== 'string' ||
    !identity.credentials.some(
      (item) => item.credential_id === value.credentialId
    )
  ) {
    await forgetIfUnchanged(relicId, identity.identity_id, value);
    return undefined;
  }
  // Do not turn a network error or server refusal into an offline unlock.
  const seed = await gateSeed(deps, relicId, version, value.credentialId);
  try {
    const kek = await crypto.subtle.unwrapKey(
      'raw',
      value.ciphertext,
      await wrappingKey(value.localKey, seed),
      {
        name: 'AES-GCM',
        iv: new Uint8Array(value.nonce),
        additionalData: context(
          deps,
          relicId,
          identity.identity_id,
          value.credentialId
        ),
      },
      'AES-GCM',
      false,
      ['decrypt']
    );
    const keys = await decryptIdentityBundle(
      kek,
      boundBundle(identity, value.credentialId),
      identity.identity_id,
      decodeBase64url(value.credentialId)
    );
    return await unlockedFrom(
      keys,
      identity.identity_id,
      identity.email,
      value.credentialId
    );
  } catch {
    await forgetIfUnchanged(relicId, identity.identity_id, value);
    return undefined;
  }
}
