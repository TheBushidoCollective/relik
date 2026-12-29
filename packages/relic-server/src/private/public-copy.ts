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
const NEVER_ERASED = Date.UTC(2200, 0, 1);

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
 * Gives one copy the original's lifetime. The row is written last, so a failed
 * attempt is repeated in full by the next one.
 */
export async function syncCopy(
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
    copy.destroyedAt !== undefined
  ) {
    return;
  }
  await env.store.syncPublicCopyTimes(ref, expiresAt);
  const pending = copy.wrappedKey === undefined;
  if (!pending && (expiresAt !== undefined || row.expiresAt !== undefined)) {
    await env.storage.setCustomTime(
      env.objectKey(row.id, 1),
      expiresAt ?? NEVER_ERASED
    );
  }
  // A pending upload was signed with the mirrored deadline, so a pending row
  // keeps it: `complete` reads it to know the object has to be moved out.
  if (row.expiresAt === expiresAt || (pending && expiresAt === undefined)) {
    return;
  }
  await env.store.updateRelic(ref.copyId, (cur) =>
    cur.publicCopy?.destroyedAt !== undefined ? cur : { ...cur, expiresAt }
  );
}

export async function syncCopies(
  env: PrivateEnv,
  originId: string,
  expiresAt: number | undefined
): Promise<void> {
  for (const ref of await env.store.listPublicCopies(originId)) {
    await syncCopy(env, ref, expiresAt);
  }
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

/** A fresh assertion from a passkey bound to the owner's identity. */
function requireBoundCredential(
  owner: IdentityRecord,
  verified: VerifiedAttestation
): Record<string, unknown> {
  if (
    !owner.credentials.some(
      (credential) => credential.credentialId === verified.credentialId
    )
  ) {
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
  const statement = requireBoundCredential(owner, verified);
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
  if (!(await env.store.putPublicCopyIndex(ref, origin.expiresAt))) {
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
  const upload = await env.storage.signUpload(
    env.objectKey(ref.copyId, 1),
    request.ciphertext,
    env.config.uploadUrlValiditySeconds,
    env.now,
    origin.expiresAt
  );
  const life = await requireSurviving(env, ref);
  if (life.expiresAt !== origin.expiresAt) {
    await syncCopy(env, ref, life.expiresAt);
  }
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
    // Before the row forgets the mirror, so a repeat still knows to move it.
    if (expiresAt !== undefined || row.expiresAt !== undefined) {
      try {
        await env.storage.setCustomTime(name, expiresAt ?? NEVER_ERASED);
      } catch (error) {
        // A delete that just took the object is named as a removal.
        await requireSurviving(env, ref);
        throw error;
      }
    }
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
          wrappedKey: current.wrappedKey ?? wrapped,
        },
      };
    });
    if (published?.publicCopy === undefined) throw removed(row.id);
  } finally {
    key.fill(0);
  }

  await env.store.putOwnedRelic(
    {
      relicId: row.id,
      ownerIdentityId: ref.ownerIdentityId,
      access: 'public_copy',
      at: row.grantedAt,
    },
    { expiresAt }
  );
  const indexed =
    (await env.store.getRelic(row.id))?.publicCopy?.indexed === true;
  if (indexed) await env.store.setIndexedMarker(row.id, true, expiresAt);

  // `row.expiresAt` is what the satellites uploaded before this were dated by.
  let dated = row.expiresAt;
  let life = await requireSurviving(env, ref);
  for (let pass = 0; pass < 2 && life.expiresAt !== dated; pass++) {
    await syncCopy(env, ref, life.expiresAt);
    dated = life.expiresAt;
    life = await requireSurviving(env, ref);
  }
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
  const indexed = requireBoundCredential(owner, verified)['indexed'] === true;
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
    await env.store.setIndexedMarker(row.id, indexed, row.expiresAt);
    // A revoke that crossed this must not leave a marker behind.
    if (indexed) await requireSurviving(env, copyRef(updated));
  }
  await logAccess(env, owner.identityId, row.id, 'settings', {
    actorIdentityId: owner.identityId,
  });
  return { indexed };
}
