/**
 * Making and managing public copies (`docs/plans/public-copy` section 3.7).
 *
 * The open version is encrypted again under a fresh key into Blob storage, the
 * owner taps a passkey once over that exact ciphertext, and only then does
 * anything go to the service: create, PUT, cover, complete. A cancelled tap
 * therefore sends no create and no storage request. The key leaves this page
 * once, at `complete`.
 */

import {
  deriveRendererClass,
  encryptedSize,
  encryptRelicStream,
  generateKey,
  generateRelicId,
  type RendererClass,
  Sha256,
} from '@relic/format';
import {
  encodeBase64url,
  keyCommitment,
  ownerPublishBodySha256,
} from '@relic/format/private';
import { ContentStoreError } from '../content.ts';
import type { CoverPreview } from '../publish-cover.ts';
import type { xhrUpload } from '../publish-view.ts';
import type { ReadyView, ViewerDeps } from '../viewer.ts';
import { ciphertextBlob } from './ciphertext-blob.ts';
import {
  PrivateApiError,
  privateApi,
  problemMessage,
} from './fingerprint-input.ts';
import { nowMs, PrivateRequestError } from './keys.ts';
import { privateKeysOf } from './ops.ts';
import { rekeyFolder } from './rekey-folder.ts';

/** Live copies one original may have. The service enforces it. */
export const PUBLIC_COPY_LIMIT = 20;

/** One live copy, as the owner's list carries it. */
export interface PublicCopyEntry {
  readonly relic_id: string;
  readonly url: string;
  readonly version: number;
  readonly title: string | null;
  readonly indexed: boolean;
  readonly created_at: string;
}

export interface MadePublicCopy {
  readonly relicId: string;
  readonly url: string;
  readonly indexed: boolean;
  /** False when a cover was approved and could not be stored. */
  readonly coverSaved: boolean;
}

/** 0 encrypting, 1 waiting for the passkey, 2 uploading, 3 finishing. */
export type CopyStep = 0 | 1 | 2 | 3;

export class PublicCopyFailure extends Error {
  override readonly name = 'PublicCopyFailure';

  constructor(
    /** `tap` and `cancelled` mean the person stopped it. */
    readonly reason: 'tap' | 'cancelled' | 'failed',
    message: string,
    /** `resume` repeats the failed request; `restart` begins again with a new tap. */
    readonly retry?: 'resume' | 'restart'
  ) {
    super(message);
  }
}

export interface PublicCopyOptions {
  readonly deps: ViewerDeps;
  readonly originId: string;
  /** The version being copied, already decrypted. */
  readonly view: ReadyView;
  readonly title: string | null;
  readonly indexed: boolean;
  /** The exact image the owner saw, or null for the standard card. */
  readonly cover: CoverPreview | null;
  onStep(step: CopyStep): void;
  onUpload(percent: number): void;
  readonly upload?: typeof xhrUpload;
}

export interface PublicCopyMaker {
  /** Makes the copy. After a failure with `retry`, call it again. */
  make(): Promise<MadePublicCopy>;
  cancel(): void;
}

interface Pending {
  readonly copyId: string;
  readonly key: Uint8Array;
  readonly blob: Blob;
  readonly token: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly uploadExpiresAt: number;
  stage: 'upload' | 'cover' | 'complete';
  sent: number;
  coverSaved: boolean;
}

/** The size the copy declares: a folder's manifest and files, or the file. */
export function publicCopySize(view: ReadyView): number {
  return view.folder?.whole.size ?? view.content.size;
}

function rendererClassOf(view: ReadyView): RendererClass {
  if (view.folder) return 'folder';
  if (view.documentKind) return 'document';
  const { route } = view;
  if (route === 'spreadsheet' || route === 'model' || route === 'otio') {
    return route;
  }
  return deriveRendererClass(view.content.head, view.filename);
}

async function* blobChunks(
  blob: Blob,
  signal: AbortSignal
): AsyncGenerator<Uint8Array> {
  const reader = blob.stream().getReader();
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) return;
      yield next.value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** Ciphertext stays in Blob storage; neither side is ever one array. */
function encryptVersion(
  view: ReadyView,
  key: Uint8Array,
  signal: AbortSignal
): Promise<{ blob: Blob; digest: string }> {
  const { folder, content } = view;
  if (folder) return rekeyFolder(folder.header, folder.whole, key);
  return ciphertextBlob(
    encryptRelicStream({
      key,
      size: content.size,
      filename: view.filename,
      mimetype: view.declaredMimetype,
      chunks: blobChunks(content.blob('application/octet-stream'), signal),
    })
  );
}

async function coverFields(cover: CoverPreview) {
  const bytes = await cover.blob.arrayBuffer();
  return {
    kind: cover.kind,
    type: cover.type,
    sha256: new Sha256().update(new Uint8Array(bytes)).hex(),
    bytes: bytes.byteLength,
  };
}

function codeOf(error: unknown): string | undefined {
  return error instanceof PrivateApiError ||
    error instanceof PrivateRequestError
    ? error.code
    : undefined;
}

/** The sentence a refused copy action shows. */
export function copyProblem(error: unknown): string {
  if (error instanceof PrivateRequestError) {
    return error.code === 'ceremony_cancelled'
      ? 'The passkey prompt was cancelled. Nothing was changed.'
      : problemMessage(new PrivateApiError(error.status, error.code));
  }
  return problemMessage(error);
}

function refused(error: unknown): PublicCopyFailure {
  const code = codeOf(error);
  if (code === 'relic_removed') {
    return new PublicCopyFailure(
      'failed',
      'The original was removed while the copy was being made, so the copy was removed too.'
    );
  }
  if (code === 'relic_expired') {
    return new PublicCopyFailure(
      'failed',
      'The original has expired, so no copy was made.'
    );
  }
  return new PublicCopyFailure(
    'failed',
    copyProblem(error),
    code === 'relic_id_collision' || code === undefined ? 'restart' : undefined
  );
}

/** Check the service's answer and its signed PUT before any byte is sent. */
function uploadTarget(
  value: unknown,
  copyId: string,
  size: number,
  serviceOrigin: string,
  now: number
): Pick<Pending, 'token' | 'url' | 'headers' | 'uploadExpiresAt'> {
  const invalid = () =>
    new PublicCopyFailure(
      'failed',
      'The service sent an answer Relik could not use. Nothing was uploaded.'
    );
  if (typeof value !== 'object' || value === null) throw invalid();
  const answer = value as Record<string, unknown>;
  const headers = answer['upload_headers'];
  const token = answer['copy_token'];
  const uploadExpiresAt = Date.parse(String(answer['upload_expires_at']));
  if (
    answer['relic_id'] !== copyId ||
    answer['upload_method'] !== 'PUT' ||
    typeof token !== 'string' ||
    token.length === 0 ||
    typeof answer['upload_url'] !== 'string' ||
    !(uploadExpiresAt > now) ||
    typeof headers !== 'object' ||
    headers === null
  ) {
    throw invalid();
  }
  let url: URL;
  try {
    url = new URL(answer['upload_url']);
  } catch {
    throw invalid();
  }
  const signed = headers as Record<string, unknown>;
  const expiry = answer['relic_expires_at'];
  const customTime = signed['x-goog-custom-time'];
  if (
    (url.origin !== new URL(serviceOrigin).origin &&
      !(
        url.protocol === 'https:' &&
        url.hostname === 'storage.googleapis.com' &&
        url.port === ''
      )) ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== '' ||
    decodeURIComponent(url.pathname.split('/').pop() ?? '') !== copyId ||
    signed['content-length'] !== String(size) ||
    Object.keys(signed).some(
      (name) => name !== 'content-length' && name !== 'x-goog-custom-time'
    ) ||
    (expiry === null
      ? customTime !== undefined
      : typeof expiry !== 'string' ||
        customTime !== new Date(expiry).toISOString())
  ) {
    throw invalid();
  }
  return {
    token,
    url: url.href,
    // The browser derives the content length from the body itself.
    headers:
      typeof customTime === 'string'
        ? { 'x-goog-custom-time': customTime }
        : {},
    uploadExpiresAt,
  };
}

export function createPublicCopyMaker(
  options: PublicCopyOptions
): PublicCopyMaker {
  const { deps, view, originId, cover } = options;
  const abort = new AbortController();
  const { signal } = abort;
  let pending: Pending | undefined;
  let running = false;

  const drop = (): void => {
    pending?.key.fill(0);
    pending = undefined;
  };
  const expired = (): PublicCopyFailure => {
    drop();
    return new PublicCopyFailure(
      'failed',
      'The upload took too long and its time ran out. Starting again makes a new link and needs your passkey once more.',
      'restart'
    );
  };

  /** Encrypt, tap, create. Nothing is kept unless the service made the copy. */
  async function start(key: Uint8Array): Promise<Pending> {
    const size = publicCopySize(view);
    if (size === 0) {
      throw new PublicCopyFailure(
        'failed',
        'An empty file cannot be made public.'
      );
    }
    const copyId = generateRelicId();
    options.onStep(0);
    let sealed: { blob: Blob; digest: string };
    try {
      sealed = await encryptVersion(view, key, signal);
    } catch (error) {
      signal.throwIfAborted();
      console.error('relik: public copy encryption failed:', error);
      throw new PublicCopyFailure(
        'failed',
        error instanceof ContentStoreError ||
          error instanceof DOMException ||
          error instanceof TypeError ||
          error instanceof RangeError
          ? 'This browser could not hold a file this large. Nothing was sent. Try again on a computer with more free memory or disk.'
          : 'This version could not be encrypted. Nothing was sent.'
      );
    }
    signal.throwIfAborted();
    const { blob, digest } = sealed;
    if (blob.size !== encryptedSize(size)) {
      throw new PublicCopyFailure(
        'failed',
        'This version could not be encrypted. Nothing was sent.'
      );
    }
    const commitment = await keyCommitment({
      relicId: copyId,
      version: 1,
      key,
    });
    const body = {
      copy_id: copyId,
      version: view.version,
      renderer_class: rendererClassOf(view),
      declared_size_bytes: size,
      declared_ciphertext_bytes: blob.size,
      ciphertext_sha256: digest,
      key_commitment: commitment,
      title: options.title,
      indexed: options.indexed,
      cover: cover === null ? null : await coverFields(cover),
    };
    const bodyHash = await ownerPublishBodySha256(body, 'attestation');
    options.onStep(1);
    let attestation: unknown;
    try {
      const tapped = await privateKeysOf(deps).attest(
        deps,
        {
          purpose: 'public_copy',
          relicId: originId,
          build: (identityId) => [
            {
              kind: 'public_copy',
              statement: {
                at: nowMs(deps),
                body_sha256: bodyHash,
                ciphertext_sha256: digest,
                copy_id: copyId,
                key_commitment: commitment,
                owner_identity_id: identityId,
                relic_id: originId,
                version: view.version,
              },
            },
          ],
        },
        signal
      );
      attestation = tapped.bundle;
    } catch (error) {
      signal.throwIfAborted();
      if (codeOf(error) === 'ceremony_cancelled') {
        throw new PublicCopyFailure(
          'tap',
          'The passkey prompt was cancelled. Nothing was sent.'
        );
      }
      throw refused(error);
    }
    signal.throwIfAborted();
    let answer: unknown;
    try {
      answer = await privateApi<unknown>(
        deps,
        'POST',
        `/api/relics/${encodeURIComponent(originId)}/public-copies`,
        { ...body, attestation },
        signal
      );
    } catch (error) {
      signal.throwIfAborted();
      throw refused(error);
    }
    return {
      copyId,
      key,
      blob,
      ...uploadTarget(
        answer,
        copyId,
        blob.size,
        deps.serviceOrigin,
        nowMs(deps)
      ),
      stage: 'upload',
      sent: 0,
      coverSaved: cover === null,
    };
  }

  async function put(p: Pending): Promise<void> {
    if (nowMs(deps) >= p.uploadExpiresAt) throw expired();
    options.onStep(2);
    // The publish page's code is its own chunk, and only an upload needs it.
    const send =
      options.upload ?? (await import('../publish-view.ts')).xhrUpload;
    let status: number | undefined;
    try {
      status = await send(
        p.url,
        p.blob,
        (sent, total) => {
          p.sent = total > 0 ? Math.floor((sent / total) * 100) : 0;
          options.onUpload(p.sent);
        },
        p.headers,
        signal
      );
    } catch {
      status = undefined;
    }
    signal.throwIfAborted();
    if (status !== undefined && status >= 200 && status < 300) return;
    if (nowMs(deps) >= p.uploadExpiresAt) throw expired();
    throw new PublicCopyFailure(
      'failed',
      `The upload stopped at ${p.sent}%. The copy isn\u2019t public.`,
      'resume'
    );
  }

  /** The approved image, tried twice. Without it the copy gets the standard card. */
  async function sendCover(p: Pending, image: CoverPreview): Promise<void> {
    // Loaded on demand for the same reason as the upload above.
    const { uploadPublishCover } = await import('../publish-cover.ts');
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await uploadPublishCover(
        deps.serviceOrigin,
        p.copyId,
        p.token,
        image,
        deps.fetch
      );
      signal.throwIfAborted();
      if (result.status === 'uploaded') p.coverSaved = true;
      if (result.status !== 'unconfirmed') return;
    }
  }

  async function complete(p: Pending): Promise<MadePublicCopy> {
    options.onStep(3);
    let answer: { relic_id?: unknown; indexed?: unknown };
    try {
      answer = await privateApi(
        deps,
        'POST',
        `/api/relics/${p.copyId}/complete`,
        { copy_token: p.token, key: encodeBase64url(p.key) }
      );
    } catch (error) {
      const code = codeOf(error);
      const status = error instanceof PrivateApiError ? error.status : 0;
      if (code === 'relic_not_yet_published') p.stage = 'upload';
      else if (status !== 0 && status < 500 && status !== 429) {
        drop();
        throw refused(error);
      }
      throw new PublicCopyFailure(
        'failed',
        'Relik could not finish the copy. It isn\u2019t public yet.',
        'resume'
      );
    }
    if (answer.relic_id !== p.copyId) {
      drop();
      throw new PublicCopyFailure(
        'failed',
        'Relik could not confirm the copy. Check the list in Settings.'
      );
    }
    const made = {
      relicId: p.copyId,
      url: new URL(`/${p.copyId}`, deps.serviceOrigin).href,
      indexed: answer.indexed === true,
      coverSaved: p.coverSaved,
    };
    drop();
    return made;
  }

  return {
    async make() {
      if (running) throw new Error('a public copy is already being made');
      running = true;
      try {
        signal.throwIfAborted();
        if (pending === undefined) {
          const key = generateKey();
          try {
            pending = await start(key);
          } catch (error) {
            key.fill(0);
            throw error;
          }
        }
        const p = pending;
        signal.throwIfAborted();
        if (p.stage === 'upload') {
          await put(p);
          p.stage = 'cover';
        }
        if (p.stage === 'cover') {
          if (cover !== null) await sendCover(p, cover);
          p.stage = 'complete';
        }
        return await complete(p);
      } catch (error) {
        if (signal.aborted) {
          drop();
          throw new PublicCopyFailure(
            'cancelled',
            'Cancelled. No public copy was made.'
          );
        }
        throw error;
      } finally {
        running = false;
      }
    },
    cancel() {
      abort.abort();
      // A running `make` still reads the key; it drops it on the way out.
      if (!running) drop();
    },
  };
}

/** The live copies of one original. */
export async function listPublicCopies(
  deps: ViewerDeps,
  originId: string
): Promise<PublicCopyEntry[]> {
  const answer = await privateApi<{ copies?: unknown }>(
    deps,
    'GET',
    `/api/relics/${encodeURIComponent(originId)}/public-copies`
  );
  return Array.isArray(answer.copies)
    ? (answer.copies as PublicCopyEntry[])
    : [];
}

/** Revoking is the delete route on the copy: one tap over all of it. */
export async function revokePublicCopy(
  deps: ViewerDeps,
  copyId: string
): Promise<void> {
  const tapped = await privateKeysOf(deps).attest(deps, {
    purpose: 'delete',
    relicId: copyId,
    build: (identityId) => [
      {
        kind: 'delete',
        statement: {
          at: nowMs(deps),
          owner_identity_id: identityId,
          relic_id: copyId,
          versions: 'all',
        },
      },
    ],
  });
  await privateApi(deps, 'POST', `/api/relics/${copyId}/delete`, {
    attestation: tapped.bundle,
  });
}

export async function setPublicCopyIndexed(
  deps: ViewerDeps,
  copyId: string,
  indexed: boolean
): Promise<boolean> {
  const tapped = await privateKeysOf(deps).attest(deps, {
    purpose: 'public_copy_settings',
    relicId: copyId,
    build: (identityId) => [
      {
        kind: 'public_copy_settings',
        statement: {
          at: nowMs(deps),
          indexed,
          owner_identity_id: identityId,
          relic_id: copyId,
        },
      },
    ],
  });
  const answer = await privateApi<{ indexed?: unknown }>(
    deps,
    'POST',
    `/api/relics/${copyId}/public-settings`,
    { attestation: tapped.bundle }
  );
  return answer.indexed === true;
}
