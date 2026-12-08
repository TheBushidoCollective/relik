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

async function recordOperation(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest
): Promise<unknown> {
  const db = await database();
  if (db === undefined) return undefined;
  const { promise, resolve } = Promise.withResolvers<unknown>();
  try {
    const tx = db.transaction(STORE, mode);
    const request = operation(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = tx.onabort = () => resolve(undefined);
  } catch {
    resolve(undefined);
  }
  try {
    return await promise;
  } finally {
    db.close();
  }
}

export async function forgetRemembered(relicId: string): Promise<void> {
  await recordOperation('readwrite', (store) => store.delete(relicId));
}

function validRecord(value: unknown, relicId: string): value is ResumeRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<ResumeRecord>;
  return (
    record.relicId === relicId &&
    typeof record.identityId === 'string' &&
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
    !Number.isFinite(Date.parse(expires)) ||
    Date.parse(expires) <= (deps.now?.() ?? Date.now())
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
    relicId,
    identityId: identity.identityId,
    credentialId: identity.credentialId,
    localKey,
    nonce,
    ciphertext,
  };
  await recordOperation('readwrite', (store) => store.put(record));
}

/** A cached identity is usable only after this version's live access check. */
export async function resumeIdentity(
  deps: ViewerDeps,
  relicId: string,
  version: number,
  state: IdentityStateJSON
): Promise<UnlockedIdentity | undefined> {
  const value = await recordOperation('readonly', (store) =>
    store.get(relicId)
  );
  if (value === undefined) return undefined;
  if (
    !validRecord(value, relicId) ||
    state.identity?.identity_id !== value.identityId
  ) {
    await forgetRemembered(relicId);
    return undefined;
  }
  const identity = state.identity;
  if (
    !identity.credentials.some(
      (item) => item.credential_id === value.credentialId
    )
  ) {
    await forgetRemembered(relicId);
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
    await forgetRemembered(relicId);
    return undefined;
  }
}
