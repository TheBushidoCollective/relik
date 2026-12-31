/**
 * Private-share identities: one per normalized address (plan 4.2 and 4.4).
 *
 * The service stores an identity's public keys, its signed statements, and
 * the identity's bundle encrypted under each bound passkey's PRF output. It
 * never holds the decrypting key, so it can verify what the owner signed and
 * can never produce the bundle's contents.
 */

import {
  decodeBase64url,
  fingerprintsEqual,
  identityFingerprint,
  identityIdOf,
  kemKeyIdOf,
  parseTypedFingerprint,
} from '@relic/format/private';
import type { RecoveryJSON, IdentityStateJSON } from '@relic/format/private';
import { normalizeEmail } from '@relic/format';
import { identityReplacedMail } from '../mail.ts';
import type { PartyJSON } from '@relic/format/private';
import { ProblemError } from '../problems.ts';
import type {
  IdentityCredentialBinding,
  IdentityRecord,
  PasskeyRecord,
  RecoveryDesignation,
  RelicRow,
  SessionRow,
} from '../store.ts';
import {
  hexOf,
  identityPublicJson,
  iso,
  type PrivateEnv,
  partyJson,
  signedStatementJson,
  type SignedStatementJSON,
} from './context.ts';
import { verifyAttestation, type VerifiedAttestation } from './attest.ts';
import { browsersAllowed, removeAllBrowsers } from './browsers.ts';
import { servedCopy } from './public-copy.ts';
import {
  readableVersions,
  committedLinks,
  linkLive,
  recipientCoverage,
  sharingAllowed,
  isDeleted,
  sweepWrapsFor,
} from './access.ts';

/** A bundle is one base64url string: nonce, ciphertext and tag. */
const MAX_BUNDLE_CHARS = 4096;

/** The one identity an address currently holds, or undefined. */
export async function currentIdentity(
  env: PrivateEnv,
  email: string
): Promise<IdentityRecord | undefined> {
  return env.store.getIdentityForAddress(normalizeEmail(email));
}

/**
 * The identity's signing key, for statements the identity itself signs. A
 * registration is the one exception: its own statement names the key.
 */
export function identitySigner(record: Pick<IdentityRecord, 'sigPublicKey'>) {
  const key = decodeBase64url(record.sigPublicKey);
  return (
    kind: string,
    statement: Record<string, unknown>
  ): Uint8Array | undefined => {
    if (kind === 'identity_register') {
      return decodeBase64url(String(statement['sig_public_key']));
    }
    return key;
  };
}

/** Whether a session may replace an identity, per the first-passkey freshness rule. */
export function freshLinkSession(
  session: Pick<SessionRow, 'via' | 'createdAt'>,
  env: PrivateEnv
): boolean {
  const via = session.via ?? 'link';
  return (
    (via === 'link' || via === 'code') &&
    env.now - session.createdAt <= env.config.passkeyFreshLinkSeconds * 1000
  );
}

export function isBundle(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_BUNDLE_CHARS &&
    /^[A-Za-z0-9_-]+$/.test(value)
  );
}

/**
 * Wire state for the signed-in address, with its passkeys and bindings. The
 * sealed identity of an authorized browser goes only to that browser's own
 * session (`browserId`).
 */
export async function identityState(
  env: PrivateEnv,
  email: string,
  passkeys: PasskeyRecord | undefined,
  browserId?: string
): Promise<IdentityStateJSON> {
  const record = await currentIdentity(env, email);
  const bound = new Set((record?.credentials ?? []).map((c) => c.credentialId));
  const credentials = (passkeys?.credentials ?? []).map((c) => ({
    credential_id: c.credentialId,
    bound: bound.has(c.credentialId),
  }));
  const browserAuth = browsersAllowed(env.config, email);
  if (record === undefined) {
    return {
      identity: null,
      passkeys: credentials,
      browser_auth: browserAuth,
      browser: null,
    };
  }
  const recovery =
    record.recovery === undefined
      ? null
      : await recoveryJson(env, record.recovery);
  const own =
    browserId === undefined ? undefined : await env.store.getBrowser(browserId);
  return {
    browser_auth: browserAuth,
    browser:
      own?.sealedBundle === undefined ||
      own.ownerIdentityId !== record.identityId
        ? null
        : {
            browser_id: own.browserId,
            sealed_bundle: own.sealedBundle,
            cert: own.cert,
          },
    identity: {
      ...identityPublicJson(record),
      credentials: record.credentials.map((c) => ({
        credential_id: c.credentialId,
        encrypted_bundle: c.encryptedBundle,
        bound_at: iso(c.boundAt),
      })),
      recovery,
      access_log_retention_days: record.accessLogRetentionDays,
      recipients_epoch: record.recipientsEpoch,
    },
    passkeys: credentials,
  };
}

export async function recoveryJson(
  env: PrivateEnv,
  designation: RecoveryDesignation
): Promise<RecoveryJSON | null> {
  const recovery = await env.store.getIdentity(designation.recoveryIdentityId);
  if (recovery === undefined) return null;
  const att = designation.attestation;
  const statement = att.statements[0];
  if (statement === undefined) return null;
  return {
    ...partyJson(recovery),
    designated_at: iso(designation.designatedAt),
    designation: {
      statement: statement.statement,
      identity_signature: statement.identitySignature,
    },
  };
}

/**
 * The owner's latest signed designation, a removal included: the roster's
 * `recovery_statement`. An owner designated before the latest designation was
 * stored falls back to the designation it still holds.
 */
export function recoveryStatementJson(
  owner: IdentityRecord
): SignedStatementJSON | null {
  return signedStatementJson(
    owner.recoveryStatement ?? owner.recovery?.attestation
  );
}

/** Creates the address's identity from one registration attestation. */
export async function registerIdentity(
  env: PrivateEnv,
  input: {
    readonly email: string;
    readonly session: Pick<SessionRow, 'via' | 'createdAt'>;
    readonly passkeys: PasskeyRecord | undefined;
    readonly bundle: unknown;
    readonly replace: boolean;
    readonly attestation: unknown;
  }
): Promise<IdentityRecord> {
  const address = normalizeEmail(input.email);
  if (!isBundle(input.bundle)) {
    throw new ProblemError('invalid_identity', { identity_check: 'bundle' });
  }
  const existing = await env.store.getIdentityForAddress(address);
  if (existing !== undefined && !input.replace) {
    throw new ProblemError('identity_exists');
  }
  if (existing !== undefined && !freshLinkSession(input.session, env)) {
    throw new ProblemError('passkey_fresh_link_required');
  }

  const verified: VerifiedAttestation = await verifyAttestation(env, {
    bundle: input.attestation,
    purpose: 'identity_register',
    email: address,
    passkeys: input.passkeys,
    signerKey: identitySigner({ sigPublicKey: '' }),
  });
  const statement = verified.statements[0]?.statement;
  if (statement === undefined) {
    throw new ProblemError('invalid_statement', { statement_check: 'shape' });
  }
  if (normalizeEmail(String(statement['email'])) !== address) {
    throw new ProblemError('invalid_statement', { statement_check: 'email' });
  }
  const kemPublic = decodeBase64url(String(statement['kem_public_key']));
  const sigPublic = decodeBase64url(String(statement['sig_public_key']));
  const identityId = await identityIdOf(kemPublic, sigPublic);
  if (identityId !== statement['identity_id']) {
    throw new ProblemError('invalid_statement', {
      statement_check: 'identity_id',
    });
  }
  const replaces = statement['replaces'];
  if (existing === undefined) {
    if (replaces !== null) {
      throw new ProblemError('invalid_statement', {
        statement_check: 'replaces',
      });
    }
  } else if (replaces !== existing.identityId) {
    throw new ProblemError('invalid_statement', {
      statement_check: 'replaces',
    });
  }

  // Registration is a passkey ceremony: the verifier refuses a browser here.
  const credentialId = verified.credentialId;
  if (credentialId === undefined) {
    throw new ProblemError('invalid_statement', { statement_check: 'purpose' });
  }

  const record: IdentityRecord = {
    identityId,
    email: address,
    address,
    kemPublicKey: String(statement['kem_public_key']),
    sigPublicKey: String(statement['sig_public_key']),
    kemKeyId: await kemKeyIdHex(kemPublic),
    createdAt: env.now,
    registration: verified.attestation,
    credentials: [
      {
        credentialId,
        encryptedBundle: input.bundle,
        boundAt: env.now,
        attestation: verified.attestation,
      },
    ],
    accessLogRetentionDays: env.config.accessLogRetentionDefaultDays,
    recipientsEpoch: 0,
  };

  if (existing === undefined) {
    const created = await env.store.createIdentity(record);
    if (created === 'kem_taken') kemKeyTaken();
    if (created !== 'created') {
      throw new ProblemError('identity_exists');
    }
  } else {
    const outcome = await env.store.replaceIdentity(
      record,
      existing.identityId,
      env.now
    );
    if (outcome === 'kem_taken') kemKeyTaken();
    if (outcome !== 'replaced') {
      throw new ProblemError('identity_exists');
    }
    await removeOldBrowsers(env, existing.identityId);
    await notifyReplacement(env, address);
  }
  await claimAddressOwned(env, record);
  return record;
}

/**
 * Moves every relik held for this address alone (a web publish before the
 * identity existed) to the identity. Idempotent; the owned listing runs it
 * again, so a failure here is logged and never fails the caller.
 *
 * A replacement can land while a claim is in flight, leaving a relik bound to
 * the identity it retired. The claim puts its marker back, and the current
 * identity's next claim takes the relik over.
 */
export async function claimAddressOwned(
  env: PrivateEnv,
  record: IdentityRecord
): Promise<void> {
  try {
    for (const entry of await env.store.listAddressOwned(record.email)) {
      if ((await env.store.getTombstone(entry.relicId)) === undefined) {
        const claim = (from: string | undefined) =>
          env.store.updateRelic(entry.relicId, (current) => {
            if (
              current.ownerIdentityId !== from ||
              (from === undefined && current.ownerAddress !== record.email)
            ) {
              return current;
            }
            const { ownerAddress: _claimed, ...rest } = current;
            return { ...rest, ownerIdentityId: record.identityId };
          });
        let row = await claim(undefined);
        const holder = row?.ownerIdentityId;
        if (holder !== undefined && holder !== record.identityId) {
          const stale = await env.store.getIdentity(holder);
          if (
            stale?.retiredAt !== undefined &&
            normalizeEmail(stale.email) === record.email
          ) {
            row = await claim(holder);
            await env.store.deleteOwnedRelic(holder, entry.relicId);
          }
        }
        if (row?.ownerIdentityId === record.identityId) {
          await env.store.putOwnedRelic({
            relicId: entry.relicId,
            ownerIdentityId: record.identityId,
            access: 'public',
            at: entry.at,
          });
        }
      }
      await env.store.deleteAddressOwned(record.email, entry.relicId);
      // Read after every write: still current means the claim finished first.
      const current = await currentIdentity(env, record.email);
      if (current?.identityId !== record.identityId) {
        await env.store.putAddressOwned(entry);
      }
    }
  } catch (error) {
    console.error('relic: claiming published reliks failed:', error);
  }
}

/**
 * A replaced identity's browsers are removed with it. They are already refused
 * because their owner is retired, so a failure here is logged and not fatal.
 */
async function removeOldBrowsers(
  env: PrivateEnv,
  identityId: string
): Promise<void> {
  try {
    await removeAllBrowsers(env, identityId);
  } catch (error) {
    console.error('relic: removing replaced browsers failed:', error);
  }
}

async function notifyReplacement(
  env: PrivateEnv,
  address: string
): Promise<void> {
  try {
    await env.sendMail(address, identityReplacedMail({ address, at: env.now }));
  } catch (error) {
    console.error('relic: identity replacement notice failed:', error);
  }
}

/** Binds one more passkey to the signed-in identity, under its own PRF key. */
export async function bindCredential(
  env: PrivateEnv,
  input: {
    readonly email: string;
    readonly passkeys: PasskeyRecord | undefined;
    readonly bundle: unknown;
    readonly attestation: unknown;
  }
): Promise<IdentityCredentialBinding> {
  const record = await currentIdentity(env, input.email);
  if (record === undefined) throw new ProblemError('identity_required');
  if (!isBundle(input.bundle)) {
    throw new ProblemError('invalid_identity', { identity_check: 'bundle' });
  }
  const verified = await verifyAttestation(env, {
    bundle: input.attestation,
    purpose: 'identity_bind',
    email: record.email,
    passkeys: input.passkeys,
    signerKey: identitySigner(record),
  });
  const statement = verified.statements[0]?.statement;
  if (
    statement === undefined ||
    statement['identity_id'] !== record.identityId ||
    statement['credential_id'] !== verified.credentialId
  ) {
    throw new ProblemError('invalid_statement', {
      statement_check: 'identity_id',
    });
  }
  const credentialId = verified.credentialId;
  if (
    credentialId === undefined ||
    record.credentials.some((c) => c.credentialId === credentialId)
  ) {
    throw new ProblemError('identity_exists', { identity_check: 'bound' });
  }
  const binding: IdentityCredentialBinding = {
    credentialId,
    encryptedBundle: input.bundle,
    boundAt: env.now,
    attestation: verified.attestation,
  };
  await env.store.updateIdentity(record.identityId, (current) => {
    if (
      current.credentials.some((c) => c.credentialId === binding.credentialId)
    ) {
      throw new ProblemError('identity_exists', { identity_check: 'bound' });
    }
    return { ...current, credentials: [...current.credentials, binding] };
  });
  return binding;
}

/** Sets how long this identity's access log is kept, inside the configured bounds. */
export async function setRetention(
  env: PrivateEnv,
  input: {
    readonly email: string;
    readonly passkeys: PasskeyRecord | undefined;
    readonly attestation: unknown;
  }
): Promise<number> {
  const record = await currentIdentity(env, input.email);
  if (record === undefined) throw new ProblemError('identity_required');
  const verified = await verifyAttestation(env, {
    bundle: input.attestation,
    purpose: 'identity_settings',
    email: record.email,
    passkeys: input.passkeys,
    signerKey: identitySigner(record),
  });
  const statement = verified.statements[0]?.statement;
  const days = statement?.['access_log_retention_days'];
  if (
    statement === undefined ||
    statement['identity_id'] !== record.identityId ||
    typeof days !== 'number' ||
    days < env.config.accessLogRetentionMinDays ||
    days > env.config.accessLogRetentionMaxDays
  ) {
    throw new ProblemError('invalid_statement', {
      statement_check: 'retention',
    });
  }
  await env.store.updateIdentity(record.identityId, (current) => ({
    ...current,
    accessLogRetentionDays: days,
  }));
  return days;
}

/**
 * The party a lookup can reveal: an address and its key, never a fingerprint.
 * Only a signed-in identity may look. A bare session could otherwise probe
 * which addresses hold a private-share key.
 */
export async function lookupRecovery(
  env: PrivateEnv,
  email: string,
  viewer: string,
  ip: string
): Promise<PartyJSON | null> {
  if ((await currentIdentity(env, viewer)) === undefined) {
    throw new ProblemError('identity_required');
  }
  env.limitAll([
    {
      scope: 'identity-lookup',
      key: viewer,
      budget: env.config.identityLookupRateLimit,
      units: 1,
    },
    {
      scope: 'identity-lookup-ip',
      key: ip,
      budget: env.config.identityLookupIpRateLimit,
      units: 1,
    },
  ]);
  const record = await currentIdentity(env, normalizeEmail(email));
  return record === undefined ? null : partyJson(record);
}

/**
 * Designates, replaces or removes the recovery identity (plan 4.12). The
 * designation is typed-checked: the owner must type the recovery identity's
 * fingerprint before the statement is signed, and the server re-computes it.
 */
export async function designateRecovery(
  env: PrivateEnv,
  input: {
    readonly email: string;
    readonly passkeys: PasskeyRecord | undefined;
    readonly attestation: unknown;
  }
): Promise<RecoveryJSON | null> {
  const owner = await currentIdentity(env, input.email);
  if (owner === undefined) throw new ProblemError('identity_required');
  const verified = await verifyAttestation(env, {
    bundle: input.attestation,
    purpose: 'recovery_designate',
    email: owner.email,
    passkeys: input.passkeys,
    signerKey: identitySigner(owner),
  });
  const statement = verified.statements[0]?.statement;
  if (
    statement === undefined ||
    statement['owner_identity_id'] !== owner.identityId
  ) {
    throw new ProblemError('invalid_statement', {
      statement_check: 'owner_identity_id',
    });
  }
  const typed = statement['fingerprint_typed'];
  const recoveryId = statement['recovery_identity_id'];
  const recoveryEmail = statement['recovery_email'];
  const removing =
    typed === null && recoveryId === null && recoveryEmail === null;
  const previous = owner.recovery;

  let next: RecoveryDesignation | undefined;
  if (!removing) {
    if (
      typeof typed !== 'string' ||
      typeof recoveryId !== 'string' ||
      typeof recoveryEmail !== 'string'
    ) {
      throw new ProblemError('invalid_statement', {
        statement_check: 'recovery',
      });
    }
    const recovery = await env.store.getIdentity(recoveryId);
    const address = normalizeEmail(recoveryEmail);
    if (
      recovery === undefined ||
      recovery.retiredAt !== undefined ||
      recovery.email !== address ||
      recoveryId === owner.identityId
    ) {
      throw new ProblemError('invalid_statement', {
        statement_check: 'recovery',
      });
    }
    const typedNormal = parseTypedFingerprint(typed);
    const computed = await identityFingerprint(
      recovery.identityId,
      recovery.email
    );
    if (
      typedNormal === undefined ||
      !fingerprintsEqual(typedNormal, computed)
    ) {
      throw new ProblemError('fingerprint_mismatch');
    }
    next = {
      recoveryIdentityId: recovery.identityId,
      recoveryEmail: recovery.email,
      designatedAt: env.now,
      attestation: verified.attestation,
    };
  }

  // The move comes first: the designation and the owner's epoch change in one
  // write, so a seal that re-reads the epoch after it undoes itself. The
  // replaced holder's key is queued before the move, and the sweep clears it.
  // A failed sweep leaves the key queued, and the owner's next designation
  // finishes it.
  const replaced =
    previous !== undefined &&
    previous.recoveryIdentityId !== next?.recoveryIdentityId
      ? await env.store.getIdentity(previous.recoveryIdentityId)
      : undefined;
  await env.store.updateIdentity(owner.identityId, (current) => ({
    ...current,
    recovery: next,
    recoveryStatement: verified.attestation,
    recipientsEpoch: current.recipientsEpoch + 1,
    pendingRecoverySweep:
      replaced === undefined
        ? current.pendingRecoverySweep
        : [
            ...new Set([
              ...(current.pendingRecoverySweep ?? []),
              replaced.kemKeyId,
            ]),
          ],
  }));
  const fresh = (await env.store.getIdentity(owner.identityId)) ?? owner;
  const pending = fresh.pendingRecoverySweep ?? [];
  if (pending.length > 0) {
    await sweepWrapsFor(env, fresh, pending);
    await env.store.updateIdentity(owner.identityId, (current) => ({
      ...current,
      pendingRecoverySweep: (current.pendingRecoverySweep ?? []).filter(
        (keyId) => !pending.includes(keyId)
      ),
    }));
  }
  if (next === undefined) return null;
  return recoveryJson(env, next);
}

/**
 * Stores wraps the owner's browser made for versions already sealed, so a
 * new recipient (a device, a recovery key) can open them. Each wrap must be
 * for a current recipient and a sealed, undeleted version of a relic the
 * caller owns.
 */
export async function backfillWraps(
  env: PrivateEnv,
  input: { readonly email: string; readonly wraps: unknown }
): Promise<{ stored: number; skipped: number }> {
  const owner = await currentIdentity(env, input.email);
  if (owner === undefined) throw new ProblemError('identity_required');
  if (
    !Array.isArray(input.wraps) ||
    input.wraps.length > env.config.privateBackfillMaxWraps
  ) {
    throw new ProblemError('invalid_wrap', {
      detail: 'Too many wraps in one call.',
    });
  }
  const owned = new Set(
    (await env.store.listOwnedRelics(owner.identityId)).map((o) => o.relicId)
  );
  const recipientsByRelic = new Map<
    string,
    ReadonlyMap<string, (version: number) => boolean>
  >();
  let stored = 0;
  let skipped = 0;
  for (const item of input.wraps as unknown[]) {
    const wrap = parseWrapItem(item);
    if (wrap.relicId === undefined || !owned.has(wrap.relicId))
      throw new ProblemError('invalid_wrap');
    const row = await env.store.getRelic(wrap.relicId);
    if (
      row === undefined ||
      row.access !== 'private' ||
      row.ownerIdentityId !== owner.identityId
    ) {
      throw new ProblemError('invalid_wrap');
    }
    if (isDeleted(row, wrap.version)) throw new ProblemError('invalid_wrap');
    if ((await env.store.getSeal(row.id, wrap.version)) === undefined) {
      throw new ProblemError('invalid_wrap');
    }
    let recipients = recipientsByRelic.get(row.id);
    if (recipients === undefined) {
      recipients = await recipientCoverage(env, row, owner);
      recipientsByRelic.set(row.id, recipients);
    }
    if (recipients.get(wrap.recipientKeyId)?.(wrap.version) !== true) {
      throw new ProblemError('invalid_wrap', {
        detail: 'Not a current recipient.',
      });
    }
    const created = await env.store.putWrap({
      relicId: row.id,
      version: wrap.version,
      recipientKeyId: wrap.recipientKeyId,
      enc: wrap.enc,
      ct: wrap.ct,
      createdAt: env.now,
      source: 'backfill',
      epoch: row.accessEpoch ?? 0,
    });
    if (created) stored++;
    else skipped++;
  }
  return { stored, skipped };
}

export interface ParsedWrap {
  readonly relicId?: string | undefined;
  readonly version: number;
  readonly recipientKeyId: string;
  readonly enc: string;
  readonly ct: string;
}

/** A wrap as the wire carries it: the lengths the HPKE layout fixes (plan 4.1). */
export function parseWrapItem(item: unknown): ParsedWrap {
  if (typeof item !== 'object' || item === null) {
    throw new ProblemError('invalid_wrap');
  }
  const w = item as Record<string, unknown>;
  const relicId = w['relic_id'];
  const version = w['version'];
  const keyId = w['recipient_key_id'];
  const enc = w['enc'];
  const ct = w['ct'];
  if (
    (relicId !== undefined && typeof relicId !== 'string') ||
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    typeof keyId !== 'string' ||
    !/^[0-9a-f]{64}$/.test(keyId) ||
    typeof enc !== 'string' ||
    typeof ct !== 'string' ||
    !wrapLengthsOk(enc, ct)
  ) {
    throw new ProblemError('invalid_wrap');
  }
  return { relicId, version, recipientKeyId: keyId, enc, ct };
}

/** `enc` is 65 bytes (SEC1 uncompressed) and `ct` is 16 bytes plus a 16-byte tag. */
export function wrapLengthsOk(enc: string, ct: string): boolean {
  try {
    return (
      decodeBase64url(enc).byteLength === 65 &&
      decodeBase64url(ct).byteLength === 32
    );
  } catch {
    return false;
  }
}

async function kemKeyIdHex(kemPublic: Uint8Array): Promise<string> {
  return hexOf(await kemKeyIdOf(kemPublic));
}

/** A KEM public key already held by another identity or device (plan 4.2). */
function kemKeyTaken(): never {
  throw new ProblemError('invalid_statement', { statement_check: 'kem_key' });
}

/** Relics the identity owns, with what the dashboard needs to show. */
export async function ownedAndShared(
  env: PrivateEnv,
  record: IdentityRecord,
  withCoverage: boolean
): Promise<{ owned: unknown[]; shared_with_me: unknown[] }> {
  const entries = await env.store.listOwnedRelics(record.identityId);
  const sharing = sharingAllowed(env.config, record.email);
  const owned = await mapInBatches(entries, async (entry) => {
    const row = await env.store.getRelic(entry.relicId);
    if (row === undefined) return undefined;
    if (row.publicCopy !== undefined) {
      const copy = await servedCopy(env, row);
      if (copy === undefined) return undefined;
      return {
        relic_id: row.id,
        access: 'public_copy',
        current_version: row.version,
        sealed_version: null,
        expires_at: copy.expiresAt === undefined ? null : iso(copy.expiresAt),
        pending_requests: 0,
        // Owner-only listing, so the original's id stays with its owner.
        origin_relic_id: row.publicCopy.originId,
        origin_version: row.publicCopy.originVersion,
        title: row.title ?? null,
      };
    }
    const pending = (await env.store.listAccessRequests(row.id)).filter(
      (r) => r.status === 'pending'
    ).length;
    const item: Record<string, unknown> = {
      relic_id: row.id,
      access: row.access === 'private' ? 'private' : 'public',
      current_version: row.version,
      sealed_version: row.sealedVersion ?? null,
      expires_at: row.expiresAt === undefined ? null : iso(row.expiresAt),
      pending_requests: pending,
    };
    if (row.access === 'private') {
      item['owner_title'] = row.ownerTitle ?? null;
      // Who else holds it, for the dashboard's badge and the revoke-machine
      // dialog. Read only for an owner with sharing on: it is two more lists.
      if (sharing) {
        const [grants, links] = await Promise.all([
          env.store.listGrants(row.id),
          committedLinks(env, row),
        ]);
        const live = links.filter((link) => linkLive(link, env.now));
        item['people'] = grants.filter(
          (grant) => grant.revokedAt === undefined
        ).length;
        item['links'] = live.length;
        item['link_devices'] = [
          ...new Set(
            live
              .filter((link) => link.signerKind === 'device')
              .map((link) => link.signerId)
          ),
        ];
      }
    }
    if (withCoverage) {
      item['coverage_gaps'] = await coverageGaps(env, row, record);
    }
    return item;
  });

  const grants = (
    await env.store.listGrantsForGrantee(record.identityId)
  ).filter((grant) => grant.revokedAt === undefined);
  const shared = await mapInBatches(grants, async (grant) => {
    const row = await env.store.getRelic(grant.relicId);
    const owner = await env.store.getIdentity(grant.ownerIdentityId);
    if (row === undefined || owner === undefined) return undefined;
    return {
      relic_id: row.id,
      readable_versions: await readableVersions(
        env,
        row,
        record.kemKeyId,
        record,
        owner
      ),
      expires_at: row.expiresAt === undefined ? null : iso(row.expiresAt),
      owner: partyJson(owner),
    };
  });
  return { owned, shared_with_me: shared };
}

/** How many store reads one dashboard request keeps in flight. */
const DASHBOARD_READ_BATCH = 8;

/** Run `read` over `items` a batch at a time, in order, dropping `undefined` results. */
async function mapInBatches<T, R>(
  items: readonly T[],
  read: (item: T) => Promise<R | undefined>
): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += DASHBOARD_READ_BATCH) {
    const batch = await Promise.all(
      items.slice(start, start + DASHBOARD_READ_BATCH).map(read)
    );
    for (const result of batch) if (result !== undefined) results.push(result);
  }
  return results;
}

/**
 * Sealed versions missing a wrap for a recipient who is authorized for that
 * version. The dashboard shows the gap so the owner can repair it.
 */
async function coverageGaps(
  env: PrivateEnv,
  row: RelicRow,
  owner: IdentityRecord
): Promise<number[]> {
  const sealed = row.sealedVersion ?? 0;
  const current = await recipientCoverage(env, row, owner, {
    withoutLinks: true,
  });
  const gaps: number[] = [];
  for (let version = 1; version <= sealed; version++) {
    if (row.deletedVersions?.includes(version)) continue;
    if ((await env.store.getSeal(row.id, version)) === undefined) continue;
    const have = new Set(
      (await env.store.listWraps(row.id, version)).map((w) => w.recipientKeyId)
    );
    const missing = [...current].filter(
      ([key, covers]) => covers(version) && !have.has(key)
    );
    if (missing.length > 0) {
      gaps.push(version);
    }
  }
  return gaps;
}

/** The access log for an owner, oldest first, optionally for one relic. */
export async function accessEventsFor(
  env: PrivateEnv,
  record: IdentityRecord,
  relicId: string | undefined
): Promise<unknown[]> {
  const events = await env.store.listAccessEvents(
    record.identityId,
    env.now,
    relicId
  );
  return events.map((e) => ({
    event_id: e.eventId,
    at: iso(e.at),
    kind: e.kind,
    relic_id: e.relicId,
    version: e.version ?? null,
    actor: {
      email: e.actorEmail ?? null,
      identity_id: e.actorIdentityId ?? null,
      device_id: e.actorDeviceId ?? null,
    },
    subject_email: e.subjectEmail ?? null,
    subject_identity_id: e.subjectIdentityId ?? null,
  }));
}
