/**
 * Share links and levels (`docs/plans/sharing-links` D2, D3, D6, D7). The
 * service stores the owner-signed grant, a verifier for the link's proof and a
 * bundle it cannot open; it never sees the link secret.
 */

import { isStorableTitle } from '@relic/format';
import {
  type AccessLevel,
  canonicalJson,
  decodeBase64url,
  InvalidStatementError,
  type LevelJSON,
  type LinkJSON,
  type LinkOpenJSON,
  type OwnerSignerJSON,
  parseStatement,
  PRIVATE_SHARE_MAX_LINKS,
  type StatementKind,
  statementBytes,
  type StatementMap,
  verifyStatement,
} from '@relic/format/private';
import { ProblemError } from '../problems.ts';
import { settingsView } from '../settings.ts';
import type {
  DeviceRecord,
  IdentityRecord,
  LevelRecord,
  LinkRow,
  PasskeyRecord,
  RelicRow,
  WrapRow,
} from '../store.ts';
import {
  isDeleted,
  committedLink,
  committedLinks,
  linkLive,
  logAccess,
  beginAuthorityChange,
  ownerRecord,
  recipientKeys,
  removeWrapsUpTo,
  requireSharing,
  sharingJson,
} from './access.ts';
import { verifyAttestation, type VerifiedStatement } from './attest.ts';
import { linkLevel, linkVersions, provenLink } from './caller.ts';
import {
  deviceJson,
  iso,
  kemKeyIdHex,
  liveRelic,
  privateRow,
  type PrivateEnv,
} from './context.ts';
import { isRemoved } from './browsers.ts';
import { verifyDeviceRequest } from './devices.ts';
import { currentIdentity, identitySigner, parseWrapItem } from './identity.ts';

/** How often a signed-out open moves a link's `lastOpenedAt`. */
const OPEN_STAMP_MS = 3_600_000;
const HEX64_RE = /^[0-9a-f]{64}$/;
const BUNDLE_RE = /^[A-Za-z0-9_-]{1,2048}$/;
const OWNER_SEAL_ENC_BYTES = 65;
const GCM_TAG_BYTES = 16;
/** Plaintext bounds of the seals to the owner: a link secret, a link name, a title. */
const ESCROW_MAX_BYTES = 32;
const LABEL_MAX_BYTES = 64;
const TITLE_MAX_BYTES = 1024;

function refuse(check: string): never {
  throw new ProblemError('invalid_statement', { statement_check: check });
}

function parsed<K extends StatementKind>(
  kind: K,
  value: unknown
): StatementMap[K] {
  try {
    return parseStatement(kind, value);
  } catch (error) {
    if (error instanceof InvalidStatementError) refuse(error.check);
    throw error;
  }
}

/** A seal to the owner's identity key, as `{enc, ct}`, or the refusal named `check`. */
export function parseOwnerSeal(
  value: unknown,
  maxPlaintextBytes: number,
  check: string
): { enc: string; ct: string } {
  if (typeof value !== 'object' || value === null) refuse(check);
  const { enc, ct, ...rest } = value as Record<string, unknown>;
  if (
    typeof enc !== 'string' ||
    typeof ct !== 'string' ||
    Object.keys(rest).length > 0
  ) {
    refuse(check);
  }
  try {
    const sealed = decodeBase64url(ct).length;
    if (
      decodeBase64url(enc).length !== OWNER_SEAL_ENC_BYTES ||
      sealed <= GCM_TAG_BYTES ||
      sealed > maxPlaintextBytes + GCM_TAG_BYTES
    ) {
      refuse(check);
    }
  } catch (error) {
    if (error instanceof ProblemError) throw error;
    refuse(check);
  }
  return { enc, ct };
}

/**
 * The private-publish fields only sharing added: the sealed title and the link
 * preview. Undefined means the field was absent; null clears it.
 */
export function parsePublishExtras(body: Record<string, unknown>): {
  readonly ownerTitle?: { enc: string; ct: string } | null;
  readonly linkPreview?: { title: string } | null;
} {
  const rawTitle = body['owner_title'];
  const rawPreview = body['link_preview'];
  let linkPreview: { title: string } | null | undefined;
  if (rawPreview === null) linkPreview = null;
  else if (rawPreview !== undefined) {
    const title =
      typeof rawPreview === 'object' &&
      'title' in rawPreview &&
      Object.keys(rawPreview).length === 1
        ? rawPreview.title
        : undefined;
    if (typeof title !== 'string' || !isStorableTitle(title)) {
      throw new ProblemError('private_policy_violation', {
        policy_check: 'title',
      });
    }
    linkPreview = { title };
  }
  const ownerTitle =
    rawTitle === undefined || rawTitle === null
      ? rawTitle
      : parseOwnerSeal(rawTitle, TITLE_MAX_BYTES, 'owner_title');
  return {
    ...(ownerTitle === undefined ? {} : { ownerTitle }),
    ...(linkPreview === undefined ? {} : { linkPreview }),
  };
}

export function levelRecord(
  item: VerifiedStatement,
  attestation: LevelRecord['attestation']
): LevelRecord {
  return {
    level: item.statement['level'] as AccessLevel,
    statement: item.statement,
    identitySignature: item.identitySignature,
    attestation,
  };
}

export function levelJson(record: LevelRecord): LevelJSON {
  return {
    level: record.level,
    statement: record.statement,
    identity_signature: record.identitySignature,
  };
}

async function signerJson(
  env: PrivateEnv,
  signerKind: 'identity' | 'device',
  signerId: string
): Promise<OwnerSignerJSON> {
  if (signerKind === 'identity') return { kind: 'identity' };
  const device = await env.store.getDevice(signerId);
  if (device === undefined) throw new ProblemError('device_not_found');
  return { kind: 'device', device: deviceJson(device) };
}

/** One link as the owner session or an approved machine reads it. `escrow` is for the owner session only. */
export async function linkJson(
  env: PrivateEnv,
  link: LinkRow,
  options: { readonly escrow: boolean }
): Promise<LinkJSON> {
  const signer = await signerJson(env, link.signerKind, link.signerId);
  return {
    link_id: link.linkId,
    link: { statement: link.statement, signature: link.signature, signer },
    level: linkLevel(link),
    level_statement:
      link.level === undefined
        ? null
        : {
            statement: link.level.statement,
            identity_signature: link.level.identitySignature,
          },
    created_at: iso(link.createdAt),
    created_by: {
      kind: link.signerKind,
      label: signer.kind === 'device' ? signer.device.label : null,
    },
    last_opened_at:
      link.lastOpenedAt === undefined ? null : iso(link.lastOpenedAt),
    revoked_at: link.revokedAt === undefined ? null : iso(link.revokedAt),
    revocation:
      link.revocation === undefined
        ? null
        : {
            statement: link.revocation.statement,
            signature: link.revocation.signature,
            signer: await signerJson(
              env,
              link.revocation.signerKind,
              link.revocation.signerId
            ),
          },
    members: link.members.map((member) => ({
      identity_id: member.identityId,
      email: member.email,
      joined_at: iso(member.joinedAt),
      statement: member.statement,
      link_signature: member.linkSignature,
      identity_signature: member.identitySignature,
    })),
    label: link.label ?? null,
    ...(options.escrow ? { escrow: link.escrow } : {}),
  };
}

export interface OwnerRequest {
  readonly relicId: string;
  readonly body: Record<string, unknown>;
  /** The signed-in address. The route has checked its origin. */
  readonly email: string | undefined;
  readonly method: string;
  readonly path: string;
}

interface OwnerCaller {
  readonly row: RelicRow;
  readonly owner: IdentityRecord;
  /** The approved machine asking, when it authenticated with `device_auth`. */
  readonly device: DeviceRecord | undefined;
}

/** The owner's session or one of the owner's approved machines (`device_auth`). */
export async function ownerOrDevice(
  env: PrivateEnv,
  input: OwnerRequest
): Promise<OwnerCaller> {
  const row = privateRow(await liveRelic(env, input.relicId));
  const owner = await ownerRecord(env, row);
  const auth = input.body['device_auth'];
  if (auth !== undefined && auth !== null) {
    if (
      typeof auth !== 'object' ||
      !('device_id' in auth) ||
      typeof auth.device_id !== 'string'
    ) {
      throw new ProblemError('invalid_device', { device_check: 'auth' });
    }
    const device = await verifyDeviceRequest(env, {
      deviceId: auth.device_id,
      method: input.method,
      path: input.path,
      body: input.body,
      auth,
    });
    if (device.ownerIdentityId !== owner.identityId) {
      throw new ProblemError('owner_required', { relic_id: row.id });
    }
    return { row, owner, device };
  }
  if (input.email === undefined) throw new ProblemError('sign_in_required');
  const me = await currentIdentity(env, input.email);
  if (me?.identityId !== owner.identityId) {
    throw new ProblemError('owner_required', { relic_id: row.id });
  }
  return { row, owner, device: undefined };
}

/**
 * A statement the owner identity, or one of its live devices, signed just now
 * for this relik. An approved machine signs only with its own key.
 */
async function ownerSigned<K extends 'link_grant' | 'link_revocation'>(
  env: PrivateEnv,
  kind: K,
  caller: OwnerCaller,
  body: Record<string, unknown>
): Promise<{
  statement: StatementMap[K];
  signature: string;
  signerKind: 'identity' | 'device';
}> {
  const statement = parsed(kind, body['statement']);
  const signerKind = body['signer_kind'];
  const signature = body['signature'];
  if (typeof signature !== 'string') refuse('signature');
  if (signerKind !== 'identity' && signerKind !== 'device') refuse('signer');
  if (statement.relic_id !== caller.row.id) refuse('relic');
  if (statement.owner_identity_id !== caller.owner.identityId) {
    refuse('owner_identity_id');
  }
  if (
    Math.abs(env.now - statement.at) >
    env.config.passkeyChallengeTtlSeconds * 1000
  ) {
    refuse('stale');
  }
  if (
    caller.device !== undefined &&
    (signerKind !== 'device' || statement.signer_id !== caller.device.deviceId)
  ) {
    refuse('signer');
  }
  let publicKey: string;
  if (signerKind === 'identity') {
    if (statement.signer_id !== caller.owner.identityId) refuse('signer');
    publicKey = caller.owner.sigPublicKey;
  } else {
    const device = await env.store.getDevice(statement.signer_id);
    if (
      device === undefined ||
      device.ownerIdentityId !== caller.owner.identityId
    ) {
      refuse('signer');
    }
    if (await isRemoved(env, device)) {
      throw new ProblemError('device_revoked');
    }
    if (device.notAfter <= env.now) {
      throw new ProblemError('device_revoked', { device_check: 'expired' });
    }
    publicKey = device.sigPublicKey;
  }
  if (
    !(await verifyStatement(
      decodeBase64url(publicKey),
      statementBytes(kind, statement),
      signature
    ))
  ) {
    refuse('signature');
  }
  return { statement, signature, signerKind };
}

/** A P-256 point as SEC1 bytes, or the refusal named `check`. */
async function point(
  value: string,
  usage: 'ECDH' | 'ECDSA',
  check: string
): Promise<Uint8Array> {
  try {
    const bytes = decodeBase64url(value);
    await crypto.subtle.importKey(
      'raw',
      bytes as BufferSource,
      { name: usage, namedCurve: 'P-256' },
      false,
      []
    );
    return bytes;
  } catch {
    refuse(check);
  }
}

/** A publisher that cannot wrap to links has a version open: its seal would leave a new link out. */
function assertNoLegacyUpload(env: PrivateEnv, row: RelicRow): void {
  const open = row.legacyUpload;
  if (
    open !== undefined &&
    open.version === row.version &&
    open.version > (row.sealedVersion ?? 0) &&
    open.until > env.now
  ) {
    throw new ProblemError('version_conflict', {
      relic_id: row.id,
      detail:
        'An older publisher is uploading a new version. Make the link once it has finished.',
    });
  }
}

/** Removes what a create that never committed wrote. */
async function discardLink(env: PrivateEnv, link: LinkRow): Promise<void> {
  try {
    await env.store.deleteLink(link.relicId, link.linkId);
    // Another link holding this key owns its wraps.
    const shared = (await env.store.listLinks(link.relicId)).some(
      (other) => other.kemKeyId === link.kemKeyId
    );
    if (!shared) {
      await env.store.deleteWraps(link.relicId, {
        recipientKeyId: link.kemKeyId,
      });
    }
  } catch (cleanup) {
    console.error('relic: link rollback failed:', cleanup);
  }
}

/**
 * `POST /api/relics/{id}/links`. The link row and its wraps are written first,
 * then one compare-and-swap names the link on the relik and moves the access
 * epoch, so the link appears at once and a seal that did not see it retries.
 */
export async function createLink(
  env: PrivateEnv,
  input: OwnerRequest & {
    readonly passkeys: () => Promise<PasskeyRecord | undefined>;
  }
): Promise<LinkJSON> {
  const caller = await ownerOrDevice(env, input);
  const { row, owner, device } = caller;
  requireSharing(env, owner);
  env.limit('link-create', owner.identityId, env.config.linkCreateRateLimit);

  const { body } = input;
  const signed = await ownerSigned(env, 'link_grant', caller, body);
  const statement = signed.statement;
  if (statement.expires_at !== null && statement.expires_at <= env.now) {
    refuse('expires_at');
  }
  const verifier = body['link_verifier'];
  if (typeof verifier !== 'string' || !HEX64_RE.test(verifier)) {
    refuse('link_verifier');
  }
  const bundle = body['encrypted_bundle'];
  if (typeof bundle !== 'string' || !BUNDLE_RE.test(bundle)) refuse('bundle');
  const escrow = parseOwnerSeal(body['escrow'], ESCROW_MAX_BYTES, 'escrow');
  const rawLabel = body['label'];
  const label =
    rawLabel === undefined || rawLabel === null
      ? undefined
      : parseOwnerSeal(rawLabel, LABEL_MAX_BYTES, 'label');

  // A repeated submission of a link that committed answers with that link.
  const made = await committedLink(env, row, statement.link_id);
  if (made?.signature === signed.signature && made.verifier === verifier) {
    return linkJson(env, made, { escrow: device === undefined });
  }

  const kem = await point(statement.kem_public_key, 'ECDH', 'kem_public_key');
  await point(statement.sig_public_key, 'ECDSA', 'sig_public_key');
  const kemKeyId = await kemKeyIdHex(kem);

  if ((await env.store.getLink(row.id, statement.link_id)) !== undefined) {
    refuse('link_id');
  }
  // A link key that is already a recipient would take that reader's wraps with
  // it when the link is turned off.
  const links = await env.store.listLinks(row.id);
  if (
    links.some((link) => link.kemKeyId === kemKeyId) ||
    (await recipientKeys(env, row, owner)).includes(kemKeyId)
  ) {
    refuse('link_key');
  }
  if (
    links.filter(
      (link) =>
        row.linkIds?.includes(link.linkId) === true && linkLive(link, env.now)
    ).length >= PRIVATE_SHARE_MAX_LINKS
  ) {
    throw new ProblemError('link_limit');
  }
  assertNoLegacyUpload(env, row);

  const sealed = row.sealedVersion;
  if (sealed === undefined) {
    throw new ProblemError('private_seal_required', { version: row.version });
  }
  const versions = statement.versions;
  if (!versions.includes(sealed)) {
    throw new ProblemError('grant_stale_version', {
      current_version: row.version,
    });
  }
  for (const version of versions) {
    if (isDeleted(row, version)) {
      throw new ProblemError('version_deleted', { version });
    }
    if (
      version > sealed ||
      (await env.store.getSeal(row.id, version)) === undefined
    ) {
      throw new ProblemError('private_seal_required', { version });
    }
  }

  const rawWraps = body['wraps'];
  if (!Array.isArray(rawWraps)) throw new ProblemError('invalid_wrap');
  const wraps = (rawWraps as unknown[]).map(parseWrapItem);
  if (
    wraps.length !== versions.length ||
    new Set(wraps.map((wrap) => wrap.version)).size !== wraps.length ||
    wraps.some(
      (wrap) =>
        wrap.recipientKeyId !== kemKeyId ||
        !versions.includes(wrap.version) ||
        (wrap.relicId !== undefined && wrap.relicId !== row.id)
    )
  ) {
    throw new ProblemError('invalid_wrap', {
      detail: 'Wraps must cover the linked versions.',
    });
  }

  // Only the owner's passkey makes an edit link: a machine's link secret has
  // passed through a transcript.
  let attestation: LinkRow['attestation'];
  if (statement.level === 'edit') {
    const verified = await verifyAttestation(env, {
      bundle: body['attestation'],
      purpose: 'link_edit',
      email: owner.email,
      passkeys: await input.passkeys(),
      signerKey: identitySigner(owner),
      relicId: row.id,
    });
    if (
      canonicalJson(verified.statements[0]?.statement) !==
      canonicalJson(statement)
    ) {
      refuse('attestation');
    }
    attestation = verified.attestation;
  }

  const link: LinkRow = {
    relicId: row.id,
    linkId: statement.link_id,
    ownerIdentityId: owner.identityId,
    kemPublicKey: statement.kem_public_key,
    sigPublicKey: statement.sig_public_key,
    kemKeyId,
    statement: statement as unknown as Record<string, unknown>,
    signature: signed.signature,
    signerKind: signed.signerKind,
    signerId: statement.signer_id,
    verifier,
    encryptedBundle: bundle,
    escrow,
    ...(label === undefined ? {} : { label }),
    versions: [...versions],
    ...(statement.expires_at === null
      ? {}
      : { expiresAt: statement.expires_at }),
    createdAt: env.now,
    ...(attestation === undefined ? {} : { attestation }),
    members: [],
  };

  const epochAtStart = row.accessEpoch ?? 0;
  const commitEpoch = epochAtStart + 1;
  // The row is reserved first and create-only, so only the request that made it
  // writes wraps or cleans up. It stays invisible until the relik names it.
  if (!(await env.store.putLink(link))) refuse('link_id');
  let committed: RelicRow | undefined;
  let failure: unknown;
  try {
    for (const wrap of wraps) {
      const record: WrapRow = {
        relicId: row.id,
        version: wrap.version,
        recipientKeyId: kemKeyId,
        enc: wrap.enc,
        ct: wrap.ct,
        createdAt: env.now,
        source: 'grant',
        epoch: commitEpoch,
      };
      await env.store.ensureWrap(
        record,
        (current) => (current.epoch ?? 0) < commitEpoch
      );
    }
    committed = await env.store.updateRelic(row.id, (cur) => {
      const deleted = versions.find((version) => isDeleted(cur, version));
      if (deleted !== undefined) {
        throw new ProblemError('version_deleted', { version: deleted });
      }
      // The epoch also guards the link limit and a revoked machine: another
      // create and a device revocation both move it.
      if (
        cur.sealedVersion !== sealed ||
        (cur.accessEpoch ?? 0) !== epochAtStart
      ) {
        throw new ProblemError('grant_stale_version', {
          current_version: cur.version,
        });
      }
      assertNoLegacyUpload(env, cur);
      return {
        ...cur,
        accessEpoch: commitEpoch,
        linkIds: [...(cur.linkIds ?? []), link.linkId],
      };
    });
  } catch (error) {
    failure = error;
  }
  if (committed === undefined) {
    // A lost response can hide a commit that did land: the stored row decides.
    const stored = await env.store.getRelic(row.id).catch(() => null);
    if (stored?.linkIds?.includes(link.linkId) !== true) {
      // Unreadable: leave the rows, which stay invisible unless committed.
      if (stored !== null) await discardLink(env, link);
      throw failure ?? new ProblemError('relic_removed');
    }
  }
  await logAccess(env, owner.identityId, row.id, 'link_create', {
    version: sealed,
    ...(device === undefined
      ? { actorIdentityId: owner.identityId }
      : { actorDeviceId: device.deviceId }),
  });
  return linkJson(env, link, { escrow: device === undefined });
}

/** `POST /api/relics/{id}/links/list`: every link, turned off ones included. */
export async function listLinks(
  env: PrivateEnv,
  input: OwnerRequest
): Promise<LinkJSON[]> {
  const { row, device } = await ownerOrDevice(env, input);
  return Promise.all(
    (await committedLinks(env, row)).map((link) =>
      linkJson(env, link, { escrow: device === undefined })
    )
  );
}

/**
 * `POST /api/relics/{id}/links/{linkId}/revoke`. Marking the row refuses the
 * link at once; the epoch bump and the wrap sweep follow, and a retry repeats
 * the sweep. Not gated by the sharing flag.
 */
export async function revokeLink(
  env: PrivateEnv,
  input: OwnerRequest & { readonly linkId: string }
): Promise<LinkJSON> {
  const caller = await ownerOrDevice(env, input);
  const { row, owner, device } = caller;
  const link = await committedLink(env, row, input.linkId);
  if (link === undefined) throw new ProblemError('link_not_found');
  let marked = link;
  let changed: (() => Promise<void>) | undefined;
  if (link.revokedAt === undefined) {
    const signed = await ownerSigned(
      env,
      'link_revocation',
      caller,
      input.body
    );
    if (signed.statement.link_id !== link.linkId) refuse('link_id');
    let applied = false;
    changed = await beginAuthorityChange(env, row.id);
    const updated = await env.store.updateLink(
      row.id,
      link.linkId,
      (current) => {
        applied = current.revokedAt === undefined;
        return applied
          ? {
              ...current,
              revokedAt: env.now,
              revocation: {
                statement: signed.statement as unknown as Record<
                  string,
                  unknown
                >,
                signature: signed.signature,
                signerKind: signed.signerKind,
                signerId: signed.statement.signer_id,
              },
            }
          : current;
      }
    );
    if (updated === undefined) throw new ProblemError('link_not_found');
    marked = updated;
    if (applied) {
      await logAccess(env, owner.identityId, row.id, 'link_revoke', {
        ...(device === undefined
          ? { actorIdentityId: owner.identityId }
          : { actorDeviceId: device.deviceId }),
      });
    }
  }
  const bumped = await env.store.updateRelic(row.id, (cur) => ({
    ...cur,
    accessEpoch: (cur.accessEpoch ?? 0) + 1,
  }));
  await changed?.();
  if (bumped !== undefined) {
    await removeWrapsUpTo(env, row.id, link.kemKeyId, bumped.accessEpoch ?? 0);
  }
  return linkJson(env, marked, { escrow: device === undefined });
}

/** Records that a signed-out caller opened a link, at most hourly and never fatally. */
export async function stampOpened(
  env: PrivateEnv,
  link: LinkRow
): Promise<void> {
  if (
    link.lastOpenedAt !== undefined &&
    env.now - link.lastOpenedAt < OPEN_STAMP_MS
  ) {
    return;
  }
  await env.store
    .updateLink(link.relicId, link.linkId, (current) => ({
      ...current,
      lastOpenedAt: env.now,
    }))
    .catch(() => console.error('relic: link open stamp failed'));
}

/** `POST /api/relics/{id}/links/open`, answered to a link proof. It carries no address. */
export async function openLink(
  env: PrivateEnv,
  relicId: string,
  request: Request,
  ip: string
): Promise<LinkOpenJSON> {
  env.limit('link-open', ip, env.config.linkOpenRateLimit);
  const row = privateRow(await liveRelic(env, relicId));
  const link = await provenLink(env, row, request);
  if (link === undefined) {
    throw new ProblemError('link_not_found', { relic_id: row.id });
  }
  const owner = await ownerRecord(env, row);
  const readable = await linkVersions(env, row, link);
  await stampOpened(env, link);
  return {
    relic_id: row.id,
    link: {
      statement: link.statement,
      signature: link.signature,
      signer: await signerJson(env, link.signerKind, link.signerId),
    },
    level: linkLevel(link),
    level_statement:
      link.level === undefined
        ? null
        : {
            statement: link.level.statement,
            identity_signature: link.level.identitySignature,
          },
    encrypted_bundle: link.encryptedBundle,
    expires_at: row.expiresAt === undefined ? null : iso(row.expiresAt),
    readable_versions: readable,
    sealed_version: row.sealedVersion ?? null,
    owner: {
      identity_id: owner.identityId,
      kem_public_key: owner.kemPublicKey,
      sig_public_key: owner.sigPublicKey,
    },
    settings: settingsView(row),
    sharing: sharingJson(env.config, owner.email),
  };
}

/**
 * `POST /api/relics/{id}/levels`: the owner's passkey sets the level of grants,
 * invitations and links. Every subject is checked before any is written, and
 * the access epoch moves afterwards, so an edit in flight fails.
 */
export async function setLevels(
  env: PrivateEnv,
  input: {
    readonly email: string;
    readonly relicId: string;
    readonly passkeys: PasskeyRecord | undefined;
    readonly attestation: unknown;
  }
): Promise<LevelJSON[]> {
  const { row, owner } = await ownerOrDevice(env, {
    relicId: input.relicId,
    body: {},
    email: input.email,
    method: 'POST',
    path: '',
  });
  requireSharing(env, owner);
  const verified = await verifyAttestation(env, {
    bundle: input.attestation,
    purpose: 'access_level',
    email: owner.email,
    passkeys: input.passkeys,
    signerKey: identitySigner(owner),
    relicId: row.id,
  });

  const writes: (() => Promise<unknown>)[] = [];
  const subjects = new Set<string>();
  const out: LevelJSON[] = [];
  for (const item of verified.statements) {
    const s = item.statement;
    if (s['owner_identity_id'] !== owner.identityId) {
      refuse('owner_identity_id');
    }
    const id = String(s['subject_id']);
    const kind = String(s['subject_kind']);
    if (subjects.has(`${kind}:${id}`)) refuse('subject');
    subjects.add(`${kind}:${id}`);
    const level = levelRecord(item, verified.attestation);
    out.push(levelJson(level));
    if (kind === 'identity') {
      const grant = await env.store.getGrant(row.id, id);
      if (grant === undefined || grant.revokedAt !== undefined) {
        throw new ProblemError('grant_not_found');
      }
      writes.push(() =>
        env.store.updateGrant(row.id, id, (current) => ({
          ...current,
          level,
        }))
      );
    } else if (kind === 'invite') {
      const invite = await env.store.getInvite(row.id, id);
      if (invite === undefined || invite.status === 'revoked') {
        throw new ProblemError('invite_not_found');
      }
      writes.push(() =>
        env.store.updateInvite(row.id, id, (current) => ({
          ...current,
          level,
        }))
      );
    } else {
      const link = await committedLink(env, row, id);
      if (link === undefined) throw new ProblemError('link_not_found');
      if (link.revokedAt !== undefined) {
        throw new ProblemError('link_revoked');
      }
      if (level.level === 'edit' && link.signerKind !== 'identity') {
        refuse('edit_signer');
      }
      writes.push(() =>
        env.store.updateLink(row.id, id, (current) => ({ ...current, level }))
      );
    }
  }
  const changed = await beginAuthorityChange(env, row.id);
  for (const write of writes) await write();
  await env.store.updateRelic(row.id, (cur) => ({
    ...cur,
    accessEpoch: (cur.accessEpoch ?? 0) + 1,
  }));
  await changed();
  for (const item of verified.statements) {
    const s = item.statement;
    await logAccess(env, owner.identityId, row.id, 'level', {
      actorIdentityId: owner.identityId,
      ...(s['subject_kind'] === 'identity'
        ? { subjectIdentityId: String(s['subject_id']) }
        : {}),
    });
  }
  return out;
}
