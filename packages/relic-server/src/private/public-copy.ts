/**
 * Public copies (`docs/plans/public-copy`): the owner's browser re-encrypts one
 * version under a fresh key, the service holds that key wrapped, and the copy
 * opens with no fragment.
 *
 * The original is the only authority on a copy's life (`resolveCopy`), so a
 * sweep here tidies storage and destroys keys rather than deciding who may
 * read. Every race between a write and a delete rests on two orderings: the
 * cascade index is written before anything else of a copy, and a writer checks
 * the original again after its last write. A deleter sweeps, commits, and
 * sweeps again, so one side always sees the other.
 *
 * A pending copy's objects are dated to its creation, so the bucket erases an
 * abandoned upload on its own. Publishing is what gives them the original's
 * lifetime.
 */

import {
  encryptedSize,
  isRendererClass,
  isStorableTitle,
  normalizeEmail,
  parseRelicId,
} from '@relic/format';
import { COVER_TYPES, isCoverKind } from '@relic/format/cover';
import {
  decodeBase64url,
  encodeBase64url,
  keyCommitment,
  ownerPublishBodySha256,
} from '@relic/format/private';
import type { RelicConfig } from '../config.ts';
import { publicCopyKeyAad } from '../key-wrap.ts';
import { ProblemError, type ProblemExtensions } from '../problems.ts';
import type {
  IdentityRecord,
  PasskeyRecord,
  PublicCopyFields,
  PublicCopyIndexRow,
  ReasonClass,
  RelicRow,
  Tombstone,
} from '../store.ts';
import { logAccess, publishTokenOk } from './access.ts';
import { verifyAttestation, type VerifiedAttestation } from './attest.ts';
import { identityHolds } from './browsers.ts';
import {
  DAY_MS,
  iso,
  type PrivateEnv,
  randomBytes,
  resolveCopy,
  sha256Hex,
} from './context.ts';
import { currentIdentity, identitySigner } from './identity.ts';
import { ownedRelic } from './relic.ts';

/** Live copies one original may have. */
export const PUBLIC_COPY_LIMIT = 20;

/**
 * The ciphertext `customTime` of a copy that stopped expiring. An object's
 * custom time cannot move earlier or be cleared, so "never" is a far date.
 */
export const NEVER_ERASED = Date.UTC(2200, 0, 1);

/** Writes before a lifetime or marker that keeps changing is given up on. */
const SETTLE_PASSES = 5;

export function publicCopiesAllowed(
  config: RelicConfig,
  email: string
): boolean {
  return (
    config.publicCopies === 'all' ||
    config.publicCopies.includes(normalizeEmail(email))
  );
}

function refuse(check: NonNullable<ProblemExtensions['copy_check']>): never {
  throw new ProblemError('invalid_public_copy', { copy_check: check });
}

function removed(copyId: string): ProblemError {
  return new ProblemError('relic_removed', { relic_id: copyId });
}

/** The index entry of a copy row, rebuilt from the row itself. */
export function copyRef(row: RelicRow): PublicCopyIndexRow {
  const copy = row.publicCopy;
  if (copy === undefined || row.ownerIdentityId === undefined) {
    throw removed(row.id);
  }
  return {
    copyId: row.id,
    originId: copy.originId,
    originVersion: copy.originVersion,
    ownerIdentityId: row.ownerIdentityId,
    createdAt: row.grantedAt,
  };
}

// ---------------------------------------------------------------- destruction

/** Who ends a copy, which decides its tombstone and whether its row is kept. */
export type DestroyCause =
  | { readonly kind: 'owner' }
  | {
      readonly kind: 'operator';
      readonly operator: string;
      readonly reasonClass: ReasonClass;
      readonly reportReference: string | undefined;
      /** Adds the copy's own ciphertext hash to the blocklist. */
      readonly blocklist: boolean;
    };

/** The cause a sweep inherits from how the original ended. */
export async function causeOf(
  env: PrivateEnv,
  originId: string
): Promise<DestroyCause> {
  const stone = await env.store.getTombstone(originId);
  if (stone === undefined || stone.kind === 'owner') return { kind: 'owner' };
  return {
    kind: 'operator',
    operator: stone.operator,
    reasonClass: stone.reasonClass,
    reportReference: stone.reportReference,
    blocklist:
      stone.reasonClass === 'abuse' || stone.reasonClass === 'blocklist_match',
  };
}

/**
 * Ends one copy and destroys its key. Idempotent, and ordered so that stopping
 * after any step leaves nothing that serves: tombstone, key, objects, row, and
 * the cascade index last so an interrupted sweep can resume.
 */
export async function destroyCopy(
  env: PrivateEnv,
  ref: Pick<PublicCopyIndexRow, 'copyId' | 'originId' | 'ownerIdentityId'>,
  cause: DestroyCause
): Promise<void> {
  const { copyId, originId } = ref;
  const row = await env.store.getRelic(copyId);
  if (row !== undefined && row.publicCopy?.originId !== originId) {
    // The id belongs to another relik: only the stale index entry is ours.
    await env.store.deletePublicCopyIndex(originId, copyId);
    return;
  }

  let stone: Tombstone | undefined = await env.store.getTombstone(copyId);
  if (stone === undefined) {
    stone =
      cause.kind === 'operator' && row?.publicCopy !== undefined
        ? {
            id: copyId,
            publishIp: row.publishIp,
            publishedAt: row.publishedAt,
            publishingClient: row.publishingClient,
            rendererClass: row.rendererClass,
            ciphertextHash: row.publicCopy.ciphertextSha256,
            deletedAt: env.now,
            operator: cause.operator,
            reasonClass: cause.reasonClass,
            reportReference: cause.reportReference,
          }
        : { kind: 'owner', id: copyId, deletedAt: env.now };
    await env.store.putTombstone(stone);
  }
  if (cause.kind === 'operator' && cause.blocklist && row?.publicCopy) {
    await env.store.blocklist(row.publicCopy.ciphertextSha256);
  }

  const destroyed = await env.store.updateRelic(copyId, (cur) => {
    if (cur.publicCopy?.originId !== originId) return cur;
    const { wrappedKey: _key, ...copy } = cur.publicCopy;
    return {
      ...cur,
      publicCopy: { ...copy, destroyedAt: copy.destroyedAt ?? env.now },
    };
  });
  await env.storage.delete(env.objectKey(copyId, 1));
  await env.store.deleteCovers(copyId);
  await env.store.deleteOwnedRelic(ref.ownerIdentityId, copyId);
  await env.store.setIndexedMarker(copyId, false);
  // An operator takedown keeps the row (`service.md` section 4).
  if (stone.kind === 'owner' && destroyed?.publicCopy?.originId === originId) {
    await env.store.deleteRelicRow(copyId);
  }
  await env.store.deletePublicCopyIndex(originId, copyId);
}

/** Destroys an original's copies, or those of the named versions. */
export async function sweepCopies(
  env: PrivateEnv,
  originId: string,
  cause: DestroyCause,
  versions?: readonly number[]
): Promise<number> {
  let count = 0;
  for (const ref of await env.store.listPublicCopies(originId)) {
    if (versions !== undefined && !versions.includes(ref.originVersion)) {
      continue;
    }
    await destroyCopy(env, ref, cause);
    count++;
  }
  return count;
}

/** Finishes, best effort, the sweep of a copy a read found dead. */
export async function finishSweep(
  env: PrivateEnv,
  row: RelicRow
): Promise<void> {
  try {
    const ref = copyRef(row);
    await destroyCopy(env, ref, await causeOf(env, ref.originId));
  } catch (error) {
    console.error('relic: public copy sweep failed:', error);
  }
}

/**
 * The check after a writer's last write: whatever a crossing delete left behind
 * is removed here. Returns the copy's current life. An expired original is
 * refused and not swept, because an extension could be in flight.
 */
async function requireSurviving(env: PrivateEnv, ref: PublicCopyIndexRow) {
  const row = await env.store.getRelic(ref.copyId);
  if (
    (await env.store.getTombstone(ref.copyId)) !== undefined ||
    row === undefined
  ) {
    await destroyCopy(env, ref, { kind: 'owner' });
    throw removed(ref.copyId);
  }
  const copy = await resolveCopy(env.store, row, env.now);
  if (copy.state === 'dead') {
    if (copy.reason === 'expired') {
      throw new ProblemError('relic_expired', { relic_id: ref.copyId });
    }
    await destroyCopy(env, ref, await causeOf(env, ref.originId));
    throw removed(ref.copyId);
  }
  return copy;
}

/**
 * The life of a copy that is served right now, or undefined. A dead one found
 * here has its sweep finished.
 */
export async function servedCopy(
  env: PrivateEnv,
  row: RelicRow
): Promise<{ readonly expiresAt: number | undefined } | undefined> {
  if ((await env.store.getTombstone(row.id)) !== undefined) {
    await finishSweep(env, row);
    return undefined;
  }
  const copy = await resolveCopy(env.store, row, env.now);
  if (copy.state === 'dead') {
    if (copy.reason === 'removed') await finishSweep(env, row);
    return undefined;
  }
  return copy.state === 'live' ? copy : undefined;
}

// ---------------------------------------------------------------- lifetime

/**
 * Gives one published copy a lifetime. A pending copy keeps its short
 * deadline. The row is written last, so a failed attempt is repeated in full
 * by the next one.
 */
async function syncCopy(
  env: PrivateEnv,
  ref: PublicCopyIndexRow,
  expiresAt: number | undefined
): Promise<void> {
  const row = await env.store.getRelic(ref.copyId);
  const copy = row?.publicCopy;
  if (
    row === undefined ||
    copy === undefined ||
    copy.originId !== ref.originId ||
    copy.destroyedAt !== undefined ||
    copy.wrappedKey === undefined
  ) {
    return;
  }
  await env.store.syncPublicCopyTimes(ref, expiresAt);
  const name = env.objectKey(row.id, 1);
  try {
    await env.storage.setCustomTime(name, expiresAt ?? NEVER_ERASED);
  } catch (error) {
    // A delete that just took the object leaves nothing to date.
    if ((await env.storage.stat(name)) !== undefined) throw error;
    return;
  }
  if (row.expiresAt === expiresAt) return;
  await env.store.updateRelic(ref.copyId, (cur) =>
    cur.publicCopy?.destroyedAt !== undefined ? cur : { ...cur, expiresAt }
  );
}

/**
 * Writes the original's lifetime until the original reads the same after the
 * write as before it. Writers are not ordered, so one that lands a stale value
 * over a newer one sees the change and writes again.
 */
async function converge(
  env: PrivateEnv,
  originId: string,
  write: (expiresAt: number | undefined) => Promise<void>
): Promise<void> {
  let origin = await env.store.getRelic(originId);
  for (let pass = 0; pass < SETTLE_PASSES; pass++) {
    if (origin === undefined) return;
    const { expiresAt } = origin;
    await write(expiresAt);
    origin = await env.store.getRelic(originId);
    if (origin?.expiresAt === expiresAt) return;
  }
  throw new Error(`relik ${originId} kept changing lifetime during a sync`);
}

/**
 * Raises the copies to a lifetime their original is about to take, so the
 * bucket cannot erase one in between.
 */
export async function raiseCopies(
  env: PrivateEnv,
  originId: string,
  expiresAt: number | undefined
): Promise<void> {
  for (const ref of await env.store.listPublicCopies(originId)) {
    await syncCopy(env, ref, expiresAt);
  }
}

/** Gives every copy its original's current lifetime. */
export async function syncCopies(
  env: PrivateEnv,
  originId: string
): Promise<void> {
  await converge(env, originId, (expiresAt) =>
    raiseCopies(env, originId, expiresAt)
  );
}

// ---------------------------------------------------------------- indexing

/** Whether the row itself asks to be listed. */
function wantsListing(row: RelicRow | undefined): boolean {
  return (
    row?.publicCopy !== undefined &&
    row.publicCopy.destroyedAt === undefined &&
    row.publicCopy.indexed
  );
}

/**
 * Makes the robots marker say what the row says, rereading until both agree.
 * The row is always written first, and `listableCopies` checks it again, so a
 * failed or late marker write never lists a copy that opted out.
 */
async function settleMarker(env: PrivateEnv, copyId: string): Promise<boolean> {
  let row = await env.store.getRelic(copyId);
  let on = wantsListing(row);
  for (let pass = 0; pass < SETTLE_PASSES; pass++) {
    await env.store.setIndexedMarker(copyId, on, row?.expiresAt);
    row = await env.store.getRelic(copyId);
    if (wantsListing(row) === on) break;
    on = !on;
  }
  return on;
}

/**
 * The marked copies robots.txt may list: each is live and opted in right now,
 * whatever its marker says.
 */
export async function listableCopies(
  env: PrivateEnv,
  ids: readonly string[]
): Promise<string[]> {
  const listable: string[] = [];
  for (let start = 0; start < ids.length; start += 16) {
    const batch = ids.slice(start, start + 16);
    const keep = await Promise.all(
      batch.map(async (id) => {
        const row = await env.store.getRelic(id);
        return (
          row !== undefined &&
          wantsListing(row) &&
          (await env.store.getTombstone(id)) === undefined &&
          (await resolveCopy(env.store, row, env.now)).state === 'live'
        );
      })
    );
    listable.push(...batch.filter((_, index) => keep[index]));
  }
  return listable;
}

// ---------------------------------------------------------------- create

const HEX_32 = /^[0-9a-f]{64}$/;

function parseCover(
  value: unknown,
  config: RelicConfig
): PublicCopyFields['cover'] {
  if (value === null) return undefined;
  if (
    typeof value !== 'object' ||
    !('kind' in value) ||
    !('type' in value) ||
    !('sha256' in value) ||
    !('bytes' in value)
  ) {
    refuse('cover');
  }
  const { kind, sha256, bytes } = value;
  const type = COVER_TYPES.find((candidate) => candidate === value.type);
  if (
    !isCoverKind(kind) ||
    type === undefined ||
    typeof sha256 !== 'string' ||
    !HEX_32.test(sha256) ||
    typeof bytes !== 'number' ||
    !Number.isSafeInteger(bytes) ||
    bytes < 1 ||
    bytes > config.coverCapBytes
  ) {
    refuse('cover');
  }
  return { kind, type, sha256, bytes };
}

/** Every field of the create request but the version, which needs the original. */
function parseCreate(body: Record<string, unknown>, config: RelicConfig) {
  const copyId = body['copy_id'];
  const rendererClass = body['renderer_class'];
  const declared = body['declared_size_bytes'];
  const ciphertext = body['declared_ciphertext_bytes'];
  const ciphertextSha256 = body['ciphertext_sha256'];
  const commitment = body['key_commitment'];
  const rawTitle = body['title'];
  const indexed = body['indexed'];
  let canonical: string | undefined;
  try {
    canonical = typeof copyId === 'string' ? parseRelicId(copyId) : undefined;
  } catch {
    canonical = undefined;
  }
  if (
    typeof copyId !== 'string' ||
    canonical !== copyId ||
    typeof rendererClass !== 'string' ||
    !isRendererClass(rendererClass) ||
    typeof declared !== 'number' ||
    !Number.isSafeInteger(declared) ||
    declared < 0 ||
    typeof ciphertextSha256 !== 'string' ||
    !HEX_32.test(ciphertextSha256) ||
    typeof commitment !== 'string' ||
    !HEX_32.test(commitment) ||
    typeof indexed !== 'boolean'
  ) {
    refuse('shape');
  }
  if (declared === 0) refuse('empty');
  if (
    declared > config.plaintextCapBytes ||
    ciphertext !== encryptedSize(declared)
  ) {
    refuse('size');
  }
  let title: string | undefined;
  if (rawTitle !== null) {
    title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
    if (title.length === 0 || !isStorableTitle(title)) refuse('title');
  }
  return {
    copyId,
    rendererClass,
    declared,
    ciphertext: encryptedSize(declared),
    ciphertextSha256,
    keyCommitment: commitment,
    title,
    indexed,
    cover: parseCover(body['cover'], config),
  };
}

/** A fresh assertion from a passkey bound to the owner's identity, or its authorized browser. */
async function requireBoundCredential(
  env: PrivateEnv,
  owner: IdentityRecord,
  verified: VerifiedAttestation
): Promise<Record<string, unknown>> {
  if (!(await identityHolds(env, owner, verified))) {
    throw new ProblemError('passkey_verification_failed', {
      passkey_check: 'credential',
    });
  }
  const statement = verified.statements[0]?.statement;
  if (statement?.['owner_identity_id'] !== owner.identityId) {
    throw new ProblemError('invalid_statement', { statement_check: 'owner' });
  }
  return statement;
}

/**
 * Refuses a copy past the limit, after this copy is listed so that concurrent
 * creates see each other. An upload abandoned for a day is swept on the way.
 */
async function requireRoom(
  env: PrivateEnv,
  ref: PublicCopyIndexRow
): Promise<void> {
  let others = 0;
  for (const other of await env.store.listPublicCopies(ref.originId)) {
    if (other.copyId === ref.copyId) continue;
    const copy = (await env.store.getRelic(other.copyId))?.publicCopy;
    if (
      copy?.destroyedAt !== undefined ||
      (copy?.wrappedKey === undefined && env.now - other.createdAt >= DAY_MS)
    ) {
      await destroyCopy(env, other, { kind: 'owner' });
      continue;
    }
    others++;
  }
  if (others >= PUBLIC_COPY_LIMIT) {
    await env.store.deletePublicCopyIndex(ref.originId, ref.copyId);
    throw new ProblemError('public_copy_limit', { relic_id: ref.originId });
  }
}

export async function createCopy(
  env: PrivateEnv,
  input: {
    readonly email: string;
    readonly originId: string;
    readonly passkeys: PasskeyRecord | undefined;
    readonly body: Record<string, unknown>;
    readonly ip: string;
  }
): Promise<Record<string, unknown>> {
  const email = normalizeEmail(input.email);
  if (!publicCopiesAllowed(env.config, email)) {
    throw new ProblemError('public_copies_disabled');
  }
  env.limit('public-copy', email, env.config.privateRateLimit);
  if ((await currentIdentity(env, email)) === undefined) {
    throw new ProblemError('identity_required');
  }
  const { row: origin, owner } = await ownedRelic(env, email, input.originId);
  const request = parseCreate(input.body, env.config);
  const version = input.body['version'];
  if (
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    version > origin.version ||
    origin.deletedVersions?.includes(version) === true
  ) {
    throw new ProblemError('invalid_relic_version', { relic_id: origin.id });
  }
  const published =
    origin.access === 'private'
      ? version <= (origin.sealedVersion ?? 0)
      : (await env.storage.stat(env.objectKey(origin.id, version))) !==
        undefined;
  if (!published) {
    throw new ProblemError('relic_not_yet_published', {
      relic_id: origin.id,
      retry_after_seconds: 5,
    });
  }

  let bodyHash: string;
  try {
    bodyHash = await ownerPublishBodySha256(input.body, 'attestation');
  } catch {
    refuse('shape');
  }
  const verified = await verifyAttestation(env, {
    bundle: input.body['attestation'],
    purpose: 'public_copy',
    email: owner.email,
    passkeys: input.passkeys,
    signerKey: identitySigner(owner),
    relicId: origin.id,
  });
  const statement = await requireBoundCredential(env, owner, verified);
  const signed = {
    copy_id: request.copyId,
    version,
    ciphertext_sha256: request.ciphertextSha256,
    key_commitment: request.keyCommitment,
    body_sha256: bodyHash,
  };
  for (const [field, value] of Object.entries(signed)) {
    if (statement[field] !== value) {
      throw new ProblemError('invalid_statement', { statement_check: field });
    }
  }

  const collision = () =>
    new ProblemError('relic_id_collision', { relic_id: request.copyId });
  if (
    (await env.store.getRelic(request.copyId)) !== undefined ||
    (await env.store.getTombstone(request.copyId)) !== undefined
  ) {
    throw collision();
  }
  const ref: PublicCopyIndexRow = {
    copyId: request.copyId,
    originId: origin.id,
    originVersion: version,
    ownerIdentityId: owner.identityId,
    createdAt: env.now,
  };
  // Every pending object is dated to now; `complete` moves it.
  if (!(await env.store.putPublicCopyIndex(ref, env.now))) {
    throw collision();
  }
  await requireRoom(env, ref);

  const token = encodeBase64url(randomBytes(32));
  const created = await env.store.createRelic({
    id: ref.copyId,
    access: 'public_copy',
    ownerIdentityId: owner.identityId,
    publishIp: input.ip,
    grantedAt: env.now,
    expiresAt: origin.expiresAt,
    rendererClass: request.rendererClass,
    publishingClient: 'public-copy',
    declaredSizeBytes: request.declared,
    version: 1,
    publishTokenHash: await sha256Hex(token),
    mintsUsed: 0,
    title: request.title,
    settings: {
      suggestions: false,
      comments: false,
      signing: false,
      notifications: false,
    },
    publicCopy: {
      originId: origin.id,
      originVersion: version,
      ciphertextSha256: request.ciphertextSha256,
      keyCommitment: request.keyCommitment,
      indexed: request.indexed,
      cover: request.cover,
      attestation: verified.attestation,
    },
  });
  if (!created) {
    await env.store.deletePublicCopyIndex(ref.originId, ref.copyId);
    throw collision();
  }
  // Create-only: once bytes are there, this grant cannot replace them.
  const upload = await env.storage.signUpload(
    env.objectKey(ref.copyId, 1),
    request.ciphertext,
    env.config.uploadUrlValiditySeconds,
    env.now,
    env.now,
    true
  );
  const life = await requireSurviving(env, ref);
  return {
    relic_id: ref.copyId,
    copy_token: token,
    upload_url: upload.url,
    upload_method: upload.method,
    upload_headers: upload.headers,
    upload_expires_at: iso(upload.expiresAt),
    relic_expires_at: life.expiresAt === undefined ? null : iso(life.expiresAt),
  };
}

// ---------------------------------------------------------------- complete

/**
 * Takes the key of an uploaded copy and makes it openable. Idempotent for the
 * same token and key.
 */
export async function completeCopy(
  env: PrivateEnv,
  input: {
    readonly email: string;
    readonly row: RelicRow;
    readonly body: Record<string, unknown>;
  }
): Promise<Record<string, unknown>> {
  const { row, body } = input;
  const ref = copyRef(row);
  const copy = row.publicCopy!;
  const me = await currentIdentity(env, input.email);
  if (me === undefined || me.identityId !== ref.ownerIdentityId) {
    throw new ProblemError('owner_required', { relic_id: row.id });
  }
  const token = body['copy_token'];
  const encoded = body['key'];
  if (typeof token !== 'string' || typeof encoded !== 'string') {
    refuse('shape');
  }
  if (!(await publishTokenOk(row, token))) refuse('token');
  if (copy.destroyedAt !== undefined) throw removed(row.id);

  let key: Uint8Array;
  try {
    key = decodeBase64url(encoded);
  } catch {
    refuse('key');
  }
  let wrapped = copy.wrappedKey;
  let expiresAt: number | undefined;
  try {
    if (
      key.length !== 16 ||
      (await keyCommitment({ relicId: row.id, version: 1, key })) !==
        copy.keyCommitment
    ) {
      refuse('key');
    }
    const name = env.objectKey(row.id, 1);
    const object = await env.storage.stat(name);
    if (object === undefined) {
      throw new ProblemError('relic_not_yet_published', {
        relic_id: row.id,
        retry_after_seconds: 5,
      });
    }
    if (object.length !== encryptedSize(row.declaredSizeBytes)) refuse('size');
    if ((await env.storage.digest(name)) !== copy.ciphertextSha256) {
      throw new ProblemError('seal_digest_mismatch');
    }
    // Read grants name this generation. The digest read whatever was current,
    // so the object must still be the one `stat` saw.
    if (
      object.generation === undefined ||
      (await env.storage.stat(name))?.generation !== object.generation
    ) {
      throw new ProblemError('seal_digest_mismatch');
    }
    expiresAt = (await requireSurviving(env, ref)).expiresAt;
    if (wrapped === undefined) {
      try {
        if (env.keyWrapper === undefined) throw new Error('no key wrapper');
        wrapped = await env.keyWrapper.wrap(key, publicCopyKeyAad(row.id));
      } catch (error) {
        console.error('relic: public copy key wrap failed:', error);
        throw new ProblemError('public_key_unavailable');
      }
    }
    // Off the pending deadline before the key makes the copy live: a crash
    // after that must not leave one the bucket erases or forgets to list.
    try {
      await env.storage.setCustomTime(name, expiresAt ?? NEVER_ERASED);
    } catch (error) {
      // A delete that just took the object is named as a removal.
      await requireSurviving(env, ref);
      throw error;
    }
    await env.store.syncPublicCopyTimes(ref, expiresAt, 'index');
    const published = await env.store.updateRelic(row.id, (cur) => {
      const current = cur.publicCopy;
      if (current === undefined || current.destroyedAt !== undefined) {
        throw removed(row.id);
      }
      return {
        ...cur,
        expiresAt,
        publishedAt: cur.publishedAt ?? env.now,
        objectLength: object.length,
        objectCrc32c: object.crc32c,
        publicCopy: {
          ...current,
          generation: object.generation,
          wrappedKey: current.wrappedKey ?? wrapped,
        },
      };
    });
    if (published?.publicCopy === undefined) throw removed(row.id);
  } finally {
    key.fill(0);
  }

  // An upload left for a day may have had its listing erased. Create-only, so
  // this changes nothing otherwise.
  await env.store.putPublicCopyIndex(ref, expiresAt);
  await env.store.putOwnedRelic(
    {
      relicId: row.id,
      ownerIdentityId: ref.ownerIdentityId,
      access: 'public_copy',
      at: row.grantedAt,
    },
    { expiresAt }
  );
  const indexed = await settleMarker(env, row.id);
  // Moves the cover and marker too.
  await converge(env, ref.originId, (current) => syncCopy(env, ref, current));
  const life = await requireSurviving(env, ref);
  return {
    relic_id: row.id,
    url: `${new URL(env.config.serviceOrigin).origin}/${row.id}`,
    relic_expires_at: life.expiresAt === undefined ? null : iso(life.expiresAt),
    indexed,
  };
}

// ---------------------------------------------------------------- reading

/** The key of a live copy, base64url, for the mint that carries it. */
export async function contentKeyOf(
  env: PrivateEnv,
  row: RelicRow
): Promise<string> {
  const wrapped = row.publicCopy?.wrappedKey;
  let key: Uint8Array;
  try {
    if (env.keyWrapper === undefined || wrapped === undefined) {
      throw new Error('no key wrapper');
    }
    key = await env.keyWrapper.unwrap(wrapped, publicCopyKeyAad(row.id));
  } catch (error) {
    console.error('relic: public copy key unwrap failed:', error);
    throw new ProblemError('public_key_unavailable');
  }
  try {
    return encodeBase64url(key);
  } finally {
    key.fill(0);
  }
}

/** The live copies of one original, for its owner. */
export async function listCopies(
  env: PrivateEnv,
  email: string,
  originId: string
): Promise<Record<string, unknown>[]> {
  await ownedRelic(env, email, originId);
  const origin = new URL(env.config.serviceOrigin).origin;
  const copies: Record<string, unknown>[] = [];
  for (const ref of await env.store.listPublicCopies(originId)) {
    const row = await env.store.getRelic(ref.copyId);
    if (row?.publicCopy?.originId !== originId) continue;
    if ((await servedCopy(env, row)) === undefined) continue;
    copies.push({
      relic_id: row.id,
      url: `${origin}/${row.id}`,
      version: ref.originVersion,
      title: row.title ?? null,
      indexed: row.publicCopy.indexed,
      created_at: iso(row.grantedAt),
    });
  }
  return copies;
}

export async function setCopySettings(
  env: PrivateEnv,
  input: {
    readonly email: string;
    readonly copyId: string;
    readonly passkeys: PasskeyRecord | undefined;
    readonly attestation: unknown;
  }
): Promise<{ indexed: boolean }> {
  const { row, owner } = await ownedRelic(env, input.email, input.copyId);
  const verified = await verifyAttestation(env, {
    bundle: input.attestation,
    purpose: 'public_copy_settings',
    email: owner.email,
    passkeys: input.passkeys,
    signerKey: identitySigner(owner),
    relicId: row.id,
  });
  const indexed =
    (await requireBoundCredential(env, owner, verified))['indexed'] === true;
  const updated = await env.store.updateRelic(row.id, (cur) => {
    if (
      cur.publicCopy === undefined ||
      cur.publicCopy.destroyedAt !== undefined
    ) {
      throw removed(row.id);
    }
    return { ...cur, publicCopy: { ...cur.publicCopy, indexed } };
  });
  if (updated === undefined) throw removed(row.id);
  if (updated.publicCopy?.wrappedKey !== undefined) {
    await settleMarker(env, row.id);
    // A revoke that crossed this must not leave a marker behind.
    if (indexed) await requireSurviving(env, copyRef(updated));
  }
  await logAccess(env, owner.identityId, row.id, 'settings', {
    actorIdentityId: owner.identityId,
  });
  return { indexed };
}
