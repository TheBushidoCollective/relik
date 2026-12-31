/**
 * RFC 9457 problem details.
 *
 * One taxonomy, one set of codes, for every caller (`spec/service.md` 1.1).
 * The publishing client and a browser reach the same endpoints, and a
 * taxonomy that varies by caller is a bug generator.
 *
 * `type` is generated from `code` through one table, so the two can never
 * disagree. Clients branch on `code`; the bare status is what every
 * status-only surface reads, which is why `413` beats `422` for an oversized
 * declared object even though `422` fits the letter better.
 */
import type { CoverValidationFailure } from '@relic/format/cover';
import {
  SHARING_PROBLEM_STATUS,
  type SharingProblemCode,
} from '@relic/format/private';

/** Every code the app server can emit. */
export type ProblemCode =
  | 'invalid_error_report'
  | 'error_report_rate_limited'
  // The twelve cases (`spec/service.md` 1.1)
  | 'relic_not_found'
  | 'relic_expired'
  | 'relic_removed'
  | 'relic_never_published'
  | 'size_over_cap'
  | 'publish_rate_limited'
  | 'mint_rate_limited'
  | 'download_cap_exhausted'
  | 'service_paused'
  | 'invalid_publish_metadata'
  // The grant-time refusals `format.md` obliges (`spec/service.md` 1.6)
  | 'invalid_relic_id'
  | 'relic_id_collision'
  | 'relic_not_yet_published'
  | 'invalid_challenge_nonce'
  // Mint-time validation for the optional historical version selector.
  | 'invalid_relic_version'
  // The one bearer credential the public surface ever checks. Republishing
  // is authorized by possession of the publish token, not by an account,
  // and a wrong or missing token is an authorization failure rather than a
  // malformed request.
  | 'invalid_publish_token'
  // Comments. A comment body is ciphertext the server cannot read, so the
  // only thing it can validate is that the transport encoding is what it
  // claims to be. `format.md` 3.13 puts the caps in `@relic/format`, before
  // encryption, so re-checking a plaintext length here is impossible by
  // construction rather than merely redundant.
  | 'invalid_comment'
  | 'comments_closed'
  | 'invalid_settings'
  | 'settings_rate_limited'
  | 'signing_closed'
  | 'signing_rate_limited'
  | 'invalid_signing_request'
  | 'signing_request_not_found'
  | 'signing_request_closed'
  | 'signing_in_progress'
  | 'version_locked'
  | 'signing_digest_mismatch'
  | 'signing_content_mismatch'
  | 'signing_requires_reader'
  | 'not_a_signer'
  | 'already_signed'
  | 'signing_not_your_turn'
  | 'signer_without_access'
  | 'signer_identity_changed'
  | 'signing_open_required'
  | 'receipt_not_served'
  | 'invalid_receipt'
  | 'invalid_signature'
  | 'certificate_not_ready'
  | 'comment_not_found'
  // A commenter may delete their own comment and no one else's. The operator
  // path is the abuse surface, not this one.
  | 'comment_forbidden'
  // A patch that carries neither an edit nor a resolution has nothing to
  // apply, and saying so is cheaper than a silent 204 that changed nothing.
  | 'nothing_to_change'
  // Magic-link session. A dead or spent link is not a malformed request.
  | 'invalid_session'
  | 'auth_rate_limited'
  | 'invalid_cover'
  | 'cover_version_stale'
  | 'share_rate_limited'
  | 'invalid_share'
  | 'share_limit_reached'
  | 'share_unavailable'
  | 'invalid_share_proof'
  | 'sign_in_required'
  | 'decision_requires_reader'
  | 'invalid_decision'
  | 'decision_unavailable'
  | 'decision_digest_mismatch'
  | 'decision_rate_limited'
  | 'passkey_required'
  | 'passkey_assertion_required'
  | 'invalid_passkey'
  | 'passkey_verification_failed'
  | 'passkey_rate_limited'
  | 'passkey_sign_in_failed'
  | 'passkey_fresh_link_required'
  // Typed sign-in code. Every failure is one answer, so the endpoint cannot
  // tell anybody whether a code exists, expired, was spent, or was guessed
  // too often.
  | 'invalid_sign_in_code'
  | 'sign_in_code_failed'
  // Private shares (`docs/plans/private-shares` 4.8). Each code answers one
  // refusal the routes in 4.7 name; none reveals whether a key, grant or
  // address exists beyond what the caller was already told.
  | 'private_access_denied'
  | 'passkey_not_bound'
  | 'private_policy_violation'
  | 'identity_required'
  | 'identity_changed'
  | 'identity_exists'
  | 'invalid_identity'
  | 'invalid_statement'
  | 'private_rate_limited'
  | 'publish_identity_required'
  | 'owner_required'
  | 'owner_exists'
  | 'fingerprint_mismatch'
  | 'grant_stale_version'
  | 'grant_exists'
  | 'invite_not_found'
  | 'invite_claimed'
  | 'invite_expired'
  | 'invite_revoked'
  | 'invite_limit_reached'
  | 'mail_failed'
  | 'recipients_changed'
  | 'version_conflict'
  | 'private_seal_required'
  | 'invalid_seal'
  | 'seal_digest_mismatch'
  | 'invalid_wrap'
  | 'device_not_found'
  | 'device_revoked'
  | 'invalid_device'
  | 'device_enrollment_expired'
  | 'version_deleted'
  | 'cannot_delete_current_version'
  | 'request_not_found'
  | 'request_limit_reached'
  | 'grant_not_found'
  // Authorized browsers (`docs/plans/authorized-browsers` 3.4).
  | 'browser_auth_unavailable'
  | 'browser_not_found'
  | 'browser_revoked'
  | 'browser_sign_in_failed'
  | 'invalid_browser'
  | 'browser_authority_required'
  | 'browser_limit_reached'
  | 'device_revocations_required'
  // Sharing links (`docs/plans/sharing-links` D6).
  | SharingProblemCode
  // Public copies (`docs/plans/public-copy` 3.3).
  | 'public_copies_disabled'
  | 'invalid_public_copy'
  | 'public_copy_limit'
  | 'public_copy_unsupported'
  | 'public_key_unavailable'
  // Shared state (`docs/plans/shared-state` 3.4).
  | 'invalid_state'
  | 'state_closed'
  | 'state_full'
  | 'state_version_stale'
  | 'state_rate_limited'
  | 'state_busy'
  | 'state_reset'
  | 'state_account_changed';

const STATUS: Readonly<Record<ProblemCode, number>> = {
  invalid_error_report: 400,
  error_report_rate_limited: 429,
  relic_not_found: 404,
  relic_expired: 410,
  relic_removed: 410,
  relic_never_published: 410,
  size_over_cap: 413,
  publish_rate_limited: 429,
  mint_rate_limited: 429,
  download_cap_exhausted: 410,
  service_paused: 503,
  invalid_publish_metadata: 400,
  invalid_relic_id: 400,
  relic_id_collision: 409,
  relic_not_yet_published: 409,
  invalid_challenge_nonce: 409,
  invalid_relic_version: 400,
  invalid_publish_token: 403,
  invalid_comment: 400,
  comments_closed: 409,
  invalid_settings: 400,
  settings_rate_limited: 429,
  signing_closed: 409,
  signing_rate_limited: 429,
  invalid_signing_request: 400,
  signing_request_not_found: 404,
  signing_request_closed: 409,
  signing_in_progress: 409,
  version_locked: 409,
  signing_digest_mismatch: 409,
  signing_content_mismatch: 409,
  signing_requires_reader: 403,
  not_a_signer: 403,
  already_signed: 409,
  signing_not_your_turn: 409,
  signer_without_access: 409,
  signer_identity_changed: 409,
  signing_open_required: 409,
  receipt_not_served: 409,
  invalid_receipt: 400,
  invalid_signature: 400,
  certificate_not_ready: 409,
  comment_not_found: 404,
  comment_forbidden: 403,
  nothing_to_change: 400,
  invalid_session: 401,
  auth_rate_limited: 429,
  invalid_cover: 400,
  cover_version_stale: 409,
  share_rate_limited: 429,
  invalid_share: 400,
  share_limit_reached: 409,
  share_unavailable: 409,
  invalid_share_proof: 403,
  sign_in_required: 401,
  decision_requires_reader: 403,
  invalid_decision: 400,
  decision_unavailable: 409,
  decision_digest_mismatch: 409,
  decision_rate_limited: 429,
  passkey_required: 409,
  passkey_assertion_required: 409,
  invalid_passkey: 400,
  passkey_verification_failed: 403,
  passkey_rate_limited: 429,
  passkey_sign_in_failed: 401,
  passkey_fresh_link_required: 401,
  invalid_sign_in_code: 400,
  sign_in_code_failed: 401,
  private_access_denied: 403,
  passkey_not_bound: 409,
  private_policy_violation: 400,
  identity_required: 409,
  identity_changed: 409,
  identity_exists: 409,
  invalid_identity: 400,
  invalid_statement: 400,
  private_rate_limited: 429,
  publish_identity_required: 401,
  owner_required: 403,
  owner_exists: 409,
  fingerprint_mismatch: 409,
  grant_stale_version: 409,
  grant_exists: 409,
  invite_not_found: 404,
  invite_claimed: 409,
  invite_expired: 410,
  invite_revoked: 410,
  invite_limit_reached: 409,
  mail_failed: 503,
  recipients_changed: 409,
  version_conflict: 409,
  private_seal_required: 409,
  invalid_seal: 400,
  seal_digest_mismatch: 409,
  invalid_wrap: 400,
  device_not_found: 404,
  device_revoked: 403,
  invalid_device: 400,
  device_enrollment_expired: 410,
  version_deleted: 410,
  cannot_delete_current_version: 409,
  request_not_found: 404,
  request_limit_reached: 409,
  grant_not_found: 404,
  browser_auth_unavailable: 403,
  browser_not_found: 404,
  browser_revoked: 401,
  browser_sign_in_failed: 401,
  invalid_browser: 400,
  browser_authority_required: 403,
  browser_limit_reached: 409,
  device_revocations_required: 409,
  ...SHARING_PROBLEM_STATUS,
  public_copies_disabled: 403,
  invalid_public_copy: 400,
  public_copy_limit: 409,
  public_copy_unsupported: 409,
  public_key_unavailable: 503,
  invalid_state: 400,
  state_closed: 409,
  state_full: 409,
  state_version_stale: 409,
  state_rate_limited: 429,
  state_busy: 503,
  state_reset: 409,
  state_account_changed: 409,
};

/** `title` SHOULD NOT change from occurrence to occurrence, per RFC 9457. */
const TITLE: Readonly<Record<ProblemCode, string>> = {
  invalid_error_report: 'Invalid error report',
  error_report_rate_limited: 'Too many error reports',
  relic_not_found: 'No such relik',
  relic_expired: 'Relik expired',
  relic_removed: 'Relik removed',
  relic_never_published: 'Relik was never published',
  size_over_cap: 'Declared size is over the cap',
  publish_rate_limited: 'Too many publishes',
  mint_rate_limited: 'Too many requests',
  download_cap_exhausted: 'Download cap exhausted',
  service_paused: 'Service paused',
  invalid_publish_metadata: 'Invalid publish metadata',
  invalid_relic_id: 'Invalid relik id',
  relic_id_collision: 'Relik id already exists',
  relic_not_yet_published: 'Relik is still uploading',
  invalid_challenge_nonce: 'Challenge nonce is dead',
  invalid_relic_version: 'Invalid relik version',
  invalid_publish_token: 'Publish token is missing or wrong',
  invalid_comment: 'Invalid comment',
  comments_closed: 'Comments are closed',
  invalid_settings: 'Invalid settings',
  settings_rate_limited: 'Too many settings requests',
  signing_closed: 'Signing is closed',
  signing_rate_limited: 'Too many signing requests',
  invalid_signing_request: 'Invalid signing request',
  signing_request_not_found: 'No such signing request',
  signing_request_closed: 'Signing request is closed',
  signing_in_progress: 'Signing is in progress',
  version_locked: 'This version is locked',
  signing_digest_mismatch: 'The stored version does not match',
  signing_content_mismatch: 'The content does not match',
  signing_requires_reader: 'Signing requires a reader',
  not_a_signer: 'Not a signer',
  already_signed: 'Already signed',
  signing_not_your_turn: 'Not your turn to sign',
  signer_without_access: 'Signer does not have access',
  signer_identity_changed: 'Signer identity changed',
  signing_open_required: 'Open this version before signing',
  receipt_not_served: 'The key was not served',
  invalid_receipt: 'Invalid receipt',
  invalid_signature: 'Invalid signature',
  certificate_not_ready: 'Certificate is not ready',
  comment_not_found: 'No such comment',
  comment_forbidden: 'Not your comment',
  nothing_to_change: 'Nothing to change',
  invalid_session: 'Sign-in link is dead or already used',
  auth_rate_limited: 'Too many sign-in requests',
  invalid_cover: 'Invalid cover image',
  cover_version_stale: 'Cover is for a version that is no longer current',
  share_rate_limited: 'Too many share requests',
  invalid_share: 'Invalid share request',
  share_limit_reached: 'Share list is full',
  share_unavailable: 'Share unavailable',
  invalid_share_proof: 'Invalid share proof',
  sign_in_required: 'Sign-in required',
  decision_requires_reader:
    'A decision needs a signed-in reader, never the publish token',
  invalid_decision: 'Invalid decision request',
  decision_unavailable: 'Decisions are not open on this relik',
  decision_digest_mismatch:
    'The stored version is not the version this page shows',
  decision_rate_limited: 'Too many decision requests',
  passkey_required: 'No passkey is registered for this address',
  passkey_assertion_required: 'Adding a passkey needs one you already have',
  invalid_passkey: 'Invalid passkey payload',
  passkey_verification_failed: 'Passkey did not verify',
  passkey_rate_limited: 'Too many passkey requests',
  passkey_sign_in_failed: 'Passkey sign-in did not work',
  passkey_fresh_link_required:
    'Adding a first passkey needs a fresh sign-in from an email',
  invalid_sign_in_code: 'Invalid sign-in code payload',
  sign_in_code_failed: 'Sign-in code did not work',
  private_access_denied: 'You do not have access to this relik',
  passkey_not_bound: 'That passkey no longer holds your private-share key',
  private_policy_violation: 'Private reliks do not allow that',
  identity_required: 'Set up a private-share key first',
  identity_changed: 'The private-share identity changed',
  identity_exists: 'This address already has a private-share key',
  invalid_identity: 'Invalid private-share key payload',
  invalid_statement: 'Invalid signed statement',
  private_rate_limited: 'Too many private-share requests',
  publish_identity_required: 'Publishing needs a verified owner',
  owner_required: "Only the relik's owner can do that",
  owner_exists: 'This relik already has an owner',
  fingerprint_mismatch: 'The fingerprint does not match',
  grant_stale_version: 'A newer version exists',
  grant_exists: 'This person can already read this relik',
  invite_not_found: 'No such invitation',
  invite_claimed: 'This invitation was already used',
  invite_expired: 'This invitation expired',
  invite_revoked: 'This invitation was withdrawn',
  invite_limit_reached: 'This relik has too many open invitations',
  mail_failed: 'The email could not be sent',
  recipients_changed: 'Who can read this relik changed',
  version_conflict: 'The relik changed while this was in progress',
  private_seal_required: 'This version needs its seal',
  invalid_seal: 'Invalid seal',
  seal_digest_mismatch: 'The seal does not match the stored version',
  invalid_wrap: 'Invalid wrapped key',
  device_not_found: 'No such device',
  device_revoked: 'This device was revoked',
  invalid_device: 'Invalid device payload',
  device_enrollment_expired: 'Device enrollment expired',
  version_deleted: 'This version was deleted',
  cannot_delete_current_version:
    'Delete the whole relik to remove its current version',
  request_not_found: 'No such access request',
  grant_not_found: 'No such grant',
  browser_auth_unavailable:
    'Authorized browsers are not available for this address',
  browser_not_found: 'No such authorized browser',
  browser_revoked: 'This browser was removed',
  browser_sign_in_failed: 'Browser sign-in did not work',
  invalid_browser: 'Invalid authorized browser payload',
  browser_authority_required: 'This machine may not authorize browsers',
  browser_limit_reached: 'This address has too many authorized browsers',
  device_revocations_required:
    'Sign the revocation of every machine this removes',
  link_not_found: 'No such link',
  link_revoked: 'This link was turned off',
  link_expired: 'This link expired',
  link_limit: 'This relik already has too many links',
  link_full: 'This link cannot take any more editors',
  level_required: 'Your access does not allow this',
  sharing_unavailable: 'Sharing links are not available for this address',
  link_publish_closed: 'New link reliks can no longer be published',
  client_outdated: 'This publishing client is out of date',
  version_moved: 'Someone else published a newer version',
  request_limit_reached: 'This relik has too many pending requests',
  public_copies_disabled: 'Public copies are not available for this address',
  invalid_public_copy: 'Invalid public copy request',
  public_copy_limit: 'This relik already has too many public copies',
  public_copy_unsupported: 'A public copy does not support this',
  public_key_unavailable: 'The key for this public copy is unavailable',
  invalid_state: 'Invalid saved value request',
  state_closed: 'Saving is closed on this relik',
  state_full: 'This relik cannot hold any more saved values',
  state_version_stale: 'A newer version exists',
  state_rate_limited: 'Too many saved value requests',
  state_busy: 'Saved values are busy, try again',
  state_reset: 'Saved values were cleared',
  state_account_changed: 'You are signed in as someone else',
};

/**
 * The whole way through, not a summary: relic-mcp clients older than publisher
 * identity print this text verbatim and nothing else.
 */
export const PUBLISH_IDENTITY_DETAIL =
  'Publishing needs a verified owner. Nothing was uploaded. In relic-mcp: ' +
  '1. Update the Relik plugin, or use relic-mcp 0.26.1 or later, and restart ' +
  'your agent. If this machine is already approved, that is all. ' +
  '2. Otherwise call relic_enroll_device and open the link it returns. ' +
  '3. Sign in, set up your passkey if asked, type the device fingerprint and ' +
  'approve. 4. Call relic_confirm_device with the owner fingerprint shown. ' +
  'You do this once per machine. In a browser, sign in on the publish page.';

/** A republish by somebody else. It never names the owner. */
export const OWNER_MISMATCH_DETAIL =
  'This relik belongs to a different owner than the one this machine is ' +
  'approved for. Nothing was uploaded.';

export interface ProblemExtensions {
  readonly settings_check?: 'shape' | 'unknown_key' | 'type' | 'lifetime';
  readonly signing_check?: string;
  readonly receipt_check?: string;
  readonly request_id?: string;
  readonly signer_email?: string;
  readonly signer_index?: number;
  readonly locked_version?: number;
  readonly relic_id?: string;
  readonly id_validation_failure?: 'alphabet' | 'length' | 'reserved';
  readonly retry_after_seconds?: number;
  readonly size_limit_bytes?: number;
  readonly declared_size_bytes?: number;
  readonly size_basis?: 'plaintext' | 'ciphertext';
  readonly download_cap?: number;
  readonly report_url?: string;
  readonly comment_id?: string;
  readonly cover_validation_failure?: CoverValidationFailure;
  readonly current_version?: number;
  /** Saved values' clear count, on `state_reset`. */
  readonly reset?: number;
  readonly grantee_identity_id?: string;
  readonly reason?: string;
  readonly email?: string;
  /** Grantee identities whose grants this call already applied before it was refused. */
  readonly granted?: readonly string[];
  readonly share_limit?: number;
  readonly shared_count?: number;
  readonly share_max_per_call?: number;
  readonly version?: number;
  readonly version_digest?: string;
  readonly passkey_check?: string;
  readonly policy_check?:
    | 'title'
    | 'cover'
    | 'ttl'
    | 'owner_email'
    | 'share_verifier'
    | 'share_proof'
    | 'version';
  readonly identity_check?: string;
  readonly index?: number;
  readonly statement_check?: string;
  /** The level a `level_required` refusal asked for. */
  readonly needs?: 'view' | 'comment' | 'edit' | 'owner';
  readonly seal_check?: string;
  readonly device_check?: string;
  readonly browser_check?: string;
  /** The machines whose `device_revocation` a removal is missing. */
  readonly device_ids?: readonly string[];
  readonly access_epoch?: number;
  readonly owner_epoch?: number;
  readonly copy_check?:
    | 'shape'
    | 'size'
    | 'empty'
    | 'title'
    | 'cover'
    | 'key'
    | 'token';
}

export interface ProblemOptions extends ProblemExtensions {
  readonly detail?: string;
}

export class ProblemError extends Error {
  override readonly name = 'ProblemError';
  constructor(
    readonly code: ProblemCode,
    readonly options: ProblemOptions = {}
  ) {
    super(options.detail ?? TITLE[code]);
  }

  get status(): number {
    return STATUS[this.code];
  }
}

export function statusFor(code: ProblemCode): number {
  return STATUS[code];
}

/**
 * `instance` carries an occurrence id, which is the entire point of the
 * member. The request path fails on its face: every failure on one relic has
 * the identical path, so spending `instance` on it throws away the one member
 * designed to join a support report to a log line.
 */
export function newOccurrenceId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface RenderedProblem {
  readonly body: Record<string, unknown>;
  readonly status: number;
  readonly occurrenceId: string;
}

export function renderProblem(
  error: ProblemError,
  serviceOrigin: string,
  occurrenceId: string = newOccurrenceId()
): RenderedProblem {
  const base = serviceOrigin.replace(/\/$/, '');
  const body: Record<string, unknown> = {
    type: `${base}/problems/${error.code}`,
    title: TITLE[error.code],
    status: error.status,
    detail: error.options.detail ?? TITLE[error.code],
    instance: `${base}/problems/occurrences/${occurrenceId}`,
    code: error.code,
  };

  for (const [key, value] of Object.entries(error.options)) {
    if (key === 'detail' || value === undefined) continue;
    body[key] = value;
  }

  return { body, status: error.status, occurrenceId };
}

export function problemResponse(
  error: ProblemError,
  serviceOrigin: string,
  occurrenceId?: string
): Response {
  const rendered = renderProblem(error, serviceOrigin, occurrenceId);
  const headers: Record<string, string> = {
    'content-type': 'application/problem+json',
    // The viewing origin sends this on every response (`format.md` section 0):
    // the relic id appears in the origin's own Referer otherwise.
    'referrer-policy': 'no-referrer',
    'x-robots-tag': 'noindex',
  };

  // `Retry-After` stays authoritative; the extension member mirrors it.
  if (error.options.retry_after_seconds !== undefined) {
    headers['retry-after'] = String(error.options.retry_after_seconds);
  }

  return new Response(JSON.stringify(rendered.body), {
    status: rendered.status,
    headers,
  });
}
