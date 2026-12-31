/**
 * This browser's own keys, and what they do in place of a passkey
 * (docs/plans/authorized-browsers 3.9).
 *
 * The signing and ECDH keys are generated non-extractable and live in
 * IndexedDB, one record per profile. The owner's identity bundle is never
 * stored here: the service holds it sealed to these keys, so removing the
 * browser there takes the identity away.
 */

import {
  type BrowserAssertionJSON,
  type BrowserAssertionPurpose,
  type BrowserEnrollRequestJSON,
  browserIdOf,
  encodeBase64url,
  type Holder,
  type HpkeRecipient,
  signStatement,
  statementBytes,
} from '@relic/format/private';
import { plainLabel } from '../comments.ts';
import type { ViewerDeps } from '../viewer.ts';
import {
  type BrowserKeyState,
  browserMarker,
  setBrowserMarker,
} from './browser-marker.ts';
import { h } from './fingerprint-input.ts';
import {
  nowMs,
  PrivateRequestError,
  postJson,
  readField,
  requestFailure,
} from './keys.ts';

/** This browser's keys, and where its authorization stands. */
export interface BrowserKeyRecord {
  readonly browserId: string;
  readonly label: string;
  readonly state: BrowserKeyState;
  readonly kem: CryptoKeyPair;
  readonly sig: CryptoKeyPair;
  readonly kemPublicKey: Uint8Array;
  readonly sigPublicKey: Uint8Array;
  /** While pending: the request the owner approves. */
  readonly enrollmentId?: string;
  readonly expiresAt?: string;
  /** Once active: the owner this browser signs as. */
  readonly identityId?: string;
  readonly email?: string;
}

export interface BrowserKeyStore {
  /** A synchronous answer to "is there a key here", without opening it. */
  marker(): BrowserKeyState | undefined;
  read(): Promise<BrowserKeyRecord | undefined>;
  write(record: BrowserKeyRecord): Promise<void>;
  remove(): Promise<void>;
}

/** This browser will not keep a key: a private window, or storage turned off. */
export class BrowserStorageError extends Error {
  override readonly name = 'BrowserStorageError';
}

const DATABASE = 'relik-browser-key';
const STORE = 'key';
const RECORD = 'current';

function settled<T>(request: IDBRequest<T>): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
  return promise;
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  let database: IDBDatabase | undefined;
  try {
    const open = indexedDB.open(DATABASE, 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore(STORE);
    };
    database = await settled(open);
    const transaction = database.transaction(STORE, mode);
    const done = Promise.withResolvers<void>();
    transaction.oncomplete = () => done.resolve();
    transaction.onabort = () => done.reject(transaction.error);
    transaction.onerror = () => done.reject(transaction.error);
    const [result] = await Promise.all([
      settled(run(transaction.objectStore(STORE))),
      done.promise,
    ]);
    return result;
  } catch {
    throw new BrowserStorageError('this browser cannot keep a key');
  } finally {
    database?.close();
  }
}

function isBrowserKeyRecord(value: unknown): value is BrowserKeyRecord {
  const state = readField(value, 'state');
  return (
    typeof readField(value, 'browserId') === 'string' &&
    typeof readField(value, 'label') === 'string' &&
    (state === 'pending' || state === 'active') &&
    readField(readField(value, 'kem'), 'privateKey') !== undefined &&
    readField(readField(value, 'sig'), 'privateKey') !== undefined &&
    readField(value, 'kemPublicKey') instanceof Uint8Array &&
    readField(value, 'sigPublicKey') instanceof Uint8Array
  );
}

const indexedDbStore: BrowserKeyStore = {
  marker: browserMarker,
  async read() {
    const value: unknown = await withStore('readonly', (store) =>
      store.get(RECORD)
    );
    if (isBrowserKeyRecord(value)) return value;
    // The browser cleared the database and left the marker.
    if (browserMarker() !== undefined) setBrowserMarker(undefined);
    return undefined;
  },
  async write(record) {
    await withStore('readwrite', (store) => store.put(record, RECORD));
    try {
      setBrowserMarker(record.state);
    } catch {
      throw new BrowserStorageError('this browser cannot keep a key');
    }
    // Best effort: a refusal changes nothing that is promised here.
    void navigator.storage?.persist?.().catch(() => false);
  },
  async remove() {
    await withStore('readwrite', (store) => store.delete(RECORD));
    setBrowserMarker(undefined);
  },
};

export function browserKeyStoreOf(deps: ViewerDeps): BrowserKeyStore {
  return deps.browserKeys ?? indexedDbStore;
}

/** Whether this browser has been authorized. Never opens the key. */
export function isAuthorizedBrowser(deps: ViewerDeps): boolean {
  return browserKeyStoreOf(deps).marker() === 'active';
}

/** The authorized browser this is, if it is one. */
export async function currentBrowser(
  deps: ViewerDeps
): Promise<BrowserKeyRecord | undefined> {
  if (!isAuthorizedBrowser(deps)) return undefined;
  const record = await browserKeyStoreOf(deps).read();
  return record?.state === 'active' ? record : undefined;
}

/** Deletes this browser's keys, after it was removed or removed itself. */
export async function forgetBrowser(deps: ViewerDeps): Promise<void> {
  await browserKeyStoreOf(deps).remove();
}

const LABEL_BYTES = 64;

/**
 * A name fit to sign and to show: no control or reordering characters, one
 * line, at most 64 UTF-8 bytes. Empty when nothing readable is left.
 */
export function browserLabel(text: string): string {
  const plain = plainLabel(text)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let out = '';
  let bytes = 0;
  for (const char of plain) {
    bytes += new TextEncoder().encode(char).length;
    if (bytes > LABEL_BYTES) break;
    out += char;
  }
  return out.trim();
}

/** What this browser calls itself, from its user agent. */
export function defaultBrowserLabel(userAgent: string): string {
  const system = /iPhone/.test(userAgent)
    ? 'iPhone'
    : /iPad/.test(userAgent)
      ? 'iPad'
      : /Android/.test(userAgent)
        ? 'Android'
        : /Mac OS X/.test(userAgent)
          ? 'macOS'
          : /Windows/.test(userAgent)
            ? 'Windows'
            : /Linux/.test(userAgent)
              ? 'Linux'
              : undefined;
  const browser = /Edg\//.test(userAgent)
    ? 'Edge'
    : /Firefox\/|FxiOS\//.test(userAgent)
      ? 'Firefox'
      : /Chrome\/|CriOS\//.test(userAgent)
        ? 'Chrome'
        : /Version\/.*Safari\//.test(userAgent)
          ? 'Safari'
          : // A bare WKWebView, as inside a terminal or an app.
            /AppleWebKit\//.test(userAgent)
            ? 'WebKit'
            : 'A browser';
  return system === undefined ? browser : `${browser} on ${system}`;
}

/** Fresh non-extractable keys for a browser that is about to ask. */
export async function generateBrowserKey(
  label: string
): Promise<BrowserKeyRecord> {
  if (globalThis.crypto?.subtle === undefined) {
    throw new BrowserStorageError('this page has no cryptography');
  }
  const kem = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );
  const sig = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify']
  );
  const kemPublicKey = new Uint8Array(
    await crypto.subtle.exportKey('raw', kem.publicKey)
  );
  const sigPublicKey = new Uint8Array(
    await crypto.subtle.exportKey('raw', sig.publicKey)
  );
  return {
    browserId: await browserIdOf(kemPublicKey, sigPublicKey),
    label,
    state: 'pending',
    kem,
    sig,
    kemPublicKey,
    sigPublicKey,
  };
}

/** The holder an identity bundle is sealed to. */
export function browserHolder(record: BrowserKeyRecord): Holder {
  return {
    kind: 'browser',
    id: record.browserId,
    kemPublicKey: record.kemPublicKey,
  };
}

/** Opens what is sealed to this browser, without the private key leaving it. */
export function browserRecipient(record: BrowserKeyRecord): HpkeRecipient {
  return {
    publicKey: record.kemPublicKey,
    dh: async (peer) => {
      const key = await crypto.subtle.importKey(
        'raw',
        new Uint8Array(peer),
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      );
      return new Uint8Array(
        await crypto.subtle.deriveBits(
          { name: 'ECDH', public: key },
          record.kem.privateKey,
          256
        )
      );
    },
  };
}

function signWithBrowser(
  record: BrowserKeyRecord,
  bytes: Uint8Array
): Promise<string> {
  return signStatement(
    async (message) =>
      new Uint8Array(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          record.sig.privateKey,
          new Uint8Array(message)
        )
      ),
    bytes
  );
}

/** What a browser assertion answers. */
export interface BrowserAssertionRequest {
  readonly purpose: BrowserAssertionPurpose;
  /** base64url of 32 bytes: the attestation challenge, or the server's. */
  readonly challenge: string;
  /** Defaults to the owner this browser was authorized for. */
  readonly identityId?: string;
}

/** The assertion this record signs, with no session check of its own. */
export async function assertWithBrowser(
  deps: ViewerDeps,
  record: BrowserKeyRecord,
  request: BrowserAssertionRequest
): Promise<BrowserAssertionJSON> {
  const identityId = request.identityId ?? record.identityId;
  if (identityId === undefined) {
    throw new PrivateRequestError('browser_sign_in_failed', 0);
  }
  const statement = {
    at: nowMs(deps),
    browser_id: record.browserId,
    challenge: request.challenge,
    identity_id: identityId,
    origin: new URL(deps.serviceOrigin).origin,
    purpose: request.purpose,
  };
  return {
    browser_id: record.browserId,
    statement,
    signature: await signWithBrowser(
      record,
      statementBytes('browser_assertion', statement)
    ),
  };
}

/** Proves the new keys to the service and saves them as pending. */
export async function enrollBrowser(
  deps: ViewerDeps,
  label: string,
  signal?: AbortSignal
): Promise<BrowserKeyRecord> {
  const fresh = await generateBrowserKey(label);
  const store = browserKeyStoreOf(deps);
  // Saved before the service hears of it: a browser that cannot keep the key
  // must not leave a request somebody could approve.
  await store.write(fresh);
  const statement = {
    at: nowMs(deps),
    browser_id: fresh.browserId,
    label,
  };
  const body = await postJson(
    deps,
    '/api/browsers/enrollments',
    {
      kem_public_key: encodeBase64url(fresh.kemPublicKey),
      sig_public_key: encodeBase64url(fresh.sigPublicKey),
      label,
      proof: {
        statement,
        signature: await signWithBrowser(
          fresh,
          statementBytes('browser_enroll', statement)
        ),
      },
    } satisfies BrowserEnrollRequestJSON,
    signal
  );
  const enrollmentId = readField(body, 'enrollment_id');
  const expiresAt = readField(body, 'expires_at');
  if (
    typeof enrollmentId !== 'string' ||
    typeof expiresAt !== 'string' ||
    readField(body, 'browser_id') !== fresh.browserId
  ) {
    throw new PrivateRequestError('invalid_enrollment', 0);
  }
  const pending = { ...fresh, enrollmentId, expiresAt };
  await store.write(pending);
  return pending;
}

/** The owner a browser's sign-in answered for. */
export interface BrowserSignedIn {
  readonly email: string;
  readonly identityId: string;
}

/**
 * Signs this browser in with its key, setting the session cookie. Returns the
 * owner's address. The service names the owner's identity to a browser it
 * still knows; the stored one covers a removed browser, which must still sign
 * to be told so.
 */
export async function signInBrowser(
  deps: ViewerDeps,
  record: BrowserKeyRecord
): Promise<BrowserSignedIn> {
  const options = await postJson(deps, '/api/auth/browser/options', {
    browser_id: record.browserId,
  });
  const challenge = readField(options, 'challenge');
  const named = readField(options, 'identity_id');
  const identityId = typeof named === 'string' ? named : record.identityId;
  if (typeof challenge !== 'string' || identityId === undefined) {
    throw new PrivateRequestError('browser_sign_in_failed', 0);
  }
  const body = await postJson(deps, '/api/auth/browser', {
    assertion: await assertWithBrowser(deps, record, {
      purpose: 'sign_in',
      challenge,
      identityId,
    }),
  });
  const email = readField(body, 'email');
  if (typeof email !== 'string' || email.length === 0) {
    throw new PrivateRequestError('browser_sign_in_failed', 0);
  }
  return { email, identityId };
}

/** Where this browser's session stands after `ensureBrowserSession`. */
export type BrowserSession =
  | {
      readonly kind: 'signed_in';
      readonly email: string;
      readonly browserId: string;
      readonly identityId: string;
    }
  /** Not an authorized browser. */
  | { readonly kind: 'none' }
  /** Somebody signed in as a different address here. Left as it is. */
  | { readonly kind: 'other_account'; readonly email: string }
  /** The owner removed this browser. Its keys are now deleted. */
  | { readonly kind: 'removed' }
  /**
   * Browser sign-in is switched off. The key is kept, and a passkey or email
   * session here carries on as anybody's would.
   */
  | { readonly kind: 'unavailable' };

async function openSession(deps: ViewerDeps): Promise<BrowserSession> {
  const record = await currentBrowser(deps);
  if (record === undefined) return { kind: 'none' };
  const response = await deps.fetch(`${deps.serviceOrigin}/api/auth/session`);
  if (!response.ok) throw await requestFailure(response);
  const session: unknown = await response.json();
  const email = readField(session, 'email');
  if (typeof email === 'string' && email.length > 0) {
    if (
      readField(session, 'browser_id') === record.browserId &&
      record.identityId !== undefined
    ) {
      return {
        kind: 'signed_in',
        email,
        browserId: record.browserId,
        identityId: record.identityId,
      };
    }
    if (email.toLowerCase() !== record.email?.toLowerCase()) {
      return { kind: 'other_account', email };
    }
  }
  try {
    const signedIn = await signInBrowser(deps, record);
    return { kind: 'signed_in', browserId: record.browserId, ...signedIn };
  } catch (error) {
    if (
      error instanceof PrivateRequestError &&
      error.code === 'browser_revoked'
    ) {
      await forgetBrowser(deps);
      return { kind: 'removed' };
    }
    if (
      error instanceof PrivateRequestError &&
      error.code === 'browser_auth_unavailable'
    ) {
      return { kind: 'unavailable' };
    }
    throw error;
  }
}

const opening = new WeakMap<ViewerDeps, Promise<BrowserSession>>();

/**
 * Make this page's session this browser's own, signing in with its key if it
 * is not. A visitor with no key costs nothing. Concurrent callers share one
 * sign-in.
 */
export function ensureBrowserSession(
  deps: ViewerDeps
): Promise<BrowserSession> {
  let running = opening.get(deps);
  if (running === undefined) {
    running = openSession(deps).finally(() => opening.delete(deps));
    opening.set(deps, running);
  }
  return running;
}

/**
 * Says, over whatever page found out, that the owner removed this browser. It
 * sits outside `body`, which pages replace as they draw.
 */
export function announceRemoved(): void {
  const dialog = h(
    'dialog',
    { class: 'sheet', 'data-browser-removed': true },
    h(
      'div',
      { class: 'sheet-body' },
      h('h2', {}, 'This browser was removed'),
      h(
        'p',
        {},
        'It can\u2019t open your private reliks or act as you any more. Its key is deleted from this browser.'
      ),
      h(
        'div',
        { class: 'sheet-actions' },
        h(
          'button',
          {
            type: 'button',
            class: 'action primary',
            onclick: () => dialog.remove(),
          },
          'Close'
        )
      )
    )
  );
  document.documentElement.appendChild(dialog);
  dialog.showModal();
}

/**
 * The one confirmation an authorized browser shows where a passkey sheet would
 * have been: the action, the address, and a button. Resolves false when
 * dismissed.
 */
export function confirmInBrowser(
  action: { readonly title: string; readonly button: string },
  address: string,
  signal?: AbortSignal
): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const confirm = h(
    'button',
    { type: 'button', class: 'action primary', 'data-confirm': true },
    action.button
  );
  const cancel = h(
    'button',
    { type: 'button', class: 'action', 'data-cancel': true },
    'Cancel'
  );
  const dialog = h(
    'dialog',
    {
      class: 'sheet is-patina',
      'data-browser-confirm': true,
      'aria-labelledby': 'browser-confirm-title',
    },
    h(
      'div',
      { class: 'sheet-body' },
      h('h2', { id: 'browser-confirm-title' }, action.title),
      h(
        'p',
        { class: 'sheet-fine' },
        `You are doing this as ${plainLabel(address)}, from an authorized browser.`
      ),
      h('div', { class: 'sheet-actions' }, confirm, cancel)
    )
  );
  let answered = false;
  const answer = (value: boolean): void => {
    if (answered) return;
    answered = true;
    signal?.removeEventListener('abort', abort);
    dialog.close();
    dialog.remove();
    resolve(value);
  };
  const abort = (): void => answer(false);
  confirm.addEventListener('click', () => answer(true));
  cancel.addEventListener('click', () => answer(false));
  // Escape closes the dialog without a button.
  dialog.addEventListener('close', () => answer(false));
  signal?.addEventListener('abort', abort);
  document.body.appendChild(dialog);
  dialog.showModal();
  if (signal?.aborted) abort();
  return promise;
}
