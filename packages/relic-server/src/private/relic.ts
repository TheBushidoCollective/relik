/**
 * The private relic's own lifecycle (plan 4.7 and 4.12): access requests,
 * grants, revocations, the recipient set, key delivery, seals, version
 * deletion, hard delete, and the upload grant for an open version.
 *
 * The epochs carry the concurrency story. A grant or a revocation bumps
 * `accessEpoch` after its records are written, and a seal succeeds only if
 * the epoch it was built against is still current. A seal and a grant racing
 * each other therefore end with the grantee wrapped in the new version or
 * with a refusal, never with neither.
 */

import type { PasskeyRecord } from '../store.ts';
import { assertVersionUnlocked, bindRowOwner } from '../store.ts';
import { settingsView } from '../settings.ts';
import {
  decodeBase64url,
  fingerprintsEqual,
  formatFingerprint,
  identityFingerprint,
  inviteIdOf,
  parseStatement,
  parseTypedFingerprint,
  statementBytes,
  verifyStatement,
  InvalidStatementError,
  type GrantJSON,
  type InviteJSON,
  type InviteOpenJSON,
  type KeyJSON,
  type KeySignerJSON,
  LINK_PROOF_HEADER,
  type PartyJSON,
  type PrivateAccessJSON,
  type RedactedPartyJSON,
  type StatementMap,
} from '@relic/format/private';
import { encryptedSize, isRendererClass, normalizeEmail } from '@relic/format';
import { ProblemError } from '../problems.ts';
import type {
  AccessRequestRow,
  DeviceRecord,
  InviteRow,
  GrantRow,
  IdentityRecord,
  LevelRecord,
  LinkRow,
  RelicRow,
  SealRow,
  StoredAttestation,
  WrapRow,
} from '../store.ts';
import {
  accessRequestedMail,
  accessGrantedMail,
  directShareMail,
  inviteNoticeMail,
  inviteClaimedMail,
} from '../mail.ts';
import {
  deviceJson,
  iso,
  partyJson,
  type PrivateEnv,
  type SignedStatementJSON,
  identityPublicJson,
  liveRelic,
  privateRow,
  signedStatementJson,
} from './context.ts';
import { verifyAttestation, type VerifiedAttestation } from './attest.ts';
import {
  identitySigner,
  currentIdentity,
  parseWrapItem,
  recoveryJson,
  recoveryStatementJson,
} from './identity.ts';
import {
  isDeleted,
  committedLinks,
  grantCovers,
  invitationRevokedByEpoch,
  logAccess,
  authorityUnmoved,
  beginAuthorityChange,
  ownerRecord,
  publishTokenOk,
  readableVersions,
  recipientCoverage,
  recipientKeys,
  removeWrapsUpTo,
  requireRead,
  requireSharing,
  signedGrant,
  standingOf,
  type ServedWrap,
} from './access.ts';
import { ownerParty } from './context.ts';
import { verifyOwnerBind } from './devices.ts';
import {
  type EditorStanding,
  editorStanding,
  identityStanding,
  LEVEL_RANK,
  linkLevel,
  linkVersions,
  provenLink,
} from './caller.ts';
import {
  levelJson,
  levelRecord,
  linkJson,
  type OwnerRequest,
  ownerOrDevice,
  stampOpened,
} from './links.ts';
import { copyRef, destroyCopy, sweepCopies } from './public-copy.ts';
import { DAY_MS, type BudgetCharge } from './context.ts';
import { purgeStateVersions } from '../state.ts';

// ---------------------------------------------------------------- helpers

function statementOf(
  verified: VerifiedAttestation,
  index: number
): Record<string, unknown> {
  const s = verified.statements[index]?.statement;
  if (s === undefined) {
    throw new ProblemError('invalid_statement', { statement_check: 'shape' });
  }
  return s;
}

function refuseStatement(check: string): never {
  throw new ProblemError('invalid_statement', { statement_check: check });
}

/** A seal statement parsed, or the seal refusal. */
function parseSeal(value: unknown): StatementMap['seal'] {
  try {
    return parseStatement('seal', value);
  } catch (error) {
    if (error instanceof InvalidStatementError) {
      throw new ProblemError('invalid_seal', { seal_check: error.check });
    }
    throw error;
  }
}

/** A grant as the wire carries it: the owner-signed grant, and its owner-signed revocation once revoked. */
export interface GrantWireJSON extends GrantJSON {
  readonly revocation: SignedStatementJSON | null;
}

function grantJson(grant: GrantRow, grantee: IdentityRecord): GrantWireJSON {
  const signed = signedGrant(grant);
  return {
    ...(grant.level === undefined ? {} : { level: levelJson(grant.level) }),
    statement: signed?.statement ?? {},
    identity_signature: signed?.identitySignature ?? '',
    granted_at: iso(grant.grantedAt),
    revoked_at: grant.revokedAt === undefined ? null : iso(grant.revokedAt),
    revocation: signedStatementJson(grant.revocation),
    grantee: partyJson(grantee),
  };
}

/** Upload grant for a version, signed for its ciphertext length. */
export async function uploadFor(
  env: PrivateEnv,
  relicId: string,
  version: number,
  declaredPlaintextBytes: number,
  expiresAt: number | undefined,
  createOnly?: boolean
) {
  const signed = await env.storage.signUpload(
    env.objectKey(relicId, version),
    encryptedSize(declaredPlaintextBytes),
    env.config.uploadUrlValiditySeconds,
    env.now,
    expiresAt,
    createOnly
  );
  return {
    relic_id: relicId,
    version,
    access: 'private' as const,
    relic_expires_at: expiresAt === undefined ? null : iso(expiresAt),
    upload_url: signed.url,
    upload_method: signed.method,
    upload_headers: signed.headers,
    upload_expires_at: iso(signed.expiresAt),
  };
}

// ---------------------------------------------------------------- access view

/**
 * `GET /api/relics/{id}/access` for a private relic, as one signed-in address
 * or link holder sees it. A link answer wins only when it grants more than the
 * address's own standing, and it names no address.
 */
export async function privateAccessView(
  env: PrivateEnv,
  relicId: string,
  email: string | undefined,
  request: Request
): Promise<PrivateAccessJSON> {
  const row = privateRow(await liveRelic(env, relicId));
  const owner = await ownerRecord(env, row);
  const me =
    email === undefined ? undefined : await currentIdentity(env, email);
  const held =
    me === undefined ? undefined : await identityStanding(env, row, owner, me);
  let link: LinkRow | undefined;
  try {
    link = await provenLink(env, row, request);
  } catch (error) {
    if ((held?.level ?? null) === null) throw error;
  }
  if (
    link !== undefined &&
    ((held?.level ?? null) === null ||
      LEVEL_RANK[linkLevel(link)] > LEVEL_RANK[held!.level!])
  ) {
    return linkAccessView(env, row, owner, me, link);
  }
  if (email === undefined) throw new ProblemError('sign_in_required');
  const standing = await standingOf(env, row, owner, me);
  const seesOwner =
    standing.role === 'owner' ||
    standing.role === 'grantee' ||
    standing.role === 'recovery' ||
    standing.role === 'invited' ||
    standing.role === 'revoked';
  const recovery =
    seesOwner && owner.recovery !== undefined
      ? await ownerParty(env.store, owner.recovery.recoveryIdentityId)
      : null;
  const readable =
    me === undefined || standing.role === 'revoked' || standing.role === 'none'
      ? []
      : await readableVersions(env, row, me.kemKeyId, me, owner);
  return {
    access: 'private',
    relic_id: row.id,
    current_version: row.version,
    sealed_version: row.sealedVersion ?? null,
    expires_at: row.expiresAt === undefined ? null : iso(row.expiresAt),
    owner: seesOwner ? partyJson(owner) : null,
    recovery,
    settings:
      standing.role === 'owner' ||
      standing.role === 'grantee' ||
      standing.role === 'recovery' ||
      standing.role === 'invited'
        ? settingsView(row)
        : null,
    signing:
      standing.role === 'owner' ||
      standing.role === 'grantee' ||
      standing.role === 'recovery' ||
      standing.role === 'invited'
        ? {
            open_version: row.signingOpen?.version ?? null,
            locked_versions: row.lockedVersions ?? [],
          }
        : null,
    me: {
      role: standing.role,
      level: held?.level ?? null,
      identity: me === undefined ? null : identityPublic(me),
      readable_versions: readable,
      deleted_versions: [...(row.deletedVersions ?? [])],
    },
  };
}

/** The owner as a link holder sees them: keys to verify against, and no address. */
function redactedOwner(owner: IdentityRecord): RedactedPartyJSON {
  return {
    email: null,
    identity: { ...identityPublicJson(owner), email: null },
  };
}

async function linkAccessView(
  env: PrivateEnv,
  row: RelicRow,
  owner: IdentityRecord,
  me: IdentityRecord | undefined,
  link: LinkRow
): Promise<PrivateAccessJSON> {
  return {
    access: 'private',
    relic_id: row.id,
    current_version: row.version,
    sealed_version: row.sealedVersion ?? null,
    expires_at: row.expiresAt === undefined ? null : iso(row.expiresAt),
    owner: redactedOwner(owner),
    recovery: null,
    settings: settingsView(row),
    signing: null,
    me: {
      role: 'link',
      level: linkLevel(link),
      identity: me === undefined ? null : identityPublic(me),
      readable_versions: await linkVersions(env, row, link),
      deleted_versions: [...(row.deletedVersions ?? [])],
    },
  };
}

function identityPublic(record: IdentityRecord) {
  return partyJson(record).identity;
}

// ---------------------------------------------------------------- requests

/**
 * A signed-in identity asks for access. The request is an attestation of
 * `access_request`, so the owner later reads who asked and what they signed.
 */
export async function requestAccess(
  env: PrivateEnv,
  input: {
    readonly email: string;
    readonly relicId: string;
    readonly passkeys: PasskeyRecord | undefined;
    readonly attestation: unknown;
  }
): Promise<{ status: 'pending'; requested_at: string; created: boolean }> {
  const row = privateRow(await liveRelic(env, input.relicId));
  const owner = await ownerRecord(env, row);
  const me = await currentIdentity(env, input.email);
  if (me === undefined) throw new ProblemError('identity_required');
  const verified = await verifyAttestation(env, {
    bundle: input.attestation,
    purpose: 'access_request',
    email: me.email,
    passkeys: input.passkeys,
    signerKey: identitySigner(me),
    relicId: row.id,
  });
  const s = statementOf(verified, 0);
  if (s['requester_identity_id'] !== me.identityId) {
    refuseStatement('requester');
  }

  const existing = await env.store.getAccessRequest(row.id, me.identityId);
  if (existing?.status === 'pending' || existing?.status === 'granted') {
    return {
      status: 'pending',
      requested_at: iso(existing.requestedAt),
      created: false,
    };
  }
  const pending = (await env.store.listAccessRequests(row.id)).filter(
    (r) => r.status === 'pending'
  ).length;
  if (pending >= env.config.privatePendingRequestsMax) {
    throw new ProblemError('request_limit_reached');
  }
  const request: AccessRequestRow = {
    relicId: row.id,
    requesterIdentityId: me.identityId,
    requestedAt: env.now,
    status: 'pending',
    attestation: verified.attestation,
  };
  if (existing === undefined) {
    await env.store.putAccessRequest(request);
  } else {
    await env.store.updateAccessRequest(row.id, me.identityId, () => request);
  }
  await logAccess(env, owner.identityId, row.id, 'request', {
    actorIdentityId: me.identityId,
    subjectIdentityId: me.identityId,
  });
  try {
    await env.sendMail(
      owner.email,
      accessRequestedMail({
        requesterAddress: me.email,
        fingerprint: formatFingerprint(
          await identityFingerprint(me.identityId, me.email)
        ),
        requestUrl: `${new URL(env.config.serviceOrigin).origin}/${row.id}?access=requests&grant=${me.identityId}`,
      })
    );
  } catch (error) {
    console.error('relic: access request notice failed:', error);
  }
  return { status: 'pending', requested_at: iso(env.now), created: true };
}

/** The owner's list of requests, each with the signed statement the requester made. */
export async function listRequests(
  env: PrivateEnv,
  email: string,
  relicId: string
): Promise<unknown[]> {
  const { row } = await ownedPrivate(env, email, relicId);
  const out: unknown[] = [];
  for (const request of await env.store.listAccessRequests(row.id)) {
    const requester = await env.store.getIdentity(request.requesterIdentityId);
    if (requester === undefined) continue;
    const s = request.attestation.statements[0];
    out.push({
      requester: partyJson(requester),
      requested_at: iso(request.requestedAt),
      status: request.status,
      statement: s?.statement ?? {},
      identity_signature: s?.identitySignature ?? '',
    });
  }
  return out;
}

export async function declineRequest(
  env: PrivateEnv,
  email: string,
  relicId: string,
  requesterIdentityId: string
): Promise<void> {
  const { row } = await ownedPrivate(env, email, relicId);
  const request = await env.store.getAccessRequest(row.id, requesterIdentityId);
  if (request === undefined) throw new ProblemError('request_not_found');
  await env.store.updateAccessRequest(row.id, requesterIdentityId, (r) => ({
    ...r,
    status: 'declined',
    decidedAt: env.now,
  }));
}

/** The owner's session, the private relic, and the owner record, or the refusal. */
export async function ownedPrivate(
  env: PrivateEnv,
  email: string,
  relicId: string
) {
  const row = privateRow(await liveRelic(env, relicId));
  const owner = await ownerRecord(env, row);
  const me = await currentIdentity(env, email);
  if (me === undefined || me.identityId !== owner.identityId) {
    throw new ProblemError('owner_required', { relic_id: row.id });
  }
  return { row, owner };
}

/**
 * The owner's session, the relic and the owner record, for a relic of either
 * access. A relic with no bound owner refuses: nobody can prove they own it.
 */
export async function ownedRelic(
  env: PrivateEnv,
  email: string,
  relicId: string
) {
  const row = await liveRelic(env, relicId);
  const owner = await ownerRecord(env, row);
  const me = await currentIdentity(env, email);
  if (me === undefined || me.identityId !== owner.identityId) {
    throw new ProblemError('owner_required', { relic_id: row.id });
  }
  return { row, owner };
}

// ---------------------------------------------------------------- grants

/**
 * Grants a batch of identities the listed sealed versions (plan 3.3 B). One
 * owner attestation names 1 to privateShareMaxPerCall grants. Each grant
 * wraps its versions to the grantee's key. It is logged as `grant` when it
 * answers a pending request, and as `share` otherwise.
 *
 * The order is the race story. Every refusal that does not depend on who is
 * registered comes first, then the direct-share budget, then the refusals
 * that do. Wraps and grant rows are written next, and one epoch
 * compare-and-swap follows. A seal that read the epoch before the bump fails
 * its own CAS and retries. Any failure rolls back what this call wrote; see
 * `rollback` for what that means when another grant or seal raced it.
 */
export async function grantAccess(
  env: PrivateEnv,
  input: {
    readonly email: string;
    readonly relicId: string;
    readonly passkeys: PasskeyRecord | undefined;
    readonly attestation: unknown;
    readonly wraps: unknown;
    readonly ip: string;
  }
): Promise<GrantsResult> {
  const { row, owner } = await ownedPrivate(env, input.email, input.relicId);
  const verified = await verifyAttestation(env, {
    bundle: input.attestation,
    purpose: 'grant',
    email: owner.email,
    passkeys: input.passkeys,
    signerKey: identitySigner(owner),
    relicId: row.id,
  });
  return applyGrants(env, row, owner, verified, input.wraps, false, input.ip);
}

export interface GrantsResult {
  readonly status: 201;
  readonly grants: GrantWireJSON[];
  readonly invites: InviteJSON[];
}

export async function applyGrants(
  env: PrivateEnv,
  row: RelicRow,
  owner: IdentityRecord,
  verified: Pick<VerifiedAttestation, 'statements'> & {
    readonly attestation: StoredAttestation;
  },
  rawWraps: unknown,
  signing: boolean,
  ip?: string
): Promise<GrantsResult> {
  const now = env.now;
  const grantItems = verified.statements.filter(
    (item) => item.kind === 'grant'
  );
  const inviteItems = verified.statements.filter(
    (item) => item.kind === 'invite'
  );
  const levelItems = verified.statements.filter(
    (item) => item.kind === 'access_level'
  );
  if (levelItems.length > 0) requireSharing(env, owner);

  // Checks that do not depend on who is registered (plan 3.3 B.4).
  const granteeIds = new Set<string>();
  const addresses = new Set<string>();
  for (const { kind, statement: s } of verified.statements) {
    if (s['owner_identity_id'] !== owner.identityId) {
      refuseStatement('owner_identity_id');
    }
    if (kind === 'access_level') continue;
    const address = normalizeEmail(
      String(kind === 'grant' ? s['grantee_email'] : s['invited_email'])
    );
    if (addresses.has(address)) refuseStatement('grantee');
    addresses.add(address);
    if (kind === 'grant') {
      const granteeId = String(s['grantee_identity_id']);
      if (granteeIds.has(granteeId)) refuseStatement('grantee');
      granteeIds.add(granteeId);
    }
    const versions = s['versions'] as number[];
    for (const version of versions) {
      if (isDeleted(row, version)) {
        throw new ProblemError('version_deleted', { version });
      }
      if (
        version > (row.sealedVersion ?? 0) ||
        (await env.store.getSeal(row.id, version)) === undefined
      ) {
        throw new ProblemError('private_seal_required', { version });
      }
    }
    if (
      row.sealedVersion === undefined ||
      !versions.includes(row.sealedVersion)
    ) {
      throw new ProblemError('grant_stale_version', {
        current_version: row.version,
      });
    }
  }

  const inviteIds = new Set<string>();
  const plannedInvites: PlannedInvite[] = [];
  for (const { statement: s, identitySignature } of inviteItems) {
    const at = s['at'] as number;
    const expiresAt = s['expires_at'] as number;
    const relikExpiry = row.expiresAt;
    if (
      expiresAt <= at ||
      expiresAt > at + env.config.inviteMaxDays * DAY_MS ||
      (expiresAt < at + env.config.inviteMinDays * DAY_MS &&
        expiresAt !== relikExpiry) ||
      (relikExpiry !== undefined && expiresAt > relikExpiry)
    ) {
      refuseStatement('expires_at');
    }
    const publicKey = await validInvitePublicKey(
      String(s['invite_public_key'])
    );
    if (publicKey === undefined) refuseStatement('invite_key');
    const inviteId = await inviteIdOf(publicKey);
    if (
      inviteIds.has(inviteId) ||
      (await env.store.getInvite(row.id, inviteId)) !== undefined
    ) {
      refuseStatement('invite_key');
    }
    inviteIds.add(inviteId);
    plannedInvites.push({
      email: normalizeEmail(String(s['invited_email'])),
      inviteId,
      versions: [...(s['versions'] as number[])],
      expiresAt,
      statement: s,
      identitySignature,
    });
  }
  if (plannedInvites.length > 0) {
    const open = (await env.store.listInvites(row.id)).filter(
      (invite) =>
        invite.status === 'open' &&
        invite.expiresAt > now &&
        !invitationRevokedByEpoch(row, invite)
    ).length;
    if (open + plannedInvites.length > env.config.privateInvitesMaxOpen) {
      throw new ProblemError('invite_limit_reached');
    }
  }

  // Each level names one grant or invitation of this batch, at most once.
  const levels = new Map<string, LevelRecord>();
  for (const item of levelItems) {
    const kind = item.statement['subject_kind'];
    const id = String(item.statement['subject_id']);
    const subject = `${String(kind)}:${id}`;
    if (
      levels.has(subject) ||
      !(
        (kind === 'identity' && granteeIds.has(id)) ||
        (kind === 'invite' && inviteIds.has(id))
      )
    ) {
      refuseStatement('subject');
    }
    levels.set(subject, levelRecord(item, verified.attestation));
  }

  // Who has a pending request decides how each grant is logged. A grant with
  // no pending request, and every invitation, spends the owner's direct-share
  // budget (plan 3.3 B.5).
  const pending = new Map<string, boolean>();
  for (const item of grantItems) {
    const granteeId = String(item.statement['grantee_identity_id']);
    const request = await env.store.getAccessRequest(row.id, granteeId);
    pending.set(granteeId, request?.status === 'pending');
  }
  const directGrants = grantItems.filter(
    (item) =>
      pending.get(String(item.statement['grantee_identity_id'])) !== true
  ).length;
  const charges: BudgetCharge[] = [
    {
      scope: 'direct-share',
      key: owner.identityId,
      budget: env.config.directShareRateLimit,
      units: directGrants + plannedInvites.length,
    },
  ];
  if (plannedInvites.length > 0) {
    charges.push(
      {
        scope: 'identity-lookup',
        key: owner.email,
        budget: env.config.identityLookupRateLimit,
        units: plannedInvites.length,
      },
      {
        scope: 'identity-lookup-ip',
        key: ip ?? '',
        budget: env.config.identityLookupIpRateLimit,
        units: plannedInvites.length,
      }
    );
  }
  env.limitAll(charges);

  // Checks that depend on who is registered (plan 3.3 B.6).
  const planned: PlannedGrant[] = [];
  for (const item of grantItems) {
    const s = item.statement;
    const granteeId = String(s['grantee_identity_id']);
    const grantee = await env.store.getIdentity(granteeId);
    if (
      grantee === undefined ||
      grantee.retiredAt !== undefined ||
      grantee.identityId === owner.identityId ||
      grantee.email !== normalizeEmail(String(s['grantee_email']))
    ) {
      refuseStatement('grantee');
    }
    const typed = parseTypedFingerprint(String(s['fingerprint_typed']));
    const computed = await identityFingerprint(
      grantee.identityId,
      grantee.email
    );
    if (typed === undefined || !fingerprintsEqual(typed, computed)) {
      throw new ProblemError('fingerprint_mismatch', {
        grantee_identity_id: grantee.identityId,
      });
    }
    const prior = await env.store.getGrant(row.id, grantee.identityId);
    if (prior !== undefined && prior.revokedAt === undefined) {
      throw new ProblemError('grant_exists', {
        grantee_identity_id: grantee.identityId,
      });
    }
    planned.push({
      grantee,
      versions: [...(s['versions'] as number[])],
      prior,
      pending: pending.get(granteeId) === true,
    });
  }
  for (const invite of plannedInvites) {
    if ((await currentIdentity(env, invite.email)) !== undefined) {
      throw new ProblemError('identity_exists', { email: invite.email });
    }
  }

  // The wraps must cover exactly grantee keys x versions, and invitation keys
  // x versions (plan 3.3 B.7).
  if (!Array.isArray(rawWraps)) throw new ProblemError('invalid_wrap');
  const wraps = (rawWraps as unknown[]).map(parseWrapItem);
  const expected = new Set<string>();
  for (const p of planned) {
    for (const v of p.versions) expected.add(`${v}:${p.grantee.kemKeyId}`);
  }
  for (const p of plannedInvites) {
    for (const v of p.versions) expected.add(`${v}:${p.inviteId}`);
  }
  const seen = new Set(wraps.map((w) => `${w.version}:${w.recipientKeyId}`));
  if (
    wraps.length > env.config.privateBackfillMaxWraps ||
    seen.size !== wraps.length ||
    wraps.length !== expected.size ||
    [...seen].some((k) => !expected.has(k))
  ) {
    throw new ProblemError('invalid_wrap', {
      detail: 'Wraps must cover the granted versions.',
    });
  }
  for (const wrap of wraps) {
    if (wrap.relicId !== undefined && wrap.relicId !== row.id) {
      throw new ProblemError('invalid_wrap');
    }
  }

  const inviteKeys = new Set(plannedInvites.map((p) => p.inviteId));
  const grantWraps = wraps.filter(
    (wrap) => !inviteKeys.has(wrap.recipientKeyId)
  );
  const batchVersions = [
    ...new Set([
      ...planned.flatMap((p) => p.versions),
      ...plannedInvites.flatMap((p) => p.versions),
    ]),
  ];
  const created: string[] = [];
  const createdInvites: string[] = [];
  const replaced: { granteeId: string; prior: GrantRow }[] = [];
  const writtenGrants = new Map<string, GrantRow>();
  const writtenInviteRows: InviteRow[] = [];

  /**
   * Undoes only the grant and invitation rows this attestation wrote.
   * Wraps are removed only for a version or relik the owner has deleted.
   */
  const rollback = async () => {
    const nonce = verified.attestation.nonce;
    for (const granteeId of created) {
      await env.store.deleteGrantIf(
        row.id,
        granteeId,
        (current) =>
          current.attestation.nonce === nonce && current.revokedAt === undefined
      );
    }
    for (const r of replaced) {
      await env.store.updateGrant(row.id, r.granteeId, (current) =>
        current.attestation.nonce === nonce && current.revokedAt === undefined
          ? r.prior
          : current
      );
    }
    for (const inviteId of createdInvites) {
      await env.store.deleteInvite(row.id, inviteId);
    }
  };

  // A permanent deletion mark makes every wrap for that version unusable.
  // Remove this grant's pairs if an owner delete crossed its writes.
  const crossedDeletion = async (): Promise<ProblemError | undefined> => {
    if (planned.length === 0) return undefined;
    const [current, tombstone] = await Promise.all([
      env.store.getRelic(row.id),
      env.store.getTombstone(row.id),
    ]);
    const gone = current === undefined || tombstone !== undefined;
    for (const wrap of grantWraps) {
      if (gone || (current !== undefined && isDeleted(current, wrap.version))) {
        await env.store.deleteWraps(row.id, {
          version: wrap.version,
          recipientKeyId: wrap.recipientKeyId,
        });
      }
    }
    if (gone) return new ProblemError('relic_removed', { relic_id: row.id });
    const deleted = batchVersions.find(
      (version) => current !== undefined && isDeleted(current, version)
    );
    return deleted === undefined
      ? undefined
      : new ProblemError('version_deleted', { version: deleted });
  };

  // The epoch this call commits at. Every wrap it writes carries that epoch,
  // and the commit below requires the epoch to be unchanged, so a stamp is
  // either the committed epoch or the call fails.
  const epochAtStart = row.accessEpoch ?? 0;
  const commitEpoch = epochAtStart + 1;
  // A re-grant can lower a level, so its rows are written behind the mark.
  const changed = await beginAuthorityChange(env, row.id);
  try {
    for (const wrap of grantWraps) {
      const record: WrapRow = {
        relicId: row.id,
        version: wrap.version,
        recipientKeyId: wrap.recipientKeyId,
        enc: wrap.enc,
        ct: wrap.ct,
        createdAt: env.now,
        source: 'grant',
        epoch: commitEpoch,
      };
      // An earlier wrap is stale and its sweep can delete it at any moment.
      // Replace it or create the new wrap if the sweep got there first. A wrap
      // already at this epoch is kept; it opens the same version key.
      await env.store.ensureWrap(
        record,
        (current) => (current.epoch ?? 0) < commitEpoch
      );
    }

    for (const p of planned) {
      const granteeId = p.grantee.identityId;
      const signedGrant = verified.statements.find(
        (item) =>
          item.kind === 'grant' &&
          item.statement['grantee_identity_id'] === granteeId
      );
      const grantRow: GrantRow = {
        relicId: row.id,
        granteeIdentityId: granteeId,
        ownerIdentityId: owner.identityId,
        versions: [...p.versions],
        grantedAt: env.now,
        attestation: verified.attestation,
        ...(levels.has(`identity:${granteeId}`)
          ? { level: levels.get(`identity:${granteeId}`) }
          : {}),
        ...(signing && signedGrant !== undefined
          ? {
              grantStatement: {
                statement: signedGrant.statement,
                identitySignature: signedGrant.identitySignature,
              },
            }
          : {}),
      };
      if (p.prior === undefined) {
        // A concurrent grant may have won; leave its row and wraps intact.
        if (!(await env.store.putGrant(grantRow))) {
          throw new ProblemError('grant_exists', {
            grantee_identity_id: granteeId,
          });
        }
        created.push(granteeId);
      } else {
        const prior = p.prior;
        const updated = await env.store.updateGrant(
          row.id,
          granteeId,
          (cur) => {
            if (cur.revokedAt === undefined) {
              throw new ProblemError('grant_exists', {
                grantee_identity_id: granteeId,
              });
            }
            return grantRow;
          }
        );
        if (updated === undefined) {
          throw new ProblemError('grant_exists', {
            grantee_identity_id: granteeId,
          });
        }
        replaced.push({ granteeId, prior });
      }
      writtenGrants.set(granteeId, grantRow);
    }

    // Invitation rows are create-only and carry their own wraps. They never
    // enter `m/wrap/`, so the recipient set and the sweeps cannot see them.
    for (const invite of plannedInvites) {
      const inviteRow: InviteRow = {
        relicId: row.id,
        inviteId: invite.inviteId,
        ownerIdentityId: owner.identityId,
        invitedEmail: invite.email,
        invitePublicKey: String(invite.statement['invite_public_key']),
        versions: [...invite.versions],
        expiresAt: invite.expiresAt,
        createdAt: env.now,
        createdAccessEpoch: row.accessEpoch ?? 0,
        status: 'open',
        claimWraps: [],
        ...(levels.has(`invite:${invite.inviteId}`)
          ? { level: levels.get(`invite:${invite.inviteId}`) }
          : {}),
        wraps: wraps
          .filter((w) => w.recipientKeyId === invite.inviteId)
          .map((w) => ({ version: w.version, enc: w.enc, ct: w.ct })),
        attestation: verified.attestation,
      };
      if (!(await env.store.putInvite(inviteRow))) {
        refuseStatement('invite_key');
      }
      createdInvites.push(invite.inviteId);
      writtenInviteRows.push(inviteRow);
    }

    const crossed = await crossedDeletion();
    if (crossed !== undefined) throw crossed;

    if (planned.length > 0) {
      // A grant that replaces a revoked one fences the grantee's invitations
      // made before this commit, so a claim a revocation left behind stays
      // revoked. The fence is written in this same compare-and-swap.
      const fence = { epoch: commitEpoch, nonce: verified.attestation.nonce };
      const fences: Record<string, typeof fence> = {};
      for (const p of planned) {
        if (p.prior?.revokedAt !== undefined) fences[p.grantee.email] = fence;
      }
      const committed = await env.store.updateRelic(row.id, (cur) => {
        const deleted = batchVersions.find((version) =>
          isDeleted(cur, version)
        );
        if (deleted !== undefined) {
          throw new ProblemError('version_deleted', { version: deleted });
        }
        const sealed = cur.sealedVersion;
        if (
          sealed === undefined ||
          planned.some((p) => !p.versions.includes(sealed)) ||
          (cur.accessEpoch ?? 0) !== epochAtStart
        ) {
          throw new ProblemError('grant_stale_version', {
            current_version: cur.version,
          });
        }
        return {
          ...cur,
          accessEpoch: commitEpoch,
          accessFence: { ...cur.accessFence, ...fences },
        };
      });
      if (committed === undefined) throw new ProblemError('relic_removed');
    }
    await changed();
  } catch (error) {
    const crossed = await crossedDeletion().catch((cleanupError: unknown) => {
      console.error('relic: grant deletion cleanup failed:', cleanupError);
      return undefined;
    });
    await rollback().catch((rollbackError: unknown) => {
      console.error('relic: grant rollback failed:', rollbackError);
    });
    await changed();
    throw crossed ?? error;
  }

  const grants: GrantWireJSON[] = [];
  for (const p of planned) {
    const granteeId = p.grantee.identityId;
    if (p.pending) {
      await env.store
        .updateAccessRequest(row.id, granteeId, (r) => ({
          ...r,
          status: 'granted',
          decidedAt: env.now,
        }))
        .catch(() => undefined);
    }
    await logAccess(
      env,
      owner.identityId,
      row.id,
      p.pending ? 'grant' : 'share',
      {
        actorIdentityId: owner.identityId,
        version: Math.max(...p.versions),
        subjectIdentityId: granteeId,
      }
    );
    if (!signing)
      try {
        await env.sendMail(
          p.grantee.email,
          p.pending
            ? accessGrantedMail({
                relicUrl: `${new URL(env.config.serviceOrigin).origin}/${row.id}`,
              })
            : directShareMail({
                ownerAddress: owner.email,
                fingerprint: formatFingerprint(
                  await identityFingerprint(
                    p.grantee.identityId,
                    p.grantee.email
                  )
                ),
                relicUrl: `${new URL(env.config.serviceOrigin).origin}/${row.id}`,
              })
        );
      } catch {
        console.error('relic: access grant notice failed');
      }
    const stored = await env.store.getGrant(row.id, granteeId);
    grants.push(grantJson(stored ?? writtenGrants.get(granteeId)!, p.grantee));
  }

  const invites: InviteJSON[] = [];
  for (const [index, invite] of plannedInvites.entries()) {
    const inviteRow = writtenInviteRows[index]!;
    await logAccess(env, owner.identityId, row.id, 'invite', {
      actorIdentityId: owner.identityId,
      version: Math.max(...invite.versions),
      subjectEmail: invite.email,
    });
    try {
      await env.sendMail(
        invite.email,
        inviteNoticeMail({
          ownerAddress: owner.email,
          expiresAt: invite.expiresAt,
        })
      );
    } catch {
      console.error('relic: invitation notice failed');
    }
    invites.push(
      inviteJson(inviteRow, invite.statement, invite.identitySignature)
    );
  }
  return { status: 201, grants, invites };
}

/** One grant of a batch, once the checks that depend on who is registered have passed. */
interface PlannedGrant {
  readonly grantee: IdentityRecord;
  readonly versions: readonly number[];
  /** The grant row this grantee already had, when it was revoked. */
  readonly prior: GrantRow | undefined;
  /** True when the grantee has a pending request this grant answers. */
  readonly pending: boolean;
}

/** One invitation of a batch, once its statement has passed the checks that do not depend on registration. */
interface PlannedInvite {
  readonly email: string;
  readonly inviteId: string;
  readonly versions: readonly number[];
  readonly expiresAt: number;
  readonly statement: Record<string, unknown>;
  readonly identitySignature: string;
}

/** The owner's view of one invitation, as the grant response and the invitation list carry it. */
export function inviteJson(
  row: InviteRow,
  statement: Record<string, unknown>,
  identitySignature: string
): InviteJSON {
  return {
    ...(row.level === undefined ? {} : { level: levelJson(row.level) }),
    invite_id: row.inviteId,
    invited_email: row.invitedEmail,
    versions: [...row.versions],
    created_at: iso(row.createdAt),
    expires_at: iso(row.expiresAt),
    status: row.status,
    claimed_by: null,
    claimed_at: null,
    statement,
    identity_signature: identitySignature,
  };
}

async function ownerInviteJson(
  env: PrivateEnv,
  row: InviteRow,
  relic: RelicRow
): Promise<InviteJSON> {
  const signed = row.attestation.statements.find(
    (item) =>
      item.kind === 'invite' &&
      item.statement['invite_public_key'] === row.invitePublicKey
  );
  const claimant =
    row.claimantIdentityId === undefined
      ? undefined
      : await env.store.getIdentity(row.claimantIdentityId);
  const grant =
    row.claimantIdentityId === undefined
      ? undefined
      : await env.store.getGrant(row.relicId, row.claimantIdentityId);
  return {
    ...inviteJson(
      row,
      signed?.statement ?? {},
      signed?.identitySignature ?? ''
    ),
    status: invitationRevokedByEpoch(relic, row)
      ? 'revoked'
      : row.status === 'open' && row.expiresAt <= env.now
        ? 'expired'
        : row.status === 'claimed' &&
            grant !== undefined &&
            grant.revokedAt === undefined
          ? 'confirmed'
          : row.status,
    claimed_by: claimant === undefined ? null : partyJson(claimant),
    claimed_at: row.claimedAt === undefined ? null : iso(row.claimedAt),
  };
}

export async function listInvitations(
  env: PrivateEnv,
  email: string,
  relicId: string
): Promise<InviteJSON[]> {
  const { row } = await ownedPrivate(env, email, relicId);
  const invites = await env.store.listInvites(row.id);
  return Promise.all(
    invites.map((invite) => ownerInviteJson(env, invite, row))
  );
}

export async function revokeInvitation(
  env: PrivateEnv,
  email: string,
  relicId: string,
  inviteId: string
): Promise<InviteJSON> {
  const { row, owner } = await ownedPrivate(env, email, relicId);
  const invite = await env.store.getInvite(row.id, inviteId);
  if (invite === undefined) throw new ProblemError('invite_not_found');
  const alreadyRevoked =
    invite.status === 'revoked' || invitationRevokedByEpoch(row, invite);
  if (!alreadyRevoked && invite.claimantIdentityId !== undefined) {
    const grant = await env.store.getGrant(row.id, invite.claimantIdentityId);
    if (grant !== undefined && grant.revokedAt === undefined)
      throw new ProblemError('grant_exists');
  }
  const revoked = await env.store.updateInvite(row.id, inviteId, (current) => {
    if (
      current.status !== invite.status ||
      current.claimantIdentityId !== invite.claimantIdentityId
    ) {
      throw new ProblemError('invite_claimed');
    }
    return {
      ...current,
      status: 'revoked',
      wraps: [],
      claimWraps: [],
      revokedAt: current.revokedAt ?? env.now,
    };
  });
  if (revoked === undefined) throw new ProblemError('invite_not_found');
  if (!alreadyRevoked) {
    await logAccess(env, owner.identityId, row.id, 'revoke', {
      actorIdentityId: owner.identityId,
      subjectEmail: revoked.invitedEmail,
      ...(revoked.claimantIdentityId === undefined
        ? {}
        : { subjectIdentityId: revoked.claimantIdentityId }),
    });
  }
  return ownerInviteJson(env, revoked, row);
}

/** The invitation's public key as P-256 SEC1 bytes, or undefined when it is not a point on the curve. */
async function validInvitePublicKey(
  value: string
): Promise<Uint8Array | undefined> {
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64url(value);
  } catch {
    return undefined;
  }
  if (bytes.length !== 65 || bytes[0] !== 0x04) return undefined;
  try {
    await crypto.subtle.importKey(
      'raw',
      bytes as BufferSource,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      []
    );
  } catch {
    return undefined;
  }
  return bytes;
}

export async function listGrants(
  env: PrivateEnv,
  email: string,
  relicId: string
): Promise<GrantWireJSON[]> {
  await ownedPrivate(env, email, relicId);
  const out: GrantWireJSON[] = [];
  for (const grant of await env.store.listGrants(relicId)) {
    const grantee = await env.store.getIdentity(grant.granteeIdentityId);
    if (grantee !== undefined) out.push(grantJson(grant, grantee));
  }
  return out;
}

// ---------------------------------------------------------------- revocation

/**
 * Revokes one grantee in three steps. Each step is safe to stop after.
 *
 * 1. Marks the grant revoked, so every access check refuses at once. A grant
 *    an earlier attempt marked but never committed is marked again, so a retry
 *    finishes that revocation.
 * 2. Commits in one compare-and-swap on the relik row. The version moves, the
 *    access epoch advances, and the grantee's fence records the new epoch and
 *    this attestation's nonce. The epoch must be the one this request read, so
 *    a concurrent grant or revocation fails this request closed.
 * 3. Revokes the grantee's invitations the fence covers and removes the
 *    grantee's wraps written at or before the commit epoch. Both are best
 *    effort: the revoked grant and the fence already refuse access, and a wrap
 *    a later regrant wrote carries a later epoch.
 *
 * When the commit errors, its response may have been lost after the write. The
 * stored fence decides: if it carries this nonce, the revocation is complete and
 * the request succeeds. The grant is restored only when the epoch never moved.
 * Any other failure leaves the grant revoked.
 */
export async function revokeAccess(
  env: PrivateEnv,
  input: {
    readonly email: string;
    readonly relicId: string;
    readonly passkeys: PasskeyRecord | undefined;
    readonly attestation: unknown;
    readonly rendererClass: unknown;
    readonly declaredSizeBytes: unknown;
    readonly declaredCiphertextBytes: unknown;
  }
): Promise<Record<string, unknown>> {
  const { row, owner } = await ownedPrivate(env, input.email, input.relicId);
  const verified = await verifyAttestation(env, {
    bundle: input.attestation,
    purpose: 'revoke',
    email: owner.email,
    passkeys: input.passkeys,
    signerKey: identitySigner(owner),
    relicId: row.id,
  });
  const rev = statementOf(verified, 0);
  const rep = statementOf(verified, 1);
  const block = verified.statements[2];
  if (
    rev['owner_identity_id'] !== owner.identityId ||
    rep['owner_identity_id'] !== owner.identityId ||
    (block !== undefined &&
      (block.statement['owner_identity_id'] !== owner.identityId ||
        block.statement['identity_id'] !== rev['grantee_identity_id']))
  ) {
    refuseStatement('owner_identity_id');
  }
  // The rekey replaces the latest sealed version. A version opened after it
  // and never sealed is abandoned: it cannot hold up a removal.
  const sealedAtStart = row.sealedVersion;
  if (
    sealedAtStart === undefined ||
    rep['previous_version'] !== sealedAtStart
  ) {
    throw new ProblemError('version_conflict');
  }

  const granteeId = String(rev['grantee_identity_id']);
  const grant = await env.store.getGrant(row.id, granteeId);
  if (grant === undefined) throw new ProblemError('grant_not_found');
  const grantee = await env.store.getIdentity(granteeId);
  if (grantee === undefined) throw new ProblemError('grant_not_found');

  if (!isRendererClass(input.rendererClass as string)) {
    throw new ProblemError('invalid_publish_metadata');
  }
  const declared = input.declaredSizeBytes;
  const ciphertext = input.declaredCiphertextBytes;
  if (
    typeof declared !== 'number' ||
    !Number.isSafeInteger(declared) ||
    declared <= 0 ||
    typeof ciphertext !== 'number' ||
    ciphertext !== encryptedSize(declared)
  ) {
    throw new ProblemError('invalid_publish_metadata');
  }

  const newVersion = row.version + 1;
  const snapshot = await env.store.getRelic(row.id);
  if (
    snapshot === undefined ||
    snapshot.version !== row.version ||
    snapshot.sealedVersion !== sealedAtStart
  ) {
    throw new ProblemError('version_conflict');
  }
  const epochAtStart = snapshot.accessEpoch ?? 0;
  const commitEpoch = epochAtStart + 1;
  const nonce = verified.attestation.nonce;
  // This grant's revocation already committed: nothing is left to do.
  if (
    grant.revokedAt !== undefined &&
    grant.revocation !== undefined &&
    snapshot.accessFence?.[grantee.email]?.nonce === grant.revocation.nonce
  ) {
    throw new ProblemError('grant_not_found');
  }

  // 1. Mark. The grant's attestation nonce pins which grant this is: a regrant
  //    replaces the row, and a mark against the replacement refuses. An
  //    editor's seal is held off until the revocation commits.
  const changed = await beginAuthorityChange(env, row.id);
  const marked = await env.store.updateGrant(row.id, granteeId, (current) => {
    if (current.attestation.nonce !== grant.attestation.nonce) {
      throw new ProblemError('grant_not_found');
    }
    return { ...current, revokedAt: env.now, revocation: verified.attestation };
  });
  if (marked === undefined) throw new ProblemError('grant_not_found');

  // 2. Commit. One compare-and-swap on the relik row; the epoch must be the
  //    one read above.
  let committed: RelicRow | undefined;
  let failure: unknown;
  try {
    committed = await env.store.updateRelic(row.id, (cur) => {
      if (
        cur.version !== row.version ||
        cur.sealedVersion !== sealedAtStart ||
        (cur.accessEpoch ?? 0) !== epochAtStart
      ) {
        throw new ProblemError('version_conflict');
      }
      return {
        ...cur,
        version: newVersion,
        openedBy: owner.identityId,
        versionOpenedAt: env.now,
        accessEpoch: commitEpoch,
        accessFence: {
          ...cur.accessFence,
          [grantee.email]: { epoch: commitEpoch, nonce },
        },
        ...(block === undefined
          ? {}
          : {
              editorBlocks: {
                ...cur.editorBlocks,
                [granteeId]: {
                  statement: block.statement,
                  identitySignature: block.identitySignature,
                },
              },
            }),
        rendererClass: input.rendererClass as RelicRow['rendererClass'],
        declaredSizeBytes: declared,
        publishedAt: undefined,
        objectLength: undefined,
        objectCrc32c: undefined,
        cover: undefined,
        noticePending: true,
      };
    });
  } catch (error) {
    failure = error;
  }
  if (committed === undefined) {
    // The write failed, or the row is gone. A lost response can hide a commit
    // that did land, so the stored fence decides, not the error.
    let stored: RelicRow | undefined;
    let readable = true;
    try {
      stored = await env.store.getRelic(row.id);
    } catch {
      readable = false;
    }
    if (
      readable &&
      stored !== undefined &&
      stored.accessFence?.[grantee.email]?.nonce === nonce
    ) {
      committed = stored;
    } else {
      if (
        readable &&
        stored !== undefined &&
        (stored.accessEpoch ?? 0) === epochAtStart
      ) {
        // No commit moved the epoch, so the grant returns to its prior state.
        await env.store.updateGrant(row.id, granteeId, (current) =>
          current.revocation?.nonce === nonce ? grant : current
        );
        await changed();
      }
      throw failure ?? new ProblemError('relic_removed');
    }
  }
  const landed: RelicRow = committed;
  await changed();

  // 3. Cleanup. The revoked grant and the fence already refuse access; these
  //    only remove what the revocation covers.
  try {
    for (const invite of await env.store.listInvites(row.id)) {
      if (
        invite.invitedEmail !== grantee.email ||
        !invitationRevokedByEpoch(landed, invite)
      ) {
        continue;
      }
      await env.store.updateInvite(row.id, invite.inviteId, (current) =>
        current.status === 'revoked' ||
        !invitationRevokedByEpoch(landed, current)
          ? current
          : {
              ...current,
              status: 'revoked',
              wraps: [],
              claimWraps: [],
              revokedAt: env.now,
            }
      );
    }
  } catch (error) {
    console.error('relic: revoked invitation cleanup failed:', error);
  }
  try {
    if (!(await recipientKeys(env, row, owner)).includes(grantee.kemKeyId)) {
      await removeWrapsUpTo(env, row.id, grantee.kemKeyId, commitEpoch);
    }
  } catch (error) {
    console.error('relic: revoked wrap sweep failed:', error);
  }
  const updated = await env.store.getRelic(row.id);
  await logAccess(env, owner.identityId, row.id, 'revoke', {
    actorIdentityId: owner.identityId,
    version: sealedAtStart,
    subjectIdentityId: grantee.identityId,
  });
  const upload = await uploadFor(
    env,
    row.id,
    newVersion,
    declared,
    row.expiresAt
  );
  return {
    revoked_identity_id: grantee.identityId,
    republish: upload,
    access_epoch: updated?.accessEpoch ?? 0,
    owner_epoch: owner.recipientsEpoch,
  };
}

/**
 * The upload grant for the open unsealed version, re-issued for the browser
 * after the first grant has expired. The owner's session is the only
 * authority: the publish token never leaves relic-mcp.
 */
export async function reissueUpload(
  env: PrivateEnv,
  email: string,
  relicId: string,
  version: number
): Promise<Record<string, unknown>> {
  const { row, owner } = await ownedPrivate(env, email, relicId);
  if (version !== row.version || version <= (row.sealedVersion ?? 0)) {
    throw new ProblemError('version_conflict');
  }
  // A failed initial index write must be repaired before any retry gets a PUT.
  await env.store.putOwnedRelic(
    {
      relicId: row.id,
      ownerIdentityId: owner.identityId,
      access: 'private',
      at: row.grantedAt,
    },
    { expiresAt: row.expiresAt }
  );
  return uploadFor(env, row.id, version, row.declaredSizeBytes, row.expiresAt);
}

// ---------------------------------------------------------------- recipients

/**
 * The state a publisher or the owner needs to build a seal: the epochs, the
 * owner, the devices, the active grants, the recovery designation, and the
 * recipient key set the seal must match.
 */
export async function recipientsState(
  env: PrivateEnv,
  relicId: string,
  auth: {
    readonly publishToken?: unknown;
    readonly email?: string | undefined;
    /** The browser request, whose link proof may make its sender an editor. */
    readonly request: Request;
    /** An approved machine's request, when it carries `device_auth`. */
    readonly device?: OwnerRequest | undefined;
  }
): Promise<Record<string, unknown>> {
  const row = privateRow(await liveRelic(env, relicId));
  const owner = await ownerRecord(env, row);
  let ownerSession = false;
  // An editor wraps the version they publish to everyone who has access, so
  // they read the same roster the owner does, without what only the owner keeps.
  let editor: EditorStanding | undefined;
  if (auth.device !== undefined) {
    await ownerOrDevice(env, auth.device);
  } else if (
    auth.publishToken === undefined ||
    !(await publishTokenOk(row, auth.publishToken))
  ) {
    const me =
      auth.email === undefined
        ? undefined
        : await currentIdentity(env, auth.email);
    if (me?.identityId === owner.identityId) {
      ownerSession = true;
    } else {
      if (auth.publishToken !== undefined) {
        throw new ProblemError('invalid_publish_token');
      }
      if (me !== undefined) {
        editor = await editorStanding(env, row, me.identityId, auth.request);
      }
      if (editor === undefined) {
        const known =
          me !== undefined &&
          (auth.request.headers.has(LINK_PROOF_HEADER) ||
            (await env.store.getGrant(row.id, me.identityId)) !== undefined);
        throw known
          ? new ProblemError('level_required', {
              relic_id: row.id,
              needs: 'edit',
            })
          : new ProblemError('owner_required', { relic_id: row.id });
      }
      requireSharing(env, owner);
    }
  }
  const devices = await env.store.listDevicesForOwner(owner.identityId);
  // Revoked grants stay in the roster, each with its owner-signed revocation, so
  // a client never has to read a revocation from an absence.
  const grants: GrantWireJSON[] = [];
  for (const grant of await env.store.listGrants(row.id)) {
    const grantee = await env.store.getIdentity(grant.granteeIdentityId);
    if (grantee !== undefined) grants.push(grantJson(grant, grantee));
  }
  const recovery =
    owner.recovery === undefined
      ? null
      : await recoveryJson(env, owner.recovery);
  return {
    access_epoch: row.accessEpoch ?? 0,
    owner_epoch: owner.recipientsEpoch,
    current_version: row.version,
    sealed_version: row.sealedVersion ?? null,
    editor_sealed_version: row.editorSealedVersion ?? null,
    owner:
      editor?.authority.kind === 'link'
        ? redactedOwner(owner)
        : partyJson(owner),
    devices: devices.map(deviceJson),
    grants,
    recovery,
    recovery_statement: recoveryStatementJson(owner),
    recipient_key_ids: await recipientKeys(env, row, owner),
    // Turned-off links stay, each with its owner-signed revocation.
    links: await Promise.all(
      (await committedLinks(env, row)).map(async (link) => {
        const json = await linkJson(env, link, { escrow: ownerSession });
        return editor === undefined
          ? json
          : { ...json, members: [], label: null };
      })
    ),
    // The earliest time an editor's seal may carry.
    ...(editor === undefined ? {} : { seal_not_before: editor.notBefore }),
    blocks: Object.values(row.editorBlocks ?? {}).map((block) => ({
      statement: block.statement,
      signature: block.identitySignature,
      signer: { kind: 'identity' },
    })),
    sealed_versions: await sealedVersions(env, row),
    deleted_versions: [...(row.deletedVersions ?? [])],
  };
}

/** Every version with a seal that was not deleted: what a new link or grant may name. */
async function sealedVersions(
  env: PrivateEnv,
  row: RelicRow
): Promise<number[]> {
  const candidates = Array.from(
    { length: row.sealedVersion ?? 0 },
    (_, i) => i + 1
  ).filter((version) => !isDeleted(row, version));
  const seals = await Promise.all(
    candidates.map((version) => env.store.getSeal(row.id, version))
  );
  return candidates.filter((_, i) => seals[i] !== undefined);
}

/**
 * Binds an owner to a relic that has none (plan 4.7). A relic-mcp client signs
 * an `owner_bind` with a certified device, and the owner is that device's owner
 * identity. Public and private relics both take it. Only the owner link is
 * written: the relic's access never changes, and every access check keys on
 * `access`, not on the owner. A relic that already has an owner is refused, so
 * the binding happens once.
 */
export async function bindOwner(
  env: PrivateEnv,
  input: { readonly relicId: string; readonly body: Record<string, unknown> }
): Promise<{ owner: PartyJSON }> {
  const row = await liveRelic(env, input.relicId);
  if (!(await publishTokenOk(row, input.body['publish_token']))) {
    throw new ProblemError('invalid_publish_token');
  }
  if (row.ownerIdentityId !== undefined) {
    throw new ProblemError('owner_exists', { relic_id: row.id });
  }
  const device = await verifyOwnerBind(env, {
    relicId: row.id,
    auth: input.body['device_auth'],
  });
  const owner = await env.store.getIdentity(device.ownerIdentityId);
  if (owner === undefined || owner.retiredAt !== undefined) {
    throw new ProblemError('owner_required', { relic_id: row.id });
  }
  await env.store.updateRelic(row.id, (current) => {
    if (current.ownerIdentityId !== undefined) {
      throw new ProblemError('owner_exists', { relic_id: row.id });
    }
    // A web publisher's address is already an owner: only its own identity
    // may take the relik, token or no token.
    if (
      current.ownerAddress !== undefined &&
      current.ownerAddress !== owner.email
    ) {
      throw new ProblemError('owner_required', { relic_id: row.id });
    }
    return bindRowOwner(current, { ownerIdentityId: owner.identityId });
  });
  await env.store.putOwnedRelic({
    relicId: row.id,
    ownerIdentityId: owner.identityId,
    access: row.access === 'private' ? 'private' : 'public',
    at: env.now,
  });
  if (row.ownerAddress !== undefined) {
    await env.store.deleteAddressOwned(row.ownerAddress, row.id);
  }
  return { owner: partyJson(owner) };
}

// ---------------------------------------------------------------- keys

/**
 * Delivers one version's wrap, its seal and its signer to an authorized
 * caller: an identity that holds a live wrap for the version, a share link, an
 * approved owner machine naming its own key, or the publish token with the
 * recipient key the publisher names. A signed-in link holder is served as
 * their identity when it can read the version.
 */
export async function deliverKey(
  env: PrivateEnv,
  relicId: string,
  version: number,
  caller:
    | { readonly kind: 'session'; readonly email: string }
    | {
        readonly kind: 'publish';
        readonly token: unknown;
        readonly recipientKeyId: unknown;
      }
    | {
        readonly kind: 'device';
        readonly auth: OwnerRequest;
        readonly recipientKeyId: unknown;
      }
    | {
        readonly kind: 'link';
        readonly email: string | undefined;
        readonly request: Request;
        readonly ip: string;
      }
): Promise<KeyJSON> {
  if (caller.kind === 'link') {
    env.limit('link-open', caller.ip, env.config.linkOpenRateLimit);
  }
  const row = privateRow(await liveRelic(env, relicId));
  const owner = await ownerRecord(env, row);
  if (!Number.isSafeInteger(version) || version < 1 || version > row.version) {
    throw new ProblemError('invalid_relic_version', { relic_id: row.id });
  }

  let me: IdentityRecord | undefined;
  let wrap: ServedWrap | undefined;
  let link: LinkRow | undefined;
  let device: DeviceRecord | undefined;
  if (caller.kind === 'session') {
    me = await currentIdentity(env, caller.email);
    if (me === undefined)
      throw new ProblemError('private_access_denied', { relic_id: row.id });
    wrap = await requireRead(env, row, owner, me, version);
  } else if (caller.kind === 'link') {
    // A caller who sends a link proof opens with the link's key, signed in or
    // not: another wrap of theirs would not open with it.
    link = await provenLink(env, row, caller.request);
    if (link === undefined) {
      throw new ProblemError('link_not_found', { relic_id: row.id });
    }
    wrap = await recipientWrap(env, row, version, link.kemKeyId, (v) =>
      grantCovers(link!, v)
    );
  } else {
    if (caller.kind === 'publish') {
      if (!(await publishTokenOk(row, caller.token))) {
        throw new ProblemError('invalid_publish_token');
      }
    } else {
      ({ device } = await ownerOrDevice(env, caller.auth));
      if (device === undefined) {
        throw new ProblemError('invalid_device', { device_check: 'auth' });
      }
      if (caller.recipientKeyId !== device.kemKeyId) {
        throw new ProblemError('private_access_denied', { relic_id: row.id });
      }
    }
    if (typeof caller.recipientKeyId !== 'string') {
      throw new ProblemError('private_access_denied', { relic_id: row.id });
    }
    // A current recipient may only fetch versions its role covers.
    const covers = (await recipientCoverage(env, row, owner)).get(
      caller.recipientKeyId
    );
    wrap = await recipientWrap(
      env,
      row,
      version,
      caller.recipientKeyId,
      (v) => covers?.(v) === true
    );
  }

  const seal = (await env.store.getSeal(row.id, version)) as SealRow;
  const signer = await sealSigner(env, row, seal);
  if (link !== undefined && caller.kind === 'link') {
    // Signed-out opens write no event: the log costs a read per event.
    if (caller.email === undefined) {
      await stampOpened(env, link);
    } else {
      await logAccess(env, owner.identityId, row.id, 'wrap_fetch', {
        version,
        actorEmail: normalizeEmail(caller.email),
      });
    }
  } else {
    await logAccess(env, owner.identityId, row.id, 'wrap_fetch', {
      version,
      ...(device === undefined ? {} : { actorDeviceId: device.deviceId }),
      ...(me === undefined
        ? {}
        : { actorIdentityId: me.identityId, subjectIdentityId: me.identityId }),
    });
  }
  if (me !== undefined) {
    await env.store.putReceipt(row.id, {
      version,
      identityId: me.identityId,
      kind: 'served',
      at: env.now,
    });
  }
  return {
    relic_id: row.id,
    version,
    wrap: {
      recipient_key_id: wrap.recipientKeyId,
      version: wrap.version,
      enc: wrap.enc,
      ct: wrap.ct,
    },
    seal: {
      statement: seal.statement,
      signature: seal.signature,
      signer_kind: seal.signerKind,
    },
    signer,
    owner: link === undefined ? partyJson(owner) : redactedOwner(owner),
  };
}

/** One recipient key's wrap of a sealed version its role covers, or the refusal. */
async function recipientWrap(
  env: PrivateEnv,
  row: RelicRow,
  version: number,
  recipientKeyId: string,
  covers: (version: number) => boolean
): Promise<ServedWrap> {
  if (!covers(version)) {
    throw new ProblemError('private_access_denied', { relic_id: row.id });
  }
  if (isDeleted(row, version))
    throw new ProblemError('version_deleted', { version });
  const seal = await env.store.getSeal(row.id, version);
  if (version > (row.sealedVersion ?? 0) || seal === undefined) {
    throw new ProblemError('relic_not_yet_published', {
      relic_id: row.id,
      retry_after_seconds: 5,
    });
  }
  const wrap = await env.store.getWrap(row.id, version, recipientKeyId);
  if (wrap === undefined)
    throw new ProblemError('private_access_denied', { relic_id: row.id });
  return wrap;
}

/** Who sealed a version, as a key answer names them. No fact names an address. */
async function sealSigner(
  env: PrivateEnv,
  row: RelicRow,
  seal: SealRow
): Promise<KeySignerJSON> {
  if (seal.signerKind === 'identity') return { kind: 'identity' };
  if (seal.signerKind === 'device') {
    const device = await env.store.getDevice(seal.signerId);
    if (device === undefined) throw new ProblemError('device_not_found');
    return { kind: 'device', device: deviceJson(device) };
  }
  const editor = await env.store.getIdentity(seal.signerId);
  if (editor === undefined || seal.authority === undefined) {
    throw new Error(`relik ${row.id} has an editor seal without its editor`);
  }
  const block = row.editorBlocks?.[editor.identityId];
  return {
    kind: 'editor',
    editor: {
      identity_id: editor.identityId,
      kem_public_key: editor.kemPublicKey,
      sig_public_key: editor.sigPublicKey,
    },
    authority: seal.authority,
    blocks:
      block === undefined
        ? []
        : [
            {
              statement: block.statement,
              signature: block.identitySignature,
              signer: { kind: 'identity' },
            },
          ],
  };
}

// ---------------------------------------------------------------- seal

/**
 * Accepts a seal for the open version (plan 4.12). Checks run in the plan's
 * order; the seal is written before the relic row is moved, and undone if the
 * move is refused, so a refused seal leaves no wraps behind.
 */
export async function completeSeal(
  env: PrivateEnv,
  input: {
    readonly relicId: string;
    readonly seal: unknown;
    readonly wraps: unknown;
    readonly publishToken: unknown;
    readonly objectLength: number;
    readonly objectCrc32c: string;
    readonly digest: string;
    /** The browser session and request behind an editor's seal. */
    readonly editor: {
      readonly email: string | undefined;
      readonly request: Request;
    };
  }
): Promise<{
  version: number;
  access_epoch: number;
  digest: string;
  owner_epoch: number;
}> {
  const row = privateRow(await liveRelic(env, input.relicId));
  const owner = await ownerRecord(env, row);
  if (
    input.publishToken !== undefined &&
    !(await publishTokenOk(row, input.publishToken))
  ) {
    throw new ProblemError('invalid_publish_token');
  }
  if (typeof input.seal !== 'object' || input.seal === null) {
    throw new ProblemError('private_seal_required');
  }
  const sealBody = input.seal as Record<string, unknown>;
  // The key commitment is stored with the seal but not checked here: this
  // service never holds a version key. Every opener checks it before use.
  const statement = parseSeal(sealBody['statement']);
  if (typeof sealBody['signature'] !== 'string') {
    throw new ProblemError('invalid_seal', { seal_check: 'signature' });
  }
  if (statement.relic_id !== row.id) {
    throw new ProblemError('invalid_seal', { seal_check: 'relic_id' });
  }
  if (
    statement.version !== row.version ||
    statement.version <= (row.sealedVersion ?? 0)
  ) {
    throw new ProblemError('version_conflict');
  }

  // Signer: the owner's identity, one of the owner's live devices, or a person
  // the owner lets edit.
  const kind = sealBody['signer_kind'];
  /** Refuses unless the editor may still publish the row as it stands. */
  let requireEditor:
    | ((current: RelicRow) => Promise<EditorStanding>)
    | undefined;
  let authority: SealRow['authority'];
  if (kind === 'editor') {
    const { email, request } = input.editor;
    if (email === undefined) throw new ProblemError('sign_in_required');
    requireSharing(env, owner);
    const me = await currentIdentity(env, email);
    if (me === undefined || me.identityId !== statement.signer_id) {
      throw new ProblemError('invalid_seal', { seal_check: 'signer' });
    }
    if (row.openedBy !== me.identityId) {
      throw new ProblemError('version_conflict');
    }
    requireEditor = async (current) => {
      const standing = await editorStanding(
        env,
        current,
        me.identityId,
        request
      );
      if (standing === undefined) {
        throw new ProblemError('level_required', {
          relic_id: current.id,
          needs: 'edit',
        });
      }
      return standing;
    };
    const standing = await requireEditor(row);
    authority = standing.authority;
    // Readers refuse a seal dated before what let it be made, or at or after
    // the end of the link it was made through.
    if (
      statement.at < standing.notBefore ||
      (standing.notAfter !== undefined && statement.at >= standing.notAfter) ||
      statement.at > env.now + env.config.passkeyChallengeTtlSeconds * 1000
    ) {
      throw new ProblemError('invalid_seal', { seal_check: 'at' });
    }
    const valid = await verifyStatement(
      decodeBase64url(me.sigPublicKey),
      statementBytes('seal', statement),
      sealBody['signature']
    );
    if (!valid)
      throw new ProblemError('invalid_seal', { seal_check: 'signature' });
  } else if (kind === 'identity') {
    if (statement.signer_id !== owner.identityId) {
      throw new ProblemError('invalid_seal', { seal_check: 'signer' });
    }
    const valid = await verifyStatement(
      decodeBase64url(owner.sigPublicKey),
      statementBytes('seal', statement),
      sealBody['signature']
    );
    if (!valid)
      throw new ProblemError('invalid_seal', { seal_check: 'signature' });
  } else if (kind === 'device') {
    const device = await env.store.getDevice(statement.signer_id);
    if (device === undefined || device.ownerIdentityId !== owner.identityId) {
      throw new ProblemError('invalid_seal', { seal_check: 'signer' });
    }
    if (device.revokedAt !== undefined)
      throw new ProblemError('device_revoked');
    if (device.notAfter < statement.at) {
      throw new ProblemError('device_revoked', { device_check: 'expired' });
    }
    const valid = await verifyStatement(
      decodeBase64url(device.sigPublicKey),
      statementBytes('seal', statement),
      sealBody['signature']
    );
    if (!valid)
      throw new ProblemError('invalid_seal', { seal_check: 'signature' });
  } else {
    throw new ProblemError('invalid_seal', { seal_check: 'signer_kind' });
  }

  if (statement.ciphertext_sha256 !== input.digest) {
    throw new ProblemError('seal_digest_mismatch');
  }

  // Recipients: the wraps must be exactly R, which the seal also names.
  if (statement.owner_epoch !== owner.recipientsEpoch) {
    throw new ProblemError('recipients_changed', {
      owner_epoch: owner.recipientsEpoch,
      access_epoch: row.accessEpoch ?? 0,
    });
  }
  const required = await recipientKeys(env, row, owner);
  if (
    JSON.stringify(required) !== JSON.stringify(statement.recipient_key_ids)
  ) {
    throw new ProblemError('recipients_changed', {
      owner_epoch: owner.recipientsEpoch,
      access_epoch: row.accessEpoch ?? 0,
    });
  }
  if (!Array.isArray(input.wraps)) throw new ProblemError('invalid_wrap');
  const wraps = (input.wraps as unknown[]).map(parseWrapItem);
  const keys = wraps.map((w) => w.recipientKeyId).sort();
  if (
    wraps.some((w) => w.version !== statement.version) ||
    JSON.stringify(keys) !== JSON.stringify(required) ||
    new Set(keys).size !== keys.length
  ) {
    throw new ProblemError('recipients_changed', {
      owner_epoch: owner.recipientsEpoch,
      access_epoch: row.accessEpoch ?? 0,
    });
  }

  // Write: wraps and seal first, then the CAS that makes them current.
  await env.store.deleteWraps(row.id, { version: statement.version });
  const written: WrapRow[] = [];
  for (const w of wraps) {
    const wrapRow: WrapRow = {
      relicId: row.id,
      version: w.version,
      recipientKeyId: w.recipientKeyId,
      enc: w.enc,
      ct: w.ct,
      createdAt: env.now,
      source: 'seal',
      epoch: statement.access_epoch,
    };
    await env.store.putWrap(wrapRow);
    written.push(wrapRow);
  }
  const sealRow: SealRow = {
    relicId: row.id,
    version: statement.version,
    statement: sealBody['statement'] as Record<string, unknown>,
    signature: sealBody['signature'],
    signerKind: kind,
    signerId: statement.signer_id,
    sealedAt: env.now,
    ...(authority === undefined ? {} : { authority }),
  };
  if (!(await env.store.putSeal(sealRow))) {
    await env.store.deleteWraps(row.id, { version: statement.version });
    throw new ProblemError('version_conflict');
  }
  const undo = async () => {
    await env.store.deleteWraps(row.id, { version: statement.version });
    await env.store.deleteSeals(row.id, statement.version);
  };
  try {
    const committed = await env.store.updateRelic(row.id, (cur) => {
      // A newer version, or the upload cancelled since it was checked.
      if (cur.version !== statement.version || cur.openedBy !== row.openedBy) {
        throw new ProblemError('version_conflict');
      }
      if (
        (cur.accessEpoch ?? 0) !== statement.access_epoch ||
        (requireEditor !== undefined && !authorityUnmoved(row, cur, env.now))
      ) {
        throw new ProblemError('recipients_changed', {
          access_epoch: cur.accessEpoch ?? 0,
          owner_epoch: owner.recipientsEpoch,
        });
      }
      return {
        ...cur,
        sealedVersion: statement.version,
        ...(authority === undefined
          ? {}
          : { editorSealedVersion: statement.version }),
      };
    });
    if (committed === undefined) throw new ProblemError('relic_removed');
  } catch (error) {
    await undo();
    throw error;
  }
  const unseal = async () => {
    await env.store.updateRelic(row.id, (cur) =>
      cur.sealedVersion === statement.version
        ? {
            ...cur,
            sealedVersion: row.sealedVersion,
            editorSealedVersion: row.editorSealedVersion,
          }
        : cur
    );
    await undo();
  };
  // The owner's recipients may have moved during the seal (a device revoked,
  // a recovery changed). Re-check the epoch once; a moved epoch undoes it.
  const after = await env.store.getIdentity(owner.identityId);
  if (after !== undefined && after.recipientsEpoch !== statement.owner_epoch) {
    await unseal();
    throw new ProblemError('recipients_changed', {
      owner_epoch: after.recipientsEpoch,
    });
  }
  await env.store.recordVersionDigest(row.id, statement.version, input.digest);
  // The new version is what readers see now: an older cover goes with the old.
  if (row.cover !== undefined && row.cover.version < statement.version) {
    await env.store.deleteCovers(row.id);
  }
  if (row.publishedAt === undefined) {
    await env.store.markPublished(
      row.id,
      env.now,
      input.objectLength,
      input.objectCrc32c
    );
  }
  if (authority !== undefined) {
    await logAccess(env, owner.identityId, row.id, 'edit', {
      version: statement.version,
      actorIdentityId: statement.signer_id,
    });
  }
  const current = await env.store.getRelic(row.id);
  return {
    version: statement.version,
    access_epoch: current?.accessEpoch ?? 0,
    digest: input.digest,
    owner_epoch: owner.recipientsEpoch,
  };
}

// ---------------------------------------------------------------- delete

/**
 * Deletes chosen versions, or the whole relic. A version delete removes its
 * wraps, seal and ciphertext and records the number as deleted. The whole
 * relic leaves an id-only tombstone, so the id is never reissued, and removes
 * every private document. Access events survive for their retention.
 */
export async function deleteRelic(
  env: PrivateEnv,
  input: {
    readonly email: string;
    readonly relicId: string;
    readonly passkeys: PasskeyRecord | undefined;
    readonly attestation: unknown;
  }
): Promise<{
  deleted_versions: number[] | 'all';
  relic_deleted: boolean;
  signing_deleted?: number;
}> {
  const { row, owner } = await ownedRelic(env, input.email, input.relicId);
  const verified = await verifyAttestation(env, {
    bundle: input.attestation,
    purpose: 'delete',
    email: owner.email,
    passkeys: input.passkeys,
    signerKey: identitySigner(owner),
    relicId: row.id,
  });
  const s = statementOf(verified, 0);
  if (s['owner_identity_id'] !== owner.identityId)
    refuseStatement('owner_identity_id');
  const versions = s['versions'];
  // A public relic has no per-version owner records to prune, so the owner
  // removes it whole.
  if (row.access !== 'private' && versions !== 'all')
    refuseStatement('versions');

  if (row.publicCopy !== undefined) {
    // Revoking a copy: its key is destroyed with it.
    await logAccess(env, owner.identityId, row.id, 'delete', {
      actorIdentityId: owner.identityId,
    });
    await destroyCopy(env, copyRef(row), { kind: 'owner' });
    return { deleted_versions: [1], relic_deleted: true };
  }

  if (versions === 'all') {
    // Sweep, commit, sweep again: a copy being made sees one side.
    await sweepCopies(env, row.id, { kind: 'owner' });
    await logAccess(env, owner.identityId, row.id, 'delete', {
      actorIdentityId: owner.identityId,
    });
    // Never unmarked: an editor's seal checked before this must not commit.
    await beginAuthorityChange(env, row.id);
    await env.store.putTombstone({
      kind: 'owner',
      id: row.id,
      deletedAt: env.now,
    });
    await sweepCopies(env, row.id, { kind: 'owner' });
    await env.store.deleteLinksForRelic(row.id);
    for (let v = 1; v <= row.version; v++) {
      await env.storage.delete(env.objectKey(row.id, v));
    }
    await env.store.deleteCovers(row.id);
    await env.store.deleteCommentsForRelic(row.id);
    await env.store.deleteSharesForRelic(row.id);
    await env.store.deleteOptOutsForRelic(row.id);
    await env.store.deleteDecisionsForRelic(row.id);
    await env.store.deleteSettingsChanges(row.id);
    const signingDeleted = await env.store.deleteSigningForRelic(row.id);
    await env.store.deleteState(row.id);
    await env.store.deleteWraps(row.id, {});
    await env.store.deleteSeals(row.id);
    await env.store.deleteGrantsForRelic(row.id);
    await env.store.deleteAccessRequestsForRelic(row.id);
    await env.store.deleteInvitesForRelic(row.id);
    await env.store.deleteInviteClaimsForRelic(row.id);
    await env.store.deleteOwnedRelic(owner.identityId, row.id);
    if (row.ownerAddress !== undefined) {
      await env.store.deleteAddressOwned(row.ownerAddress, row.id);
    }
    await env.store.deleteRelicRow(row.id);
    return {
      deleted_versions: Array.from({ length: row.version }, (_, i) => i + 1),
      relic_deleted: true,
      signing_deleted: signingDeleted,
    };
  }

  const list = versions as number[];
  for (const version of list) assertVersionUnlocked(row, version);
  if (list.includes(row.version)) {
    throw new ProblemError('cannot_delete_current_version', {
      version: row.version,
    });
  }
  await sweepCopies(env, row.id, { kind: 'owner' }, list);
  const updated = await env.store.updateRelic(row.id, (cur) => {
    for (const version of list) {
      assertVersionUnlocked(cur, version);
      if (version === cur.version)
        throw new ProblemError('cannot_delete_current_version', { version });
      if (version > cur.version)
        throw new ProblemError('invalid_relic_version', { relic_id: row.id });
    }
    return {
      ...cur,
      deletedVersions: [
        ...new Set([...(cur.deletedVersions ?? []), ...list]),
      ].sort((a, b) => a - b),
    };
  });
  if (updated === undefined) throw new ProblemError('relic_removed');
  await sweepCopies(env, row.id, { kind: 'owner' }, list);
  for (const invite of await env.store.listInvites(row.id)) {
    await env.store.updateInvite(row.id, invite.inviteId, (current) => {
      const versions = current.versions.filter(
        (version) => !list.includes(version)
      );
      return {
        ...current,
        versions,
        wraps: current.wraps.filter((wrap) => !list.includes(wrap.version)),
        claimWraps: current.claimWraps?.filter(
          (wrap) => !list.includes(wrap.version)
        ),
        status:
          current.status === 'open' && versions.length === 0
            ? 'revoked'
            : current.status,
      };
    });
  }
  for (const version of list) {
    await env.store.deleteWraps(row.id, { version });
    await env.store.deleteSeals(row.id, version);
    await env.store.deleteState(row.id, version);
    await env.storage.delete(env.objectKey(row.id, version));
    await logAccess(env, owner.identityId, row.id, 'delete', {
      actorIdentityId: owner.identityId,
      version,
    });
  }
  // Copies a carry put in later versions go too.
  await purgeStateVersions(env.store, row.id, list, env.now);
  return { deleted_versions: list, relic_deleted: false };
}

// ---------------------------------------------------------------- invitations: the invitee's reads

/** A wrap the invited address may open, with the invitation and the owner it came from. */
export interface HeldInvitation {
  readonly row: RelicRow;
  readonly owner: IdentityRecord;
  readonly invite: InviteRow;
  readonly wrap: {
    readonly version: number;
    readonly enc: string;
    readonly ct: string;
  };
}

/**
 * The invitation the signed-in address holds, or the refusal the route names.
 * Both refusals come for a missing invitation and for a different address, so
 * the answer never says whether the invitation exists (plan 3.3 G, 4.2). The
 * per-IP invitation budget is charged first (plan 3.5, D20). An invitation
 * that expired or was withdrawn loses its wraps here (plan 3.3 G).
 */
async function heldInvitation(
  env: PrivateEnv,
  relicId: string,
  email: string,
  inviteId: string,
  ip: string,
  refusal: 'invite_not_found' | 'private_access_denied'
): Promise<{ row: RelicRow; owner: IdentityRecord; invite: InviteRow }> {
  env.limit('invite', ip, env.config.inviteRateLimit);
  const row = privateRow(await liveRelic(env, relicId));
  const owner = await ownerRecord(env, row);
  const found = await env.store.getInvite(row.id, inviteId);
  if (found === undefined || found.invitedEmail !== normalizeEmail(email)) {
    throw new ProblemError(refusal, { relic_id: row.id });
  }
  if (invitationRevokedByEpoch(row, found)) {
    return {
      row,
      owner,
      invite: { ...found, status: 'revoked', wraps: [], claimWraps: [] },
    };
  }
  const live = found.status === 'open' && found.expiresAt > env.now;
  if (!live && found.wraps.length > 0) {
    const cleared = await env.store.updateInvite(row.id, inviteId, (r) => ({
      ...r,
      wraps: [],
    }));
    return { row, owner, invite: cleared ?? found };
  }
  return { row, owner, invite: found };
}

/** `POST /api/relics/{id}/invites/{inviteId}/open`: the invitation's status and its owner-signed statement. */
export async function openInvitation(
  env: PrivateEnv,
  relicId: string,
  email: string,
  inviteId: string,
  ip: string
): Promise<InviteOpenJSON> {
  const { row, owner, invite } = await heldInvitation(
    env,
    relicId,
    email,
    inviteId,
    ip,
    'invite_not_found'
  );
  const signed = invite.attestation.statements.find(
    (item) =>
      item.kind === 'invite' &&
      item.statement['invite_public_key'] === invite.invitePublicKey
  );
  if (signed === undefined) {
    throw new ProblemError('invite_not_found', { relic_id: row.id });
  }
  return {
    relic_id: row.id,
    invite_id: invite.inviteId,
    status:
      invite.status === 'open' && invite.expiresAt <= env.now
        ? 'expired'
        : invite.status,
    expires_at: iso(invite.expiresAt),
    versions: invite.versions.filter((version) => !isDeleted(row, version)),
    sealed_version: row.sealedVersion ?? null,
    owner: partyJson(owner),
    invite: {
      statement: signed.statement,
      identity_signature: signed.identitySignature,
    },
    claimed_by_identity_id: invite.claimantIdentityId ?? null,
  };
}

/**
 * The wrap an invited address may open for one version (plan 3.3 H, I). Every
 * miss is the same `private_access_denied`: no invitation, another address,
 * an invitation that is not open or has expired, a version not listed, deleted
 * or sealed.
 */
export async function invitedWrap(
  env: PrivateEnv,
  relicId: string,
  email: string,
  inviteId: string,
  version: number,
  ip: string
): Promise<HeldInvitation> {
  const { row, owner, invite } = await heldInvitation(
    env,
    relicId,
    email,
    inviteId,
    ip,
    'private_access_denied'
  );
  const wrap = invite.wraps.find((w) => w.version === version);
  const sealed =
    version <= (row.sealedVersion ?? 0) &&
    (await env.store.getSeal(row.id, version)) !== undefined;
  if (
    invite.status !== 'open' ||
    invite.expiresAt <= env.now ||
    !invite.versions.includes(version) ||
    isDeleted(row, version) ||
    !sealed ||
    wrap === undefined
  ) {
    throw new ProblemError('private_access_denied', { relic_id: row.id });
  }
  return { row, owner, invite, wrap };
}

/** `POST /api/relics/{id}/versions/{v}/key` with an invitation: the wrap to the invite key, logged with the address and no receipt (D21). */
export async function deliverInviteKey(
  env: PrivateEnv,
  relicId: string,
  version: number,
  input: {
    readonly email: string;
    readonly inviteId: string;
    readonly ip: string;
  }
): Promise<KeyJSON> {
  const held = await invitedWrap(
    env,
    relicId,
    input.email,
    input.inviteId,
    version,
    input.ip
  );
  const seal = (await env.store.getSeal(held.row.id, version)) as SealRow;
  const signer = await sealSigner(env, held.row, seal);
  const address = normalizeEmail(input.email);
  await logAccess(env, held.owner.identityId, held.row.id, 'wrap_fetch', {
    version,
    actorEmail: address,
    subjectEmail: address,
  });
  return {
    relic_id: held.row.id,
    version,
    wrap: {
      recipient_key_id: held.invite.inviteId,
      version,
      enc: held.wrap.enc,
      ct: held.wrap.ct,
    },
    seal: {
      statement: seal.statement,
      signature: seal.signature,
      signer_kind: seal.signerKind,
    },
    signer,
    owner: partyJson(held.owner),
  };
}

/** The invitation CAS commits both the claim and its identity wraps. */
export async function claimInvitation(
  env: PrivateEnv,
  relicId: string,
  email: string,
  inviteId: string,
  body: Record<string, unknown>
): Promise<{
  status: 'claimed' | 'already_reader';
  versions?: readonly number[];
}> {
  if (
    typeof body['statement'] !== 'object' ||
    body['statement'] === null ||
    typeof body['identity_signature'] !== 'string' ||
    !Array.isArray(body['wraps'])
  )
    refuseStatement('shape');
  const row = privateRow(await liveRelic(env, relicId));
  const owner = await ownerRecord(env, row);
  const invite = await env.store.getInvite(row.id, inviteId);
  if (invite === undefined || invite.invitedEmail !== normalizeEmail(email))
    throw new ProblemError('invite_not_found');
  if (invite.status === 'revoked' || invitationRevokedByEpoch(row, invite))
    throw new ProblemError('invite_revoked');
  if (invite.status === 'open' && invite.expiresAt <= env.now)
    throw new ProblemError('invite_expired');
  const identity = await currentIdentity(env, email);
  if (identity === undefined) throw new ProblemError('identity_required');
  let statement: StatementMap['invite_claim'];
  try {
    statement = parseStatement('invite_claim', body['statement']);
  } catch (error) {
    if (error instanceof InvalidStatementError) refuseStatement(error.check);
    throw error;
  }
  if (
    statement.claimant_identity_id !== identity.identityId ||
    statement.invite_id !== inviteId ||
    JSON.stringify(statement.versions) !== JSON.stringify(invite.versions)
  )
    refuseStatement('claim');
  if (statement.relic_id !== row.id) refuseStatement('relic');
  if (
    Math.abs(env.now - statement.at) >
    env.config.passkeyChallengeTtlSeconds * 1000
  )
    refuseStatement('stale');
  if (
    !(await verifyStatement(
      decodeBase64url(identity.sigPublicKey),
      statementBytes('invite_claim', statement),
      body['identity_signature'] as string
    ))
  )
    refuseStatement('signature');
  const grant = await env.store.getGrant(row.id, identity.identityId);
  const covered = new Set<number>();
  if (grant !== undefined && grant.revokedAt === undefined) {
    for (const version of invite.versions) {
      if (
        grantCovers(grant, version) &&
        (await env.store.getWrap(row.id, version, identity.kemKeyId)) !==
          undefined
      ) {
        covered.add(version);
      }
    }
  }
  const alreadyReader =
    grant !== undefined &&
    grant.revokedAt === undefined &&
    covered.size === invite.versions.length;
  if (invite.status === 'claimed') {
    if (invite.claimantIdentityId !== identity.identityId)
      throw new ProblemError('invite_claimed');
    return alreadyReader
      ? { status: 'already_reader' }
      : { status: 'claimed', versions: invite.versions };
  }
  const wraps = alreadyReader
    ? []
    : (body['wraps'] as unknown[]).map(parseWrapItem);
  if (
    !alreadyReader &&
    (wraps.length !== invite.versions.length ||
      new Set(wraps.map((w) => w.version)).size !== wraps.length ||
      wraps.some(
        (w) =>
          w.recipientKeyId !== identity.kemKeyId ||
          !invite.versions.includes(w.version) ||
          (w.relicId !== undefined && w.relicId !== row.id)
      ))
  ) {
    throw new ProblemError('invalid_wrap');
  }
  if (!alreadyReader) {
    await env.store.addInviteClaimIndex(row.id, identity.identityId, inviteId);
  }

  let transitioned = false;
  const claimed = await env.store.updateInvite(row.id, inviteId, (current) => {
    // This callback may be retried after another instance wins a CAS.
    transitioned = false;
    if (current.status === 'revoked') throw new ProblemError('invite_revoked');
    if (current.status === 'claimed') {
      if (current.claimantIdentityId !== identity.identityId)
        throw new ProblemError('invite_claimed');
      return current;
    }
    if (current.expiresAt <= env.now) throw new ProblemError('invite_expired');
    if (JSON.stringify(current.versions) !== JSON.stringify(statement.versions))
      refuseStatement('claim');
    transitioned = true;
    return {
      ...current,
      status: 'claimed',
      claimantIdentityId: identity.identityId,
      claimedAt: env.now,
      claim: {
        statement: statement as unknown as Record<string, unknown>,
        identitySignature: body['identity_signature'] as string,
      },
      wraps: [],
      claimWraps: wraps
        .filter(({ version }) => !covered.has(version))
        .map(({ version, enc, ct }) => ({ version, enc, ct })),
    };
  });
  if (claimed === undefined) throw new ProblemError('invite_not_found');
  const currentRelic = await liveRelic(env, row.id);
  if (invitationRevokedByEpoch(currentRelic, claimed))
    throw new ProblemError('invite_revoked');
  if ((await currentIdentity(env, email))?.identityId !== identity.identityId) {
    throw new ProblemError('identity_changed');
  }
  if (!transitioned) {
    return alreadyReader
      ? { status: 'already_reader' }
      : { status: 'claimed', versions: claimed.versions };
  }
  await logAccess(env, owner.identityId, row.id, 'claim', {
    actorIdentityId: identity.identityId,
    actorEmail: identity.email,
    subjectIdentityId: identity.identityId,
    subjectEmail: identity.email,
  });
  if (alreadyReader) return { status: 'already_reader' };
  try {
    await env.sendMail(
      owner.email,
      inviteClaimedMail({
        address: identity.email,
        accessUrl: `${new URL(env.config.serviceOrigin).origin}/${row.id}?access=invites`,
      })
    );
  } catch {
    console.error('relic: invitation claim notice failed');
  }
  return { status: 'claimed', versions: claimed.versions };
}
