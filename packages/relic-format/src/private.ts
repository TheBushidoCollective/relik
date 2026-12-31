/**
 * Private shares: the definitions both sides of a private relic agree on
 * (`docs/plans/private-shares/README.md` section 4). The publisher, the
 * service, the viewer and relic-mcp import this module, so each label, each
 * statement field and each byte layout is defined here once.
 *
 * Reached as `@relic/format/private`, never through the package index, so the
 * viewer's eager shell does not carry it.
 *
 * WebCrypto only. No key, PRF output or key phrase ever reaches an error
 * message, a log line, or a string this module builds for a caller.
 */

import { normalizeEmail } from './email.ts';
import { RelicFormatError } from './errors.ts';
import { encodeCrockford } from './id.ts';
import { hpkeOpen, hpkeSeal, type HpkeRecipient } from './hpke.ts';
import type {
  AccessLevel,
  AccessSubjectKind,
  BrowserAssertionPurpose,
} from './private-wire.ts';

export type { HpkeRecipient } from './hpke.ts';
export * from './private-wire.ts';
export * from './link.ts';

/** The Crockford alphabet of relic IDs and fingerprints: lowercase, no i, l, o or u. */
const B32 = '0123456789abcdefghjkmnpqrstvwxyz';
const RELIC_ID_RE = new RegExp(`^[${B32}]{26}$`);
const FINGERPRINT_RE = new RegExp(`^[${B32}]{32}$`);
const HEX64_RE = /^[0-9a-f]{64}$/;
const CONTROL_RE = /\p{Cc}/u;
const EMAIL_SHAPE_RE = /^[^\s@]+@[^\s@.]+\.[^\s@]+$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;

/** WebAuthn PRF `eval.first` for the identity ceremony: UTF8('relic/identity-prf/v1'). */
export const PRF_SALT: Uint8Array = utf8('relic/identity-prf/v1');

export const PRIVATE_SHARE_MAX_GRANTS = 20;

const NUL = Uint8Array.of(0x00);
const WRAP_LABEL = utf8('relic/wrap/v1');
const KEY_COMMIT_LABEL = utf8('relic/key-commit/v1');
const KEK_LABEL = utf8('relic/identity-kek/v1');
const BUNDLE_LABEL = utf8('relic/identity-bundle/v1');
const HANDOFF_LABEL = utf8('relic/identity-handoff/v1');
const ATTEST_LABEL = utf8('relic-attest/v1');
const STATEMENT_PREFIX = 'relic-statement/v1';
/** The consent a signer agrees to, bound into every signature statement. */
export const SIGN_CONSENT_ID = 'relic/sign-consent/v1';
/** The consent of a signer whose approval is an authorized browser's, not a passkey's. */
export const SIGN_CONSENT_BROWSER_ID = 'relic/sign-consent/v2';

/** The statement kinds, one per signed or device-signed message (section 4.3). */
export type StatementKind =
  | 'identity_register'
  | 'identity_bind'
  | 'identity_settings'
  | 'access_request'
  | 'grant'
  | 'invite'
  | 'invite_claim'
  | 'revocation'
  | 'republish'
  | 'delete'
  | 'device_cert'
  | 'device_revocation'
  | 'recovery_designation'
  | 'seal'
  | 'device_enroll'
  | 'device_request'
  | 'owner_bind'
  | 'private_publish'
  | 'owner_publish'
  | 'relic_settings'
  | 'public_copy'
  | 'public_copy_settings'
  | 'signing_request'
  | 'signing_cancel'
  | 'signature'
  | 'open_receipt'
  | 'link_grant'
  | 'link_revocation'
  | 'access_level'
  | 'link_join'
  | 'edit_publish'
  | 'editor_block'
  | 'browser_enroll'
  | 'browser_cert'
  | 'browser_revocation'
  | 'browser_assertion'
  | 'device_authority';

export interface IdentityRegisterStatement {
  readonly at: number;
  readonly email: string;
  readonly identity_id: string;
  readonly kem_public_key: string;
  readonly replaces: string | null;
  readonly sig_public_key: string;
}

export interface IdentityBindStatement {
  readonly at: number;
  readonly credential_id: string;
  readonly identity_id: string;
}

export interface IdentitySettingsStatement {
  readonly access_log_retention_days: number;
  readonly at: number;
  readonly identity_id: string;
}

export interface AccessRequestStatement {
  readonly at: number;
  readonly relic_id: string;
  readonly requester_identity_id: string;
}

export interface GrantStatement {
  readonly at: number;
  readonly fingerprint_typed: string;
  readonly grantee_email: string;
  readonly grantee_identity_id: string;
  readonly owner_identity_id: string;
  readonly relic_id: string;
  readonly versions: readonly number[];
}

export interface InviteStatement {
  readonly at: number;
  readonly expires_at: number;
  readonly invite_public_key: string;
  readonly invited_email: string;
  readonly owner_identity_id: string;
  readonly relic_id: string;
  readonly versions: readonly number[];
}

export interface InviteClaimStatement {
  readonly at: number;
  readonly claimant_identity_id: string;
  readonly invite_id: string;
  readonly relic_id: string;
  readonly versions: readonly number[];
}

export interface RevocationStatement {
  readonly at: number;
  readonly grantee_identity_id: string;
  readonly owner_identity_id: string;
  readonly relic_id: string;
}

export interface RepublishStatement {
  readonly at: number;
  readonly owner_identity_id: string;
  readonly previous_version: number;
  readonly reason: 'rekey';
  readonly relic_id: string;
}

export interface DeleteStatement {
  readonly at: number;
  readonly owner_identity_id: string;
  readonly relic_id: string;
  readonly versions: 'all' | readonly number[];
}

export interface DeviceCertStatement {
  readonly at: number;
  readonly device_fingerprint_typed: string;
  readonly device_id: string;
  readonly kem_public_key: string;
  readonly label: string;
  readonly not_after: number;
  readonly owner_identity_id: string;
  readonly sig_public_key: string;
}

export interface DeviceRevocationStatement {
  readonly at: number;
  readonly device_id: string;
  readonly owner_identity_id: string;
}

export interface RecoveryDesignationStatement {
  readonly at: number;
  readonly fingerprint_typed: string | null;
  readonly owner_identity_id: string;
  readonly recovery_email: string | null;
  readonly recovery_identity_id: string | null;
}

export interface SealStatement {
  readonly access_epoch: number;
  readonly at: number;
  readonly ciphertext_sha256: string;
  /** `keyCommitment` of the version key this seal covers (section 4.1). */
  readonly key_commitment: string;
  readonly owner_epoch: number;
  readonly recipient_key_ids: readonly string[];
  readonly relic_id: string;
  readonly signer_id: string;
  readonly version: number;
}

export interface DeviceEnrollStatement {
  readonly at: number;
  readonly device_id: string;
  readonly label: string;
}

export interface DeviceRequestStatement {
  readonly at: number;
  readonly body_sha256: string;
  readonly device_id: string;
  readonly method: string;
  readonly nonce: string;
  readonly path: string;
}

export interface OwnerBindStatement {
  readonly at: number;
  readonly device_id: string;
  readonly nonce: string;
  readonly owner_identity_id: string;
  readonly relic_id: string;
}

export interface PrivatePublishStatement {
  readonly at: number;
  /** The service challenge from `POST /api/challenge`, an opaque token (1 to 64 of `[A-Za-z0-9_-]`). */
  readonly challenge_nonce: string;
  readonly device_id: string;
  readonly relic_id: string;
  readonly ttl_days: number | null;
}

/** An identity's authorization of the exact first private grant. */
export interface OwnerPublishStatement {
  readonly at: number;
  readonly owner_identity_id: string;
  readonly relic_id: string;
  readonly challenge_nonce: string;
  readonly body_sha256: string;
}

/**
 * An owner identity's choice of a relik's live settings: what readers can do
 * and for how long the relik lives. Every field is stated, so a stored change
 * reads back as the full snapshot the owner approved. `lifetime` is `keep`
 * (leave the expiry alone), `never` (no expiry, public reliks only) or a
 * number of days from `at`.
 */
export interface RelicSettingsStatement {
  readonly at: number;
  readonly comments: boolean;
  readonly decisions: boolean;
  readonly lifetime: 'keep' | 'never' | number;
  readonly notifications: boolean;
  readonly owner_identity_id: string;
  readonly relic_id: string;
  readonly signing: boolean;
  readonly suggestions: boolean;
}

/** The order a signing request's signers sign in (plan 3.1). */
export type SigningOrder = 'parallel' | 'sequential';

/** One named signer: their address and, on a private relik, their identity. */
export interface SigningSignerEntry {
  readonly email: string;
  readonly identity_id: string | null;
}

/**
 * An owner's request for named addresses to sign one exact version. `signer_id`
 * is the owner identity, or the owner device that signed it. A signature commits
 * to these bytes through `request_sha256`.
 */
export interface SigningRequestStatement {
  readonly at: number;
  readonly ciphertext_sha256: string;
  readonly consent: typeof SIGN_CONSENT_ID;
  readonly content_mac: string;
  readonly layout_sha256: string;
  readonly order: SigningOrder;
  readonly owner_identity_id: string;
  readonly relic_id: string;
  readonly request_id: string;
  readonly require_opened: boolean;
  readonly signer_id: string;
  readonly signers: readonly SigningSignerEntry[];
  readonly version: number;
}

/** The owner's cancellation of one open request. */
export interface SigningCancelStatement {
  readonly at: number;
  readonly owner_identity_id: string;
  readonly relic_id: string;
  readonly request_id: string;
  readonly signer_id: string;
}

/**
 * One signer's signature on one exact version. A public signature carries no
 * identity (`signer_identity_id` and `opened_receipt_sha256` are null); the
 * passkey assertion, or the authorized browser's, is its only proof. `consent`
 * is v2 exactly when that proof is a browser's.
 */
export interface SignatureStatement {
  readonly at: number;
  readonly ciphertext_sha256: string;
  readonly consent: typeof SIGN_CONSENT_ID | typeof SIGN_CONSENT_BROWSER_ID;
  readonly content_mac: string;
  readonly mark_sha256: string;
  readonly opened_receipt_sha256: string | null;
  readonly relic_id: string;
  readonly request_id: string;
  readonly request_sha256: string;
  readonly signer_email: string;
  readonly signer_identity_id: string | null;
  readonly signer_index: number;
  readonly version: number;
}

/** A reader's statement that their browser decrypted and checked one private version. */
export interface OpenReceiptStatement {
  readonly at: number;
  readonly ciphertext_sha256: string;
  readonly key_commitment: string;
  readonly reader_identity_id: string;
  readonly relic_id: string;
  readonly version: number;
}

/**
 * A share link and what it may do (sharing-links D2). `signer_id` is the owner
 * identity, or the owner device that signed it. `edit` is valid only when the
 * owner identity signed. `versions` covers the listed versions and every later
 * one. `expires_at` is null for a link that does not expire.
 */
export interface LinkGrantStatement {
  readonly at: number;
  readonly expires_at: number | null;
  readonly kem_public_key: string;
  readonly level: AccessLevel;
  readonly link_id: string;
  readonly owner_identity_id: string;
  readonly relic_id: string;
  readonly sig_public_key: string;
  readonly signer_id: string;
  readonly versions: readonly number[];
}

/** The owner's turning off of one link, signed by the owner identity or a live owner device. */
export interface LinkRevocationStatement {
  readonly at: number;
  readonly link_id: string;
  readonly owner_identity_id: string;
  readonly relic_id: string;
  readonly signer_id: string;
}

/**
 * The owner identity's level for one grantee, invitation or link, attested by a
 * passkey. A subject with no stored level has `comment`.
 */
export interface AccessLevelStatement {
  readonly at: number;
  readonly level: AccessLevel;
  readonly owner_identity_id: string;
  readonly relic_id: string;
  readonly subject_id: string;
  readonly subject_kind: AccessSubjectKind;
}

/** One identity joining a link, signed by both the link's signing key and that identity. */
export interface LinkJoinStatement {
  readonly at: number;
  readonly identity_id: string;
  readonly link_id: string;
  readonly relic_id: string;
}

/**
 * The owner's bar on one person editing, through any link, from `at` on.
 * Signed by the owner identity or a live owner device.
 */
export interface EditorBlockStatement {
  readonly at: number;
  readonly identity_id: string;
  readonly owner_identity_id: string;
  readonly relic_id: string;
}

/** An editor identity's authorization of one new version on top of `base_version`. */
export interface EditPublishStatement {
  readonly at: number;
  readonly base_version: number;
  readonly body_sha256: string;
  readonly editor_identity_id: string;
  readonly relic_id: string;
}

/** The statement for each kind. Every field is listed; nullable fields are typed `| null`. */
/** The owner's authorization to create one public copy of one version. */
export interface PublicCopyStatement {
  readonly at: number;
  /** Hash of the create request without its `attestation`. */
  readonly body_sha256: string;
  readonly ciphertext_sha256: string;
  readonly copy_id: string;
  /** `keyCommitment({relicId: copy_id, version: 1, key})` of the copy's fresh key. */
  readonly key_commitment: string;
  readonly owner_identity_id: string;
  /** The original relik. */
  readonly relic_id: string;
  readonly version: number;
}

/** The owner's choice of whether a public copy may be indexed. */
export interface PublicCopySettingsStatement {
  readonly at: number;
  readonly indexed: boolean;
  readonly owner_identity_id: string;
  /** The public copy. */
  readonly relic_id: string;
}

/** A new browser proving it holds the keys it enrolls. Signed by the browser key. */
export interface BrowserEnrollStatement {
  readonly at: number;
  readonly browser_id: string;
  readonly label: string;
}

/** The owner identity's certificate for one authorized browser. */
export interface BrowserCertStatement {
  readonly at: number;
  readonly browser_fingerprint: string;
  readonly browser_id: string;
  readonly kem_public_key: string;
  readonly label: string;
  readonly owner_identity_id: string;
  readonly sig_public_key: string;
}

/** The owner identity's removal of one authorized browser. */
export interface BrowserRevocationStatement {
  readonly at: number;
  readonly browser_id: string;
  readonly owner_identity_id: string;
}

/**
 * What an authorized browser signs in place of a passkey assertion. For an
 * attestation `challenge` is the base64url of `attestationChallenge`; for
 * `decide` and `sign_in` it is the server's random challenge.
 */
export interface BrowserAssertionStatement {
  readonly at: number;
  readonly browser_id: string;
  readonly challenge: string;
  readonly identity_id: string;
  readonly origin: string;
  readonly purpose: BrowserAssertionPurpose;
}

/**
 * The owner's choice of whether one machine may authorize browsers. It is not a
 * field of `device_cert`, whose parser in installed clients refuses new keys.
 */
export interface DeviceAuthorityStatement {
  readonly at: number;
  readonly authorize_browsers: boolean;
  readonly device_id: string;
  readonly owner_identity_id: string;
}

export interface StatementMap {
  readonly identity_register: IdentityRegisterStatement;
  readonly identity_bind: IdentityBindStatement;
  readonly identity_settings: IdentitySettingsStatement;
  readonly access_request: AccessRequestStatement;
  readonly grant: GrantStatement;
  readonly invite: InviteStatement;
  readonly invite_claim: InviteClaimStatement;
  readonly revocation: RevocationStatement;
  readonly republish: RepublishStatement;
  readonly delete: DeleteStatement;
  readonly device_cert: DeviceCertStatement;
  readonly device_revocation: DeviceRevocationStatement;
  readonly recovery_designation: RecoveryDesignationStatement;
  readonly seal: SealStatement;
  readonly device_enroll: DeviceEnrollStatement;
  readonly device_request: DeviceRequestStatement;
  readonly owner_bind: OwnerBindStatement;
  readonly private_publish: PrivatePublishStatement;
  readonly owner_publish: OwnerPublishStatement;
  readonly relic_settings: RelicSettingsStatement;
  readonly public_copy: PublicCopyStatement;
  readonly public_copy_settings: PublicCopySettingsStatement;
  readonly signing_request: SigningRequestStatement;
  readonly signing_cancel: SigningCancelStatement;
  readonly signature: SignatureStatement;
  readonly open_receipt: OpenReceiptStatement;
  readonly link_grant: LinkGrantStatement;
  readonly link_revocation: LinkRevocationStatement;
  readonly access_level: AccessLevelStatement;
  readonly link_join: LinkJoinStatement;
  readonly edit_publish: EditPublishStatement;
  readonly editor_block: EditorBlockStatement;
  readonly browser_enroll: BrowserEnrollStatement;
  readonly browser_cert: BrowserCertStatement;
  readonly browser_revocation: BrowserRevocationStatement;
  readonly browser_assertion: BrowserAssertionStatement;
  readonly device_authority: DeviceAuthorityStatement;
}

/** The reason a statement was refused. The service reports it as `statement_check`. */
export type StatementCheck =
  | 'unknown_kind'
  | 'missing_key'
  | 'extra_key'
  | 'type'
  | 'format'
  | 'range'
  | 'order'
  | 'designation'
  | 'signers'
  | 'require_opened'
  | 'edit_signer';

/** A statement that does not parse exactly. The message names the field, never its value. */
export class InvalidStatementError extends RelicFormatError {
  override readonly name = 'InvalidStatementError';

  constructor(
    readonly check: StatementCheck,
    readonly kind: string,
    readonly field?: string
  ) {
    const where = field === undefined ? '' : ` at ${field}`;
    super(`statement ${kind} refused: ${check}${where}`);
  }
}

/** A fingerprint that is not 32 characters of the alphabet once aliases are folded. */
export class InvalidFingerprintError extends RelicFormatError {
  override readonly name = 'InvalidFingerprintError';

  constructor() {
    super('not a fingerprint');
  }
}

/** A wrapped key did not open for this recipient, relic, version or AAD. */
export class WrapOpenError extends RelicFormatError {
  override readonly name = 'WrapOpenError';

  constructor() {
    super('wrapped key did not open');
  }
}

/** An identity bundle did not open under this KEK, credential and identity. */
export class IdentityBundleError extends RelicFormatError {
  override readonly name = 'IdentityBundleError';

  constructor() {
    super('identity bundle did not open');
  }
}

/**
 * Canonical JSON for statements: sorted keys, no whitespace, JSON strings and
 * safe integers only. Anything else throws, so two implementations cannot sign
 * different bytes for the same value.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError('canonical JSON takes safe integers only');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let i = 0; i < value.length; i++) {
      if (!(i in value))
        throw new TypeError('canonical JSON refuses sparse arrays');
      items.push(canonicalJson(value[i]));
    }
    return `[${items.join(',')}]`;
  }
  if (isPlainObject(value)) {
    const members = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${members.join(',')}}`;
  }
  throw new TypeError(
    'canonical JSON takes strings, booleans, null, integers, arrays and plain objects'
  );
}

/** Hash a canonical request without its attestation on both sides of the wire. */
export async function ownerPublishBodySha256(
  body: Readonly<Record<string, unknown>>,
  attestationField = 'owner_attestation'
): Promise<string> {
  const fields = Object.fromEntries(
    Object.entries(body).filter(([key]) => key !== attestationField)
  );
  return bytesToHex(await sha256(utf8(canonicalJson(fields))));
}

/**
 * `edit_publish.body_sha256`: the hash of the `/edits` request body without
 * `statement` and `identity_signature`, computed on both sides of the wire.
 */
export async function editPublishBodySha256(body: object): Promise<string> {
  const fields = Object.fromEntries(
    Object.entries(body).filter(
      ([key]) => key !== 'statement' && key !== 'identity_signature'
    )
  );
  return bytesToHex(await sha256(utf8(canonicalJson(fields))));
}

/** The exact bytes a statement is signed over: `relic-statement/v1`, the kind, then canonical JSON. */
export function statementBytes<K extends StatementKind>(
  kind: K,
  statement: StatementMap[K]
): Uint8Array {
  if (!hasOwn(SPECS, kind))
    throw new InvalidStatementError('unknown_kind', String(kind));
  return utf8(`${STATEMENT_PREFIX}\n${kind}\n${canonicalJson(statement)}`);
}

/**
 * Strictly parse a statement of the given kind: the exact key set (no extra key,
 * no missing key), each field's type and format, every range, and the
 * cross-field rules. Throws `InvalidStatementError` naming the check.
 */
export function parseStatement<K extends StatementKind>(
  kind: K,
  value: unknown
): StatementMap[K] {
  if (!hasOwn(SPECS, kind))
    throw new InvalidStatementError('unknown_kind', String(kind));
  const spec = SPECS[kind];
  if (!isPlainObject(value)) throw new InvalidStatementError('type', kind);
  for (const field of Object.keys(spec)) {
    if (!hasOwn(value, field))
      throw new InvalidStatementError('missing_key', kind, field);
  }
  for (const field of Object.keys(value)) {
    if (!hasOwn(spec, field))
      throw new InvalidStatementError('extra_key', kind, field);
  }
  for (const [field, rule] of Object.entries(spec)) {
    const check = rule(value[field]);
    if (check !== undefined)
      throw new InvalidStatementError(check, kind, field);
  }
  const crossCheck = CROSS_CHECKS[kind]?.(value);
  if (crossCheck !== undefined)
    throw new InvalidStatementError(crossCheck, kind);
  return value as unknown as StatementMap[K];
}

/**
 * The attestation challenge the browser signs (section 4.1): SHA-256 over
 * `relic-attest/v1`, a 0x00 byte, the 32-byte server nonce, then the SHA-256 of
 * each statement's bytes in request order. base64url of the result is the
 * WebAuthn challenge.
 */
export async function attestationChallenge(
  nonce: Uint8Array,
  statements: readonly Uint8Array[]
): Promise<Uint8Array> {
  requireLength(nonce, 32, 'attestation nonce');
  if (statements.length === 0) {
    throw new RelicFormatError('an attestation covers at least one statement');
  }
  const digests: Uint8Array[] = [];
  for (const bytes of statements) digests.push(await sha256(bytes));
  return sha256(ATTEST_LABEL, NUL, nonce, ...digests);
}

/**
 * Sign statement bytes through a caller-supplied signer, and return the
 * base64url of the 64-byte IEEE P1363 signature. The signer may be WebCrypto or
 * a Secure Enclave helper.
 */
export async function signStatement(
  sign: (bytes: Uint8Array) => Promise<Uint8Array>,
  bytes: Uint8Array
): Promise<string> {
  const signature = await sign(bytes);
  if (signature.length !== 64) {
    throw new RelicFormatError('statement signature must be 64 bytes');
  }
  return encodeBase64url(signature);
}

/**
 * Verify a base64url P1363 signature over statement bytes against a 65-byte
 * SEC1 public key. A malformed signature returns false; a malformed key throws.
 */
export async function verifyStatement(
  sigPublicKey: Uint8Array,
  bytes: Uint8Array,
  signatureB64: string
): Promise<boolean> {
  requireLength(sigPublicKey, 65, 'signature public key');
  let signature: Uint8Array;
  try {
    signature = decodeBase64url(signatureB64);
  } catch {
    return false;
  }
  if (signature.length !== 64) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    bufferSource(sigPublicKey),
    P256_SIGN,
    false,
    ['verify']
  );
  try {
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      bufferSource(signature),
      bufferSource(bytes)
    );
  } catch {
    return false;
  }
}

/** A signed statement as the wire carries it, without a kind: the statement and its identity signature. */
export interface SignedStatementBody {
  readonly statement: Record<string, unknown>;
  readonly identity_signature: string;
}

/**
 * Verify one owner-signed statement of the given kind. Returns the parsed
 * statement only when it parses exactly and its signature verifies under
 * `signerKey`. Anything else is undefined, and the caller decides whether that
 * is a refusal or an entry to ignore. Pure: no network, no state.
 */
export async function verifySignedStatement<K extends StatementKind>(
  kind: K,
  signed: SignedStatementBody,
  signerKey: Uint8Array
): Promise<StatementMap[K] | undefined> {
  let statement: StatementMap[K];
  try {
    statement = parseStatement(kind, signed.statement);
  } catch {
    return undefined;
  }
  const valid = await verifyStatement(
    signerKey,
    statementBytes(kind, statement),
    signed.identity_signature
  );
  return valid ? statement : undefined;
}

/**
 * A time a verified owner-signed statement fixes. `revoked: false` is the
 * `at` of the newest live statement accepted. `revoked: true` is the `at` of a
 * verified revocation: every statement at or before it stays revoked.
 */
export interface RosterMark {
  readonly at: number;
  readonly revoked: boolean;
}

/** The newest owner-signed recovery designation accepted. `removed` when it removed the holder. */
export interface DesignationMark {
  readonly at: number;
  readonly removed: boolean;
}

/**
 * What a client has accepted for one owner. It holds owner-signed facts only:
 * the newest designation, a mark per device, per grant and per link, and the
 * latest block per editor. Nothing a service asserted on its own is ever
 * recorded here.
 */
export interface RosterFloor {
  readonly designation?: DesignationMark | undefined;
  readonly devices?: Readonly<Record<string, RosterMark>> | undefined;
  readonly grants?: Readonly<Record<string, RosterMark>> | undefined;
  readonly links?: Readonly<Record<string, RosterMark>> | undefined;
  /** Identity ID to the `at` of its latest verified `editor_block`. */
  readonly blocks?: Readonly<Record<string, number>> | undefined;
}

/**
 * One verified answer about the owner. `designation` is undefined when the
 * answer does not speak to designations, and null when it carries no signed
 * designation at all.
 */
export interface RosterObservation {
  readonly designation?: DesignationMark | null | undefined;
  readonly devices?: Readonly<Record<string, RosterMark>> | undefined;
  readonly grants?: Readonly<Record<string, RosterMark>> | undefined;
  readonly links?: Readonly<Record<string, RosterMark>> | undefined;
  readonly blocks?: Readonly<Record<string, number>> | undefined;
}

/** An answer that goes back on something the floor already accepted. */
export class RosterStaleError extends RelicFormatError {
  override readonly name = 'RosterStaleError';

  constructor(readonly what: string) {
    super(`the answer goes back on ${what} already accepted`);
  }
}

/**
 * Advance the floor by one verified answer. The floor only moves forward: an
 * older designation, a designation that disappears after one was accepted, a
 * live statement older than the accepted one, or an older revocation all throw
 * `RosterStaleError` and change nothing. A verified revocation is permanent for
 * the statements it covers. A live statement newer than a revocation is a new
 * owner authorization and replaces it. A live statement at or before the
 * revocation is still revoked, and the floor keeps the revocation.
 */
export function advanceRosterFloor(
  floor: RosterFloor,
  observed: RosterObservation
): RosterFloor {
  let designation = floor.designation;
  if (observed.designation === null) {
    if (designation !== undefined) {
      throw new RosterStaleError('a recovery designation');
    }
  } else if (observed.designation !== undefined) {
    const next = observed.designation;
    if (designation !== undefined) {
      if (next.at < designation.at) {
        throw new RosterStaleError('a newer recovery designation');
      }
      if (next.at === designation.at && next.removed !== designation.removed) {
        throw new RosterStaleError('a recovery designation at the same time');
      }
    }
    designation = next;
  }
  return {
    designation,
    devices: advanceMarks(floor.devices, observed.devices, 'device'),
    grants: advanceMarks(floor.grants, observed.grants, 'grant'),
    links: advanceMarks(floor.links, observed.links, 'link'),
    blocks: advanceBlocks(floor.blocks, observed.blocks),
  };
}

/**
 * A block only ever moves later, so a service cannot hide a newer block behind
 * an older one and the restore that lifted it.
 */
function advanceBlocks(
  prior: Readonly<Record<string, number>> | undefined,
  observed: Readonly<Record<string, number>> | undefined
): Record<string, number> {
  const next: Record<string, number> = { ...prior };
  for (const [identityId, at] of Object.entries(observed ?? {})) {
    next[identityId] = Math.max(at, next[identityId] ?? at);
  }
  return next;
}

/**
 * Whether an editor's seal at `sealedAt` stands. `blockedAt` is the floor's
 * block for that editor. `restoredAt` holds the times of verified owner-signed
 * levels and grants for that identity (`verifyEditorRestore`). A seal at or
 * after the block is refused unless the owner added the person back after the
 * block, at or before the seal.
 */
export function editorAdmits(
  blockedAt: number | undefined,
  sealedAt: number,
  restoredAt: readonly number[] = []
): boolean {
  return (
    blockedAt === undefined ||
    sealedAt < blockedAt ||
    restoredAt.some((at) => at > blockedAt && at <= sealedAt)
  );
}

function advanceMarks(
  prior: Readonly<Record<string, RosterMark>> | undefined,
  observed: Readonly<Record<string, RosterMark>> | undefined,
  what: string
): Record<string, RosterMark> {
  const next: Record<string, RosterMark> = { ...prior };
  for (const [key, mark] of Object.entries(observed ?? {})) {
    const before = prior?.[key];
    if (mark.revoked) {
      if (before !== undefined && !before.revoked && mark.at < before.at) {
        throw new RosterStaleError(`an older ${what} revocation`);
      }
      next[key] = {
        at: before?.revoked === true ? Math.max(before.at, mark.at) : mark.at,
        revoked: true,
      };
    } else if (before?.revoked === true) {
      if (mark.at > before.at) next[key] = mark;
    } else {
      if (before !== undefined && mark.at < before.at) {
        throw new RosterStaleError(`an older ${what} statement`);
      }
      next[key] = mark;
    }
  }
  return next;
}

/**
 * Whether an entry whose owner-signed statement is at `at` may receive a wrap,
 * given the floor's mark for it. A revoked mark excludes every statement at or
 * before its time. An absent mark admits nothing extra: the caller has already
 * verified the entry itself.
 */
export function rosterAdmits(
  mark: RosterMark | undefined,
  at: number
): boolean {
  return mark === undefined || !mark.revoked || at > mark.at;
}

/** `identityId = hex(SHA-256("relic/identity/v1" || 0x00 || kemPub || sigPub))`. */
export function identityIdOf(
  kemPub: Uint8Array,
  sigPub: Uint8Array
): Promise<string> {
  return keyPairId('relic/identity/v1', kemPub, sigPub);
}

/** `deviceId = hex(SHA-256("relic/device/v1" || 0x00 || kemPub || sigPub))`. */
export function deviceIdOf(
  kemPub: Uint8Array,
  sigPub: Uint8Array
): Promise<string> {
  return keyPairId('relic/device/v1', kemPub, sigPub);
}

/** `browserId = hex(SHA-256("relic/browser/v1" || 0x00 || kemPub || sigPub))`. */
export function browserIdOf(
  kemPub: Uint8Array,
  sigPub: Uint8Array
): Promise<string> {
  return keyPairId('relic/browser/v1', kemPub, sigPub);
}

/** `kemKeyId = SHA-256(kemPub)`, 32 raw bytes. The wrap AAD and the wire `recipient_key_id`. */
export async function kemKeyIdOf(kemPub: Uint8Array): Promise<Uint8Array> {
  requireLength(kemPub, 65, 'KEM public key');
  return sha256(kemPub);
}

export async function inviteIdOf(publicKey: Uint8Array): Promise<string> {
  return bytesToHex(await kemKeyIdOf(publicKey));
}

export async function generateInviteKeyPair(): Promise<{
  publicKey: Uint8Array;
  d: Uint8Array;
}> {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const publicKey = new Uint8Array(
    await crypto.subtle.exportKey('raw', pair.publicKey)
  );
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  if (!jwk.d) throw new RelicFormatError('missing invitation private key');
  return { publicKey, d: decodeBase64url(jwk.d) };
}

export async function inviteRecipient(
  d: Uint8Array,
  publicKey: Uint8Array
): Promise<HpkeRecipient> {
  requireLength(d, 32, 'invitation private key');
  requireLength(publicKey, 65, 'invitation public key');
  if (publicKey[0] !== 4)
    throw new RelicFormatError('invalid invitation public key');
  const key = await crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      d: encodeBase64url(d),
      x: encodeBase64url(publicKey.subarray(1, 33)),
      y: encodeBase64url(publicKey.subarray(33, 65)),
    },
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );
  return {
    publicKey: publicKey.slice(),
    async dh(peer) {
      const peerKey = await crypto.subtle.importKey(
        'raw',
        peer.slice().buffer,
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      );
      return new Uint8Array(
        await crypto.subtle.deriveBits(
          { name: 'ECDH', public: peerKey },
          key,
          256
        )
      );
    },
  };
}

export function inviteFragment(d: Uint8Array): string {
  requireLength(d, 32, 'invitation private key');
  return `k=${encodeBase64url(d)}`;
}

export function parseInviteFragment(hash: string): Uint8Array | undefined {
  if (!/^k=[A-Za-z0-9_-]{43}$/.test(hash)) return undefined;
  try {
    const d = decodeBase64url(hash.slice(2));
    return d.length === 32 ? d : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The identity fingerprint the owner types: the first 20 bytes of
 * SHA-256("relic/fp/v1" || 0x00 || identityId || normalizeEmail(email)), in
 * Crockford base32. Lowercase, 32 characters.
 */
export async function identityFingerprint(
  identityId: string,
  email: string
): Promise<string> {
  const digest = await sha256(
    utf8('relic/fp/v1'),
    NUL,
    hex32(identityId),
    utf8(normalizeEmail(email))
  );
  return encodeCrockford(digest.subarray(0, 20));
}

/** The device fingerprint: the first 20 bytes of SHA-256("relic/device-fp/v1" || 0x00 || deviceId). */
export async function deviceFingerprint(deviceId: string): Promise<string> {
  const digest = await sha256(utf8('relic/device-fp/v1'), NUL, hex32(deviceId));
  return encodeCrockford(digest.subarray(0, 20));
}

/** The browser fingerprint: the first 20 bytes of SHA-256("relic/browser-fp/v1" || 0x00 || browserId). */
export async function browserFingerprint(browserId: string): Promise<string> {
  const digest = await sha256(
    utf8('relic/browser-fp/v1'),
    NUL,
    hex32(browserId)
  );
  return encodeCrockford(digest.subarray(0, 20));
}

/** The display form: uppercase, eight groups of four, single spaces. Accepts typed input too. */
export function formatFingerprint(fp: string): string {
  const normalized = parseTypedFingerprint(fp);
  if (normalized === undefined) throw new InvalidFingerprintError();
  return Array.from({ length: 8 }, (_, group) =>
    normalized.slice(group * 4, group * 4 + 4).toUpperCase()
  ).join(' ');
}

/**
 * Normalize what a person typed: drop whitespace and hyphens, lowercase, fold
 * `i` and `l` to `1` and `o` to `0`. Returns the 32-character form, or
 * undefined when the result is not 32 characters of the alphabet.
 */
export function parseTypedFingerprint(typed: string): string | undefined {
  const folded = typed
    .replace(/[\s-]/g, '')
    .toLowerCase()
    .replace(/[il]/g, '1')
    .replace(/o/g, '0');
  return FINGERPRINT_RE.test(folded) ? folded : undefined;
}

/** Compare two normalized fingerprints in constant time. Unequal lengths are unequal. */
export function fingerprintsEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) {
    difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return difference === 0;
}

/**
 * Wrap one version key to one recipient (HPKE, section 4.1). The info binds the
 * relic ID and version; the AAD is the recipient's `kemKeyId`. `enc` and `ct`
 * are base64url.
 */
export async function wrapVersionKey(p: {
  recipientPublicKey: Uint8Array;
  relicId: string;
  version: number;
  key: Uint8Array;
}): Promise<{ recipientKeyId: string; enc: string; ct: string }> {
  requireLength(p.key, 16, 'version key');
  const info = relicVersionInfo(WRAP_LABEL, p.relicId, p.version);
  const kemKeyId = await kemKeyIdOf(p.recipientPublicKey);
  const sealed = await hpkeSeal({
    recipientPublicKey: p.recipientPublicKey,
    info,
    aad: kemKeyId,
    plaintext: p.key,
  });
  return {
    recipientKeyId: bytesToHex(kemKeyId),
    enc: encodeBase64url(sealed.enc),
    ct: encodeBase64url(sealed.ct),
  };
}

/**
 * Open a wrapped version key for one recipient. Refuses, with `WrapOpenError`,
 * a wrong relic ID, a wrong version, a wrong recipient, a tampered wrap, or a
 * key that is not 16 bytes.
 */
export async function unwrapVersionKey(p: {
  recipient: HpkeRecipient;
  relicId: string;
  version: number;
  enc: string;
  ct: string;
}): Promise<Uint8Array> {
  return openWrap(p).catch(() => {
    throw new WrapOpenError();
  });
}

/**
 * The commitment a seal signs over its version key (section 4.1): lowercase
 * hex of HKDF-SHA256 over the 16-byte key, empty salt, info
 * `relic/key-commit/v1 || 0x00 || relic_id || u32be(version)`, 32 bytes.
 * HPKE base mode does not authenticate the key it opens, so every opener
 * compares this value with the signed seal before it uses the key.
 */
export async function keyCommitment(p: {
  relicId: string;
  version: number;
  key: Uint8Array;
}): Promise<string> {
  requireLength(p.key, 16, 'version key');
  const material = await crypto.subtle.importKey(
    'raw',
    bufferSource(p.key),
    'HKDF',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(0),
      info: bufferSource(
        relicVersionInfo(KEY_COMMIT_LABEL, p.relicId, p.version)
      ),
    },
    material,
    256
  );
  return bytesToHex(new Uint8Array(bits));
}

/** One identity's key material. Generated extractable so it can be bundled; decrypted keys are not. */
export interface IdentityKeys {
  readonly kem: CryptoKeyPair;
  readonly sig: CryptoKeyPair;
  readonly kemPublicKey: Uint8Array;
  readonly sigPublicKey: Uint8Array;
  readonly identityId: string;
}

/** Generate an ECDH P-256 and an ECDSA P-256 key pair. The same call makes a device's file keys. */
export async function generateIdentityKeys(): Promise<IdentityKeys> {
  const kem = await crypto.subtle.generateKey(P256, true, ['deriveBits']);
  const sig = await crypto.subtle.generateKey(P256_SIGN, true, [
    'sign',
    'verify',
  ]);
  const kemPublicKey = new Uint8Array(
    await crypto.subtle.exportKey('raw', kem.publicKey)
  );
  const sigPublicKey = new Uint8Array(
    await crypto.subtle.exportKey('raw', sig.publicKey)
  );
  return {
    kem,
    sig,
    kemPublicKey,
    sigPublicKey,
    identityId: await identityIdOf(kemPublicKey, sigPublicKey),
  };
}

/**
 * The identity KEK: HKDF-SHA256 of the PRF output, salted with the raw
 * credential ID, info `relic/identity-kek/v1`, as a non-extractable AES-256-GCM
 * key.
 */
export async function deriveKek(
  prf: Uint8Array,
  rawCredentialId: Uint8Array
): Promise<CryptoKey> {
  return deriveIdentityKek(prf, rawCredentialId, false);
}

/**
 * Derive an extractable KEK solely so the viewer can wrap it for remembered
 * access. The caller must keep it in memory and persist only its ciphertext.
 */
export async function deriveRememberableKek(
  prf: Uint8Array,
  rawCredentialId: Uint8Array
): Promise<CryptoKey> {
  return deriveIdentityKek(prf, rawCredentialId, true);
}

async function deriveIdentityKek(
  prf: Uint8Array,
  rawCredentialId: Uint8Array,
  extractable: boolean
): Promise<CryptoKey> {
  requireLength(prf, 32, 'PRF output');
  if (rawCredentialId.length === 0) {
    throw new RelicFormatError('credential id must not be empty');
  }
  const material = await crypto.subtle.importKey(
    'raw',
    bufferSource(prf),
    'HKDF',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: bufferSource(rawCredentialId),
      info: bufferSource(KEK_LABEL),
    },
    material,
    256
  );
  return crypto.subtle.importKey(
    'raw',
    bits,
    { name: 'AES-GCM' },
    extractable,
    ['encrypt', 'decrypt']
  );
}

/**
 * Seal an identity's private keys under a KEK. The bundle is base64url of
 * `nonce || ciphertext`, and its AAD binds the identity ID and the raw
 * credential ID, so it opens only for that identity and that credential.
 */
export async function encryptIdentityBundle(
  kek: CryptoKey,
  keys: IdentityKeys,
  rawCredentialId: Uint8Array
): Promise<string> {
  const derived = await identityIdOf(keys.kemPublicKey, keys.sigPublicKey);
  if (derived !== keys.identityId) {
    throw new RelicFormatError('identity keys do not match their identity id');
  }
  return sealKeyPairs(kek, keys, bundleAad(keys.identityId, rawCredentialId));
}

/** An ECDH and an ECDSA P-256 pair, with each public key's SEC1 point. */
export interface BundledKeyPairs {
  readonly kem: CryptoKeyPair;
  readonly sig: CryptoKeyPair;
  readonly kemPublicKey: Uint8Array;
  readonly sigPublicKey: Uint8Array;
}

/**
 * The bundle format identities and share links both use: base64url of
 * `nonce || AES-256-GCM(canonicalJson({kem:{d,x,y}, sig:{d,x,y}, v:1}))`.
 * The keys must be extractable.
 */
export async function sealKeyPairs(
  key: CryptoKey,
  keys: Pick<BundledKeyPairs, 'kem' | 'sig'>,
  aad: Uint8Array
): Promise<string> {
  const kemJwk = await crypto.subtle.exportKey('jwk', keys.kem.privateKey);
  const sigJwk = await crypto.subtle.exportKey('jwk', keys.sig.privateKey);
  const plaintext = utf8(
    canonicalJson({
      kem: privateCoordinates(kemJwk),
      sig: privateCoordinates(sigJwk),
      v: 1,
    })
  );
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: bufferSource(nonce),
        additionalData: bufferSource(aad),
        tagLength: 128,
      },
      key,
      bufferSource(plaintext)
    )
  );
  return encodeBase64url(concat(nonce, sealed));
}

/**
 * Open an identity bundle and rebuild non-extractable keys. Refuses, with
 * `IdentityBundleError`, a wrong KEK, a different credential ID, a different
 * identity ID, a tampered bundle, or keys whose public halves do not hash to
 * the identity ID.
 */
export async function decryptIdentityBundle(
  kek: CryptoKey,
  bundle: string,
  identityId: string,
  rawCredentialId: Uint8Array
): Promise<IdentityKeys> {
  return openBundle(kek, bundle, identityId, rawCredentialId).catch(() => {
    throw new IdentityBundleError();
  });
}

/** An authorized browser or a machine that the identity bundle is sealed to. */
export interface Holder {
  readonly kind: 'browser' | 'device';
  /** `browserIdOf` or `deviceIdOf` of the holder's keys. */
  readonly id: string;
  readonly kemPublicKey: Uint8Array;
}

/** Where a handoff reads the identity from: a passkey bundle, or a holder's own seal. */
export type IdentitySource =
  | {
      readonly kind: 'passkey';
      readonly kek: CryptoKey;
      readonly bundle: string;
      readonly rawCredentialId: Uint8Array;
    }
  | {
      readonly kind: 'holder';
      readonly holder: Holder;
      readonly recipient: HpkeRecipient;
      readonly sealed: string;
    };

/**
 * Seal an identity bundle to one holder: base64url of HPKE `enc || ct`, bound
 * to the identity, the holder's kind and id, and its KEM key. Refuses, with
 * `IdentityBundleError`, a source that does not open or whose keys are not
 * `identityId`. The plaintext is zeroed and never leaves this function.
 */
export async function handOffIdentity(p: {
  source: IdentitySource;
  identityId: string;
  to: Holder;
}): Promise<string> {
  let plaintext: Uint8Array | undefined;
  try {
    const { source } = p;
    plaintext =
      source.kind === 'passkey'
        ? await decryptBundle(
            source.kek,
            source.bundle,
            bundleAad(p.identityId, source.rawCredentialId)
          )
        : await openHandoff({ ...source, identityId: p.identityId });
    await identityFrom(plaintext, p.identityId);
    const { enc, ct } = await hpkeSeal({
      recipientPublicKey: p.to.kemPublicKey,
      info: handoffInfo(p.identityId, p.to),
      aad: await kemKeyIdOf(p.to.kemPublicKey),
      plaintext,
    });
    return encodeBase64url(concat(enc, ct));
  } catch {
    throw new IdentityBundleError();
  } finally {
    plaintext?.fill(0);
  }
}

/**
 * Open a handed identity and rebuild non-extractable keys. Refuses, with
 * `IdentityBundleError`, another holder's keys, a wrong kind, holder id or
 * identity id, and a tampered seal.
 */
export async function openHandedIdentity(p: {
  holder: Holder;
  recipient: HpkeRecipient;
  sealed: string;
  identityId: string;
}): Promise<IdentityKeys> {
  let plaintext: Uint8Array | undefined;
  try {
    plaintext = await openHandoff(p);
    return await identityFrom(plaintext, p.identityId);
  } catch {
    throw new IdentityBundleError();
  } finally {
    plaintext?.fill(0);
  }
}

export function encodeBase64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * Decode unpadded base64url. Refuses any character outside the alphabet and any
 * encoding that is not the canonical form of its bytes (non-zero trailing bits),
 * so one value has one text form.
 */
export function decodeBase64url(text: string): Uint8Array {
  if (!BASE64URL_RE.test(text) || text.length % 4 === 1) {
    throw new RelicFormatError('not base64url');
  }
  const padded = text
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(text.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  if (encodeBase64url(bytes) !== text) {
    throw new RelicFormatError('base64url is not canonical');
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Statement field rules. A rule returns the reason a value is refused, or
// undefined when it is valid.
// ---------------------------------------------------------------------------

type Rule = (value: unknown) => StatementCheck | undefined;

const HEX_ID: Rule = (value) => {
  if (typeof value !== 'string') return 'type';
  return HEX64_RE.test(value) ? undefined : 'format';
};

const RELIC_ID: Rule = (value) => {
  if (typeof value !== 'string') return 'type';
  return RELIC_ID_RE.test(value) ? undefined : 'format';
};

const FINGERPRINT_TYPED: Rule = (value) => {
  if (typeof value !== 'string') return 'type';
  return FINGERPRINT_RE.test(value) ? undefined : 'format';
};

const AT: Rule = integer(0);
const ACCESS_LEVEL: Rule = oneOf('view', 'comment', 'edit');
/** A JSON boolean. */
const BOOL: Rule = (value) => (typeof value === 'boolean' ? undefined : 'type');

const EMAIL: Rule = (value) => {
  if (typeof value !== 'string') return 'type';
  const canonical =
    normalizeEmail(value) === value &&
    EMAIL_SHAPE_RE.test(value) &&
    !CONTROL_RE.test(value) &&
    utf8(value).length <= 320;
  return canonical ? undefined : 'format';
};

/** A label is 1 to 64 UTF-8 bytes with no control characters. */
const LABEL: Rule = (value) => {
  if (typeof value !== 'string') return 'type';
  const bytes = utf8(value).length;
  return bytes < 1 || bytes > 64 || CONTROL_RE.test(value)
    ? 'format'
    : undefined;
};

const NONCE: Rule = base64urlBytes(32, 32);
/** The service challenge is opaque: the server issues it as hex today, and the format does not depend on that. */
const SERVICE_TOKEN: Rule = (value) => {
  if (typeof value !== 'string') return 'type';
  return /^[A-Za-z0-9_-]{1,64}$/.test(value) ? undefined : 'format';
};
const PUBLIC_KEY: Rule = base64urlBytes(65, 65, 0x04);
const CREDENTIAL_ID: Rule = base64urlBytes(1, 1023);
/** Exactly 16 bytes of base64url: a signing request's identifier. */
const REQUEST_ID: Rule = base64urlBytes(16, 16);
/** 1 to 20 named signers, each with an address and an identity or null. */
const SIGNER_LIST: Rule = (value) => {
  if (!Array.isArray(value)) return 'type';
  if (value.length < 1 || value.length > 20) return 'range';
  for (const entry of value as unknown[]) {
    if (!isPlainObject(entry)) return 'type';
    const keys = Object.keys(entry).sort();
    if (keys.length !== 2 || keys[0] !== 'email' || keys[1] !== 'identity_id') {
      return 'format';
    }
    const email = EMAIL(entry.email);
    if (email !== undefined) return email;
    const identity = nullable(HEX_ID)(entry.identity_id);
    if (identity !== undefined) return identity;
  }
  return undefined;
};

/** Ascending, unique, positive integers. Empty only when `nonEmpty` is false. */
function versionList(nonEmpty: boolean): Rule {
  return (value) => {
    if (!Array.isArray(value)) return 'type';
    if (nonEmpty && value.length === 0) return 'format';
    let previous = 0;
    for (const item of value as unknown[]) {
      const check = integer(1)(item);
      if (check !== undefined) return check;
      if ((item as number) <= previous) return 'order';
      previous = item as number;
    }
    return undefined;
  };
}

/** Sorted, unique, non-empty lowercase hex identifiers (the seal's recipient set). */
const SORTED_HEX_IDS: Rule = (value) => {
  if (!Array.isArray(value)) return 'type';
  if (value.length === 0) return 'format';
  let previous = '';
  for (const item of value as unknown[]) {
    const check = HEX_ID(item);
    if (check !== undefined) return check;
    if ((item as string) <= previous) return 'order';
    previous = item as string;
  }
  return undefined;
};

/** A string that is one of `allowed`. A declaration, so `ACCESS_LEVEL` can use it. */
function oneOf(...allowed: readonly string[]): Rule {
  return (value) => {
    if (typeof value !== 'string') return 'type';
    return allowed.includes(value) ? undefined : 'format';
  };
}

/** Exactly the literal `value`. */
function literal(expected: string): Rule {
  return (value) => (value === expected ? undefined : 'format');
}

/** A nullable field: null, or the rule. */
function nullable(rule: Rule): Rule {
  return (value) => (value === null ? undefined : rule(value));
}

/** Valid if any alternative is valid; otherwise the last alternative's reason. */
function either(...rules: readonly Rule[]): Rule {
  return (value) => {
    let last: StatementCheck | undefined = 'type';
    for (const rule of rules) {
      const check = rule(value);
      if (check === undefined) return undefined;
      last = check;
    }
    return last;
  };
}

/** A text pattern check for a string field. */
function text(pattern: RegExp): Rule {
  return (value) => {
    if (typeof value !== 'string') return 'type';
    return pattern.test(value) ? undefined : 'format';
  };
}

/** A safe integer no smaller than `min`. Floats are a type refusal. */
function integer(min: number): Rule {
  return (value) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value))
      return 'type';
    return value < min ? 'range' : undefined;
  };
}

/** Canonical base64url of between `min` and `max` bytes, optionally starting with a given byte. */
function base64urlBytes(min: number, max: number, firstByte?: number): Rule {
  return (value) => {
    if (typeof value !== 'string') return 'type';
    let bytes: Uint8Array;
    try {
      bytes = decodeBase64url(value);
    } catch {
      return 'format';
    }
    if (bytes.length < min || bytes.length > max) return 'format';
    if (firstByte !== undefined && bytes[0] !== firstByte) return 'format';
    return undefined;
  };
}

/** Every purpose a browser assertion may name. Typed so a new purpose cannot be left out. */
const BROWSER_PURPOSES: Readonly<Record<BrowserAssertionPurpose, true>> = {
  identity_register: true,
  identity_bind: true,
  identity_settings: true,
  access_request: true,
  grant: true,
  revoke: true,
  delete: true,
  device_approve: true,
  device_revoke: true,
  recovery_designate: true,
  owner_publish: true,
  relic_settings: true,
  public_copy: true,
  public_copy_settings: true,
  signing_request: true,
  signing_cancel: true,
  sign: true,
  link_edit: true,
  access_level: true,
  browser_approve: true,
  browser_revoke: true,
  device_authority: true,
  decide: true,
  sign_in: true,
};

/** A web origin: scheme and authority, with no path, query or trailing slash. */
const ORIGIN: Rule = text(/^https?:\/\/[^\s/?#]+$/);

const SPECS: { readonly [K in StatementKind]: Readonly<Record<string, Rule>> } =
  {
    identity_register: {
      at: AT,
      email: EMAIL,
      identity_id: HEX_ID,
      kem_public_key: PUBLIC_KEY,
      replaces: nullable(HEX_ID),
      sig_public_key: PUBLIC_KEY,
    },
    identity_bind: {
      at: AT,
      credential_id: CREDENTIAL_ID,
      identity_id: HEX_ID,
    },
    identity_settings: {
      access_log_retention_days: integer(1),
      at: AT,
      identity_id: HEX_ID,
    },
    access_request: {
      at: AT,
      relic_id: RELIC_ID,
      requester_identity_id: HEX_ID,
    },
    grant: {
      at: AT,
      fingerprint_typed: FINGERPRINT_TYPED,
      grantee_email: EMAIL,
      grantee_identity_id: HEX_ID,
      owner_identity_id: HEX_ID,
      relic_id: RELIC_ID,
      versions: versionList(true),
    },
    invite: {
      at: AT,
      expires_at: AT,
      invite_public_key: PUBLIC_KEY,
      invited_email: EMAIL,
      owner_identity_id: HEX_ID,
      relic_id: RELIC_ID,
      versions: versionList(true),
    },
    invite_claim: {
      at: AT,
      claimant_identity_id: HEX_ID,
      invite_id: HEX_ID,
      relic_id: RELIC_ID,
      versions: versionList(true),
    },
    revocation: {
      at: AT,
      grantee_identity_id: HEX_ID,
      owner_identity_id: HEX_ID,
      relic_id: RELIC_ID,
    },
    republish: {
      at: AT,
      owner_identity_id: HEX_ID,
      previous_version: integer(1),
      reason: literal('rekey'),
      relic_id: RELIC_ID,
    },
    delete: {
      at: AT,
      owner_identity_id: HEX_ID,
      relic_id: RELIC_ID,
      versions: either(literal('all'), versionList(true)),
    },
    device_cert: {
      at: AT,
      device_fingerprint_typed: FINGERPRINT_TYPED,
      device_id: HEX_ID,
      kem_public_key: PUBLIC_KEY,
      label: LABEL,
      not_after: AT,
      owner_identity_id: HEX_ID,
      sig_public_key: PUBLIC_KEY,
    },
    device_revocation: {
      at: AT,
      device_id: HEX_ID,
      owner_identity_id: HEX_ID,
    },
    recovery_designation: {
      at: AT,
      fingerprint_typed: nullable(FINGERPRINT_TYPED),
      owner_identity_id: HEX_ID,
      recovery_email: nullable(EMAIL),
      recovery_identity_id: nullable(HEX_ID),
    },
    seal: {
      access_epoch: integer(0),
      at: AT,
      ciphertext_sha256: HEX_ID,
      key_commitment: HEX_ID,
      owner_epoch: integer(0),
      recipient_key_ids: SORTED_HEX_IDS,
      relic_id: RELIC_ID,
      signer_id: HEX_ID,
      version: integer(1),
    },
    device_enroll: {
      at: AT,
      device_id: HEX_ID,
      label: LABEL,
    },
    device_request: {
      at: AT,
      body_sha256: HEX_ID,
      device_id: HEX_ID,
      method: text(/^[A-Z]+$/),
      nonce: NONCE,
      path: text(/^\/\S*$/),
    },
    owner_bind: {
      at: AT,
      device_id: HEX_ID,
      nonce: NONCE,
      owner_identity_id: HEX_ID,
      relic_id: RELIC_ID,
    },
    private_publish: {
      at: AT,
      challenge_nonce: SERVICE_TOKEN,
      device_id: HEX_ID,
      relic_id: RELIC_ID,
      ttl_days: nullable(integer(1)),
    },
    owner_publish: {
      at: AT,
      body_sha256: HEX_ID,
      challenge_nonce: SERVICE_TOKEN,
      owner_identity_id: HEX_ID,
      relic_id: RELIC_ID,
    },
    relic_settings: {
      at: AT,
      comments: BOOL,
      decisions: BOOL,
      lifetime: either(literal('keep'), literal('never'), integer(1)),
      notifications: BOOL,
      owner_identity_id: HEX_ID,
      relic_id: RELIC_ID,
      signing: BOOL,
      suggestions: BOOL,
    },
    public_copy: {
      at: AT,
      body_sha256: HEX_ID,
      ciphertext_sha256: HEX_ID,
      copy_id: RELIC_ID,
      key_commitment: HEX_ID,
      owner_identity_id: HEX_ID,
      relic_id: RELIC_ID,
      version: integer(1),
    },
    public_copy_settings: {
      at: AT,
      indexed: BOOL,
      owner_identity_id: HEX_ID,
      relic_id: RELIC_ID,
    },
    signing_request: {
      at: AT,
      ciphertext_sha256: HEX_ID,
      consent: literal(SIGN_CONSENT_ID),
      content_mac: HEX_ID,
      layout_sha256: HEX_ID,
      order: either(literal('parallel'), literal('sequential')),
      owner_identity_id: HEX_ID,
      relic_id: RELIC_ID,
      request_id: REQUEST_ID,
      require_opened: BOOL,
      signer_id: HEX_ID,
      signers: SIGNER_LIST,
      version: integer(1),
    },
    signing_cancel: {
      at: AT,
      owner_identity_id: HEX_ID,
      relic_id: RELIC_ID,
      request_id: REQUEST_ID,
      signer_id: HEX_ID,
    },
    signature: {
      at: AT,
      ciphertext_sha256: HEX_ID,
      consent: either(
        literal(SIGN_CONSENT_ID),
        literal(SIGN_CONSENT_BROWSER_ID)
      ),
      content_mac: HEX_ID,
      mark_sha256: HEX_ID,
      opened_receipt_sha256: nullable(HEX_ID),
      relic_id: RELIC_ID,
      request_id: REQUEST_ID,
      request_sha256: HEX_ID,
      signer_email: EMAIL,
      signer_identity_id: nullable(HEX_ID),
      signer_index: integer(0),
      version: integer(1),
    },
    link_grant: {
      at: AT,
      expires_at: nullable(AT),
      kem_public_key: PUBLIC_KEY,
      level: ACCESS_LEVEL,
      link_id: HEX_ID,
      owner_identity_id: HEX_ID,
      relic_id: RELIC_ID,
      sig_public_key: PUBLIC_KEY,
      signer_id: HEX_ID,
      versions: versionList(true),
    },
    link_revocation: {
      at: AT,
      link_id: HEX_ID,
      owner_identity_id: HEX_ID,
      relic_id: RELIC_ID,
      signer_id: HEX_ID,
    },
    access_level: {
      at: AT,
      level: ACCESS_LEVEL,
      owner_identity_id: HEX_ID,
      relic_id: RELIC_ID,
      subject_id: HEX_ID,
      subject_kind: oneOf('identity', 'invite', 'link'),
    },
    link_join: {
      at: AT,
      identity_id: HEX_ID,
      link_id: HEX_ID,
      relic_id: RELIC_ID,
    },
    editor_block: {
      at: AT,
      identity_id: HEX_ID,
      owner_identity_id: HEX_ID,
      relic_id: RELIC_ID,
    },
    edit_publish: {
      at: AT,
      base_version: integer(1),
      body_sha256: HEX_ID,
      editor_identity_id: HEX_ID,
      relic_id: RELIC_ID,
    },
    open_receipt: {
      at: AT,
      ciphertext_sha256: HEX_ID,
      key_commitment: HEX_ID,
      reader_identity_id: HEX_ID,
      relic_id: RELIC_ID,
      version: integer(1),
    },
    browser_enroll: {
      at: AT,
      browser_id: HEX_ID,
      label: LABEL,
    },
    browser_cert: {
      at: AT,
      browser_fingerprint: FINGERPRINT_TYPED,
      browser_id: HEX_ID,
      kem_public_key: PUBLIC_KEY,
      label: LABEL,
      owner_identity_id: HEX_ID,
      sig_public_key: PUBLIC_KEY,
    },
    browser_revocation: {
      at: AT,
      browser_id: HEX_ID,
      owner_identity_id: HEX_ID,
    },
    browser_assertion: {
      at: AT,
      browser_id: HEX_ID,
      challenge: NONCE,
      identity_id: HEX_ID,
      origin: ORIGIN,
      purpose: oneOf(...Object.keys(BROWSER_PURPOSES)),
    },
    device_authority: {
      at: AT,
      authorize_browsers: BOOL,
      device_id: HEX_ID,
      owner_identity_id: HEX_ID,
    },
  };

/**
 * Cross-field rules. A recovery designation either names all three parties or
 * removes the designation by nulling all three; a mix is refused.
 */
const CROSS_CHECKS: Partial<
  Record<
    StatementKind,
    (value: Record<string, unknown>) => StatementCheck | undefined
  >
> = {
  invite: (value) =>
    (value.expires_at as number) > (value.at as number) ? undefined : 'range',
  link_grant: (value) => {
    if (
      value.expires_at !== null &&
      (value.expires_at as number) <= (value.at as number)
    ) {
      return 'range';
    }
    // A machine's link secret passed through a transcript, so only the owner
    // identity can make an edit link.
    return value.level === 'edit' && value.signer_id !== value.owner_identity_id
      ? 'edit_signer'
      : undefined;
  },
  recovery_designation: (value) => {
    const nulls = [
      value.fingerprint_typed,
      value.recovery_email,
      value.recovery_identity_id,
    ].filter((field) => field === null).length;
    return nulls === 0 || nulls === 3 ? undefined : 'designation';
  },
  signing_request: (value) => {
    const signers = value.signers as readonly {
      readonly email: string;
      readonly identity_id: string | null;
    }[];
    const emails = signers.map((signer) => normalizeEmail(signer.email));
    if (new Set(emails).size !== emails.length) return 'signers';
    const identities = signers.flatMap((signer) =>
      signer.identity_id === null ? [] : [signer.identity_id]
    );
    if (new Set(identities).size !== identities.length) return 'signers';
    const anonymous = signers.filter(
      (signer) => signer.identity_id === null
    ).length;
    if (anonymous !== 0 && anonymous !== signers.length) return 'signers';
    if (value.require_opened === true && anonymous !== 0) {
      return 'require_opened';
    }
    return undefined;
  },
};

/** Every statement kind, in declaration order. */
export const STATEMENT_KINDS: readonly StatementKind[] = Object.keys(
  SPECS
) as StatementKind[];

// ---------------------------------------------------------------------------
// Internal helpers.
// ---------------------------------------------------------------------------

const P256 = { name: 'ECDH', namedCurve: 'P-256' } as const;
const P256_SIGN = { name: 'ECDSA', namedCurve: 'P-256' } as const;

function keyPairId(
  label: string,
  kemPub: Uint8Array,
  sigPub: Uint8Array
): Promise<string> {
  requireLength(kemPub, 65, 'KEM public key');
  requireLength(sigPub, 65, 'signature public key');
  return sha256(utf8(label), NUL, kemPub, sigPub).then(bytesToHex);
}

function relicVersionInfo(
  label: Uint8Array,
  relicId: string,
  version: number
): Uint8Array {
  if (!RELIC_ID_RE.test(relicId)) {
    throw new RelicFormatError(
      'relik id must be 26 characters of the alphabet'
    );
  }
  if (!Number.isSafeInteger(version) || version < 1 || version > 0xffff_ffff) {
    throw new RelicFormatError('version must be an integer from 1 to 2^32 - 1');
  }
  const versionBytes = new Uint8Array(4);
  new DataView(versionBytes.buffer).setUint32(0, version);
  return concat(label, NUL, utf8(relicId), versionBytes);
}

async function openWrap(p: {
  recipient: HpkeRecipient;
  relicId: string;
  version: number;
  enc: string;
  ct: string;
}): Promise<Uint8Array> {
  const enc = decodeBase64url(p.enc);
  const ct = decodeBase64url(p.ct);
  if (enc.length !== 65 || ct.length !== 32) {
    throw new RelicFormatError('wrap has the wrong length');
  }
  const aad = await kemKeyIdOf(p.recipient.publicKey);
  const key = await hpkeOpen({
    recipient: p.recipient,
    enc,
    info: relicVersionInfo(WRAP_LABEL, p.relicId, p.version),
    aad,
    ct,
  });
  if (key.length !== 16)
    throw new RelicFormatError('wrapped key is not 16 bytes');
  return key;
}

function bundleAad(
  identityId: string,
  rawCredentialId: Uint8Array
): Uint8Array {
  return concat(BUNDLE_LABEL, NUL, hex32(identityId), rawCredentialId);
}

interface Coordinates {
  readonly d: string;
  readonly x: string;
  readonly y: string;
}

function privateCoordinates(jwk: JsonWebKey): Coordinates {
  const { d, x, y } = jwk;
  if (typeof d !== 'string' || typeof x !== 'string' || typeof y !== 'string') {
    throw new RelicFormatError('private key export is incomplete');
  }
  return { d, x, y };
}

function coordinatesOf(value: unknown): Coordinates {
  if (!isPlainObject(value)) throw new IdentityBundleError();
  const { d, x, y } = value;
  if (typeof d !== 'string' || typeof x !== 'string' || typeof y !== 'string') {
    throw new IdentityBundleError();
  }
  for (const part of [d, x, y]) {
    if (decodeBase64url(part).length !== 32) throw new IdentityBundleError();
  }
  return { d, x, y };
}

/**
 * Open a key bundle and rebuild non-extractable private keys. Every failure,
 * including a wrong key or AAD, throws; callers map it to their own error.
 */
export async function openKeyPairs(
  key: CryptoKey,
  bundle: string,
  aad: Uint8Array
): Promise<BundledKeyPairs> {
  const plaintext = await decryptBundle(key, bundle, aad);
  try {
    return await keyPairsFrom(plaintext);
  } finally {
    plaintext.fill(0);
  }
}

async function decryptBundle(
  key: CryptoKey,
  bundle: string,
  aad: Uint8Array
): Promise<Uint8Array> {
  const sealed = decodeBase64url(bundle);
  if (sealed.length < 12 + 16) throw new IdentityBundleError();
  return new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: bufferSource(sealed.subarray(0, 12)),
        additionalData: bufferSource(aad),
        tagLength: 128,
      },
      key,
      bufferSource(sealed.subarray(12))
    )
  );
}

/** Parse a bundle's plaintext and import its keys as non-extractable. */
async function keyPairsFrom(plaintext: Uint8Array): Promise<BundledKeyPairs> {
  const payload: unknown = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(plaintext)
  );
  if (!isPlainObject(payload) || payload.v !== 1)
    throw new IdentityBundleError();
  const kemCoords = coordinatesOf(payload.kem);
  const sigCoords = coordinatesOf(payload.sig);
  const kemPublicKey = publicPoint(kemCoords);
  const sigPublicKey = publicPoint(sigCoords);
  return {
    kem: await importKeyPair(P256, ['deriveBits'], [], kemCoords, kemPublicKey),
    sig: await importKeyPair(
      P256_SIGN,
      ['sign'],
      ['verify'],
      sigCoords,
      sigPublicKey
    ),
    kemPublicKey,
    sigPublicKey,
  };
}

async function importKeyPair(
  algorithm: { readonly name: string; readonly namedCurve: string },
  privateUsages: KeyUsage[],
  publicUsages: KeyUsage[],
  coords: Coordinates,
  point: Uint8Array
): Promise<CryptoKeyPair> {
  return {
    privateKey: await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', d: coords.d, x: coords.x, y: coords.y },
      algorithm,
      false,
      privateUsages
    ),
    publicKey: await crypto.subtle.importKey(
      'raw',
      bufferSource(point),
      algorithm,
      false,
      publicUsages
    ),
  };
}

/** The SEC1 uncompressed point for a JWK's public coordinates. */
function publicPoint(coords: Coordinates): Uint8Array {
  return concat(
    Uint8Array.of(0x04),
    decodeBase64url(coords.x),
    decodeBase64url(coords.y)
  );
}

async function openBundle(
  kek: CryptoKey,
  bundle: string,
  identityId: string,
  rawCredentialId: Uint8Array
): Promise<IdentityKeys> {
  const plaintext = await decryptBundle(
    kek,
    bundle,
    bundleAad(identityId, rawCredentialId)
  );
  try {
    return await identityFrom(plaintext, identityId);
  } finally {
    plaintext.fill(0);
  }
}

/** The bundle's keys, refused unless their public halves hash to `identityId`. */
async function identityFrom(
  plaintext: Uint8Array,
  identityId: string
): Promise<IdentityKeys> {
  const keys = await keyPairsFrom(plaintext);
  if (
    (await identityIdOf(keys.kemPublicKey, keys.sigPublicKey)) !== identityId
  ) {
    throw new IdentityBundleError();
  }
  return { ...keys, identityId };
}

function handoffInfo(identityId: string, holder: Holder): Uint8Array {
  return concat(
    HANDOFF_LABEL,
    NUL,
    hex32(identityId),
    utf8(holder.kind),
    NUL,
    hex32(holder.id)
  );
}

async function openHandoff(p: {
  holder: Holder;
  recipient: HpkeRecipient;
  sealed: string;
  identityId: string;
}): Promise<Uint8Array> {
  const bytes = decodeBase64url(p.sealed);
  // Copies, so a recipient's `dh` that reads `peer.buffer` sees only the point.
  return hpkeOpen({
    recipient: p.recipient,
    enc: bytes.slice(0, 65),
    ct: bytes.slice(65),
    info: handoffInfo(p.identityId, p.holder),
    aad: await kemKeyIdOf(p.holder.kemPublicKey),
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(object: object, key: string): boolean {
  return Object.hasOwn(object, key);
}

function requireLength(bytes: Uint8Array, length: number, what: string): void {
  if (bytes.length !== length) {
    throw new RelicFormatError(`${what} must be ${length} bytes`);
  }
}

function hex32(hex: string): Uint8Array {
  if (!HEX64_RE.test(hex)) {
    throw new RelicFormatError(
      'identity id must be 64 lowercase hex characters'
    );
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
    ''
  );
}

async function sha256(...parts: Uint8Array[]): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.digest('SHA-256', bufferSource(concat(...parts)))
  );
}

function bufferSource(bytes: Uint8Array): ArrayBuffer {
  // Copies exactly this view's bytes, so a subarray or a Node Buffer passes its own content.
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
