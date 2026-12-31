/**
 * A RelicStore backed by Google Cloud Storage.
 *
 * The server previously ran on `MemoryStore` in production, which meant a
 * relic existed only inside the instance that minted it. It did not survive a
 * new revision, a scale to zero, or a request routed to a sibling instance.
 * The ciphertext was durable the whole time; the row that made it reachable
 * was not, so publishing produced links that worked until they abruptly did
 * not.
 *
 * GCS rather than a database, because the deployment already has a bucket, an
 * attached identity, and no other stateful dependency. Adding one would mean
 * new infrastructure, new IAM, and a second thing to be down. The cost is that
 * a counter has to be built out of compare-and-swap instead of being handed to
 * us, which `consumeMint` does below with `ifGenerationMatch`.
 *
 * Every method here is a network call. That is a real latency cost against the
 * previous in-memory reads, and it is the price of the relic still being there
 * on the second request.
 */

import { normalizeEmail, type RendererClass } from '@relic/format';

import { gcsObjectName, sha256Hex } from './gcs.ts';
import { ProblemError } from './problems.ts';
import {
  type AbuseReport,
  type AccessEvent,
  type AccessRequestRow,
  type AddressOwnedRow,
  type AuthLinkRow,
  assertPublicRepublishUnlocked,
  bindRowOwner,
  fencedForRecipients,
  applyCommentPatch,
  type CommentedRelic,
  type CommentPatch,
  type CommentRow,
  type BrowserEnrollmentRow,
  type BrowserRecord,
  type DecisionRow,
  type DedupEntry,
  type DeviceEnrollmentRow,
  type DeviceRecord,
  type GrantRow,
  type InviteClaimIndex,
  type InviteRow,
  type LinkRow,
  type IdentityRecord,
  type KemHolder,
  looksLikeEmail,
  type MintLogEntry,
  normalizeIdentityRecord,
  type OptOutRow,
  type OwnedRelicRow,
  type OwnerBinding,
  type RecipientFence,
  withAuthorityMark,
  type PublicCopyIndexRow,
  type PasskeyRecord,
  type RelicCover,
  type RelicRow,
  type ReceiptRow,
  type SignatureRow,
  type SigningRequestRow,
  updateSigningStatus,
  type SettingsChangeRow,
  type RelicStore,
  type StateDoc,
  type SealRow,
  type SessionRow,
  type ShareRow,
  type SignInCodeBudgetRow,
  type SignInCodeRow,
  type Tombstone,
  type WebauthnChallengeRow,
  type WrapRow,
} from './store.ts';

export interface GcsStoreOptions {
  readonly bucket: string;
  /** Key prefix for metadata objects. Kept clear of the ciphertext prefix. */
  readonly prefix?: string;
  /** Prefix used by the ciphertext object store. */
  readonly ciphertextPrefix?: string;
  readonly getAccessToken: () => Promise<string>;
  readonly host?: string;
  readonly fetch?: typeof globalThis.fetch;
  /** Retries for a contended compare-and-swap. */
  readonly casAttempts?: number;
}

const DEFAULT_HOST = 'https://storage.googleapis.com';
/** Attempts for a state document another instance keeps rewriting. */
const STATE_CAS_ATTEMPTS = 8;

/** GCS takes about one write a second to one object name. */
class GcsWriteLimited extends Error {
  override readonly name = 'GcsWriteLimited';
}

/** A document plus the generation it was read at, for compare-and-swap. */
interface Versioned<T> {
  readonly value: T;
  readonly generation: string;
}
function toCommentRow(raw: CommentRow): CommentRow {
  return {
    id: raw.id,
    relicId: raw.relicId,
    author: raw.author,
    createdAt: raw.createdAt,
    ciphertext: raw.ciphertext,
    version: typeof raw.version === 'number' ? raw.version : undefined,
    addresses: typeof raw.addresses === 'string' ? raw.addresses : undefined,
    editedAt: typeof raw.editedAt === 'number' ? raw.editedAt : undefined,
    resolvedAt: typeof raw.resolvedAt === 'number' ? raw.resolvedAt : undefined,
    resolvedBy: typeof raw.resolvedBy === 'string' ? raw.resolvedBy : undefined,
  };
}

/**
 * The document one comment occupies in the bucket. Optional keys are
 * omitted rather than written as null, so an old reader and a fresh reader
 * agree on what absence means and legacy rows stay legacy rows.
 */
function commentDoc(row: CommentRow): Record<string, unknown> {
  return {
    id: row.id,
    relicId: row.relicId,
    author: row.author,
    createdAt: row.createdAt,
    ciphertext: row.ciphertext,
    ...(typeof row.version === 'number' ? { version: row.version } : {}),
    ...(typeof row.addresses === 'string' ? { addresses: row.addresses } : {}),
    ...(row.editedAt !== undefined ? { editedAt: row.editedAt } : {}),
    ...(row.resolvedAt !== undefined ? { resolvedAt: row.resolvedAt } : {}),
    ...(row.resolvedBy !== undefined ? { resolvedBy: row.resolvedBy } : {}),
  };
}

/** A day in milliseconds: the unit the lifecycle rule counts custom time in. */
const DAY_MS = 86_400_000;

/**
 * A pending copy is dated to its creation, so an abandoned upload is erased
 * whatever its original's lifetime.
 *
 * The `customTime` a relic's private and public-copy objects carry: its
 * expiry. The bucket's lifecycle rule erases an object one day after its
 * `customTime`, so those objects go one day after the relic expires. Undefined
 * for a link relic, whose objects never carry one.
 */
function customTimeOf(
  row: Pick<RelicRow, 'access' | 'expiresAt' | 'privateErasureAt'> &
    Partial<Pick<RelicRow, 'publicCopy' | 'publishedAt' | 'grantedAt'>>
): string | undefined {
  if (
    row.publicCopy !== undefined &&
    row.publicCopy.destroyedAt === undefined &&
    row.publishedAt === undefined &&
    row.grantedAt !== undefined
  ) {
    return new Date(row.grantedAt).toISOString();
  }
  if (row.access === 'private' && row.expiresAt === undefined) {
    // A private relik that once expired keeps its far-future erasure stamp.
    return row.privateErasureAt === undefined
      ? undefined
      : new Date(row.privateErasureAt).toISOString();
  }
  if (row.access === undefined || row.expiresAt === undefined) return undefined;
  return new Date(
    Math.max(row.expiresAt, row.privateErasureAt ?? row.expiresAt)
  ).toISOString();
}

function isoOrNone(epochMillis: number | undefined): string | undefined {
  return epochMillis === undefined
    ? undefined
    : new Date(epochMillis).toISOString();
}

/**
 * A `multipart/related` upload body. The metadata part carries the object's
 * name and `customTime`; the second part is the JSON payload. A media upload
 * has nowhere to put object metadata, so a `customTime` needs this form.
 */
function multipartBody(
  name: string,
  customTime: string,
  payload: string
): { readonly contentType: string; readonly body: string } {
  const boundary = `relic-${crypto.randomUUID()}`;
  const body = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify({ name, customTime }),
    `--${boundary}`,
    'Content-Type: application/json',
    '',
    payload,
    `--${boundary}--`,
    '',
  ].join('\r\n');
  return { contentType: `multipart/related; boundary=${boundary}`, body };
}

/** `m/identity-address/{sha256Hex(email)}.json`: the one identity holding an address. */
interface AddressPointer {
  readonly identityId: string;
  readonly email: string;
  readonly updatedAt: number;
}

export function gcsStore(options: GcsStoreOptions): RelicStore {
  const host = options.host ?? DEFAULT_HOST;
  const doFetch = options.fetch ?? globalThis.fetch;
  const prefix = (options.prefix ?? 'm').replace(/^\/+|\/+$/g, '');
  const casAttempts = options.casAttempts ?? 5;

  const key = (...parts: readonly string[]): string =>
    [prefix, ...parts].join('/');

  async function authorized(
    url: string,
    init: RequestInit = {}
  ): Promise<Response> {
    const token = await options.getAccessToken();
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    return doFetch(url, { ...init, headers });
  }

  /**
   * Read a document and the generation it was read at.
   *
   * A missing object is `undefined` rather than an error: "no such relic" is
   * an ordinary answer here, not a failure.
   */
  async function get<T>(name: string): Promise<Versioned<T> | undefined> {
    const url =
      `${host}/storage/v1/b/${encodeURIComponent(options.bucket)}` +
      `/o/${encodeURIComponent(name)}?alt=media`;

    const response = await authorized(url);
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new Error(
        `gcs get ${name} returned ${response.status}: ${await response.text()}`
      );
    }

    // The generation of the bytes just read. Writing back with it as a
    // precondition is what makes a read-modify-write safe against a concurrent
    // instance doing the same thing.
    const generation = response.headers.get('x-goog-generation') ?? '';
    return { value: (await response.json()) as T, generation };
  }

  /**
   * Write a document, optionally only if it is still at `generation`.
   *
   * `ifGenerationMatch=0` means "only if it does not exist", which is how a
   * create is distinguished from an overwrite. A `customTime` goes through a
   * multipart upload. An overwrite without one clears it, so every write of a
   * private object passes it again.
   */
  async function put(
    name: string,
    body: unknown,
    generation?: string,
    customTime?: string
  ): Promise<boolean> {
    const payload = JSON.stringify(body);
    const params = new URLSearchParams({
      uploadType: customTime === undefined ? 'media' : 'multipart',
    });
    if (customTime === undefined) {
      params.set('name', name);
    }
    if (generation !== undefined) {
      params.set('ifGenerationMatch', generation);
    }

    const url =
      `${host}/upload/storage/v1/b/${encodeURIComponent(options.bucket)}/o` +
      `?${params.toString()}`;

    const request =
      customTime === undefined
        ? { contentType: 'application/json', body: payload }
        : multipartBody(name, customTime, payload);
    const response = await authorized(url, {
      method: 'POST',
      headers: { 'content-type': request.contentType },
      body: request.body,
    });

    // Somebody else wrote first. The caller decides whether to retry or to
    // treat losing the race as the answer.
    if (response.status === 412) return false;

    if (!response.ok) {
      const message = `gcs put ${name} returned ${response.status}: ${await response.text()}`;
      throw response.status === 429
        ? new GcsWriteLimited(message)
        : new Error(message);
    }
    return true;
  }

  async function remove(name: string, generation?: string): Promise<boolean> {
    const params = new URLSearchParams();
    if (generation !== undefined) {
      params.set('ifGenerationMatch', generation);
    }
    const qs = params.toString();
    const url =
      `${host}/storage/v1/b/${encodeURIComponent(options.bucket)}` +
      `/o/${encodeURIComponent(name)}${qs ? `?${qs}` : ''}`;
    const response = await authorized(url, { method: 'DELETE' });
    if (
      generation !== undefined &&
      (response.status === 412 || response.status === 404)
    ) {
      return false;
    }
    if (!response.ok && response.status !== 404) {
      throw new Error(`gcs delete ${name} returned ${response.status}`);
    }
    return true;
  }

  async function mapConcurrent<TIn, TOut>(
    items: readonly TIn[],
    limit: number,
    fn: (item: TIn) => Promise<TOut>
  ): Promise<TOut[]> {
    const results: TOut[] = new Array(items.length);
    let nextIndex = 0;
    const workerCount = Math.min(limit, items.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= items.length) break;
        const item = items[index];
        if (item !== undefined) {
          results[index] = await fn(item);
        }
      }
    });
    await Promise.all(workers);
    return results;
  }

  /** Every object under a prefix, following pagination to the end. */
  async function list<T>(
    under: string,
    concurrency = 16
  ): Promise<readonly T[]> {
    const names: string[] = [];
    let pageToken: string | undefined;

    do {
      const params = new URLSearchParams({ prefix: under });
      if (pageToken !== undefined) params.set('pageToken', pageToken);

      const url =
        `${host}/storage/v1/b/${encodeURIComponent(options.bucket)}/o` +
        `?${params.toString()}`;

      const response = await authorized(url);
      if (!response.ok) {
        throw new Error(`gcs list ${under} returned ${response.status}`);
      }

      const body = (await response.json()) as {
        items?: readonly { name: string }[];
        nextPageToken?: string;
      };
      for (const item of body.items ?? []) names.push(item.name);
      pageToken = body.nextPageToken;
    } while (pageToken !== undefined);

    const docs = await mapConcurrent(names, concurrency, (name) =>
      get<T>(name)
    );
    return docs
      .filter((d): d is Versioned<T> => d !== undefined)
      .map((d) => d.value);
  }
  async function putMedia(
    name: string,
    body: Uint8Array,
    contentType: string
  ): Promise<void> {
    const params = new URLSearchParams({ uploadType: 'media', name });
    const url =
      `${host}/upload/storage/v1/b/${encodeURIComponent(options.bucket)}/o` +
      `?${params.toString()}`;

    const response = await authorized(url, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: body as unknown as BodyInit,
    });
    if (!response.ok) {
      throw new Error(
        `gcs put media ${name} returned ${response.status}: ${await response.text()}`
      );
    }
  }

  /** An object's metadata, or undefined when it does not exist. */
  async function metadata(name: string): Promise<
    | {
        readonly generation: string;
        readonly contentType?: string;
        readonly customTime?: string;
      }
    | undefined
  > {
    const response = await authorized(
      `${host}/storage/v1/b/${encodeURIComponent(options.bucket)}/o/${encodeURIComponent(name)}`
    );
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new Error(`gcs metadata ${name} returned ${response.status}`);
    }
    return (await response.json()) as {
      generation: string;
      contentType?: string;
      customTime?: string;
    };
  }

  /**
   * Writes an image together with its `customTime`, which a media upload
   * cannot carry. Returns the new generation, or undefined when `generation`
   * was given and the object is no longer at it.
   */
  async function writeImage(
    name: string,
    bytes: Uint8Array,
    contentType: string,
    customTime: string | undefined,
    generation?: string
  ): Promise<string | undefined> {
    const boundary = `relic-${crypto.randomUUID()}`;
    const head = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify({ name, contentType, customTime }),
      `--${boundary}`,
      `Content-Type: ${contentType}`,
      '',
      '',
    ].join('\r\n');
    const body = Buffer.concat([
      Buffer.from(head),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const params = new URLSearchParams({ uploadType: 'multipart' });
    if (generation !== undefined) params.set('ifGenerationMatch', generation);
    const response = await authorized(
      `${host}/upload/storage/v1/b/${encodeURIComponent(options.bucket)}/o?${params.toString()}`,
      {
        method: 'POST',
        headers: {
          'content-type': `multipart/related; boundary=${boundary}`,
        },
        body: body as unknown as BodyInit,
      }
    );
    if (
      generation !== undefined &&
      (response.status === 412 || response.status === 404)
    ) {
      return undefined;
    }
    if (!response.ok) {
      throw new Error(
        `gcs put image ${name} returned ${response.status}: ${await response.text()}`
      );
    }
    const written: unknown = await response.json();
    if (
      typeof written !== 'object' ||
      written === null ||
      !('generation' in written) ||
      typeof written.generation !== 'string'
    ) {
      throw new Error(`gcs put image ${name} returned no generation`);
    }
    return written.generation;
  }

  async function getMedia(name: string): Promise<Uint8Array | undefined> {
    const url =
      `${host}/storage/v1/b/${encodeURIComponent(options.bucket)}` +
      `/o/${encodeURIComponent(name)}?alt=media`;

    const response = await authorized(url);
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new Error(
        `gcs get media ${name} returned ${response.status}: ${await response.text()}`
      );
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async function listObjectNames(under: string): Promise<readonly string[]> {
    const names: string[] = [];
    let pageToken: string | undefined;

    do {
      const params = new URLSearchParams({ prefix: under });
      if (pageToken !== undefined) params.set('pageToken', pageToken);

      const url =
        `${host}/storage/v1/b/${encodeURIComponent(options.bucket)}/o` +
        `?${params.toString()}`;

      const response = await authorized(url);
      if (!response.ok) {
        throw new Error(`gcs list ${under} returned ${response.status}`);
      }

      const body = (await response.json()) as {
        items?: readonly { name: string }[];
        nextPageToken?: string;
      };
      for (const item of body.items ?? []) names.push(item.name);
      pageToken = body.nextPageToken;
    } while (pageToken !== undefined);

    return names;
  }

  /** The `customTime` a relic-scoped object carries, read from the relic row. */
  async function privateCustomTime(
    relicId: string
  ): Promise<string | undefined> {
    const row = await get<RelicRow>(key('relic', `${relicId}.json`));
    return row === undefined ? undefined : customTimeOf(row.value);
  }

  function signingCustomTime(row: RelicRow): string | undefined {
    if (row.access === 'private') return customTimeOf(row);
    return row.expiresAt === undefined
      ? undefined
      : new Date(row.expiresAt).toISOString();
  }

  async function liveSigningRow(id: string): Promise<RelicRow> {
    const [row, tomb] = await Promise.all([
      get<RelicRow>(key('relic', `${id}.json`)),
      get<Tombstone>(key('tomb', `${id}.json`)),
    ]);
    if (row === undefined || tomb !== undefined)
      throw new ProblemError('relic_removed');
    return row.value;
  }

  /** Rewrite only to clear a public deadline; otherwise PATCH forward, never earlier. */
  async function reconcileSigningTime(
    name: string,
    wanted: string | undefined
  ): Promise<void> {
    const url = `${host}/storage/v1/b/${encodeURIComponent(options.bucket)}/o/${encodeURIComponent(name)}`;
    for (let attempt = 0; attempt < casAttempts; attempt++) {
      const response = await authorized(url);
      if (response.status === 404) return;
      if (!response.ok)
        throw new Error(`gcs metadata ${name} returned ${response.status}`);
      const metadata = (await response.json()) as {
        customTime?: string;
        metageneration?: string;
      };
      if (wanted === undefined) {
        if (metadata.customTime === undefined) return;
        const current = await get<unknown>(name);
        if (current === undefined) return;
        if (await put(name, current.value, current.generation)) return;
      } else {
        if (metadata.customTime !== undefined && metadata.customTime >= wanted)
          return;
        const params = new URLSearchParams();
        if (metadata.metageneration !== undefined)
          params.set('ifMetagenerationMatch', metadata.metageneration);
        const patched = await authorized(`${url}?${params}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ customTime: wanted }),
        });
        if (patched.ok) return;
        if (patched.status !== 412)
          throw new Error(
            `gcs metadata patch ${name} returned ${patched.status}`
          );
      }
    }
    throw new Error(
      `gcs signing metadata ${name} lost ${casAttempts} compare-and-swap races`
    );
  }

  async function finishSigningWrite(
    id: string,
    name: string,
    live: () => Promise<RelicRow> = () => liveSigningRow(id)
  ): Promise<void> {
    try {
      for (let attempt = 0; attempt < casAttempts; attempt++) {
        const row = await live();
        const wanted = signingCustomTime(row);
        await reconcileSigningTime(name, wanted);
        const latest = await live();
        if (signingCustomTime(latest) === wanted) return;
      }
      throw new Error(`gcs signing lifetime changed ${casAttempts} times`);
    } catch (error) {
      if (
        error instanceof ProblemError &&
        (error.code === 'relic_removed' || error.code === 'version_deleted')
      )
        await remove(name);
      throw error;
    }
  }

  const stateName = (id: string, epoch: number): string =>
    key('state', id, `${epoch}.json`);

  /** A version delete leaves no tombstone, so the row is what says it is gone. */
  async function liveStateRow(id: string, epoch: number): Promise<RelicRow> {
    const row = await liveSigningRow(id);
    if (row.deletedVersions?.includes(epoch) === true)
      throw new ProblemError('version_deleted', { version: epoch });
    return row;
  }

  /**
   * Writers in this process take turns on one document, so compare-and-swap
   * only ever races other instances.
   */
  const stateTurns = new Map<string, Promise<void>>();
  function inTurn<T>(name: string, run: () => Promise<T>): Promise<T> {
    const turn = (stateTurns.get(name) ?? Promise.resolve()).then(run);
    const settled: Promise<void> = turn
      .then(
        () => {},
        () => {}
      )
      .then(() => {
        if (stateTurns.get(name) === settled) stateTurns.delete(name);
      });
    stateTurns.set(name, settled);
    return turn;
  }

  async function putSigningObject(
    id: string,
    name: string,
    body: unknown
  ): Promise<boolean> {
    const row = await liveSigningRow(id);
    const written = await put(name, body, '0', signingCustomTime(row));
    if (written) await finishSigningWrite(id, name);
    return written;
  }

  /** `m/identity-address/{sha256Hex(normalizedEmail)}.json`. */
  async function addressObject(normalized: string): Promise<string> {
    return key('identity-address', `${await sha256Hex(normalized)}.json`);
  }

  /** `m/kem/{kemKeyId}.json`: the one identity or device holding a KEM public key. */
  function kemObject(kemKeyId: string): string {
    return key('kem', `${kemKeyId}.json`);
  }

  /**
   * Read-modify-write one document under its generation, retrying on loss the
   * way `mutateRelic` does. `change` may throw to abort; nothing is written then.
   */
  async function mutateDoc<T>(
    name: string,
    change: (value: T) => T,
    customTime: string | undefined,
    what: string
  ): Promise<T | undefined> {
    for (let attempt = 0; attempt < casAttempts; attempt++) {
      const current = await get<T>(name);
      if (current === undefined) return undefined;
      const next = change(current.value);
      if (await put(name, next, current.generation, customTime)) return next;
    }
    throw new Error(
      `gcs ${what} lost ${casAttempts} compare-and-swap races; ` +
        'refusing to write from stale state'
    );
  }

  /**
   * The grant goes first. If removing its index entry then fails, the index
   * names a grant that no longer exists and readers skip it. The reverse order
   * would leave a live grant that no revocation sweep can find.
   */
  async function removeGrant(
    relicId: string,
    granteeIdentityId: string
  ): Promise<void> {
    await remove(key('grant', relicId, `${granteeIdentityId}.json`));
    await remove(key('grant-by-grantee', granteeIdentityId, `${relicId}.json`));
  }
  return {
    async putSigningRequest(id, requestId, row) {
      return putSigningObject(
        id,
        key('signing', id, requestId, 'request.json'),
        row
      );
    },
    async getSigningRequest(id, requestId) {
      return (
        await get<SigningRequestRow>(
          key('signing', id, requestId, 'request.json')
        )
      )?.value;
    },
    async listSigningRequests(id) {
      const names = (await listObjectNames(`${key('signing', id)}/`)).filter(
        (name) => name.endsWith('/request.json')
      );
      const rows = await mapConcurrent(names, 16, (name) =>
        get<SigningRequestRow>(name)
      );
      return rows
        .flatMap((row) => (row === undefined ? [] : [row.value]))
        .sort((a, b) => b.createdAt - a.createdAt);
    },
    async updateSigningRequest(id, requestId, change) {
      const name = key('signing', id, requestId, 'request.json');
      for (let attempt = 0; attempt < casAttempts; attempt++) {
        const relic = await liveSigningRow(id);
        const current = await get<SigningRequestRow>(name);
        if (current === undefined) return undefined;
        const metadataUrl = `${host}/storage/v1/b/${encodeURIComponent(options.bucket)}/o/${encodeURIComponent(name)}`;
        const response = await authorized(metadataUrl);
        if (response.status === 404) continue;
        if (!response.ok)
          throw new Error(`gcs metadata ${name} returned ${response.status}`);
        const metadata = (await response.json()) as { customTime?: string };
        const wanted = signingCustomTime(relic);
        const customTime =
          wanted === undefined
            ? undefined
            : metadata.customTime !== undefined && metadata.customTime > wanted
              ? metadata.customTime
              : wanted;
        const next = updateSigningStatus(current.value, change);
        if (await put(name, next, current.generation, customTime)) {
          await finishSigningWrite(id, name);
          return next;
        }
      }
      throw new Error(
        `gcs signing request lost ${casAttempts} compare-and-swap races`
      );
    },
    async putSignature(id, requestId, row) {
      return putSigningObject(
        id,
        key('signing', id, requestId, `signature-${row.signerIndex}.json`),
        row
      );
    },
    async replaceSignature(id, requestId, row, replacing) {
      const name = key(
        'signing',
        id,
        requestId,
        `signature-${row.signerIndex}.json`
      );
      const relic = await liveSigningRow(id);
      const current = await get<SignatureRow>(name);
      if (JSON.stringify(current?.value) !== JSON.stringify(replacing)) {
        return false;
      }
      const written = await put(
        name,
        row,
        current?.generation,
        signingCustomTime(relic)
      );
      if (written) await finishSigningWrite(id, name);
      return written;
    },
    async listSignatures(id, requestId) {
      const names = (
        await listObjectNames(`${key('signing', id, requestId)}/`)
      ).filter((name) => /\/signature-\d+\.json$/.test(name));
      const rows = await mapConcurrent(names, 16, (name) =>
        get<SignatureRow>(name)
      );
      return rows
        .flatMap((row) => (row === undefined ? [] : [row.value]))
        .sort((a, b) => a.signerIndex - b.signerIndex);
    },
    async putCertificate(id, requestId, certificate) {
      return putSigningObject(
        id,
        key('signing', id, requestId, 'certificate.json'),
        certificate
      );
    },
    async getCertificate(id, requestId) {
      return (
        await get<Record<string, unknown>>(
          key('signing', id, requestId, 'certificate.json')
        )
      )?.value;
    },
    async putReceipt(id, row) {
      return putSigningObject(
        id,
        key(
          'receipt',
          id,
          String(row.version),
          row.identityId,
          `${row.kind}.json`
        ),
        row
      );
    },
    async listReceipts(id, version) {
      return list<ReceiptRow>(
        `${key('receipt', id)}/${version === undefined ? '' : `${version}/`}`
      );
    },
    async deleteSigningForRelic(id) {
      const names = [
        ...(await listObjectNames(`${key('signing', id)}/`)),
        ...(await listObjectNames(`${key('receipt', id)}/`)),
      ];
      for (const name of names) await remove(name);
      return names.length;
    },
    async syncPublicSigningLifetime(id, expiresAt) {
      const names = [
        ...(await listObjectNames(`${key('signing', id)}/`)),
        ...(await listObjectNames(`${key('receipt', id)}/`)),
        // Saved values are what readers typed, so a finite relik erases them.
        ...(await listObjectNames(`${key('state', id)}/`)),
      ];
      const wanted =
        expiresAt === undefined ? undefined : new Date(expiresAt).toISOString();
      for (const name of names) await reconcileSigningTime(name, wanted);
    },
    async appendSettingsChange(
      id: string,
      row: SettingsChangeRow
    ): Promise<void> {
      const stamp = String(row.at).padStart(15, '0');
      for (let attempt = 0; attempt < 5; attempt++) {
        const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 8);
        if (
          await put(
            key('settings', id, `${stamp}-${suffix}.json`),
            row,
            '0',
            await privateCustomTime(id)
          )
        )
          return;
      }
      throw new Error('Could not append settings change');
    },

    async deleteSettingsChanges(id: string): Promise<void> {
      for (const name of await listObjectNames(`${key('settings', id)}/`)) {
        await remove(name);
      }
    },

    async extendPrivateLifetime(id: string, expiresAt: number): Promise<void> {
      const scoped = [
        'comment',
        'commenter',
        'share',
        'optout',
        'decision',
        'wrap',
        'seal',
        'grant',
        'link',
        'invite-claim',
        'access-request',
        'settings',
        'signing',
        'receipt',
        'state',
      ];
      const reverse = ['author_relic', 'grant-by-grantee', 'owner-relic'];
      const names = new Set<string>();
      for (const kind of scoped) {
        for (const name of await listObjectNames(`${key(kind, id)}/`))
          names.add(name);
      }
      for (const invite of await list<InviteRow>(`${key('invite', id)}/`)) {
        if (invite.claimedAt !== undefined)
          names.add(key('invite', id, `${invite.inviteId}.json`));
      }
      for (const kind of reverse) {
        for (const name of await listObjectNames(`${key(kind)}/`)) {
          if (name.endsWith(`/${id}.json`)) names.add(name);
        }
      }
      names.add(key('relic', `${id}.json`));
      const ciphertext = gcsObjectName(options.ciphertextPrefix, id);
      names.add(ciphertext);
      for (const name of await listObjectNames(`${ciphertext}/`))
        names.add(name);
      const customTime = new Date(expiresAt).toISOString();
      for (const name of names) {
        const url = `${host}/storage/v1/b/${encodeURIComponent(options.bucket)}/o/${encodeURIComponent(name)}`;
        const response = await authorized(url);
        if (response.status === 404) continue;
        if (!response.ok)
          throw new Error(`gcs metadata ${name} returned ${response.status}`);
        const metadata = (await response.json()) as {
          customTime?: string;
          metageneration?: string;
        };
        if (
          metadata.customTime !== undefined &&
          metadata.customTime >= customTime
        )
          continue;
        const params = new URLSearchParams();
        if (metadata.metageneration !== undefined)
          params.set('ifMetagenerationMatch', metadata.metageneration);
        const patch = await authorized(`${url}?${params}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ customTime }),
        });
        if (!patch.ok)
          throw new Error(
            `gcs metadata patch ${name} returned ${patch.status}`
          );
      }
    },
    async getRelic(id: string): Promise<RelicRow | undefined> {
      return (await get<RelicRow>(key('relic', `${id}.json`)))?.value;
    },

    async readState(id, epoch) {
      return (await get<StateDoc>(stateName(id, epoch)))?.value;
    },
    async listStateEpochs(id) {
      const under = `${key('state', id)}/`;
      return (await listObjectNames(under))
        .map((name) => Number(name.slice(under.length, -'.json'.length)))
        .sort((a, b) => a - b);
    },
    async mergeState(id, epoch, change) {
      const name = stateName(id, epoch);
      return inTurn(name, async () => {
        for (let attempt = 0; attempt < STATE_CAS_ATTEMPTS; attempt++) {
          if (attempt > 0) {
            await new Promise((resolve) =>
              setTimeout(
                resolve,
                Math.random() * Math.min(1000, 25 * 2 ** attempt)
              )
            );
          }
          const [row, current] = await Promise.all([
            liveStateRow(id, epoch),
            get<StateDoc>(name),
          ]);
          const next = change(current?.value, row);
          if (next === undefined) return current?.value;
          let written: boolean;
          try {
            written = await put(
              name,
              next,
              current?.generation ?? '0',
              signingCustomTime(row)
            );
          } catch (error) {
            if (error instanceof GcsWriteLimited) continue;
            throw error;
          }
          if (written) {
            await finishSigningWrite(id, name, () => liveStateRow(id, epoch));
            return next;
          }
        }
        throw new ProblemError('state_busy', { retry_after_seconds: 1 });
      });
    },
    async deleteState(id, epoch) {
      const names = (await listObjectNames(`${key('state', id)}/`)).filter(
        (name) => epoch === undefined || name === stateName(id, epoch)
      );
      for (const name of names) await remove(name);
      return names.length;
    },

    async putRelic(row: RelicRow): Promise<void> {
      await put(
        key('relic', `${row.id}.json`),
        row,
        undefined,
        customTimeOf(row)
      );
    },

    async createRelic(row: RelicRow): Promise<boolean> {
      return put(key('relic', `${row.id}.json`), row, '0', customTimeOf(row));
    },

    async markPublished(
      id: string,
      at: number,
      objectLength: number,
      crc32c: string
    ): Promise<void> {
      await mutateRelic(id, (row) => ({
        ...row,
        publishedAt: at,
        objectLength,
        objectCrc32c: crc32c,
      }));
    },
    async putCover(
      id: string,
      cover: RelicCover,
      bytes: Uint8Array
    ): Promise<'stored' | 'stale_version' | 'not_found'> {
      const objectName = key('cover', id, cover.sha256);
      await putMedia(objectName, bytes, cover.type);

      const rowName = key('relic', `${id}.json`);
      let stored = false;
      for (let attempt = 0; attempt < casAttempts; attempt++) {
        const current = await get<RelicRow>(rowName);
        if (current === undefined) {
          await remove(objectName);
          return 'not_found';
        }
        if (current.value.version !== cover.version) {
          await remove(objectName);
          return 'stale_version';
        }
        const next: RelicRow = {
          ...current.value,
          cover,
        };
        if (await put(rowName, next, current.generation, customTimeOf(next))) {
          stored = true;
          break;
        }
      }

      if (!stored) {
        await remove(objectName);
        throw new Error(
          `gcs relik ${id} lost ${casAttempts} compare-and-swap races; ` +
            'refusing to write cover derived from stale state'
        );
      }

      const prefixUnder = `${key('cover', id)}/`;
      const allNames = await listObjectNames(prefixUnder);
      for (const name of allNames) {
        if (name !== objectName) {
          await remove(name);
        }
      }

      return 'stored';
    },

    async getCoverBytes(
      id: string,
      sha256: string
    ): Promise<Uint8Array | undefined> {
      return getMedia(key('cover', id, sha256));
    },

    async listCovers(id: string): Promise<readonly string[]> {
      const prefixUnder = `${key('cover', id)}/`;
      const names = await listObjectNames(prefixUnder);
      return names.map((name) => name.slice(prefixUnder.length));
    },

    async deleteCovers(id: string): Promise<number> {
      const prefixUnder = `${key('cover', id)}/`;
      const names = await listObjectNames(prefixUnder);
      for (const name of names) {
        await remove(name);
      }

      const rowName = key('relic', `${id}.json`);
      for (let attempt = 0; attempt < casAttempts; attempt++) {
        const current = await get<RelicRow>(rowName);
        if (current === undefined) break;
        const next: RelicRow = {
          ...current.value,
          cover: undefined,
        };
        if (await put(rowName, next, current.generation, customTimeOf(next))) {
          break;
        }
      }

      return names.length;
    },

    /**
     * Opening a version is a read-modify-write like any other, so it rides
     * the same generation-checked retry. Two instances granting a
     * republish concurrently must not both hand out the same `v{n}`.
     */
    async beginVersion(
      id: string,
      rendererClass: RendererClass,
      declaredSizeBytes: number,
      titleUpdate?: { readonly title: string | undefined },
      ownerUpdate?: { readonly ownerEmail: string | undefined },
      noticePending?: boolean,
      shareVerifierUpdate?: { readonly shareVerifier: string },
      decisionsUpdate?: { readonly decisionsOpen: boolean },
      ownerBinding?: OwnerBinding,
      recipientFence?: RecipientFence
    ): Promise<RelicRow | undefined> {
      return mutateRelic(id, (row) => {
        assertPublicRepublishUnlocked(row);
        const { noticePending: _priorPending, ...restRow } = bindRowOwner(
          row,
          ownerBinding
        );
        const next: RelicRow = {
          ...restRow,
          version: row.version + 1,
          rendererClass,
          declaredSizeBytes,
          publishedAt: undefined,
          objectLength: undefined,
          objectCrc32c: undefined,
          cover: undefined,
          title: titleUpdate !== undefined ? titleUpdate.title : row.title,
          ownerEmail:
            ownerUpdate !== undefined ? ownerUpdate.ownerEmail : row.ownerEmail,
          shareVerifier:
            shareVerifierUpdate !== undefined
              ? shareVerifierUpdate.shareVerifier
              : row.shareVerifier,
          decisionsOpen:
            decisionsUpdate !== undefined
              ? decisionsUpdate.decisionsOpen
              : row.decisionsOpen,
          ...(noticePending === true ? { noticePending: true } : {}),
        };
        return fencedForRecipients(row, next, recipientFence);
      });
    },

    async markAuthority(
      id: string,
      token: string,
      until?: number
    ): Promise<void> {
      await mutateRelic(id, (row) => withAuthorityMark(row, token, until));
    },

    async claimVersionNotice(
      id: string,
      version: number
    ): Promise<RelicRow | undefined> {
      const rowName = key('relic', `${id}.json`);
      for (let attempt = 0; attempt < casAttempts; attempt++) {
        const current = await get<RelicRow>(rowName);
        if (current === undefined) return undefined;
        if (
          current.value.version !== version ||
          current.value.noticePending !== true
        ) {
          return undefined;
        }
        const { noticePending: _pending, ...restRow } = current.value;
        const next: RelicRow = {
          ...restRow,
        };
        if (await put(rowName, next, current.generation, customTimeOf(next))) {
          return next;
        }
      }
      throw new Error(
        `gcs relik ${id} lost ${casAttempts} compare-and-swap races; refusing to claim version notice`
      );
    },

    /**
     * Spend one open against the cap, and return the new total.
     *
     * This is the one place two instances can genuinely race: both read a
     * count of 4, both write 5, and the relic gets an extra open it was not
     * owed. The write is therefore conditional on the generation the count was
     * read at, and a lost race is retried against fresh state rather than
     * papered over.
     */
    async consumeMint(id: string): Promise<number> {
      const updated = await mutateRelic(id, (row) => ({
        ...row,
        mintsUsed: row.mintsUsed + 1,
      }));
      return updated?.mintsUsed ?? 0;
    },

    async putPublicCopyIndex(row, expiresAt) {
      return put(
        key('public-copy', row.originId, `${row.copyId}.json`),
        row,
        '0',
        isoOrNone(expiresAt)
      );
    },

    async listPublicCopies(originId) {
      return list<PublicCopyIndexRow>(`${key('public-copy', originId)}/`);
    },

    async deletePublicCopyIndex(originId, copyId) {
      await remove(key('public-copy', originId, `${copyId}.json`));
    },

    async setIndexedMarker(id, on, expiresAt) {
      const name = key('public-indexed', id);
      if (on) await put(name, {}, undefined, isoOrNone(expiresAt));
      else await remove(name);
    },

    async listIndexedMarkers() {
      const under = `${key('public-indexed')}/`;
      return (await listObjectNames(under)).map((name) =>
        name.slice(under.length)
      );
    },

    async putCopyCover(id, cover, bytes, now) {
      const objectName = key('cover', id, cover.sha256);
      // Dated now first: a crash before the row names this image leaves
      // something the bucket erases about a day later.
      const written = await writeImage(
        objectName,
        bytes,
        cover.type,
        new Date(now).toISOString()
      );

      const rowName = key('relic', `${id}.json`);
      for (let attempt = 0; attempt < casAttempts; attempt++) {
        const current = await get<RelicRow>(rowName);
        const copy = current?.value.publicCopy;
        if (
          current === undefined ||
          copy === undefined ||
          copy.destroyedAt !== undefined
        ) {
          await remove(objectName);
          return 'not_found';
        }
        if (current.value.version !== cover.version) {
          await remove(objectName);
          return 'stale_version';
        }
        const next: RelicRow = { ...current.value, cover };
        if (
          !(await put(rowName, next, current.generation, customTimeOf(next)))
        ) {
          continue;
        }
        // Generation-matched, so an image a sweep removed stays removed.
        const settled = await writeImage(
          objectName,
          bytes,
          cover.type,
          customTimeOf(next),
          written
        );
        if (settled !== undefined) return 'stored';
        return (await metadata(objectName)) === undefined
          ? 'not_found'
          : 'stored';
      }
      await remove(objectName);
      throw new Error(
        `gcs relik ${id} lost ${casAttempts} compare-and-swap races; ` +
          'refusing to write cover derived from stale state'
      );
    },

    async syncPublicCopyTimes(ref, expiresAt, only) {
      const customTime = isoOrNone(expiresAt);
      const index = key('public-copy', ref.originId, `${ref.copyId}.json`);
      for (const name of only === 'index'
        ? [index]
        : [
            index,
            key('owner-relic', ref.ownerIdentityId, `${ref.copyId}.json`),
            key('public-indexed', ref.copyId),
          ]) {
        let settled = false;
        for (let attempt = 0; attempt < casAttempts && !settled; attempt++) {
          const current = await get<unknown>(name);
          settled =
            current === undefined ||
            (await put(name, current.value, current.generation, customTime));
        }
        if (!settled)
          throw new Error(`gcs lifetime sync lost races on ${name}`);
      }
      // A rewrite, not a patch: an image's deadline may move earlier or clear.
      for (const name of only === 'index'
        ? []
        : await listObjectNames(`${key('cover', ref.copyId)}/`)) {
        let settled = false;
        for (let attempt = 0; attempt < casAttempts && !settled; attempt++) {
          const found = await metadata(name);
          if (
            found === undefined ||
            (found.customTime === undefined
              ? expiresAt === undefined
              : Date.parse(found.customTime) === expiresAt)
          ) {
            settled = true;
            break;
          }
          const bytes = await getMedia(name);
          settled =
            bytes === undefined ||
            (await writeImage(
              name,
              bytes,
              found.contentType ?? 'application/octet-stream',
              customTime,
              found.generation
            )) !== undefined;
        }
        if (!settled)
          throw new Error(`gcs lifetime sync lost races on ${name}`);
      }
    },

    async getTombstone(id: string): Promise<Tombstone | undefined> {
      return (await get<Tombstone>(key('tomb', `${id}.json`)))?.value;
    },

    async putTombstone(stone: Tombstone): Promise<void> {
      await put(key('tomb', `${stone.id}.json`), stone);
    },

    /**
     * Challenges are shared, not per-instance.
     *
     * They have to be: a challenge issued by one instance is redeemed by
     * whichever instance the grant lands on, and with a per-instance map that
     * is a coin flip on every publish.
     */
    async issueChallenge(ip: string, now: number): Promise<string> {
      const nonce = crypto.randomUUID();
      await put(key('challenge', `${nonce}.json`), {
        nonce,
        issuedAt: now,
        ip,
      });
      return nonce;
    },

    async consumeChallenge(
      nonce: string,
      now: number,
      ttl: number
    ): Promise<boolean> {
      const name = key('challenge', `${nonce}.json`);
      const found = await get<{ issuedAt: number }>(name);
      if (found === undefined) return false;

      // Delete before judging freshness, so a stale nonce cannot be retried
      // and so a valid one is single-use even under concurrent redemption.
      await remove(name);
      return now - found.value.issuedAt <= ttl * 1000;
    },

    async appendMintLog(entry: MintLogEntry): Promise<void> {
      // Name carries the timestamp so the log sorts lexicographically, and a
      // random suffix so two mints in the same millisecond cannot collide.
      const suffix = crypto.randomUUID().slice(0, 8);
      const stamp = String(entry.at).padStart(16, '0');
      await put(key('mintlog', `${stamp}-${suffix}.json`), entry);
    },

    async readMintLog(): Promise<readonly MintLogEntry[]> {
      const entries = await list<MintLogEntry>(`${prefix}/mintlog/`);
      return [...entries].sort((a, b) => a.at - b.at);
    },

    async recentMint(
      id: string,
      ip: string,
      now: number,
      windowSeconds: number
    ): Promise<DedupEntry | undefined> {
      const found = await get<DedupEntry>(dedupKey(id, ip));
      if (found === undefined) return undefined;
      if (now - found.value.at > windowSeconds * 1000) return undefined;
      return found.value;
    },

    async rememberMint(
      id: string,
      ip: string,
      entry: DedupEntry
    ): Promise<void> {
      await put(dedupKey(id, ip), entry);
    },

    async isBlocklisted(hash: string): Promise<boolean> {
      return (await get(key('block', `${hash}.json`))) !== undefined;
    },

    async blocklist(hash: string): Promise<void> {
      await put(key('block', `${hash}.json`), { hash });
    },

    async putAbuseReport(report: AbuseReport): Promise<void> {
      const suffix = crypto.randomUUID().slice(0, 8);
      const stamp = String(report.receivedAt).padStart(16, '0');
      await put(key('abuse', `${stamp}-${suffix}.json`), report);
    },

    async readAbuseReports(): Promise<readonly AbuseReport[]> {
      const reports = await list<AbuseReport>(`${prefix}/abuse/`);
      return [...reports].sort((a, b) => a.receivedAt - b.receivedAt);
    },

    // Comments live one object per comment under the relic's own folder, so
    // a thread is a prefix listing and a relic's whole thread is one delete
    // sweep. A single document holding the array would need a
    // compare-and-swap per comment, and two readers commenting at once would
    // make one of them lose their words rather than merely retry.
    async putComment(row: CommentRow): Promise<void> {
      const customTime = await privateCustomTime(row.relicId);
      await put(
        key('comment', row.relicId, `${row.id}.json`),
        commentDoc(row),
        undefined,
        customTime
      );
      if (row.author !== 'publisher' && looksLikeEmail(row.author)) {
        try {
          const normalized = row.author.trim().toLowerCase();
          const authorHash = await sha256Hex(normalized);
          const commenterKey = key(
            'commenter',
            row.relicId,
            `${authorHash}.json`
          );
          await put(commenterKey, { address: normalized }, '0', customTime);
        } catch (error) {
          console.error('Failed to update commenter index in GCS', error);
        }
      }

      // does not require an unbounded bucket scan. A failed index write must
      // not lose the comment, which has already landed above.
      try {
        const authorKey = await sha256Hex(row.author);
        const indexName = key('author_relic', authorKey, `${row.relicId}.json`);
        const existing = await get<CommentedRelic>(indexName);
        const lastCommentAt =
          existing !== undefined
            ? Math.max(existing.value.lastCommentAt, row.createdAt)
            : row.createdAt;
        await put(
          indexName,
          { relicId: row.relicId, lastCommentAt },
          undefined,
          customTime
        );
      } catch (error) {
        console.error('Failed to update author relik index in GCS', error);
      }
    },

    async getComment(
      relicId: string,
      commentId: string
    ): Promise<CommentRow | undefined> {
      const doc = await get<CommentRow>(
        key('comment', relicId, `${commentId}.json`)
      );
      if (doc === undefined) return undefined;
      return toCommentRow(doc.value);
    },

    async listComments(relicId: string): Promise<readonly CommentRow[]> {
      const rows = await list<CommentRow>(`${prefix}/comment/${relicId}/`);
      return rows
        .map(toCommentRow)
        .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    },

    async deleteComment(relicId: string, commentId: string): Promise<void> {
      await remove(key('comment', relicId, `${commentId}.json`));
    },

    // A patch is a read-modify-write on somebody's words, so it rides the
    // same generation-checked retry `consumeMint` does: a lost update here
    // would silently discard a person's edit or un-resolve feedback a
    // publisher had already settled, and neither is an acceptable answer to
    // losing a race.
    async updateComment(
      relicId: string,
      commentId: string,
      patch: CommentPatch
    ): Promise<CommentRow | undefined> {
      const name = key('comment', relicId, `${commentId}.json`);
      const customTime = await privateCustomTime(relicId);

      for (let attempt = 0; attempt < casAttempts; attempt++) {
        const current = await get<CommentRow>(name);
        if (current === undefined) return undefined;

        const next = applyCommentPatch(toCommentRow(current.value), patch);
        const written = await put(
          name,
          commentDoc(next),
          current.generation,
          customTime
        );
        if (written) return next;
      }

      throw new Error(
        `gcs comment ${relicId}/${commentId} lost ${casAttempts} ` +
          'compare-and-swap races; refusing to overwrite on stale state'
      );
    },

    async deleteCommentsForRelic(relicId: string): Promise<number> {
      const rows = await list<CommentRow>(`${prefix}/comment/${relicId}/`);
      for (const row of rows) {
        await remove(key('comment', relicId, `${row.id}.json`));
      }
      const authors = new Set(rows.map((row) => row.author));
      for (const author of authors) {
        const authorKey = await sha256Hex(author);
        await remove(key('author_relic', authorKey, `${relicId}.json`));
      }
      const commenterPrefix = `${key('commenter', relicId)}/`;
      const commenterNames = await listObjectNames(commenterPrefix);
      for (const name of commenterNames) {
        await remove(name);
      }
      return rows.length;
    },

    async listCommenters(relicId: string): Promise<readonly string[]> {
      const markerName = key('commenter', relicId, '_complete.json');
      const marker = await get(markerName);
      if (marker === undefined) {
        const customTime = await privateCustomTime(relicId);
        const comments = await this.listComments(relicId);
        for (const comment of comments) {
          if (
            comment.author !== 'publisher' &&
            looksLikeEmail(comment.author)
          ) {
            try {
              const normalized = comment.author.trim().toLowerCase();
              const authorHash = await sha256Hex(normalized);
              const commenterKey = key(
                'commenter',
                relicId,
                `${authorHash}.json`
              );
              await put(commenterKey, { address: normalized }, '0', customTime);
            } catch (error) {
              console.error('Failed to backfill commenter in GCS', error);
            }
          }
        }
        try {
          await put(
            markerName,
            { completedAt: Date.now() },
            undefined,
            customTime
          );
        } catch (error) {
          console.error(
            'Failed to write commenter completion marker in GCS',
            error
          );
        }
      }

      const prefixUnder = `${key('commenter', relicId)}/`;
      const names = (await listObjectNames(prefixUnder)).filter(
        (name) => !name.slice(prefixUnder.length).startsWith('_')
      );
      const docs = await Promise.all(
        names.map((name) => get<{ address: string }>(name))
      );
      const addresses = docs
        .filter(
          (d): d is Versioned<{ address: string }> =>
            d !== undefined && typeof d.value?.address === 'string'
        )
        .map((d) => d.value.address);
      return addresses.sort();
    },

    async deleteCommenter(relicId: string, author: string): Promise<void> {
      const authorHash = await sha256Hex(author.trim().toLowerCase());
      await remove(key('commenter', relicId, `${authorHash}.json`));
    },
    async listCommentedRelics(
      author: string
    ): Promise<readonly CommentedRelic[]> {
      const authorKey = await sha256Hex(author);
      const entries = await list<CommentedRelic>(
        `${prefix}/author_relic/${authorKey}/`
      );
      return [...entries].sort(
        (a, b) =>
          b.lastCommentAt - a.lastCommentAt || (a.relicId < b.relicId ? -1 : 1)
      );
    },

    // A link and a session are both keyed by the hash of the secret, never
    // by the secret, so the bucket cannot hand anybody a usable credential
    // even to somebody who can list it.
    async putAuthLink(row: AuthLinkRow): Promise<void> {
      await put(key('authlink', `${row.tokenHash}.json`), row);
    },

    async consumeAuthLink(tokenHash: string): Promise<AuthLinkRow | undefined> {
      const name = key('authlink', `${tokenHash}.json`);
      const current = await get<AuthLinkRow>(name);
      if (current === undefined) return undefined;
      // Spend it whether or not it was still valid, so a replay finds
      // nothing rather than an expired row somebody might forgive later.
      if (!(await remove(name, current.generation))) return undefined;
      return current.value;
    },

    async putSignInCode(row: SignInCodeRow): Promise<void> {
      await put(
        key('challenge', 'sign-in-code', `${row.requestHash}.json`),
        row
      );
    },

    async getSignInCode(
      requestHash: string
    ): Promise<SignInCodeRow | undefined> {
      const found = await get<SignInCodeRow>(
        key('challenge', 'sign-in-code', `${requestHash}.json`)
      );
      return found?.value;
    },

    async deleteSignInCode(requestHash: string): Promise<void> {
      await remove(key('challenge', 'sign-in-code', `${requestHash}.json`));
    },

    async reserveSignInCodeAttempt(
      addressHash: string,
      now: number,
      limit: number,
      windowMs: number
    ): Promise<boolean> {
      const name = key(
        'challenge',
        'sign-in-code-budget',
        `${addressHash}.json`
      );
      for (let i = 0; i < casAttempts; i++) {
        const current = await get<SignInCodeBudgetRow>(name);
        // A caller whose `now` is earlier than the window's start still draws
        // on that window: requests finish out of order, and counting one as
        // outside the window would let it reset the row and forget every
        // attempt already charged.
        const inWindow =
          current !== undefined && now < current.value.windowStart + windowMs;
        const before = inWindow ? current.value.attempts : 0;
        const windowStart = inWindow ? current.value.windowStart : now;
        const next: SignInCodeBudgetRow = {
          addressHash,
          windowStart,
          attempts: before + 1,
        };
        const ok = await put(name, next, current?.generation ?? '0');
        if (ok) {
          return before < limit;
        }
      }
      throw new Error(
        `gcs sign-in code budget lost ${casAttempts} compare-and-swap races; refusing to allow an attempt that was never charged`
      );
    },

    async putSession(row: SessionRow): Promise<void> {
      await put(key('session', `${row.tokenHash}.json`), row);
      try {
        const emailKey = await sha256Hex(row.email.toLowerCase().trim());
        await put(key('verified_identity', `${emailKey}.json`), {
          email: row.email,
          verifiedAt: row.createdAt,
        });
      } catch (error) {
        console.error('Failed to write verified identity index in GCS', error);
      }
    },

    async getSession(tokenHash: string): Promise<SessionRow | undefined> {
      return (await get<SessionRow>(key('session', `${tokenHash}.json`)))
        ?.value;
    },

    async recordVerifiedIdentity(
      email: string,
      at = Date.now()
    ): Promise<void> {
      const emailKey = await sha256Hex(email.toLowerCase().trim());
      await put(key('verified_identity', `${emailKey}.json`), {
        email,
        verifiedAt: at,
      });
    },

    async hasVerifiedIdentity(email: string): Promise<boolean> {
      const emailKey = await sha256Hex(email.toLowerCase().trim());
      const res = await get<{ email: string; verifiedAt: number }>(
        key('verified_identity', `${emailKey}.json`)
      );
      return res !== undefined;
    },

    async putShare(row: ShareRow): Promise<boolean> {
      const emailHash = await sha256Hex(row.email);
      const name = key('share', row.relicId, `${emailHash}.json`);
      return put(name, row, '0', await privateCustomTime(row.relicId));
    },

    async listShares(relicId: string): Promise<readonly ShareRow[]> {
      const rows = await list<ShareRow>(`${key('share', relicId)}/`);
      return [...rows].sort(
        (a, b) => a.addedAt - b.addedAt || a.email.localeCompare(b.email)
      );
    },

    async deleteSharesForRelic(relicId: string): Promise<number> {
      const prefixUnder = `${key('share', relicId)}/`;
      const names = await listObjectNames(prefixUnder);
      for (const name of names) {
        await remove(name);
      }
      try {
        await mutateRelic(relicId, (row) => ({
          ...row,
          sharesCount: 0,
        }));
      } catch {
        // Relic might not exist or be tombstoned
      }
      return names.length;
    },

    async reserveShares(
      relicId: string,
      count: number,
      maxLimit: number
    ): Promise<{ allowed: boolean; currentCount: number }> {
      const name = key('relic', `${relicId}.json`);

      for (let attempt = 0; attempt < casAttempts; attempt++) {
        const current = await get<RelicRow>(name);
        if (current === undefined) {
          return { allowed: false, currentCount: 0 };
        }

        let currentCount = current.value.sharesCount;
        if (currentCount === undefined) {
          const existing = await this.listShares(relicId);
          currentCount = existing.length;
        }

        if (currentCount + count > maxLimit) {
          return { allowed: false, currentCount };
        }

        const next: RelicRow = {
          ...current.value,
          sharesCount: currentCount + count,
        };

        if (await put(name, next, current.generation, customTimeOf(next))) {
          return { allowed: true, currentCount: currentCount + count };
        }
      }

      throw new Error(
        `gcs relik ${relicId} lost ${casAttempts} compare-and-swap races; ` +
          'refusing to write share reservation derived from stale state'
      );
    },

    async releaseShares(relicId: string, count: number): Promise<void> {
      try {
        await mutateRelic(relicId, (row) => ({
          ...row,
          sharesCount: Math.max(0, (row.sharesCount ?? 0) - count),
        }));
      } catch {
        // Ignore if relic is gone
      }
    },

    async putOptOut(row: OptOutRow): Promise<void> {
      const name = key('optout', row.relicId, `${row.addressHash}.json`);
      await put(name, row, '0', await privateCustomTime(row.relicId));
    },

    async listOptOuts(relicId: string): Promise<readonly string[]> {
      const prefixUnder = `${key('optout', relicId)}/`;
      const names = await listObjectNames(prefixUnder);
      return names.map((name) => {
        const file = name.slice(prefixUnder.length);
        return file.endsWith('.json') ? file.slice(0, -5) : file;
      });
    },

    async deleteOptOutsForRelic(relicId: string): Promise<number> {
      const prefixUnder = `${key('optout', relicId)}/`;
      const names = await listObjectNames(prefixUnder);
      for (const name of names) {
        await remove(name);
      }
      return names.length;
    },

    async isOptedOut(relicId: string, addressHash: string): Promise<boolean> {
      const name = key('optout', relicId, `${addressHash}.json`);
      const row = await get<OptOutRow>(name);
      return row !== undefined;
    },
    async unsubscribeKey(): Promise<Uint8Array> {
      const secretName = key('secret', 'unsubscribe-key.json');
      const existing = await get<{ key: string; createdAt: number }>(
        secretName
      );
      if (existing !== undefined) {
        return new Uint8Array(Buffer.from(existing.value.key, 'base64url'));
      }
      const random = new Uint8Array(32);
      crypto.getRandomValues(random);
      const encoded = Buffer.from(random).toString('base64url');
      const stored = await put(
        secretName,
        { key: encoded, createdAt: Date.now() },
        '0'
      );
      if (stored) {
        return random;
      }
      const readBack = await get<{ key: string; createdAt: number }>(
        secretName
      );
      if (readBack === undefined) {
        throw new Error(
          'gcs unsubscribe key could not be written or read back'
        );
      }
      return new Uint8Array(Buffer.from(readBack.value.key, 'base64url'));
    },

    async recordVersionDigest(
      id: string,
      version: number,
      sha256: string
    ): Promise<string | undefined> {
      const vKey = String(version);
      const name = key('relic', `${id}.json`);
      for (let attempt = 0; attempt < casAttempts; attempt++) {
        const current = await get<RelicRow>(name);
        if (current === undefined) return undefined;
        const existing = current.value.versionDigests?.[vKey];
        if (existing !== undefined) {
          return existing;
        }
        const next: RelicRow = {
          ...current.value,
          versionDigests: {
            ...(current.value.versionDigests ?? {}),
            [vKey]: sha256,
          },
        };
        if (await put(name, next, current.generation, customTimeOf(next))) {
          return sha256;
        }
      }
      throw new Error(
        `gcs relik ${id} lost ${casAttempts} compare-and-swap races; refusing to record version digest`
      );
    },

    async appendDecision(row: DecisionRow): Promise<void> {
      const name = key('decision', row.relicId, `${row.id}.json`);
      const ok = await put(
        name,
        row,
        '0',
        await privateCustomTime(row.relicId)
      );
      if (!ok) {
        throw new Error(`decision ${row.id} already exists`);
      }
    },

    async listDecisions(relicId: string): Promise<readonly DecisionRow[]> {
      const prefixUnder = `${key('decision', relicId)}/`;
      const rows = await list<DecisionRow>(prefixUnder, 16);
      return [...rows].sort(
        (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)
      );
    },

    async deleteDecisionsForRelic(relicId: string): Promise<number> {
      const prefixUnder = `${key('decision', relicId)}/`;
      const names = await listObjectNames(prefixUnder);
      for (const name of names) {
        await remove(name);
      }
      return names.length;
    },

    async deleteDecision(
      relicId: string,
      decisionId: string
    ): Promise<boolean> {
      const name = key('decision', relicId, `${decisionId}.json`);
      return remove(name);
    },
    async getPasskeys(email: string): Promise<PasskeyRecord | undefined> {
      const norm = normalizeEmail(email);
      const hash = await sha256Hex(norm);
      const name = key('passkey', `${hash}.json`);
      return (await get<PasskeyRecord>(name))?.value;
    },

    async createPasskeys(record: PasskeyRecord): Promise<boolean> {
      const norm = normalizeEmail(record.email);
      const hash = await sha256Hex(norm);
      const name = key('passkey', `${hash}.json`);
      const created = await put(name, record, '0');
      if (created) {
        try {
          const handleHash = await sha256Hex(record.userHandle);
          const handleName = key('passkey-handle', `${handleHash}.json`);
          await put(
            handleName,
            { emailHash: hash, createdAt: Date.now() },
            '0'
          );
        } catch (err) {
          console.warn(
            'failed to maintain passkey handle index on create',
            err
          );
        }
      }
      return created;
    },

    async updatePasskeys(
      email: string,
      change: (r: PasskeyRecord) => PasskeyRecord
    ): Promise<PasskeyRecord | undefined> {
      const norm = normalizeEmail(email);
      const hash = await sha256Hex(norm);
      const name = key('passkey', `${hash}.json`);

      for (let attempt = 0; attempt < casAttempts; attempt++) {
        const current = await get<PasskeyRecord>(name);
        if (current === undefined) return undefined;

        const next = change(current.value);

        for (const nextCred of next.credentials) {
          const stored = current.value.credentials.find(
            (c) => c.credentialId === nextCred.credentialId
          );
          if (stored !== undefined) {
            if (nextCred.signCount < stored.signCount) {
              throw new ProblemError('passkey_verification_failed', {
                passkey_check: 'counter',
              });
            }
          }
        }

        if (await put(name, next, current.generation)) {
          try {
            const handleHash = await sha256Hex(next.userHandle);
            const handleName = key('passkey-handle', `${handleHash}.json`);
            await put(
              handleName,
              { emailHash: hash, createdAt: Date.now() },
              '0'
            );
          } catch (err) {
            console.warn(
              'failed to maintain passkey handle index on update',
              err
            );
          }
          return next;
        }
      }

      throw new Error(
        `gcs passkey ${email} lost ${casAttempts} compare-and-swap races; refusing to write passkey derived from stale state`
      );
    },

    async putWebauthnChallenge(row: WebauthnChallengeRow): Promise<void> {
      const name = key('challenge', 'webauthn', `${row.challengeHash}.json`);
      await put(name, row);
    },

    async consumeWebauthnChallenge(
      challengeHash: string
    ): Promise<WebauthnChallengeRow | undefined> {
      const name = key('challenge', 'webauthn', `${challengeHash}.json`);
      const found = await get<WebauthnChallengeRow>(name);
      if (found === undefined) return undefined;
      const deleted = await remove(name, found.generation);
      if (!deleted) return undefined;
      return found.value;
    },
    async getPasskeysByUserHandle(
      userHandle: string
    ): Promise<PasskeyRecord | undefined> {
      const handleHash = await sha256Hex(userHandle);
      const name = key('passkey-handle', `${handleHash}.json`);
      const index = await get<{ emailHash: string; createdAt: number }>(name);
      if (index === undefined) return undefined;
      const passkeyName = key('passkey', `${index.value.emailHash}.json`);
      const record = (await get<PasskeyRecord>(passkeyName))?.value;
      if (record === undefined || record.userHandle !== userHandle) {
        return undefined;
      }
      return record;
    },
    async passkeyDecoyKey(): Promise<Uint8Array> {
      const secretName = key('secret', 'passkey-decoy-key.json');
      const existing = await get<{ key: string; createdAt: number }>(
        secretName
      );
      if (existing !== undefined) {
        return new Uint8Array(Buffer.from(existing.value.key, 'base64url'));
      }
      const random = new Uint8Array(32);
      crypto.getRandomValues(random);
      const encoded = Buffer.from(random).toString('base64url');
      const stored = await put(
        secretName,
        { key: encoded, createdAt: Date.now() },
        '0'
      );
      if (stored) {
        return random;
      }
      const readBack = await get<{ key: string; createdAt: number }>(
        secretName
      );
      if (readBack === undefined) {
        throw new Error(
          'gcs passkey decoy key could not be written or read back'
        );
      }
      return new Uint8Array(Buffer.from(readBack.value.key, 'base64url'));
    },
    async updateRelic(
      id: string,
      change: (row: RelicRow) => RelicRow
    ): Promise<RelicRow | undefined> {
      return mutateRelic(id, change);
    },

    async deleteRelicRow(id: string): Promise<void> {
      await remove(key('relic', `${id}.json`));
    },

    async getIdentity(identityId: string): Promise<IdentityRecord | undefined> {
      const found = await get<IdentityRecord>(
        key('identity', `${identityId}.json`)
      );
      return found?.value;
    },

    async getIdentityForAddress(
      email: string
    ): Promise<IdentityRecord | undefined> {
      const normalized = normalizeEmail(email);
      const pointer = await get<AddressPointer>(
        await addressObject(normalized)
      );
      if (pointer === undefined) return undefined;
      const record = await get<IdentityRecord>(
        key('identity', `${pointer.value.identityId}.json`)
      );
      if (
        record === undefined ||
        record.value.email !== normalized ||
        record.value.retiredAt !== undefined
      ) {
        return undefined;
      }
      return record.value;
    },

    async createIdentity(
      record: IdentityRecord
    ): Promise<'created' | 'address_taken' | 'kem_taken'> {
      const stored = normalizeIdentityRecord(record);
      const identityName = key('identity', `${stored.identityId}.json`);
      if (!(await put(identityName, stored, '0'))) return 'address_taken';

      // The identity is written first, then the claims that make it visible:
      // its KEM key, then its address. A pointer or a KEM claim with no
      // identity behind it would block that key or address for good, so each
      // refused or failed step removes what this call already wrote.
      const pointerName = await addressObject(stored.email);
      const kemName = kemObject(stored.kemKeyId);
      let kemClaimed = false;
      const undo = async (): Promise<void> => {
        if (kemClaimed) await remove(kemName);
        await remove(identityName);
      };
      try {
        if ((await get<AddressPointer>(pointerName)) !== undefined) {
          await undo();
          return 'address_taken';
        }
        if (
          !(await put(
            kemName,
            { kind: 'identity', id: stored.identityId } satisfies KemHolder,
            '0'
          ))
        ) {
          await undo();
          return 'kem_taken';
        }
        kemClaimed = true;
        const claimed = await put(
          pointerName,
          {
            identityId: stored.identityId,
            email: stored.email,
            updatedAt: stored.createdAt,
          },
          '0'
        );
        if (!claimed) {
          await undo();
          return 'address_taken';
        }
      } catch (error) {
        await undo();
        throw error;
      }
      return 'created';
    },

    async replaceIdentity(
      record: IdentityRecord,
      retiringIdentityId: string,
      at: number
    ): Promise<'replaced' | 'conflict' | 'kem_taken'> {
      const stored = normalizeIdentityRecord(record);
      const pointerName = await addressObject(stored.email);
      const pointer = await get<AddressPointer>(pointerName);
      if (
        pointer === undefined ||
        pointer.value.identityId !== retiringIdentityId
      ) {
        return 'conflict';
      }
      const retiringName = key('identity', `${retiringIdentityId}.json`);
      const retiring = await get<IdentityRecord>(retiringName);
      if (
        retiring === undefined ||
        retiring.value.retiredAt !== undefined ||
        retiring.value.email !== stored.email
      ) {
        return 'conflict';
      }
      const newName = key('identity', `${stored.identityId}.json`);
      if (!(await put(newName, stored, '0'))) return 'conflict';

      // The KEM claim is free, or the retiring identity holds it and carries
      // it over to the new record. Anything else belongs to someone else.
      const kemName = kemObject(stored.kemKeyId);
      const kemHeld = await get<KemHolder>(kemName);
      if (
        kemHeld !== undefined &&
        !(
          kemHeld.value.kind === 'identity' &&
          kemHeld.value.id === retiringIdentityId
        )
      ) {
        await remove(newName);
        return 'kem_taken';
      }
      const holder: KemHolder = { kind: 'identity', id: stored.identityId };

      // Claim, then retire, then repoint the address. Between the retire and
      // the repoint the address resolves to nothing, which fails closed. A
      // losing or failed attempt restores every write it made.
      const state = { kemMoved: false, retired: false };
      const undo = async (): Promise<void> => {
        if (state.retired) {
          const now = await get<IdentityRecord>(retiringName);
          if (
            now !== undefined &&
            now.value.replacedBy === stored.identityId &&
            !(await put(retiringName, retiring.value, now.generation))
          ) {
            throw new Error(
              `gcs identity ${retiringIdentityId} could not be restored after a failed replacement`
            );
          }
        }
        if (state.kemMoved) {
          if (kemHeld === undefined) {
            await remove(kemName);
          } else {
            const now = await get<KemHolder>(kemName);
            if (
              now !== undefined &&
              now.value.id === stored.identityId &&
              !(await put(kemName, kemHeld.value, now.generation))
            ) {
              throw new Error(
                `gcs kem claim ${stored.kemKeyId} could not be restored after a failed replacement`
              );
            }
          }
        }
        await remove(newName);
      };

      try {
        const claimed =
          kemHeld === undefined
            ? await put(kemName, holder, '0')
            : await put(kemName, holder, kemHeld.generation);
        if (!claimed) {
          await remove(newName);
          return 'kem_taken';
        }
        state.kemMoved = true;
        state.retired = await put(
          retiringName,
          { ...retiring.value, retiredAt: at, replacedBy: stored.identityId },
          retiring.generation
        );
        if (
          state.retired &&
          (await put(
            pointerName,
            {
              identityId: stored.identityId,
              email: stored.email,
              updatedAt: at,
            },
            pointer.generation
          ))
        ) {
          return 'replaced';
        }
      } catch (error) {
        await undo();
        throw error;
      }
      await undo();
      return 'conflict';
    },

    async updateIdentity(
      identityId: string,
      change: (r: IdentityRecord) => IdentityRecord
    ): Promise<IdentityRecord | undefined> {
      return mutateDoc(
        key('identity', `${identityId}.json`),
        change,
        undefined,
        'identity'
      );
    },

    async putDeviceEnrollment(row: DeviceEnrollmentRow): Promise<boolean> {
      return put(
        key('challenge', 'device-enrollment', `${row.enrollmentId}.json`),
        row,
        '0'
      );
    },

    async getDeviceEnrollment(
      enrollmentId: string
    ): Promise<DeviceEnrollmentRow | undefined> {
      const found = await get<DeviceEnrollmentRow>(
        key('challenge', 'device-enrollment', `${enrollmentId}.json`)
      );
      return found?.value;
    },

    async updateDeviceEnrollment(
      enrollmentId: string,
      change: (r: DeviceEnrollmentRow) => DeviceEnrollmentRow
    ): Promise<DeviceEnrollmentRow | undefined> {
      return mutateDoc(
        key('challenge', 'device-enrollment', `${enrollmentId}.json`),
        change,
        undefined,
        'device enrollment'
      );
    },

    /**
     * The device goes first, then its KEM claim, then its owner index. A
     * refused or failed step removes what came before it: no device exists
     * without the index that revocation sweeps read, and no KEM claim outlives
     * its device.
     */
    async putDevice(
      record: DeviceRecord
    ): Promise<'created' | 'exists' | 'kem_taken'> {
      const deviceName = key('device', `${record.deviceId}.json`);
      if (!(await put(deviceName, record, '0'))) return 'exists';
      const kemName = kemObject(record.kemKeyId);
      let kemClaimed = false;
      try {
        if (
          !(await put(
            kemName,
            { kind: 'device', id: record.deviceId } satisfies KemHolder,
            '0'
          ))
        ) {
          await remove(deviceName);
          return 'kem_taken';
        }
        kemClaimed = true;
        await put(
          key(
            'device-owner',
            record.ownerIdentityId,
            `${record.deviceId}.json`
          ),
          { deviceId: record.deviceId, at: record.certifiedAt }
        );
      } catch (error) {
        if (kemClaimed) await remove(kemName);
        await remove(deviceName);
        throw error;
      }
      return 'created';
    },

    /**
     * Create-only, and expires by `customTime`, so the lifecycle rule for the
     * `device-nonce/` prefix erases it once the nonce could no longer pass the
     * freshness window.
     */
    async putDeviceNonce(
      nonceHash: string,
      expiresAt: number
    ): Promise<boolean> {
      return put(
        key('device-nonce', `${nonceHash}.json`),
        { expiresAt },
        '0',
        new Date(expiresAt).toISOString()
      );
    },

    async getDevice(deviceId: string): Promise<DeviceRecord | undefined> {
      return (await get<DeviceRecord>(key('device', `${deviceId}.json`)))
        ?.value;
    },

    async updateDevice(
      deviceId: string,
      change: (r: DeviceRecord) => DeviceRecord
    ): Promise<DeviceRecord | undefined> {
      return mutateDoc(
        key('device', `${deviceId}.json`),
        change,
        undefined,
        'device'
      );
    },

    async listDevicesForOwner(
      ownerIdentityId: string
    ): Promise<readonly DeviceRecord[]> {
      const prefixUnder = `${key('device-owner', ownerIdentityId)}/`;
      const names = await listObjectNames(prefixUnder);
      const found = await mapConcurrent(names, 16, (name) =>
        get<DeviceRecord>(
          key(
            'device',
            `${name.slice(prefixUnder.length).replace(/\.json$/, '')}.json`
          )
        )
      );
      return found
        .filter(
          (d): d is Versioned<DeviceRecord> =>
            d !== undefined && d.value.ownerIdentityId === ownerIdentityId
        )
        .map((d) => d.value)
        .sort(
          (a, b) =>
            a.certifiedAt - b.certifiedAt || (a.deviceId < b.deviceId ? -1 : 1)
        );
    },

    async putBrowserEnrollment(row: BrowserEnrollmentRow): Promise<boolean> {
      return put(
        key('challenge', 'browser-enrollment', `${row.enrollmentId}.json`),
        row,
        '0'
      );
    },

    async getBrowserEnrollment(
      enrollmentId: string
    ): Promise<BrowserEnrollmentRow | undefined> {
      const found = await get<BrowserEnrollmentRow>(
        key('challenge', 'browser-enrollment', `${enrollmentId}.json`)
      );
      return found?.value;
    },

    async updateBrowserEnrollment(
      enrollmentId: string,
      change: (r: BrowserEnrollmentRow) => BrowserEnrollmentRow
    ): Promise<BrowserEnrollmentRow | undefined> {
      return mutateDoc(
        key('challenge', 'browser-enrollment', `${enrollmentId}.json`),
        change,
        undefined,
        'browser enrollment'
      );
    },

    /**
     * The record goes first, then its owner index. A failed index write
     * removes the record: no browser exists without the index that listing and
     * cascading removal read.
     */
    async putBrowser(record: BrowserRecord): Promise<boolean> {
      const name = key('browser', `${record.browserId}.json`);
      if (!(await put(name, record, '0'))) return false;
      try {
        await put(
          key(
            'browser-owner',
            record.ownerIdentityId,
            `${record.browserId}.json`
          ),
          { browserId: record.browserId, at: record.authorizedAt }
        );
      } catch (error) {
        await remove(name);
        throw error;
      }
      return true;
    },

    async getBrowser(browserId: string): Promise<BrowserRecord | undefined> {
      return (await get<BrowserRecord>(key('browser', `${browserId}.json`)))
        ?.value;
    },

    async updateBrowser(
      browserId: string,
      change: (r: BrowserRecord) => BrowserRecord
    ): Promise<BrowserRecord | undefined> {
      return mutateDoc(
        key('browser', `${browserId}.json`),
        change,
        undefined,
        'browser'
      );
    },

    async listBrowsersForOwner(
      ownerIdentityId: string
    ): Promise<readonly BrowserRecord[]> {
      const prefixUnder = `${key('browser-owner', ownerIdentityId)}/`;
      const entries = await list<{ browserId: string }>(prefixUnder);
      const records = await mapConcurrent(entries, 16, async (entry) =>
        get<BrowserRecord>(key('browser', `${entry.browserId}.json`))
      );
      return records
        .flatMap((found) => (found === undefined ? [] : [found.value]))
        .sort(
          (a, b) =>
            a.authorizedAt - b.authorizedAt ||
            (a.browserId < b.browserId ? -1 : 1)
        );
    },

    async putWrap(row: WrapRow): Promise<boolean> {
      return put(
        key(
          'wrap',
          row.relicId,
          String(row.version),
          `${row.recipientKeyId}.json`
        ),
        row,
        '0',
        await privateCustomTime(row.relicId)
      );
    },

    async getWrap(
      relicId: string,
      version: number,
      recipientKeyId: string
    ): Promise<WrapRow | undefined> {
      const found = await get<WrapRow>(
        key('wrap', relicId, String(version), `${recipientKeyId}.json`)
      );
      return found?.value;
    },

    async listWraps(
      relicId: string,
      version?: number
    ): Promise<readonly WrapRow[]> {
      const under =
        `${key('wrap', relicId)}/` +
        (version === undefined ? '' : `${version}/`);
      const rows = await list<WrapRow>(under);
      return [...rows].sort(
        (a, b) =>
          a.version - b.version ||
          (a.recipientKeyId < b.recipientKeyId ? -1 : 1)
      );
    },

    /**
     * Names are `wrap/{relic}/{version}/{recipient}.json`, so a recipient filter
     * is a suffix match on the name and needs no read of any wrap.
     */
    async deleteWraps(
      relicId: string,
      filter: { readonly version?: number; readonly recipientKeyId?: string }
    ): Promise<number> {
      const under =
        `${key('wrap', relicId)}/` +
        (filter.version === undefined ? '' : `${filter.version}/`);
      const names = await listObjectNames(under);
      const doomed = names.filter(
        (name) =>
          filter.recipientKeyId === undefined ||
          name.endsWith(`/${filter.recipientKeyId}.json`)
      );
      for (const name of doomed) {
        await remove(name);
      }
      return doomed.length;
    },

    /**
     * Creates an absent wrap or replaces the wrap judged by `replaceIf`.
     * Every write is conditional and reads the relik's current erasure time.
     * A missing relik row is refused; a concurrent create or delete is judged
     * again before another write.
     */
    async ensureWrap(
      row: WrapRow,
      replaceIf: (current: WrapRow) => boolean
    ): Promise<'created' | 'replaced' | 'kept'> {
      const name = key(
        'wrap',
        row.relicId,
        String(row.version),
        `${row.recipientKeyId}.json`
      );
      const write = async (generation: string): Promise<boolean> => {
        const relic = await get<RelicRow>(key('relic', `${row.relicId}.json`));
        if (relic === undefined) {
          throw new ProblemError('relic_removed', { relic_id: row.relicId });
        }
        return put(name, row, generation, customTimeOf(relic.value));
      };
      if (await write('0')) return 'created';
      for (let attempt = 0; attempt < casAttempts; attempt++) {
        const current = await get<WrapRow>(name);
        if (current === undefined) {
          if (await write('0')) return 'created';
          continue;
        }
        if (!replaceIf(current.value)) return 'kept';
        if (await write(current.generation)) {
          return 'replaced';
        }
      }
      throw new Error(`gcs wrap lost ${casAttempts} compare-and-swap races`);
    },

    /**
     * Deletes the wrap at this name when `matches` holds for it. The delete is
     * conditional on the generation it judged, so a concurrent write makes it
     * judge again and no wrap is removed unjudged.
     */
    async deleteWrapIf(
      relicId: string,
      version: number,
      recipientKeyId: string,
      matches: (current: WrapRow) => boolean
    ): Promise<boolean> {
      const name = key(
        'wrap',
        relicId,
        String(version),
        `${recipientKeyId}.json`
      );
      for (let attempt = 0; attempt < casAttempts; attempt++) {
        const current = await get<WrapRow>(name);
        if (current === undefined || !matches(current.value)) return false;
        if (await remove(name, current.generation)) return true;
      }
      throw new Error(`gcs wrap lost ${casAttempts} compare-and-swap races`);
    },

    async putSeal(row: SealRow): Promise<boolean> {
      return put(
        key('seal', row.relicId, `${row.version}.json`),
        row,
        '0',
        await privateCustomTime(row.relicId)
      );
    },

    async getSeal(
      relicId: string,
      version: number
    ): Promise<SealRow | undefined> {
      const found = await get<SealRow>(key('seal', relicId, `${version}.json`));
      return found?.value;
    },

    async deleteSeals(relicId: string, version?: number): Promise<number> {
      const prefixUnder = `${key('seal', relicId)}/`;
      const names = (await listObjectNames(prefixUnder)).filter(
        (name) =>
          version === undefined ||
          name === key('seal', relicId, `${version}.json`)
      );
      for (const name of names) {
        await remove(name);
      }
      return names.length;
    },

    /**
     * The grant is created first and the grantee index second, both with the
     * relic's `customTime`. A failed index write removes the grant again.
     */
    async putGrant(row: GrantRow): Promise<boolean> {
      const grantName = key(
        'grant',
        row.relicId,
        `${row.granteeIdentityId}.json`
      );
      const customTime = await privateCustomTime(row.relicId);
      if (!(await put(grantName, row, '0', customTime))) return false;
      try {
        await put(
          key('grant-by-grantee', row.granteeIdentityId, `${row.relicId}.json`),
          { relicId: row.relicId, at: row.grantedAt },
          undefined,
          customTime
        );
      } catch (error) {
        const current = await get<GrantRow>(grantName);
        if (
          current !== undefined &&
          current.value.attestation.nonce === row.attestation.nonce &&
          current.value.revokedAt === undefined
        ) {
          await remove(grantName, current.generation);
        }
        throw error;
      }
      return true;
    },

    async getGrant(
      relicId: string,
      granteeIdentityId: string
    ): Promise<GrantRow | undefined> {
      const found = await get<GrantRow>(
        key('grant', relicId, `${granteeIdentityId}.json`)
      );
      return found?.value;
    },

    async listGrants(relicId: string): Promise<readonly GrantRow[]> {
      const rows = await list<GrantRow>(`${key('grant', relicId)}/`);
      return [...rows].sort(
        (a, b) =>
          a.grantedAt - b.grantedAt ||
          (a.granteeIdentityId < b.granteeIdentityId ? -1 : 1)
      );
    },

    async updateGrant(
      relicId: string,
      granteeIdentityId: string,
      change: (r: GrantRow) => GrantRow
    ): Promise<GrantRow | undefined> {
      return mutateDoc(
        key('grant', relicId, `${granteeIdentityId}.json`),
        change,
        await privateCustomTime(relicId),
        'grant'
      );
    },

    async deleteGrant(
      relicId: string,
      granteeIdentityId: string
    ): Promise<void> {
      await removeGrant(relicId, granteeIdentityId);
    },

    async deleteGrantIf(
      relicId: string,
      granteeIdentityId: string,
      matches: (r: GrantRow) => boolean
    ): Promise<boolean> {
      const name = key('grant', relicId, `${granteeIdentityId}.json`);
      const current = await get<GrantRow>(name);
      if (current === undefined || !matches(current.value)) return false;
      return remove(name, current.generation);
    },
    async deleteGrantsForRelic(relicId: string): Promise<number> {
      const prefixUnder = `${key('grant', relicId)}/`;
      const names = await listObjectNames(prefixUnder);
      for (const name of names) {
        const granteeIdentityId = name
          .slice(prefixUnder.length)
          .replace(/\.json$/, '');
        await removeGrant(relicId, granteeIdentityId);
      }
      return names.length;
    },

    /**
     * Create-only. The initial `customTime` is the invitation expiry, already
     * capped by relik expiry. A claim moves it to the relik expiry.
     */
    async putInvite(row: InviteRow): Promise<boolean> {
      return put(
        key('invite', row.relicId, `${row.inviteId}.json`),
        row,
        '0',
        new Date(row.expiresAt).toISOString()
      );
    },

    async getInvite(
      relicId: string,
      inviteId: string
    ): Promise<InviteRow | undefined> {
      return (await get<InviteRow>(key('invite', relicId, `${inviteId}.json`)))
        ?.value;
    },

    async listInvites(relicId: string): Promise<readonly InviteRow[]> {
      const rows = await list<InviteRow>(`${key('invite', relicId)}/`);
      return [...rows].sort(
        (a, b) =>
          a.createdAt - b.createdAt || (a.inviteId < b.inviteId ? -1 : 1)
      );
    },

    async updateInvite(
      relicId: string,
      inviteId: string,
      change: (r: InviteRow) => InviteRow
    ): Promise<InviteRow | undefined> {
      const name = key('invite', relicId, `${inviteId}.json`);
      for (let attempt = 0; attempt < casAttempts; attempt++) {
        const current = await get<InviteRow>(name);
        if (current === undefined) return undefined;
        const next = change(current.value);
        const customTime =
          next.claimedAt !== undefined || current.value.claimedAt !== undefined
            ? await privateCustomTime(relicId)
            : new Date(current.value.expiresAt).toISOString();
        if (await put(name, next, current.generation, customTime)) return next;
      }
      throw new Error(`gcs invite lost ${casAttempts} compare-and-swap races`);
    },

    async deleteInvite(relicId: string, inviteId: string): Promise<void> {
      await remove(key('invite', relicId, `${inviteId}.json`));
    },

    async putLink(row: LinkRow): Promise<boolean> {
      return put(
        key('link', row.relicId, `${row.linkId}.json`),
        row,
        '0',
        await privateCustomTime(row.relicId)
      );
    },

    async getLink(
      relicId: string,
      linkId: string
    ): Promise<LinkRow | undefined> {
      return (await get<LinkRow>(key('link', relicId, `${linkId}.json`)))
        ?.value;
    },

    async listLinks(relicId: string): Promise<readonly LinkRow[]> {
      const rows = await list<LinkRow>(`${key('link', relicId)}/`);
      return [...rows].sort(
        (a, b) => a.createdAt - b.createdAt || (a.linkId < b.linkId ? -1 : 1)
      );
    },

    async updateLink(
      relicId: string,
      linkId: string,
      change: (r: LinkRow) => LinkRow
    ): Promise<LinkRow | undefined> {
      return mutateDoc<LinkRow>(
        key('link', relicId, `${linkId}.json`),
        change,
        await privateCustomTime(relicId),
        'link'
      );
    },

    async deleteLink(relicId: string, linkId: string): Promise<void> {
      await remove(key('link', relicId, `${linkId}.json`));
    },

    async deleteLinksForRelic(relicId: string): Promise<number> {
      const names = await listObjectNames(`${key('link', relicId)}/`);
      for (const name of names) await remove(name);
      return names.length;
    },

    async deleteInvitesForRelic(relicId: string): Promise<number> {
      const names = await listObjectNames(`${key('invite', relicId)}/`);
      for (const name of names) await remove(name);
      return names.length;
    },

    async addInviteClaimIndex(
      relicId: string,
      identityId: string,
      inviteId: string
    ): Promise<void> {
      const name = key('invite-claim', relicId, `${identityId}.json`);
      const customTime = await privateCustomTime(relicId);
      for (let attempt = 0; attempt < casAttempts; attempt++) {
        const current = await get<InviteClaimIndex>(name);
        if (current?.value.inviteIds.includes(inviteId)) return;
        const next: InviteClaimIndex = {
          relicId,
          identityId,
          inviteIds: [...(current?.value.inviteIds ?? []), inviteId],
        };
        if (await put(name, next, current?.generation ?? '0', customTime))
          return;
      }
      throw new Error(
        `gcs invite claim index lost ${casAttempts} compare-and-swap races`
      );
    },

    async getInviteClaimIndex(
      relicId: string,
      identityId: string
    ): Promise<InviteClaimIndex | undefined> {
      return (
        await get<InviteClaimIndex>(
          key('invite-claim', relicId, `${identityId}.json`)
        )
      )?.value;
    },

    async deleteInviteClaimsForRelic(relicId: string): Promise<number> {
      const names = await listObjectNames(`${key('invite-claim', relicId)}/`);
      for (const name of names) await remove(name);
      return names.length;
    },

    async listGrantsForGrantee(
      granteeIdentityId: string
    ): Promise<readonly GrantRow[]> {
      const prefixUnder = `${key('grant-by-grantee', granteeIdentityId)}/`;
      const relicIds = (await listObjectNames(prefixUnder)).map((name) =>
        name.slice(prefixUnder.length).replace(/\.json$/, '')
      );
      const found = await mapConcurrent(relicIds, 16, (relicId) =>
        get<GrantRow>(key('grant', relicId, `${granteeIdentityId}.json`))
      );
      return found
        .filter(
          (g): g is Versioned<GrantRow> =>
            g !== undefined && g.value.granteeIdentityId === granteeIdentityId
        )
        .map((g) => g.value)
        .sort(
          (a, b) =>
            a.grantedAt - b.grantedAt || (a.relicId < b.relicId ? -1 : 1)
        );
    },

    async putAccessRequest(row: AccessRequestRow): Promise<boolean> {
      return put(
        key('access-request', row.relicId, `${row.requesterIdentityId}.json`),
        row,
        '0',
        await privateCustomTime(row.relicId)
      );
    },

    async getAccessRequest(
      relicId: string,
      requesterIdentityId: string
    ): Promise<AccessRequestRow | undefined> {
      const found = await get<AccessRequestRow>(
        key('access-request', relicId, `${requesterIdentityId}.json`)
      );
      return found?.value;
    },

    async listAccessRequests(
      relicId: string
    ): Promise<readonly AccessRequestRow[]> {
      const rows = await list<AccessRequestRow>(
        `${key('access-request', relicId)}/`
      );
      return [...rows].sort(
        (a, b) =>
          a.requestedAt - b.requestedAt ||
          (a.requesterIdentityId < b.requesterIdentityId ? -1 : 1)
      );
    },

    async updateAccessRequest(
      relicId: string,
      requesterIdentityId: string,
      change: (r: AccessRequestRow) => AccessRequestRow
    ): Promise<AccessRequestRow | undefined> {
      return mutateDoc(
        key('access-request', relicId, `${requesterIdentityId}.json`),
        change,
        await privateCustomTime(relicId),
        'access request'
      );
    },

    async deleteAccessRequestsForRelic(relicId: string): Promise<number> {
      const names = await listObjectNames(`${key('access-request', relicId)}/`);
      for (const name of names) {
        await remove(name);
      }
      return names.length;
    },

    async putOwnedRelic(
      row: OwnedRelicRow,
      options?: { readonly expiresAt: number | undefined }
    ): Promise<void> {
      const customTime =
        options === undefined
          ? await privateCustomTime(row.relicId)
          : customTimeOf({
              access: row.access === 'public' ? undefined : row.access,
              expiresAt: options.expiresAt,
            });
      await put(
        key('owner-relic', row.ownerIdentityId, `${row.relicId}.json`),
        row,
        undefined,
        customTime
      );
    },

    async listOwnedRelics(
      ownerIdentityId: string
    ): Promise<readonly OwnedRelicRow[]> {
      const rows = await list<OwnedRelicRow>(
        `${key('owner-relic', ownerIdentityId)}/`
      );
      return [...rows].sort(
        (a, b) => a.at - b.at || (a.relicId < b.relicId ? -1 : 1)
      );
    },

    async deleteOwnedRelic(
      ownerIdentityId: string,
      relicId: string
    ): Promise<void> {
      await remove(key('owner-relic', ownerIdentityId, `${relicId}.json`));
    },

    async putAddressOwned(row: AddressOwnedRow): Promise<void> {
      const ownerAddress = normalizeEmail(row.ownerAddress);
      await put(
        key(
          'owner-address',
          await sha256Hex(ownerAddress),
          `${row.relicId}.json`
        ),
        { ...row, ownerAddress },
        undefined,
        await privateCustomTime(row.relicId)
      );
    },

    async listAddressOwned(
      address: string
    ): Promise<readonly AddressOwnedRow[]> {
      const rows = await list<AddressOwnedRow>(
        `${key('owner-address', await sha256Hex(normalizeEmail(address)))}/`
      );
      return [...rows].sort(
        (a, b) => a.at - b.at || (a.relicId < b.relicId ? -1 : 1)
      );
    },

    async deleteAddressOwned(address: string, relicId: string): Promise<void> {
      await remove(
        key(
          'owner-address',
          await sha256Hex(normalizeEmail(address)),
          `${relicId}.json`
        )
      );
    },

    /**
     * The access log is one object per event, named by its time so a listing
     * sorts. Its `customTime` is one day before `retainUntil`, so the lifecycle
     * rule erases the event on the day it stops being retained.
     */
    async appendAccessEvent(event: AccessEvent): Promise<void> {
      const stamp = String(event.at).padStart(16, '0');
      const suffix = crypto.randomUUID().slice(0, 8);
      await put(
        key('access', event.ownerIdentityId, `${stamp}-${suffix}.json`),
        event,
        undefined,
        new Date(event.retainUntil - DAY_MS).toISOString()
      );
    },

    async listAccessEvents(
      ownerIdentityId: string,
      now: number,
      relicId?: string
    ): Promise<readonly AccessEvent[]> {
      const rows = await list<AccessEvent>(
        `${key('access', ownerIdentityId)}/`
      );
      return rows
        .filter(
          (e) =>
            e.retainUntil > now &&
            (relicId === undefined || e.relicId === relicId)
        )
        .sort((a, b) => a.at - b.at || (a.eventId < b.eventId ? -1 : 1));
    },
  };

  function dedupKey(id: string, ip: string): string {
    // The IP is part of a key in a bucket, so it is hashed rather than spelled
    // out. Same reason the mint log records what it records and no more.
    return key('dedup', id, `${fnv1a(ip)}.json`);
  }

  /**
   * Read-modify-write a relic row under its generation, retrying on loss.
   *
   * Returns undefined if the row is gone, which callers treat the same way
   * they treat a relic that never existed.
   */
  async function mutateRelic(
    id: string,
    change: (row: RelicRow) => RelicRow
  ): Promise<RelicRow | undefined> {
    const name = key('relic', `${id}.json`);

    for (let attempt = 0; attempt < casAttempts; attempt++) {
      const current = await get<RelicRow>(name);
      if (current === undefined) return undefined;

      const next = change(current.value);
      if (await put(name, next, current.generation, customTimeOf(next))) {
        return next;
      }
    }

    throw new Error(
      `gcs relik ${id} lost ${casAttempts} compare-and-swap races; ` +
        'refusing to write a count derived from stale state'
    );
  }
}

/** Small non-cryptographic hash, used only to avoid writing an IP into a key. */
function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}
