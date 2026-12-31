/**
 * Authorized browsers (`docs/plans/authorized-browsers` 3.3 to 3.5): enrolling,
 * approving, signing in, removing, and the one verifier of a browser's
 * signature. A browser's signature stands where a passkey assertion would.
 */

import {
  browserFingerprint,
  browserIdOf,
  decodeBase64url,
  encodeBase64url,
  fingerprintsEqual,
  parseStatement,
  parseTypedFingerprint,
  statementBytes,
  verifyStatement,
  InvalidStatementError,
  type BrowserAssertionJSON,
  type BrowserAssertionPurpose,
  type BrowserCertStatement,
  type BrowserEnrollCreatedJSON,
  type BrowserEnrollmentJSON,
  type BrowserJSON,
  type BrowserListJSON,
  type RemovalCascadeJSON,
  type BrowserSignInOptionsJSON,
  type SignedStatementBody,
  type StatementKind,
  type StatementMap,
} from '@relic/format/private';
import { normalizeEmail } from '@relic/format';
import type { RelicConfig } from '../config.ts';
import { browserAuthorizedMail, type OutboundMail } from '../mail.ts';
import { ProblemError } from '../problems.ts';
import type {
  BrowserAuthorizer,
  BrowserEnrollmentRow,
  BrowserRecord,
  IdentityRecord,
  PasskeyRecord,
  StoredAttestation,
  DeviceRecord,
} from '../store.ts';
import { verifyAttestation, type VerifiedStatement } from './attest.ts';
import {
  iso,
  newEnrollmentId,
  originOf,
  randomBytes,
  sha256Hex,
  signedStatementJson,
  type PrivateEnv,
} from './context.ts';
import { clearAuthority, fenceDevice, verifyDeviceRequest } from './devices.ts';
import { currentIdentity, identitySigner, isBundle } from './identity.ts';

/** How many live browsers one owner may hold. */
export const MAX_LIVE_BROWSERS = 50;

export function browsersAllowed(config: RelicConfig, email: string): boolean {
  return (
    config.authorizedBrowsers === 'all' ||
    config.authorizedBrowsers.includes(normalizeEmail(email))
  );
}

/** What made a verified request: one passkey, or one authorized browser. */
export type Evidence =
  | { readonly credentialId: string; readonly browserId?: undefined }
  | { readonly browserId: string; readonly credentialId?: undefined };

export function evidenceOf(proof: StoredAttestation): Evidence {
  return proof.browser === undefined
    ? { credentialId: proof.credentialId }
    : { browserId: proof.browser.assertion.browser_id };
}

/**
 * Whether the evidence is the identity's: a passkey bound to it, or a live
 * browser it authorized.
 */
export async function identityHolds(
  env: PrivateEnv,
  identity: IdentityRecord,
  evidence: Evidence
): Promise<boolean> {
  if (evidence.browserId === undefined) {
    return identity.credentials.some(
      (binding) => binding.credentialId === evidence.credentialId
    );
  }
  const record = await env.store.getBrowser(evidence.browserId);
  return (
    record !== undefined &&
    !(await isRemoved(env, record)) &&
    record.ownerIdentityId === identity.identityId &&
    browsersAllowed(env.config, identity.email)
  );
}

/**
 * The browser and its owner while it may still act: not removed, its owner
 * not replaced, and the gate on for that address.
 */
export async function liveBrowser(
  env: PrivateEnv,
  browserId: string
): Promise<{ record: BrowserRecord; owner: IdentityRecord } | undefined> {
  const record = await env.store.getBrowser(browserId);
  if (record === undefined || (await isRemoved(env, record))) return undefined;
  const owner = await env.store.getIdentity(record.ownerIdentityId);
  if (
    owner === undefined ||
    owner.retiredAt !== undefined ||
    !browsersAllowed(env.config, owner.email)
  ) {
    return undefined;
  }
  return { record, owner };
}

/** What a browser or machine came from: the links `reachOf` follows, upward. */
function cameFrom(
  record: BrowserRecord | DeviceRecord
): { readonly browserId?: string; readonly deviceId?: string }[] {
  if ('browserId' in record) {
    const by = record.authorizedBy;
    return [
      ...(by.kind === 'passkey' ? [] : [by]),
      ...(record.authorityGrantedBy === undefined
        ? []
        : [{ browserId: record.authorityGrantedBy }]),
    ];
  }
  const approver = record.cert.browser?.assertion.browser_id;
  return approver === undefined ? [] : [{ browserId: approver }];
}

/**
 * Whether this browser or machine, or anything it came from, has been removed.
 * A removal marks its root first and the rest after, and may stop partway, so
 * every use walks back up the chain rather than trusting the record's own mark.
 */
export async function isRemoved(
  env: PrivateEnv,
  record: BrowserRecord | DeviceRecord
): Promise<boolean> {
  if (record.revokedAt !== undefined) return true;
  for (const from of cameFrom(record)) {
    const parent =
      from.browserId === undefined
        ? await env.store.getDevice(from.deviceId ?? '')
        : await env.store.getBrowser(from.browserId);
    if (parent === undefined || (await isRemoved(env, parent))) return true;
  }
  return false;
}

/** A machine's browser authority falls with the browser that gave it. */
export async function authorityStands(
  env: PrivateEnv,
  device: DeviceRecord
): Promise<boolean> {
  if (device.browserAuthority === undefined) return false;
  const granter =
    device.browserAuthority.attestation.browser?.assertion.browser_id;
  if (granter === undefined) return true;
  const record = await env.store.getBrowser(granter);
  return record !== undefined && !(await isRemoved(env, record));
}

function invalidBrowser(check: string): never {
  throw new ProblemError('invalid_browser', { browser_check: check });
}

function fresh(env: PrivateEnv, at: number): boolean {
  return Math.abs(env.now - at) <= env.config.passkeyChallengeTtlSeconds * 1000;
}

function parseBrowserStatement<K extends StatementKind>(
  kind: K,
  value: unknown
): StatementMap[K] {
  try {
    return parseStatement(kind, value);
  } catch (error) {
    if (error instanceof InvalidStatementError) invalidBrowser(error.check);
    throw error;
  }
}

/** The wire shape of a browser's signature, its statement parsed. */
export function parseBrowserAssertion(value: unknown): BrowserAssertionJSON {
  if (typeof value !== 'object' || value === null) invalidBrowser('shape');
  const v = value as Record<string, unknown>;
  if (
    typeof v['browser_id'] !== 'string' ||
    typeof v['signature'] !== 'string'
  ) {
    invalidBrowser('shape');
  }
  const statement = parseBrowserStatement('browser_assertion', v['statement']);
  if (statement.browser_id !== v['browser_id']) invalidBrowser('statement');
  return {
    browser_id: v['browser_id'],
    statement,
    signature: v['signature'],
  };
}

/**
 * The one check of a browser's signature (plan 3.5 rule 2). `challenge` is
 * what this request must have signed; `email`, when given, is the address the
 * browser must currently belong to. `browser_revoked` is answered only to a
 * signature that verified.
 */
export async function verifyBrowserAssertion(
  env: PrivateEnv,
  input: {
    readonly evidence: unknown;
    readonly purpose: BrowserAssertionPurpose;
    readonly challenge: string;
    readonly email?: string | undefined;
  }
): Promise<{
  assertion: BrowserAssertionJSON;
  record: BrowserRecord;
  owner: IdentityRecord;
}> {
  const assertion = parseBrowserAssertion(input.evidence);
  const { statement } = assertion;
  if (!fresh(env, statement.at)) invalidBrowser('stale');
  if (statement.challenge !== input.challenge) invalidBrowser('challenge');
  if (statement.purpose !== input.purpose) invalidBrowser('purpose');
  if (statement.origin !== originOf(env.config)) invalidBrowser('origin');

  const record = await env.store.getBrowser(assertion.browser_id);
  if (record === undefined) throw new ProblemError('browser_not_found');
  const signed = await verifyStatement(
    decodeBase64url(record.sigPublicKey),
    statementBytes('browser_assertion', statement),
    assertion.signature
  );
  if (!signed) invalidBrowser('signature');
  if (await isRemoved(env, record)) {
    throw new ProblemError('browser_revoked');
  }

  const owner = await env.store.getIdentity(record.ownerIdentityId);
  if (
    owner === undefined ||
    owner.retiredAt !== undefined ||
    statement.identity_id !== owner.identityId ||
    (input.email !== undefined &&
      (await currentIdentity(env, input.email))?.identityId !==
        owner.identityId)
  ) {
    invalidBrowser('identity');
  }
  if (!browsersAllowed(env.config, owner.email)) {
    throw new ProblemError('browser_auth_unavailable');
  }
  return { assertion, record, owner };
}

function keyBytes(text: unknown): Uint8Array {
  if (typeof text !== 'string') invalidBrowser('key');
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64url(text);
  } catch {
    invalidBrowser('key');
  }
  if (bytes.byteLength !== 65 || bytes[0] !== 0x04) invalidBrowser('key');
  return bytes;
}

/** A new browser proves its keys; its owner approves it later. */
export async function enrollBrowser(
  env: PrivateEnv,
  body: Record<string, unknown>
): Promise<BrowserEnrollCreatedJSON> {
  const kem = keyBytes(body['kem_public_key']);
  const sig = keyBytes(body['sig_public_key']);
  const label = body['label'];
  if (
    typeof label !== 'string' ||
    label.length === 0 ||
    new TextEncoder().encode(label).byteLength > 64
  ) {
    invalidBrowser('label');
  }
  const proof = body['proof'] as Record<string, unknown> | undefined;
  if (
    typeof proof !== 'object' ||
    proof === null ||
    typeof proof['signature'] !== 'string'
  ) {
    invalidBrowser('proof');
  }
  const statement = parseBrowserStatement('browser_enroll', proof['statement']);
  const browserId = await browserIdOf(kem, sig);
  if (
    statement.browser_id !== browserId ||
    statement.label !== label ||
    !fresh(env, statement.at)
  ) {
    invalidBrowser('statement');
  }
  const signed = await verifyStatement(
    sig,
    statementBytes('browser_enroll', statement),
    proof['signature']
  );
  if (!signed) invalidBrowser('signature');

  const enrollmentId = newEnrollmentId();
  const expiresAt = env.now + env.config.deviceEnrollmentTtlSeconds * 1000;
  const stored = await env.store.putBrowserEnrollment({
    enrollmentId,
    browserId,
    kemPublicKey: String(body['kem_public_key']),
    sigPublicKey: String(body['sig_public_key']),
    label,
    createdAt: env.now,
    expiresAt,
    status: 'pending',
  });
  if (!stored) invalidBrowser('enrollment');
  return {
    enrollment_id: enrollmentId,
    browser_id: browserId,
    expires_at: iso(expiresAt),
  };
}

/** The enrollment by its id, which is the capability. An approved one names no owner. */
export async function browserEnrollmentStatus(
  env: PrivateEnv,
  enrollmentId: string
): Promise<BrowserEnrollmentJSON> {
  const row = await env.store.getBrowserEnrollment(enrollmentId);
  if (row === undefined) throw new ProblemError('browser_not_found');
  if (row.status === 'approved') {
    return { status: 'approved', browser_id: row.browserId };
  }
  if (env.now >= row.expiresAt) {
    throw new ProblemError('browser_not_found', { browser_check: 'expired' });
  }
  return {
    status: 'pending',
    kem_public_key: row.kemPublicKey,
    sig_public_key: row.sigPublicKey,
    label: row.label,
    created_at: iso(row.createdAt),
    expires_at: iso(row.expiresAt),
  };
}

async function pendingEnrollment(
  env: PrivateEnv,
  enrollmentId: string
): Promise<BrowserEnrollmentRow> {
  const row = await env.store.getBrowserEnrollment(enrollmentId);
  if (row === undefined) throw new ProblemError('browser_not_found');
  if (row.status !== 'pending' || env.now >= row.expiresAt) {
    throw new ProblemError('browser_not_found', { browser_check: 'expired' });
  }
  return row;
}

/** The certificate must name exactly the enrolled keys, label and fingerprint, for this owner. */
async function checkCert(
  cert: BrowserCertStatement,
  enrollment: BrowserEnrollmentRow,
  owner: IdentityRecord
): Promise<void> {
  if (
    cert.browser_id !== enrollment.browserId ||
    cert.kem_public_key !== enrollment.kemPublicKey ||
    cert.sig_public_key !== enrollment.sigPublicKey ||
    cert.label !== enrollment.label ||
    cert.owner_identity_id !== owner.identityId
  ) {
    invalidBrowser('statement');
  }
  const typed = parseTypedFingerprint(cert.browser_fingerprint);
  if (
    typed === undefined ||
    !fingerprintsEqual(typed, await browserFingerprint(enrollment.browserId))
  ) {
    throw new ProblemError('fingerprint_mismatch');
  }
}

/** Sends a new-access notice. A failure is logged and never blocks what it reports. */
export async function sendAccessNotice(
  env: PrivateEnv,
  to: string,
  mail: OutboundMail
): Promise<void> {
  const { promise: timedOut, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => reject(new Error('timed out')),
    env.config.passkeyNoticeTimeoutMs
  );
  try {
    await Promise.race([env.sendMail(to, mail), timedOut]);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      `relic: access notice failed for recipient ${await sha256Hex(normalizeEmail(to))}: ${reason.replaceAll(to, '[address]')}`
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Who allowed it, in the words the notice uses. */
export async function authorizerWords(
  env: PrivateEnv,
  by: BrowserAuthorizer
): Promise<string> {
  if (by.kind === 'passkey') return 'a passkey';
  if (by.kind === 'browser') {
    const record = await env.store.getBrowser(by.browserId);
    return `the authorized browser "${record?.label ?? by.browserId}"`;
  }
  const device = await env.store.getDevice(by.deviceId);
  return `the machine "${device?.label ?? by.deviceId}"`;
}

/**
 * Writes the record, then re-reads what allowed it: a removal that listed
 * before this write has marked the approver by now, and the new browser is
 * removed with it (plan 3.5 rule 7).
 */
async function authorize(
  env: PrivateEnv,
  input: {
    readonly owner: IdentityRecord;
    readonly enrollmentId: string;
    readonly record: BrowserRecord;
    /** Re-reads the approver: false once it may no longer approve. */
    readonly approverLive: () => Promise<boolean>;
  }
): Promise<BrowserJSON> {
  const { owner, record } = input;
  const live = (await env.store.listBrowsersForOwner(owner.identityId)).filter(
    (existing) => existing.revokedAt === undefined
  );
  if (live.length >= MAX_LIVE_BROWSERS) {
    throw new ProblemError('browser_limit_reached');
  }
  if (!(await env.store.putBrowser(record))) invalidBrowser('exists');

  const current = await currentIdentity(env, owner.email);
  if (
    current?.identityId !== owner.identityId ||
    !(await input.approverLive())
  ) {
    await removeBrowser(env, record.browserId, {});
    invalidBrowser('approver');
  }
  await env.store.updateBrowserEnrollment(input.enrollmentId, (row) => ({
    ...row,
    status: 'approved',
  }));
  await sendAccessNotice(
    env,
    owner.email,
    browserAuthorizedMail({
      address: owner.email,
      label: record.label,
      at: env.now,
      allowedBy: await authorizerWords(env, record.authorizedBy),
      dashboardUrl: `${originOf(env.config)}/dashboard#browsers`,
    })
  );
  return browserJson(record);
}

function newRecord(
  env: PrivateEnv,
  enrollment: BrowserEnrollmentRow,
  owner: IdentityRecord,
  sealedBundle: string,
  cert: SignedStatementBody,
  authorizedBy: BrowserAuthorizer
): BrowserRecord {
  return {
    browserId: enrollment.browserId,
    ownerIdentityId: owner.identityId,
    kemPublicKey: enrollment.kemPublicKey,
    sigPublicKey: enrollment.sigPublicKey,
    label: enrollment.label,
    authorizedAt: env.now,
    authorizedBy,
    cert,
    sealedBundle,
  };
}

/** The signed-in owner approves a pending browser with a passkey or another browser. */
export async function approveBrowser(
  env: PrivateEnv,
  input: {
    readonly email: string;
    readonly enrollmentId: string;
    readonly passkeys: PasskeyRecord | undefined;
    readonly body: Record<string, unknown>;
  }
): Promise<BrowserJSON> {
  const owner = await currentIdentity(env, input.email);
  if (owner === undefined) throw new ProblemError('identity_required');
  if (!browsersAllowed(env.config, owner.email)) {
    throw new ProblemError('browser_auth_unavailable');
  }
  const enrollment = await pendingEnrollment(env, input.enrollmentId);
  const sealed = input.body['sealed_bundle'];
  if (!isBundle(sealed)) invalidBrowser('sealed_bundle');

  const verified = await verifyAttestation(env, {
    bundle: input.body['attestation'],
    purpose: 'browser_approve',
    email: owner.email,
    passkeys: input.passkeys,
    signerKey: identitySigner(owner),
  });
  const signed = verified.statements[0];
  if (signed === undefined) invalidBrowser('statement');
  await checkCert(
    parseBrowserStatement('browser_cert', signed.statement),
    enrollment,
    owner
  );

  const authorizedBy: BrowserAuthorizer =
    verified.browserId === undefined
      ? { kind: 'passkey', credentialId: verified.credentialId }
      : { kind: 'browser', browserId: verified.browserId };
  const approver = verified.browserId;
  return authorize(env, {
    owner,
    enrollmentId: enrollment.enrollmentId,
    record: {
      ...newRecord(
        env,
        enrollment,
        owner,
        sealed,
        {
          statement: signed.statement,
          identity_signature: signed.identitySignature,
        },
        authorizedBy
      ),
      attestation: verified.attestation,
    },
    approverLive: async () =>
      approver === undefined ||
      (await liveBrowser(env, approver)) !== undefined,
  });
}

/** A machine with browser authority approves a pending browser, device-signed. */
export async function approveBrowserByDevice(
  env: PrivateEnv,
  input: {
    readonly enrollmentId: string;
    readonly path: string;
    readonly body: Record<string, unknown>;
  }
): Promise<BrowserJSON> {
  const device = await verifyDeviceRequest(env, {
    deviceId: String(input.body['device_id']),
    method: 'POST',
    path: input.path,
    body: input.body,
    auth: input.body['device_auth'],
  });
  if (!(await authorityStands(env, device))) {
    throw new ProblemError('browser_authority_required');
  }
  const owner = await env.store.getIdentity(device.ownerIdentityId);
  if (owner === undefined || owner.retiredAt !== undefined) {
    throw new ProblemError('browser_authority_required');
  }
  if (!browsersAllowed(env.config, owner.email)) {
    throw new ProblemError('browser_auth_unavailable');
  }
  const enrollment = await pendingEnrollment(env, input.enrollmentId);
  const sealed = input.body['sealed_bundle'];
  if (!isBundle(sealed)) invalidBrowser('sealed_bundle');
  const grantedBy =
    device.browserAuthority?.attestation.browser?.assertion.browser_id;

  const cert = input.body['cert'] as Record<string, unknown> | undefined;
  if (
    typeof cert !== 'object' ||
    cert === null ||
    typeof cert['identity_signature'] !== 'string'
  ) {
    invalidBrowser('shape');
  }
  const statement = parseBrowserStatement('browser_cert', cert['statement']);
  if (!fresh(env, statement.at)) invalidBrowser('stale');
  const signed = await verifyStatement(
    decodeBase64url(owner.sigPublicKey),
    statementBytes('browser_cert', statement),
    cert['identity_signature']
  );
  if (!signed) invalidBrowser('signature');
  await checkCert(statement, enrollment, owner);

  return authorize(env, {
    owner,
    enrollmentId: enrollment.enrollmentId,
    record: {
      ...newRecord(
        env,
        enrollment,
        owner,
        sealed,
        {
          statement: statement as unknown as Record<string, unknown>,
          identity_signature: cert['identity_signature'],
        },
        { kind: 'device', deviceId: device.deviceId }
      ),
      ...(grantedBy === undefined ? {} : { authorityGrantedBy: grantedBy }),
    },
    // The browser behind the machine's authority is checked too: its removal
    // marks it before it clears the authority.
    approverLive: async () => {
      const now = await env.store.getDevice(device.deviceId);
      return (
        now !== undefined &&
        !(await isRemoved(env, now)) &&
        now.browserAuthority !== undefined &&
        (grantedBy === undefined ||
          (await liveBrowser(env, grantedBy)) !== undefined)
      );
    },
  });
}

function authorizedByJson(by: BrowserAuthorizer): BrowserJSON['authorized_by'] {
  switch (by.kind) {
    case 'passkey':
      return { kind: 'passkey', credential_id: by.credentialId };
    case 'browser':
      return { kind: 'browser', browser_id: by.browserId };
    case 'device':
      return { kind: 'device', device_id: by.deviceId };
  }
}

export function browserJson(record: BrowserRecord): BrowserJSON {
  return {
    browser_id: record.browserId,
    owner_identity_id: record.ownerIdentityId,
    kem_public_key: record.kemPublicKey,
    sig_public_key: record.sigPublicKey,
    label: record.label,
    authorized_at: iso(record.authorizedAt),
    authorized_by: authorizedByJson(record.authorizedBy),
    last_sign_in_at:
      record.lastSignInAt === undefined ? null : iso(record.lastSignInAt),
    revoked_at: record.revokedAt === undefined ? null : iso(record.revokedAt),
    revoked_with: record.revokedWith ?? null,
    authority_granted_by: record.authorityGrantedBy ?? null,
    cert: record.cert,
    revocation: signedStatementJson(record.revocation),
  };
}

export async function listBrowsers(
  env: PrivateEnv,
  email: string
): Promise<BrowserListJSON> {
  const owner = await currentIdentity(env, email);
  if (owner === undefined) return { browsers: [] };
  const { browsers, devices } = await ownerRecords(env, owner.identityId);
  return {
    browsers: browsers.map((record) => ({
      ...browserJson(record),
      removal_cascade: removalCascade(browsers, devices, {
        browserId: record.browserId,
      }),
    })),
  };
}

/** Marks one browser removed and deletes its sealed identity. Safe to repeat. */
async function removeBrowser(
  env: PrivateEnv,
  browserId: string,
  change: Pick<BrowserRecord, 'revocation' | 'revokedWith'>
): Promise<BrowserRecord | undefined> {
  return env.store.updateBrowser(browserId, (current) => {
    const { sealedBundle: _deleted, ...rest } = current;
    return current.revokedAt === undefined
      ? { ...rest, ...change, revokedAt: env.now }
      : rest;
  });
}

/** A replaced identity takes all its browsers with it. */
export async function removeAllBrowsers(
  env: PrivateEnv,
  ownerIdentityId: string
): Promise<void> {
  for (const record of await env.store.listBrowsersForOwner(ownerIdentityId)) {
    await removeBrowser(env, record.browserId, {});
  }
}

/** What was just removed, or is about to be. */
interface Removed {
  readonly browserId?: string | undefined;
  readonly deviceId?: string | undefined;
}

async function ownerRecords(
  env: PrivateEnv,
  ownerIdentityId: string
): Promise<{
  browsers: readonly BrowserRecord[];
  devices: readonly DeviceRecord[];
}> {
  const [browsers, devices] = await Promise.all([
    env.store.listBrowsersForOwner(ownerIdentityId),
    env.store.listDevicesForOwner(ownerIdentityId),
  ]);
  return { browsers, devices };
}

/**
 * Everything that came from `from`, to the end of the chain, itself included:
 * browsers a reached browser or machine authorized, or that were authorized
 * under authority a reached browser granted, and machines a reached browser
 * approved. Each browser maps to the reached browser that authorized it.
 */
function reachOf(
  browsers: readonly BrowserRecord[],
  devices: readonly DeviceRecord[],
  from: Removed
): {
  browsers: ReadonlyMap<string, string | undefined>;
  devices: ReadonlySet<string>;
} {
  const reached = new Map<string, string | undefined>();
  if (from.browserId !== undefined) reached.set(from.browserId, undefined);
  const machines = new Set<string>();
  if (from.deviceId !== undefined) machines.add(from.deviceId);
  for (let size = -1; size !== reached.size + machines.size; ) {
    size = reached.size + machines.size;
    for (const record of browsers) {
      if (reached.has(record.browserId)) continue;
      const by = record.authorizedBy;
      const parent =
        by.kind === 'browser' && reached.has(by.browserId)
          ? by.browserId
          : undefined;
      if (
        parent !== undefined ||
        (by.kind === 'device' && machines.has(by.deviceId)) ||
        (record.authorityGrantedBy !== undefined &&
          reached.has(record.authorityGrantedBy))
      ) {
        reached.set(record.browserId, parent);
      }
    }
    for (const device of devices) {
      const approver = device.cert.browser?.assertion.browser_id;
      if (approver !== undefined && reached.has(approver)) {
        machines.add(device.deviceId);
      }
    }
  }
  return { browsers: reached, devices: machines };
}

/** What removing `from` would also remove, as the dashboard names it. */
export function removalCascade(
  browsers: readonly BrowserRecord[],
  devices: readonly DeviceRecord[],
  from: Removed
): RemovalCascadeJSON {
  const reach = reachOf(browsers, devices, from);
  return {
    browser_ids: browsers
      .filter(
        (record) =>
          record.browserId !== from.browserId &&
          record.revokedAt === undefined &&
          reach.browsers.has(record.browserId)
      )
      .map((record) => record.browserId),
    device_ids: devices
      .filter(
        (device) =>
          device.deviceId !== from.deviceId &&
          device.revocation === undefined &&
          reach.devices.has(device.deviceId)
      )
      .map((device) => device.deviceId),
  };
}

/**
 * A removal carries the owner's `device_revocation` for every other machine
 * it revokes: a revocation nobody can date voids everything the machine ever
 * signed. Refuses before anything is marked.
 */
export async function requireDeviceRevocations(
  env: PrivateEnv,
  owner: IdentityRecord,
  from: Removed,
  signed: readonly VerifiedStatement[],
  invalid: () => never
): Promise<void> {
  const { browsers, devices } = await ownerRecords(env, owner.identityId);
  const reached = reachOf(browsers, devices, from).devices;
  const covered = new Set<string>();
  for (const { statement } of signed) {
    const deviceId = String(statement['device_id']);
    if (
      statement['owner_identity_id'] !== owner.identityId ||
      deviceId === from.deviceId ||
      !reached.has(deviceId) ||
      covered.has(deviceId)
    ) {
      invalid();
    }
    covered.add(deviceId);
  }
  const missing = removalCascade(browsers, devices, from).device_ids.filter(
    (deviceId) => !covered.has(deviceId)
  );
  if (missing.length > 0) {
    throw new ProblemError('device_revocations_required', {
      device_ids: missing,
    });
  }
}

/**
 * Removes everything that came from what was just removed, and clears the
 * browser authority a removed browser granted. The caller has already marked
 * `from`, and passes the attestation that signed the machines' revocations.
 * Every round lists after the round before has marked, so an approval that
 * read its approver alive is already listed. Safe to repeat.
 *
 * A machine that attestation does not name, approved while this removal ran,
 * is never marked revoked: `isRemoved` already refuses it, and the removal
 * answers `device_revocations_required` so the owner can sign for it.
 */
export async function removeCascade(
  env: PrivateEnv,
  owner: IdentityRecord,
  from: Removed,
  revocation: StoredAttestation
): Promise<void> {
  const signed = new Set(
    revocation.statements
      .filter((s) => s.kind === 'device_revocation')
      .map((s) => s.statement['device_id'])
  );
  const removed = new Set<string>();
  const fenced = new Set<string>();
  const unsigned = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    const { browsers, devices } = await ownerRecords(env, owner.identityId);
    const reach = reachOf(browsers, devices, from);
    for (const [browserId, parent] of reach.browsers) {
      if (browserId === from.browserId || removed.has(browserId)) continue;
      await removeBrowser(
        env,
        browserId,
        parent === undefined ? {} : { revokedWith: parent }
      );
      removed.add(browserId);
      grew = true;
    }
    for (const device of devices) {
      const { deviceId, browserAuthority } = device;
      if (deviceId === from.deviceId || fenced.has(deviceId)) continue;
      const granter =
        browserAuthority?.attestation.browser?.assertion.browser_id;
      if (reach.devices.has(deviceId)) {
        const dated = signed.has(deviceId) ? revocation : device.revocation;
        if (dated === undefined) {
          unsigned.add(deviceId);
          continue;
        }
        await fenceDevice(env, owner, deviceId, dated);
        fenced.add(deviceId);
        grew = true;
      } else if (
        browserAuthority !== undefined &&
        granter !== undefined &&
        reach.browsers.has(granter)
      ) {
        await clearAuthority(env, deviceId, browserAuthority.attestation.nonce);
      }
    }
  }
  if (unsigned.size > 0) {
    throw new ProblemError('device_revocations_required', {
      device_ids: [...unsigned],
    });
  }
}

/** The owner removes one browser, and with it everything that came from it. */
export async function revokeBrowser(
  env: PrivateEnv,
  input: {
    readonly email: string;
    readonly browserId: string;
    readonly passkeys: PasskeyRecord | undefined;
    readonly attestation: unknown;
  }
): Promise<BrowserJSON> {
  const owner = await currentIdentity(env, input.email);
  if (owner === undefined) throw new ProblemError('identity_required');
  const record = await env.store.getBrowser(input.browserId);
  if (record === undefined || record.ownerIdentityId !== owner.identityId) {
    throw new ProblemError('browser_not_found');
  }
  const verified = await verifyAttestation(env, {
    bundle: input.attestation,
    purpose: 'browser_revoke',
    email: owner.email,
    passkeys: input.passkeys,
    signerKey: identitySigner(owner),
  });
  const statement = verified.statements[0]?.statement;
  if (
    statement === undefined ||
    statement['browser_id'] !== record.browserId ||
    statement['owner_identity_id'] !== owner.identityId
  ) {
    invalidBrowser('statement');
  }
  const from = { browserId: record.browserId };
  await requireDeviceRevocations(
    env,
    owner,
    from,
    verified.statements.slice(1),
    () => invalidBrowser('statement')
  );
  const removed = await removeBrowser(env, record.browserId, {
    revocation: verified.attestation,
  });
  if (removed === undefined) throw new ProblemError('browser_not_found');
  await removeCascade(env, owner, from, verified.attestation);
  return browserJson(removed);
}

/**
 * A random challenge for one browser to sign in with. The owner identity, which
 * the signature must name, is told only for a browser that can sign in.
 */
export async function browserSignInOptions(
  env: PrivateEnv,
  body: Record<string, unknown>
): Promise<BrowserSignInOptionsJSON> {
  const browserId = body['browser_id'];
  if (typeof browserId !== 'string' || !/^[0-9a-f]{64}$/.test(browserId)) {
    invalidBrowser('shape');
  }
  const challenge = encodeBase64url(randomBytes(32));
  const expiresAt = env.now + env.config.passkeyChallengeTtlSeconds * 1000;
  await env.store.putWebauthnChallenge({
    challengeHash: await sha256Hex(challenge),
    purpose: 'browser_sign_in',
    browserId,
    expiresAt,
  });
  const live = await liveBrowser(env, browserId);
  return {
    challenge,
    expires_at: iso(expiresAt),
    ...(live === undefined ? {} : { identity_id: live.owner.identityId }),
  };
}

/** The browser that signed its sign-in challenge, and the address it signs in as. */
export async function browserSignIn(
  env: PrivateEnv,
  body: Record<string, unknown>
): Promise<{ email: string; browserId: string }> {
  const assertion = parseBrowserAssertion(body['assertion']);
  const { challenge } = assertion.statement;
  const row = await env.store.consumeWebauthnChallenge(
    await sha256Hex(challenge)
  );
  if (
    row === undefined ||
    row.purpose !== 'browser_sign_in' ||
    row.browserId !== assertion.browser_id ||
    row.expiresAt < env.now
  ) {
    throw new ProblemError('browser_sign_in_failed');
  }
  let owner: IdentityRecord;
  try {
    ({ owner } = await verifyBrowserAssertion(env, {
      evidence: assertion,
      purpose: 'sign_in',
      challenge,
    }));
  } catch (error) {
    if (
      error instanceof ProblemError &&
      error.code !== 'browser_revoked' &&
      error.code !== 'browser_auth_unavailable'
    ) {
      throw new ProblemError('browser_sign_in_failed');
    }
    throw error;
  }
  await env.store.updateBrowser(assertion.browser_id, (record) => ({
    ...record,
    lastSignInAt: env.now,
  }));
  return { email: owner.email, browserId: assertion.browser_id };
}
