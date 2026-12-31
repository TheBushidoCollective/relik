/**
 * Private relics, as relic-mcp publishes and maintains them.
 *
 * A private relic's link carries no key. Each version has its own content
 * key, and that key is wrapped (HPKE) to every reader who may open the
 * version: the owner, the owner's certified devices, the recovery recipient,
 * and each grantee. relic-mcp is one of those devices, so it can publish
 * and republish without a passkey tap.
 *
 * What relic-mcp will wrap to is decided here, not by the service. Every
 * recipient is verified against the owner identity this machine pinned at
 * enrollment before a single key is wrapped. A grant the owner did not sign,
 * a key that does not hash to its identity, an uncertified device, and an
 * unsigned recovery designation are each refused. Nothing in this module
 * returns a content key, a publish token, or a wrapped key to a caller.
 */

import {
  decodeKey,
  deriveRendererClass,
  encodeKey,
  encryptRelic,
  encryptRelicParts,
  generateKey,
  generateRelicId,
  guessMimetype,
  isValidRelicId,
  linkUrl,
  normalizeEmail,
  normalizeTitle,
  type RendererClass,
} from '@relic/format';
import type { CoverOutcome, CoverReport } from '@relic/format/cover';
import {
  type AccessLevel,
  decodeBase64url,
  editorAdmits,
  formatFingerprint,
  identityFingerprint,
  identityIdOf,
  fingerprintsEqual,
  type IdentityPublicKeys,
  keyCommitment,
  LinkVerificationError,
  type OwnerSignerJSON,
  parseStatement,
  type RosterMark,
  rosterAdmits,
  sealOwnerTitle,
  type SignedOwnerStatementJSON,
  type SignedStatementBody,
  type SignedStatementJSON,
  statementBytes,
  type StatementMap,
  unwrapVersionKey,
  verifyEditorBlock,
  verifyEditorRestore,
  verifyLinkGrant,
  verifyLinkJoin,
  verifyLinkRevocation,
  verifySignedStatement,
  verifyStatement,
  wrapVersionKey,
  type WrapJSON,
  type SealJSON,
} from '@relic/format/private';
import { deriveStateKeys, stateCarryEntries } from '@relic/format/state';
import {
  admittedDevices,
  assertOwnerPin,
  type DeviceEntry,
  type DeviceOwner,
  type DeviceSigner,
  deviceSigner,
  expectEpoch,
  expectRecord,
  expectString,
  fetchDeviceContext,
  freshNonce,
  grantKey,
  loadDeviceEntry,
  observeOwnerState,
  parseSharing,
  partyIdentity,
  sha256Hex,
  type SharingCapability,
  signDeviceRequest,
  signDeviceStatement,
  signedBodyOf,
  verifyDeviceCert,
  verifyDeviceList,
  verifyDesignationAnswer,
  type VerifiedReader,
} from './device.ts';
import { encryptPreparedFolder, FolderContentError } from './folder-content.ts';
import {
  folderDefaultBytes,
  folderReport,
  prepareFolderPublish,
} from './folder-publish-source.ts';
import type { FolderReport } from './folder-publish-source.ts';
import { buildProgramArchive, isOtioBundleName } from './program/build.ts';
import type { ProgramReport } from './program/report.ts';
import {
  NOT_A_RELIC_ID,
  contentDigest,
  lookupPublishedSource,
  postJson,
  PublishError,
  type PublishDeps,
  putContainer,
  readSource,
  renderPreviewCover,
  ServerRefusal,
  uploadPreviewCover,
} from './publish.ts';
import {
  enrollmentStep,
  explainPublisherRefusal,
  postAsPublisher,
} from './publisher.ts';
import { fetchStateList } from './state-list.ts';
import {
  isPlainObject,
  type LinkState,
  loadLinkInventory,
  loadPrivateInventory,
  loadPrivatePublishState,
  loadPublishInventory,
  loadPublishState,
  type PrivatePublishState,
  savePrivatePublishState,
} from './state.ts';
import {
  buildCachedFormat,
  nextVersionFormats,
  saveCachedVersionFormat,
  versionFormatFor,
  withVersionFormat,
} from './suggestion-format.ts';
import { prepareZipPublish } from './zip-source.ts';

/** Attempts at a seal before a recipients change is reported rather than retried forever. */
const SEAL_ATTEMPTS = 3;

export interface PrivatePublishInput {
  readonly path: string;
  readonly filename?: string | undefined;
  readonly title?: string | undefined;
  readonly ttl_days?: number | undefined;
  readonly cover?: boolean | undefined;
  readonly force_new?: boolean | undefined;
  readonly decisions?: boolean | undefined;
  readonly open_first?: string | undefined;
  readonly expand?: boolean | undefined;
  /** A link to make once published. Refused here, before upload, when links are off. */
  readonly link?: 'view' | 'comment' | undefined;
  /** Show this relik's title and cover in link previews. Both are unencrypted. */
  readonly link_preview?: boolean | undefined;
}

export interface PrivateRepublishInput {
  readonly relic_id: string;
  /** Publish over a version another person published since this machine's last one. */
  readonly replace_newer?: boolean | undefined;
  readonly path: string;
  readonly filename?: string | undefined;
  readonly title?: string | undefined;
  readonly ttl_days?: number | undefined;
  readonly cover?: boolean | undefined;
  readonly notify?: boolean | undefined;
  readonly decisions?: boolean | undefined;
  readonly open_first?: string | undefined;
  readonly expand?: boolean | undefined;
}

/** A recipient as the output shows it: public facts only. */
export interface PrivateRecipientOutput {
  readonly kind: VerifiedReader['kind'];
  readonly email?: string | undefined;
  readonly label?: string | undefined;
  readonly fingerprint: string;
}

/** A share link as a publish result names it. `url` is the credential. */
export interface PrivateLinkResult {
  readonly url: string;
  readonly link_id: string;
  readonly level: 'view' | 'comment';
  readonly expires_at: string | null;
}

/** A live link a new version was wrapped to. Its URL does not change. */
export interface CarriedLink {
  readonly link_id: string;
  readonly level: AccessLevel;
  readonly expires_at: string | null;
}

export interface PrivatePublishResult {
  readonly access: 'private';
  /** The share link made with this publish, or null. */
  readonly link: PrivateLinkResult | null;
  /** Why a requested link was not made. The relik is published either way. */
  readonly link_error?:
    | { readonly code: string; readonly message: string }
    | undefined;
  /** The preview title and cover, present only with `link_preview`. */
  readonly title?: string | undefined;
  readonly cover?: CoverReport | undefined;
  /** The program: rendered per timeline, or focus-only with the reasons. */
  readonly program?: ProgramReport | undefined;
  /** The keyless link. It is the relic's origin and id, never a fragment. */
  readonly url: string;
  readonly relic_id: string;
  readonly version: number;
  readonly version_digest: string;
  readonly relic_expires_at: string | null;
  readonly renderer_class: RendererClass;
  readonly filename: string;
  readonly resolved_path: string;
  readonly report_url: string;
  readonly disclosure_url: string;
  readonly owner: { readonly email: string; readonly fingerprint: string };
  readonly recipients: readonly PrivateRecipientOutput[];
  readonly shape: 'file' | 'folder';
  readonly folder?: FolderReport | undefined;
}

export interface PrivateRepublishResult {
  readonly access: 'private';
  readonly relic_id: string;
  readonly version: number;
  readonly version_digest: string;
  readonly relic_expires_at: string | null;
  readonly renderer_class: RendererClass;
  readonly filename: string;
  readonly resolved_path: string;
  readonly report_url: string;
  readonly disclosure_url: string;
  readonly notify: boolean;
  /** False when saved values were not carried onto this version. */
  readonly state_carried: boolean;
  readonly recipients: readonly PrivateRecipientOutput[];
  readonly links: readonly CarriedLink[];
  readonly program?: ProgramReport | undefined;
  readonly shape: 'file' | 'folder';
  readonly folder?: FolderReport | undefined;
}

/** The device, its signer and the owner it is certified by, after the enrollment check. */
export interface DeviceSession {
  readonly entry: DeviceEntry;
  readonly signer: DeviceSigner;
  readonly pin: DeviceOwner;
}

/** One verified view of who may read the relic at a version, and the epochs it was taken at. */
export interface Snapshot {
  readonly version: number;
  /** The newest sealed version, or undefined when the service does not say. */
  readonly sealedVersion?: number | undefined;
  /** Every sealed, undeleted version, or undefined when the service does not say. */
  readonly sealedVersions?: readonly number[] | undefined;
  readonly accessEpoch: number;
  readonly ownerEpoch: number;
  readonly readers: readonly VerifiedReader[];
  /** Every link this answer carries, turned-off and expired ones included. */
  readonly links: readonly ServedLink[];
}

/** One link the service named, after its owner-signed statements verified. */
export interface ServedLink {
  readonly linkId: string;
  readonly level: AccessLevel;
  readonly status: 'live' | 'revoked' | 'expired';
  /** The grant's signed time. */
  readonly at: number;
  readonly expiresAt: number | null;
  /** The roster mark this answer proves for the link. */
  readonly mark: RosterMark;
  /** The link's wrap target. Only a `live` link is one. */
  readonly reader: VerifiedReader;
  /** The service's own notes on the link, shown and never trusted. */
  readonly createdAt: string | null;
  readonly createdBy: string | null;
  readonly lastOpenedAt: string | null;
  readonly memberEmails: readonly string[];
}

/** The owner identity's public keys, as this machine pinned them. */
function pinnedOwnerKeys(pin: DeviceOwner): IdentityPublicKeys {
  return {
    identityId: pin.identity_id,
    kemPublicKey: decodeBase64url(pin.kem_public_key),
    sigPublicKey: decodeBase64url(pin.sig_public_key),
  };
}

/** A served owner-side statement, or undefined when it is not shaped like one. */
function signedOwnerStatement(
  value: unknown
): SignedOwnerStatementJSON | undefined {
  if (!isPlainObject(value)) return undefined;
  const { statement, signature, signer } = value;
  if (
    !isPlainObject(statement) ||
    typeof signature !== 'string' ||
    !isPlainObject(signer) ||
    (signer['kind'] !== 'identity' &&
      (signer['kind'] !== 'device' || !isPlainObject(signer['device'])))
  ) {
    return undefined;
  }
  return {
    statement,
    signature,
    signer: signer as unknown as OwnerSignerJSON,
  };
}

/**
 * Verify one link the service names before anything is wrapped to it: the
 * grant chains to the pinned owner for this relik and link, and an edit level
 * needs the owner identity's own signature. A turned-off link that does not
 * verify is skipped; any other unverifiable link refuses the whole answer, so
 * no key is ever wrapped for a link the owner did not authorize.
 */
async function verifyServedLink(
  item: Record<string, unknown>,
  owner: IdentityPublicKeys,
  relicId: string,
  now: number
): Promise<ServedLink | undefined> {
  const linkId = expectString(item['link_id'], 'link id');
  const flagged =
    item['revoked_at'] !== null && item['revoked_at'] !== undefined;
  const signedRevocation = signedOwnerStatement(item['revocation']);
  const revocation =
    signedRevocation === undefined
      ? undefined
      : await verifyLinkRevocation({
          revocation: signedRevocation,
          owner,
          relicId,
          linkId,
        });
  const grant = signedOwnerStatement(item['link']);
  let verified:
    | {
        readonly statement: StatementMap['link_grant'];
        readonly level: AccessLevel;
      }
    | undefined;
  let refused = 'statement';
  if (grant !== undefined) {
    try {
      verified = await verifyLinkGrant({
        grant,
        levelStatement: item['level_statement'] as
          | SignedStatementBody
          | null
          | undefined,
        owner,
        relicId,
        linkId,
        // Expiry is read below, so an expired link is still listed.
        now: 0,
      });
    } catch (error) {
      refused =
        error instanceof LinkVerificationError ? error.check : 'statement';
    }
  }
  if (verified === undefined) {
    if (flagged || revocation !== undefined) return undefined;
    throw new PublishError(
      'recipient_forged_link',
      `a share link is not authorized by the pinned owner for this relik (${refused}), so no key is wrapped for it. ` +
        'The owner can turn it off in the browser.',
      { relic_id: relicId, link_id: linkId }
    );
  }
  const { statement, level } = verified;
  const publicKey = decodeBase64url(statement.kem_public_key);
  const createdBy = item['created_by'];
  const members = item['members'];
  return {
    linkId,
    level,
    status:
      flagged || revocation !== undefined
        ? 'revoked'
        : statement.expires_at !== null && statement.expires_at <= now
          ? 'expired'
          : 'live',
    at: statement.at,
    expiresAt: statement.expires_at,
    mark:
      revocation === undefined
        ? { at: statement.at, revoked: false }
        : { at: revocation.at, revoked: true },
    reader: {
      kind: 'link',
      publicKey,
      keyId: sha256Hex(publicKey),
      label: `link ${linkId.slice(0, 8)}`,
      fingerprint: '',
    },
    createdAt: stringOrNull(item['created_at']),
    createdBy: isPlainObject(createdBy)
      ? (stringOrNull(createdBy['label']) ?? stringOrNull(createdBy['kind']))
      : null,
    lastOpenedAt: stringOrNull(item['last_opened_at']),
    memberEmails: Array.isArray(members)
      ? members.flatMap((member) =>
          isPlainObject(member) && typeof member['email'] === 'string'
            ? [member['email']]
            : []
        )
      : [],
  };
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** A list an answer may omit because the service predates sharing. */
function optionalList(value: unknown, what: string): readonly unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new PublishError(
      'app_response_unusable',
      `the ${what} is not a list`
    );
  }
  return value;
}

export async function deviceSession(deps: PublishDeps): Promise<DeviceSession> {
  const entry = await loadDeviceEntry(deps.serviceOrigin);
  if (entry?.owner === undefined) {
    throw new PublishError(
      'device_not_enrolled',
      `this machine has no certified device for ${deps.serviceOrigin}. ` +
        (await enrollmentStep(deps, entry))
    );
  }
  return {
    entry,
    signer: await deviceSigner(entry, deps.secureEnclave),
    pin: entry.owner,
  };
}

/**
 * What this owner may use, read from the device context, so a publish can pick
 * its default. Undefined without an approved device, or when the service
 * predates sharing. The answer only picks a default, and a private publish
 * verifies the context again before anything is wrapped.
 */
export async function ownerSharing(
  deps: PublishDeps
): Promise<SharingCapability | undefined> {
  const entry = await loadDeviceEntry(deps.serviceOrigin);
  if (entry?.owner === undefined) return undefined;
  let signer: DeviceSigner;
  try {
    signer = await deviceSigner(entry, deps.secureEnclave);
  } catch {
    // The publish itself reports a device that cannot sign.
    return undefined;
  }
  const path = `/api/devices/${entry.device_id}/context`;
  try {
    const body = expectRecord(
      await postJson(deps, `${deps.serviceOrigin}${path}`, {
        device_auth: await signDeviceRequest(signer, path, {}),
      }),
      'device context'
    );
    return parseSharing(body['sharing']);
  } catch (error) {
    if (error instanceof ServerRefusal && error.status === 404) {
      return undefined;
    }
    throw await explainPublisherRefusal(error, deps);
  }
}

/**
 * Refuse the title and cover a private relic carries only in a link preview.
 * Checked before the source is read or anything touches the network.
 */
function refuseRegulatedOptions(
  title: string | undefined,
  cover: boolean | undefined,
  previewing: boolean
): void {
  if (previewing) return;
  if (title !== undefined && title.length > 0) {
    throw new PublishError(
      'private_policy_violation',
      'a private relik shows no title in link previews. Publish with link_preview: true to show one, or omit title.',
      { policy_check: 'title' }
    );
  }
  if (cover === true) {
    throw new PublishError(
      'private_policy_violation',
      'a private relik shows no cover image in link previews. Publish with link_preview: true to show one.',
      { policy_check: 'cover' }
    );
  }
}

/** The owner's sealed copy of a private relik's title, which names it on their dashboard. */
async function ownerTitle(
  title: string,
  relicId: string,
  pin: DeviceOwner
): Promise<{ enc: string; ct: string } | null> {
  return title === ''
    ? null
    : sealOwnerTitle({
        title,
        relicId,
        ownerKemPublicKey: decodeBase64url(pin.kem_public_key),
      });
}

interface PrivateCapability {
  readonly defaultTtlDays: number;
  readonly maxTtlDays: number;
}

/**
 * The server's private-share capability, read from the challenge answer.
 *
 * A server that does not declare it is older than private shares. Nothing is
 * uploaded to it, so a client release ahead of the server stays safe.
 */
export async function privateCapability(
  deps: PublishDeps
): Promise<PrivateCapability> {
  const challenge = expectRecord(
    await postJson(deps, `${deps.serviceOrigin}/api/challenge`, {}),
    'challenge'
  );
  const declared = challenge['private_shares'];
  if (
    declared === null ||
    typeof declared !== 'object' ||
    Array.isArray(declared)
  ) {
    throw new PublishError(
      'private_unsupported',
      `${deps.serviceOrigin} does not support private reliks yet. Nothing was uploaded.`
    );
  }
  const record = declared as Record<string, unknown>;
  const defaultTtlDays = Number(record['default_ttl_days']);
  const maxTtlDays = Number(record['max_ttl_days']);
  if (
    !Number.isSafeInteger(defaultTtlDays) ||
    !Number.isSafeInteger(maxTtlDays)
  ) {
    throw new PublishError(
      'private_unsupported',
      `${deps.serviceOrigin} declared private reliks with no usable lifetime limits. Nothing was uploaded.`
    );
  }
  return { defaultTtlDays, maxTtlDays };
}

function checkTtl(ttl: number, capability: PrivateCapability): void {
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > capability.maxTtlDays) {
    throw new PublishError(
      'private_ttl_out_of_range',
      `a private relik lasts 1 to ${capability.maxTtlDays} days, not ${ttl}`,
      { policy_check: 'ttl', max_ttl_days: capability.maxTtlDays }
    );
  }
}

async function ownerReader(pin: DeviceOwner): Promise<VerifiedReader> {
  const publicKey = decodeBase64url(pin.kem_public_key);
  return {
    kind: 'owner',
    publicKey,
    keyId: sha256Hex(publicKey),
    email: pin.email,
    fingerprint: formatFingerprint(
      await identityFingerprint(pin.identity_id, pin.email)
    ),
  };
}

async function ownerDisplay(
  pin: DeviceOwner
): Promise<{ email: string; fingerprint: string }> {
  return {
    email: pin.email,
    fingerprint: formatFingerprint(
      await identityFingerprint(pin.identity_id, pin.email)
    ),
  };
}

/**
 * A grant the owner signed, verified: its grantee's reader, the grantee's
 * identity, and its roster mark. The mark is the grant's own `at` while it is
 * live, or the owner-signed revocation's `at` when a verified revocation covers it.
 */
export interface VerifiedGrant {
  readonly reader: VerifiedReader;
  readonly granteeIdentityId: string;
  readonly mark: RosterMark;
}

/**
 * Verify one grant the owner signed, and the grantee it names, before it can
 * receive a wrap. A revocation the owner signed for this grantee on this relic
 * makes the mark revoked. A revocation that does not verify is ignored, and the
 * grant is judged on its own owner-signed statement.
 */
export async function verifyGrant(
  grant: Record<string, unknown>,
  pin: DeviceOwner,
  relicId: string
): Promise<VerifiedGrant> {
  const forged = new PublishError(
    'recipient_forged_grant',
    'a grant is not signed by the pinned owner for this relik, so no key is wrapped for it'
  );
  const statement = parseStatement(
    'grant',
    expectRecord(grant['statement'], 'grant statement')
  );
  const signed = await verifyStatement(
    decodeBase64url(pin.sig_public_key),
    statementBytes('grant', statement),
    expectString(grant['identity_signature'], 'grant signature')
  );
  if (
    !signed ||
    statement.owner_identity_id !== pin.identity_id ||
    statement.relic_id !== relicId
  ) {
    throw forged;
  }
  const party = await partyIdentity(
    expectRecord(
      expectRecord(grant['grantee'], 'grantee')['identity'],
      'grantee identity'
    )
  );
  if (
    party.identityId !== statement.grantee_identity_id ||
    normalizeEmail(party.email) !== normalizeEmail(statement.grantee_email)
  ) {
    throw forged;
  }
  const fingerprint = await identityFingerprint(party.identityId, party.email);
  if (!fingerprintsEqual(statement.fingerprint_typed, fingerprint))
    throw forged;
  const revocation = signedBodyOf(grant['revocation']);
  const signedRevocation =
    revocation === undefined
      ? undefined
      : await verifySignedStatement(
          'revocation',
          revocation,
          decodeBase64url(pin.sig_public_key)
        );
  let mark: RosterMark = { at: statement.at, revoked: false };
  if (
    signedRevocation !== undefined &&
    signedRevocation.owner_identity_id === pin.identity_id &&
    signedRevocation.relic_id === relicId &&
    signedRevocation.grantee_identity_id === party.identityId
  ) {
    mark = { at: signedRevocation.at, revoked: true };
  }
  return {
    reader: {
      kind: 'grantee',
      publicKey: party.kemBytes,
      keyId: sha256Hex(party.kemBytes),
      email: normalizeEmail(statement.grantee_email),
      fingerprint: formatFingerprint(fingerprint),
    },
    granteeIdentityId: party.identityId,
    mark,
  };
}

/**
 * The recipients of a relic that already exists, from the publish-token read,
 * verified in full, then admitted against the floor this machine holds for the
 * owner. A grant or device the owner revoked is no recipient. A revocation flag
 * with no verified revocation is ignored, and a flagged grant whose own statement
 * does not verify is skipped, so one bad entry cannot stop the read. Nothing is
 * wrapped to an answer that goes back on what the machine has accepted.
 */
export async function fetchRecipients(
  deps: PublishDeps,
  relicId: string,
  publishToken: string,
  pin: DeviceOwner
): Promise<Snapshot> {
  const body = expectRecord(
    await postJson(
      deps,
      `${deps.serviceOrigin}/api/relics/${relicId}/recipients`,
      {
        publish_token: publishToken,
      }
    ),
    'recipients'
  );
  const ownerParty = expectRecord(body['owner'], 'owner');
  const owner = await partyIdentity(
    expectRecord(ownerParty['identity'], 'owner identity')
  );
  assertOwnerPin(pin, {
    identityId: owner.identityId,
    email: expectString(ownerParty['email'], 'owner email'),
    kem: owner.kem,
    sig: owner.sig,
  });

  const devices = await verifyDeviceList(body['devices'], pin, Date.now());
  const designation = await verifyDesignationAnswer(body, pin);

  const grantList = body['grants'];
  if (!Array.isArray(grantList)) {
    throw new PublishError(
      'app_response_unusable',
      'the grant list is missing'
    );
  }
  const grantMarks: Record<string, RosterMark> = {};
  const liveGrants: { key: string; reader: VerifiedReader; at: number }[] = [];
  for (const item of grantList) {
    const grant = expectRecord(item, 'grant');
    const flagged =
      grant['revoked_at'] !== null && grant['revoked_at'] !== undefined;
    let verified: VerifiedGrant;
    try {
      verified = await verifyGrant(grant, pin, relicId);
    } catch (error) {
      if (
        flagged &&
        error instanceof PublishError &&
        error.code === 'recipient_forged_grant'
      ) {
        continue;
      }
      throw error;
    }
    const key = grantKey(relicId, verified.granteeIdentityId);
    grantMarks[key] = verified.mark;
    if (!verified.mark.revoked) {
      liveGrants.push({
        key,
        reader: verified.reader,
        at: verified.mark.at,
      });
    }
  }

  const keys = pinnedOwnerKeys(pin);
  const now = Date.now();
  const linkMarks: Record<string, RosterMark> = {};
  const served: ServedLink[] = [];
  for (const item of optionalList(body['links'], 'link list')) {
    const link = await verifyServedLink(
      expectRecord(item, 'link'),
      keys,
      relicId,
      now
    );
    if (link === undefined) continue;
    linkMarks[grantKey(relicId, link.linkId)] = link.mark;
    served.push(link);
  }
  const blocks: Record<string, number> = {};
  for (const item of optionalList(body['blocks'], 'editor block list')) {
    const signed = signedOwnerStatement(item);
    const block =
      signed === undefined
        ? undefined
        : await verifyEditorBlock({ block: signed, owner: keys, relicId });
    if (block === undefined) continue;
    const key = grantKey(relicId, block.identity_id);
    blocks[key] = Math.max(block.at, blocks[key] ?? block.at);
  }

  const floor = await observeOwnerState(deps.serviceOrigin, {
    designation: designation?.mark ?? null,
    devices: devices.statements,
    grants: grantMarks,
    links: linkMarks,
    blocks,
  });
  // A link this machine has seen turned off stays off.
  const links = served.map((link) =>
    link.status === 'live' &&
    !rosterAdmits(floor.links?.[grantKey(relicId, link.linkId)], link.at)
      ? { ...link, status: 'revoked' as const }
      : link
  );

  const ownerEpoch = expectEpoch(body['owner_epoch'], 'owner epoch');
  const owned = await ownerReader(pin);
  const sealedVersions = body['sealed_versions'];
  return {
    version: Number(body['current_version']),
    sealedVersion:
      typeof body['sealed_version'] === 'number'
        ? body['sealed_version']
        : undefined,
    sealedVersions: Array.isArray(sealedVersions)
      ? sealedVersions.map(Number)
      : undefined,
    accessEpoch: Number(body['access_epoch']),
    ownerEpoch,
    links,
    readers: [
      owned,
      ...admittedDevices(devices, floor),
      ...(designation?.reader === undefined ? [] : [designation.reader]),
      ...liveGrants
        .filter((grant) => rosterAdmits(floor.grants?.[grant.key], grant.at))
        .map((grant) => grant.reader),
      ...links
        .filter((link) => link.status === 'live')
        .map((link) => link.reader),
    ],
  };
}

/**
 * The relic's current version, read from the service with the publish token.
 * It goes through the same verified recipients read as a republish.
 */
export async function currentPrivateVersion(
  deps: PublishDeps,
  relicId: string,
  state: PrivatePublishState
): Promise<number> {
  const session = await deviceSession(deps);
  const snapshot = await fetchRecipients(
    deps,
    relicId,
    state.publish_token,
    session.pin
  );
  return snapshot.version;
}

/** Wrap one version key to every reader, in the order given. */
async function wrapTo(
  readers: readonly VerifiedReader[],
  relicId: string,
  version: number,
  key: Uint8Array
): Promise<WrapJSON[]> {
  const wraps: WrapJSON[] = [];
  for (const reader of readers) {
    const wrapped = await wrapVersionKey({
      recipientPublicKey: reader.publicKey,
      relicId,
      version,
      key,
    });
    wraps.push({
      recipient_key_id: wrapped.recipientKeyId,
      version,
      enc: wrapped.enc,
      ct: wrapped.ct,
    });
  }
  return wraps;
}

/**
 * Seal one version: a device signature over its digest, the access and owner
 * epochs the wraps were taken at, the exact recipient set, and the key
 * commitment that binds the wraps to one key.
 */
async function sealVersion(input: {
  readonly signer: DeviceSigner;
  readonly deviceId: string;
  readonly relicId: string;
  readonly snapshot: Snapshot;
  readonly ciphertextSha256: string;
  readonly key: Uint8Array;
}): Promise<SealJSON> {
  const statement: StatementMap['seal'] = {
    access_epoch: input.snapshot.accessEpoch,
    at: Date.now(),
    ciphertext_sha256: input.ciphertextSha256,
    key_commitment: await keyCommitment({
      relicId: input.relicId,
      version: input.snapshot.version,
      key: input.key,
    }),
    owner_epoch: input.snapshot.ownerEpoch,
    recipient_key_ids: input.snapshot.readers
      .map((reader) => reader.keyId)
      .sort(),
    relic_id: input.relicId,
    signer_id: input.deviceId,
    version: input.snapshot.version,
  };
  return {
    statement: { ...statement },
    signature: await signDeviceStatement(input.signer, 'seal', statement),
    signer_kind: 'device',
  };
}

/**
 * Seal and complete one version. A recipients change between the wraps and the
 * seal is answered by taking a fresh snapshot, rewrapping the same key and
 * ciphertext, and trying again. Any other refusal is final.
 */
async function completeVersion(input: {
  readonly deps: PublishDeps;
  readonly relicId: string;
  readonly publishToken: string;
  readonly key: Uint8Array;
  readonly container: Uint8Array;
  readonly session: DeviceSession;
  readonly first: Snapshot;
  readonly refresh: () => Promise<Snapshot>;
}): Promise<Record<string, unknown>> {
  const ciphertextSha256 = sha256Hex(input.container);
  let snapshot = input.first;
  let lastRefusal: ServerRefusal | undefined;
  for (let attempt = 0; attempt < SEAL_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      snapshot = await input.refresh();
      if (snapshot.version !== input.first.version) {
        throw new PublishError(
          'version_conflict',
          `relik ${input.relicId} moved to version ${snapshot.version} while version ${input.first.version} was being sealed`,
          { relic_id: input.relicId }
        );
      }
    }
    const wraps = await wrapTo(
      snapshot.readers,
      input.relicId,
      snapshot.version,
      input.key
    );
    const seal = await sealVersion({
      signer: input.session.signer,
      deviceId: input.session.entry.device_id,
      relicId: input.relicId,
      snapshot,
      ciphertextSha256,
      key: input.key,
    });
    try {
      return expectRecord(
        await postJson(
          input.deps,
          `${input.deps.serviceOrigin}/api/relics/${input.relicId}/complete`,
          {
            seal,
            wraps,
            publish_token: input.publishToken,
          }
        ),
        'completion'
      );
    } catch (error) {
      if (
        error instanceof ServerRefusal &&
        error.code === 'recipients_changed'
      ) {
        lastRefusal = error;
        continue;
      }
      throw error;
    }
  }
  throw (
    lastRefusal ??
    new PublishError('service_unreachable', 'could not seal the version')
  );
}

function recipientOutput(
  readers: readonly VerifiedReader[]
): PrivateRecipientOutput[] {
  // Links are listed on their own: a link is not a person.
  return readers
    .filter((reader) => reader.kind !== 'link')
    .map((reader) => ({
      kind: reader.kind,
      email: reader.email,
      label: reader.label,
      fingerprint: reader.fingerprint,
    }));
}

function carriedLinks(snapshot: Snapshot): CarriedLink[] {
  return snapshot.links
    .filter((link) => link.status === 'live')
    .map((link) => ({
      link_id: link.linkId,
      level: link.level,
      expires_at:
        link.expiresAt === null ? null : new Date(link.expiresAt).toISOString(),
    }));
}

/**
 * Read and encrypt one version's source. `renderCover` also renders a preview
 * picture, which only a relik published with `link_preview` uploads.
 */
async function preparePrivateSource(
  input: PrivatePublishInput | PrivateRepublishInput,
  deps: PublishDeps,
  key: Uint8Array,
  expand: boolean,
  renderCover: boolean
) {
  const resolved = deps.files.resolve(input.path);
  const kind = await deps.files.stat(resolved);
  const folderSource =
    kind.kind === 'directory' &&
    !deps.files.basename(resolved).toLowerCase().endsWith('.otiod')
      ? await prepareFolderPublish(
          input.path,
          deps.files,
          input.filename,
          '',
          input.open_first
        )
      : kind.kind === 'file' &&
          deps.files.basename(resolved).toLowerCase().endsWith('.zip') &&
          expand
        ? await prepareZipPublish(
            input.path,
            deps.files,
            input.filename,
            '',
            input.open_first
          )
        : undefined;
  if (folderSource) {
    try {
      const container = await encryptPreparedFolder(
        folderSource.folder,
        folderSource.filename,
        key,
        folderSource.title,
        folderSource.digest
      );
      const cover: CoverOutcome | undefined = renderCover
        ? await renderPreviewCover(deps, {
            bytes: await folderDefaultBytes(folderSource),
            basename: folderSource.basename,
            filename: folderSource.filename,
            folderEntry:
              folderSource.folder.entries[folderSource.folder.defaultIndex]!
                .path,
          })
        : undefined;
      return {
        cover,
        program: undefined as ProgramReport | undefined,
        basename: folderSource.basename,
        resolvedPath: folderSource.resolvedPath,
        filename: folderSource.filename,
        rendererClass: 'folder' as const,
        size: folderSource.folder.contentLength,
        digest: folderSource.digest,
        container,
        shape: 'folder' as const,
        folder: folderReport(folderSource),
        entryPaths: folderSource.folder.entries.map((entry) => entry.path),
      };
    } catch (error) {
      if (error instanceof FolderContentError)
        throw new PublishError(error.code, error.code, error.details);
      throw error;
    } finally {
      await folderSource.close();
    }
  }
  const source = await readSource(input.path, deps.files);
  const filename = input.filename ?? source.basename;
  const rendererClass = deriveRendererClass(source.bytes, filename);
  const cover = renderCover
    ? await renderPreviewCover(deps, {
        bytes: source.bytes,
        basename: source.basename,
        filename,
      })
    : undefined;
  const program = isOtioBundleName(source.basename)
    ? await buildTimelineProgram(deps, source.bytes, source.basename)
    : undefined;
  const mimetype = guessMimetype(filename, rendererClass);
  return {
    cover,
    program: program?.report,
    basename: source.basename,
    resolvedPath: source.resolvedPath,
    filename,
    rendererClass,
    size: program?.length ?? source.bytes.length,
    digest: await contentDigest({ content: source.bytes, filename, title: '' }),
    container:
      program === undefined
        ? await encryptRelic({
            content: source.bytes,
            filename,
            mimetype,
            key,
          })
        : await encryptRelicParts({
            parts: program.parts,
            filename,
            mimetype,
            key,
          }),
    shape: 'file' as const,
    folder: undefined,
    entryPaths: [],
  };
}

/** The playable program for an OpenTimelineIO bundle, as a link publish builds it. */
async function buildTimelineProgram(
  deps: PublishDeps,
  archive: Uint8Array,
  sourceName: string
) {
  const challenge = expectRecord(
    await postJson(deps, `${deps.serviceOrigin}/api/challenge`, {}),
    'challenge'
  );
  const sizeLimit = Number(challenge['size_limit_bytes']);
  const program = await buildProgramArchive({
    archive,
    sourceName,
    sizeLimit,
    policy: deps.programPolicy ?? { forceEncoderAbsent: false },
    renderer: deps.renderProgram,
    clientName: deps.clientName,
  });
  if (program.length > sizeLimit) {
    throw new PublishError(
      'local_size_precheck_failed',
      `${sourceName} with its program is ${program.length} bytes, over the ${sizeLimit}-byte cap`,
      { size_limit_bytes: sizeLimit, declared_size_bytes: program.length }
    );
  }
  return program;
}

/**
 * Publish a private relic. No passkey is involved: the device signs the grant
 * and the seal. The returned link has no fragment and no key.
 */
export async function publishPrivate(
  input: PrivatePublishInput,
  deps: PublishDeps
): Promise<PrivatePublishResult> {
  const previewing = input.link_preview === true;
  refuseRegulatedOptions(input.title, input.cover, previewing);
  if (previewing && input.title === '') {
    throw new PublishError(
      'private_policy_violation',
      'a link preview needs a title. Omit title to use the filename.',
      { policy_check: 'title' }
    );
  }
  const key = generateKey();
  const source = await preparePrivateSource(
    input,
    deps,
    key,
    input.expand !== false,
    previewing && input.cover !== false
  );
  const { filename, rendererClass, digest, container } = source;
  const session = await deviceSession(deps);
  const capability = await privateCapability(deps);
  if (input.ttl_days !== undefined) checkTtl(input.ttl_days, capability);

  const lookup = await lookupPublishedSource(source.resolvedPath, deps);
  if (lookup.match !== undefined && input.force_new !== true) {
    throw new PublishError(
      'source_already_published',
      `${lookup.match.source.description} is already version ${lookup.match.version} of ` +
        `relik ${lookup.match.relic_id}. Call relic_republish(${JSON.stringify({
          relic_id: lookup.match.relic_id,
          path: source.resolvedPath,
        })}) instead. Set force_new to true only when you intend a separate relik.`,
      { relic_id: lookup.match.relic_id, version: lookup.match.version }
    );
  }

  const challenge = expectRecord(
    await postJson(deps, `${deps.serviceOrigin}/api/challenge`, {}),
    'challenge'
  );
  const sizeLimit = Number(challenge['size_limit_bytes']);
  if (source.size > sizeLimit) {
    throw new PublishError(
      'local_size_precheck_failed',
      `${source.basename} is ${source.size} bytes, over the ${sizeLimit}-byte cap`,
      { size_limit_bytes: sizeLimit, declared_size_bytes: source.size }
    );
  }
  const challengeNonce = expectString(
    challenge['challenge_nonce'],
    'challenge nonce'
  );

  const first = await fetchDeviceContext(
    deps,
    session.entry,
    session.signer,
    session.pin
  ).catch(async (error: unknown) => {
    throw await explainPublisherRefusal(error, deps);
  });
  const { sharing } = first;
  if (input.link !== undefined && sharing?.links !== true) {
    throw new PublishError(
      'sharing_unavailable',
      `share links are not on for this owner at ${deps.serviceOrigin}. Nothing was uploaded. Publish without link.`
    );
  }
  if (previewing && sharing === undefined) {
    throw new PublishError(
      'sharing_unavailable',
      `${deps.serviceOrigin} does not offer link previews for private reliks yet. Nothing was uploaded.`
    );
  }
  // A service with sharing keeps a private relik until it is deleted unless a
  // lifetime is asked for. An older one gives it the default lifetime.
  const ttl =
    input.ttl_days ??
    (sharing === undefined ? capability.defaultTtlDays : undefined);
  const title = normalizeTitle(input.title ?? filename);
  const owner = await ownerReader(session.pin);
  const readers = [
    owner,
    ...first.devices,
    ...(first.recovery === undefined ? [] : [first.recovery]),
  ];

  let relicId = generateRelicId();
  let grant: Record<string, unknown> | undefined;
  for (let attempt = 0; attempt <= 3 && grant === undefined; attempt++) {
    if (attempt > 0) {
      relicId = generateRelicId();
    }
    const at = Date.now();
    const statement: StatementMap['private_publish'] = {
      at,
      challenge_nonce: challengeNonce,
      device_id: session.entry.device_id,
      relic_id: relicId,
      ttl_days: ttl ?? null,
    };
    const signature = await signDeviceStatement(
      session.signer,
      'private_publish',
      statement
    );
    try {
      grant = expectRecord(
        await postJson(deps, `${deps.serviceOrigin}/api/grant`, {
          challenge_nonce: challengeNonce,
          relic_id: relicId,
          renderer_class: rendererClass,
          publishing_client: deps.clientName,
          declared_size_bytes: source.size,
          declared_ciphertext_bytes: container.length,
          access: 'private',
          ...(ttl === undefined ? { lifetime: 'never' } : { ttl_days: ttl }),
          owner_title: await ownerTitle(title, relicId, session.pin),
          ...(previewing ? { link_preview: { title } } : {}),
          ...(input.decisions === undefined
            ? {}
            : { decisions: input.decisions }),
          device_auth: {
            device_id: session.entry.device_id,
            nonce: challengeNonce,
            at,
            signature,
          },
        }),
        'grant'
      );
    } catch (error) {
      if (error instanceof ServerRefusal && error.code === 'relic_id_collision')
        continue;
      throw await explainPublisherRefusal(error, deps);
    }
  }
  if (grant === undefined) {
    throw new PublishError(
      'service_unreachable',
      'could not obtain a private grant'
    );
  }
  if (grant['access'] !== 'private') {
    throw new PublishError(
      'private_unsupported',
      'the service did not grant private access, so nothing was uploaded'
    );
  }
  const publishToken = expectString(grant['publish_token'], 'publish token');
  const accessEpoch = Number(grant['access_epoch']);
  const expiresAt =
    grant['relic_expires_at'] == null
      ? null
      : String(grant['relic_expires_at']);

  // The version's key and the publish token reach this machine's state before
  // any ciphertext moves, so an upload that lands always has a recorded key.
  await writeState(relicId, {
    access: 'private',
    service_origin: deps.serviceOrigin,
    publish_token: publishToken,
    version: 1,
    version_keys: { '1': encodeKey(key) },
    owner_identity_id: session.pin.identity_id,
    device_id: session.entry.device_id,
    source: lookup.source,
    shape: source.shape,
    version_formats: withVersionFormat(
      {},
      1,
      versionFormatFor(source.shape, filename)
    ),
    filename,
    published_at: new Date().toISOString(),
    content_sha256: digest,
    expires_at: expiresAt,
    ...(input.title === undefined ? {} : { title }),
  });

  await putContainer(
    deps,
    relicId,
    expectString(grant['upload_url'], 'upload URL'),
    container
  );

  const complete = await completeVersion({
    deps,
    relicId,
    publishToken,
    key,
    container,
    session,
    first: {
      version: 1,
      accessEpoch,
      ownerEpoch: first.ownerEpoch,
      readers,
      links: [],
    },
    refresh: async () => {
      const next = await fetchDeviceContext(
        deps,
        session.entry,
        session.signer,
        session.pin
      );
      return {
        version: 1,
        accessEpoch,
        ownerEpoch: next.ownerEpoch,
        readers: [
          owner,
          ...next.devices,
          ...(next.recovery === undefined ? [] : [next.recovery]),
        ],
        links: [],
      };
    },
  });
  const containerDigest = sha256Hex(container);
  if (
    typeof complete['version_digest'] === 'string' &&
    complete['version_digest'] !== containerDigest
  ) {
    throw new PublishError(
      'version_digest_mismatch',
      'the version digest the service computed does not match the ciphertext this machine uploaded',
      { relic_id: relicId, version: 1 }
    );
  }
  if (source.shape === 'folder') {
    try {
      await saveCachedVersionFormat(
        relicId,
        1,
        key,
        buildCachedFormat(
          { shape: 'folder' },
          source.entryPaths,
          key,
          relicId,
          1
        )
      );
    } catch (error) {
      throw new PublishError(
        'local_state_write_failed',
        'the private relik is published, but its encrypted folder format cache could not be recorded: ' +
          (error as Error).message,
        { relic_id: relicId, version: 1 }
      );
    }
  }

  let cover: CoverReport | undefined;
  if (previewing) {
    cover =
      source.cover === undefined
        ? { status: 'declined' }
        : await uploadPreviewCover(deps, source.cover, {
            relicId,
            publishToken,
            version: 1,
          });
  }

  return {
    access: 'private',
    url: `${deps.relicOrigin}/${relicId}`,
    link: null,
    ...(cover === undefined ? {} : { title, cover }),
    ...(source.program === undefined ? {} : { program: source.program }),
    relic_id: relicId,
    version: 1,
    version_digest: containerDigest,
    relic_expires_at: expiresAt,
    renderer_class: rendererClass,
    filename,
    resolved_path: source.resolvedPath,
    report_url: String(grant['report_url']),
    disclosure_url: String(grant['disclosure_url']),
    owner: await ownerDisplay(session.pin),
    recipients: recipientOutput(readers),
    shape: source.shape,
    folder: source.folder,
  };
}

/** Write one private entry, through the state module's serialized writer. */
async function writeState(
  relicId: string,
  entry: PrivatePublishState
): Promise<void> {
  try {
    await savePrivatePublishState(relicId, entry);
  } catch (error) {
    // The message names the failure and never the entry, which holds keys.
    throw new PublishError(
      'local_state_write_failed',
      'the private relik was not recorded on this machine, so it cannot be ' +
        `republished from here: ${(error as Error).message}`,
      { relic_id: relicId }
    );
  }
}

/**
 * Publish a new version of a private relic under a fresh key, to the readers
 * the owner currently has. The recipients are verified before any wrap.
 */
export async function republishPrivate(
  input: PrivateRepublishInput,
  deps: PublishDeps
): Promise<PrivateRepublishResult> {
  if (!isValidRelicId(input.relic_id)) {
    throw new PublishError('no_local_publish_state', NOT_A_RELIC_ID);
  }
  refuseRegulatedOptions(input.title, input.cover, false);
  const state = await loadPrivatePublishState(input.relic_id);
  if (state === undefined) {
    throw new PublishError(
      'no_local_publish_state',
      `relik ${input.relic_id} was not published privately from this machine, so it cannot be republished here.`
    );
  }
  if (state.service_origin !== deps.serviceOrigin) {
    throw new PublishError(
      'no_local_publish_state',
      `relik ${input.relic_id} was published to a different service than ${deps.serviceOrigin}.`
    );
  }
  const key = generateKey();
  const source = await preparePrivateSource(
    input,
    deps,
    key,
    input.expand ?? state.shape === 'folder',
    false
  );
  const { filename, rendererClass, digest, container } = source;
  const session = await deviceSession(deps);
  if (session.pin.identity_id !== state.owner_identity_id) {
    throw new PublishError(
      'owner_pin_mismatch',
      'this device is certified for a different owner than the one that published this relik'
    );
  }
  if (input.ttl_days !== undefined) {
    checkTtl(input.ttl_days, await privateCapability(deps));
  }

  // Putting this machine's content back over another person's version is a
  // change to readers even when this machine has published it before.
  if (state.content_sha256 === digest && input.replace_newer !== true) {
    throw new PublishError(
      'duplicate_version',
      `version ${state.version} of relik ${input.relic_id} already holds exactly this content under this name, so a new version would show a reader nothing new. Change the file, or leave the relik where it is.`,
      {
        relic_id: input.relic_id,
        version: state.version,
        content_sha256: digest,
      }
    );
  }

  const grant = expectRecord(
    await postAsPublisher(deps, `/api/relics/${input.relic_id}/republish`, {
      publish_token: state.publish_token,
      renderer_class: rendererClass,
      declared_size_bytes: source.size,
      declared_ciphertext_bytes: container.length,
      // This client wraps to share links and checks editor versions.
      recipients: 2,
      base_version: state.version,
      ...(input.replace_newer === true ? { replace_newer: true } : {}),
      owner_title: await ownerTitle(
        state.title ?? normalizeTitle(filename),
        input.relic_id,
        session.pin
      ),
      ...(input.ttl_days === undefined ? {} : { ttl_days: input.ttl_days }),
      ...(input.decisions === undefined ? {} : { decisions: input.decisions }),
      ...(input.notify === false ? { notify: false } : {}),
    }).catch((error: unknown) => {
      if (error instanceof ServerRefusal && error.code === 'version_moved') {
        throw new ServerRefusal(error.code, error.status, {
          ...error.problem,
          next_step:
            'Someone else published a newer version of this relik. Ask the user to open it in the browser and bring their changes into the file, then call relic_republish again with replace_newer: true. Nothing was uploaded.',
        });
      }
      throw error;
    }),
    'republish grant'
  );

  // The new version is open now. Its readers are taken from the service and
  // verified before the key is recorded, so the recorded version is the one
  // the recipients were checked against.
  const first = await fetchRecipients(
    deps,
    input.relic_id,
    state.publish_token,
    session.pin
  );
  let sealed = first;
  const published: PrivatePublishState = {
    ...state,
    shape: source.shape,
    version: first.version,
    version_formats: nextVersionFormats(
      state,
      first.version,
      versionFormatFor(source.shape, filename)
    ),
    version_keys: {
      ...state.version_keys,
      [String(first.version)]: encodeKey(key),
    },
    filename,
    content_sha256: digest,
    updated_at: new Date().toISOString(),
  };
  await writeState(input.relic_id, published);

  await putContainer(
    deps,
    input.relic_id,
    expectString(grant['upload_url'], 'upload URL'),
    container
  );
  const complete = await completeVersion({
    deps,
    relicId: input.relic_id,
    publishToken: state.publish_token,
    key,
    container,
    session,
    first,
    refresh: async () => {
      sealed = await fetchRecipients(
        deps,
        input.relic_id,
        state.publish_token,
        session.pin
      );
      return sealed;
    },
  });
  const containerDigest = sha256Hex(container);
  if (
    typeof complete['version_digest'] === 'string' &&
    complete['version_digest'] !== containerDigest
  ) {
    throw new PublishError(
      'version_digest_mismatch',
      'the version digest the service computed does not match the ciphertext this machine uploaded',
      { relic_id: input.relic_id, version: first.version }
    );
  }
  if (source.shape === 'folder') {
    try {
      await saveCachedVersionFormat(
        input.relic_id,
        first.version,
        key,
        buildCachedFormat(
          { shape: 'folder' },
          source.entryPaths,
          key,
          input.relic_id,
          first.version
        )
      );
    } catch (error) {
      throw new PublishError(
        'local_state_write_failed',
        'the private version is published, but its encrypted folder format cache could not be recorded: ' +
          (error as Error).message,
        { relic_id: input.relic_id, version: first.version }
      );
    }
  }

  return {
    access: 'private',
    relic_id: input.relic_id,
    version: first.version,
    version_digest: containerDigest,
    relic_expires_at:
      grant['relic_expires_at'] == null
        ? null
        : String(grant['relic_expires_at']),
    renderer_class: rendererClass,
    filename,
    resolved_path: source.resolvedPath,
    report_url: String(grant['report_url']),
    disclosure_url: String(grant['disclosure_url']),
    notify: input.notify !== false,
    state_carried: await carrySharedState(
      deps,
      input.relic_id,
      published,
      first.version
    ),
    recipients: recipientOutput(sealed.readers),
    links: carriedLinks(sealed),
    ...(source.program === undefined ? {} : { program: source.program }),
    shape: source.shape,
    folder: source.folder,
  };
}

/**
 * Seal the saved values of earlier versions again under the new version's key,
 * so a reader granted only that version still sees them. It never fails the
 * publish: the owner's next visit in a browser carries what this could not.
 */
async function carrySharedState(
  deps: PublishDeps,
  relicId: string,
  state: PrivatePublishState,
  version: number
): Promise<boolean> {
  try {
    const { epochs, reset } = await fetchStateList(
      relicId,
      state.publish_token,
      deps
    );
    const entries = await stateCarryEntries({
      relicId,
      version,
      epochs,
      keysFor: async (epoch) =>
        deriveStateKeys(await privateVersionKey(deps, relicId, state, epoch)),
    });
    if (entries !== undefined) {
      await postJson(
        deps,
        `${deps.serviceOrigin}/api/relics/${relicId}/state/carry`,
        { publish_token: state.publish_token, version, reset, entries }
      );
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a private version's content key for relic-mcp, from its own wrap.
 *
 * A key relic-mcp created is held locally. Any other version (a browser
 * rekey, for instance) is fetched with the publish token and this device's
 * key id, then unwrapped with the device's key. The seal that covers the
 * wrap is verified against the pinned owner or a certified device. The
 * unwrapped key must then match the seal's key commitment before it is used.
 */
export async function privateVersionKey(
  deps: PublishDeps,
  relicId: string,
  state: PrivatePublishState,
  version: number
): Promise<Uint8Array> {
  const local = state.version_keys[String(version)];
  if (local !== undefined) return decodeKey(local);

  const session = await deviceSession(deps);
  const keyId = sha256Hex(session.signer.recipient.publicKey);
  const body = expectRecord(
    await postJson(
      deps,
      `${deps.serviceOrigin}/api/relics/${relicId}/versions/${version}/key`,
      {
        publish_token: state.publish_token,
        recipient_key_id: keyId,
      }
    ),
    'version key'
  );
  return openFetchedKey(
    body,
    session,
    deps.serviceOrigin,
    relicId,
    version,
    keyId
  );
}

/** An editor's public keys, checked against the identity ID they claim. */
async function editorKeys(value: unknown): Promise<IdentityPublicKeys> {
  const record = expectRecord(value, 'editor');
  const identityId = expectString(record['identity_id'], 'editor identity');
  const kemPublicKey = decodeBase64url(
    expectString(record['kem_public_key'], 'editor KEM key')
  );
  const sigPublicKey = decodeBase64url(
    expectString(record['sig_public_key'], 'editor signing key')
  );
  if ((await identityIdOf(kemPublicKey, sigPublicKey)) !== identityId) {
    throw new PublishError(
      'seal_signature_invalid',
      "the editor's keys do not match their identity"
    );
  }
  return { identityId, kemPublicKey, sigPublicKey };
}

/**
 * Whether an editor was let publish when they sealed: the owner-signed facts
 * in `authority` chain to the pinned owner, none is dated after the seal, and
 * no block the owner signed covers it. Editors removed later keep the versions
 * they published before.
 */
async function editorMaySeal(input: {
  readonly origin: string;
  readonly pin: DeviceOwner;
  readonly relicId: string;
  readonly editor: IdentityPublicKeys;
  readonly sealedAt: number;
  readonly authority: unknown;
  readonly blocks: unknown;
}): Promise<boolean> {
  const { relicId, editor, sealedAt, pin } = input;
  const owner = pinnedOwnerKeys(pin);
  const authority = expectRecord(input.authority, 'seal authority');
  const levelBody = authority['level_statement'] as
    | SignedStatementBody
    | null
    | undefined;
  const level =
    levelBody === null || levelBody === undefined
      ? undefined
      : await verifySignedStatement(
          'access_level',
          levelBody,
          owner.sigPublicKey
        );
  if (level !== undefined && level.at > sealedAt) return false;

  if (authority['kind'] === 'identity') {
    if (
      level === undefined ||
      level.level !== 'edit' ||
      level.relic_id !== relicId ||
      level.owner_identity_id !== owner.identityId ||
      level.subject_kind !== 'identity' ||
      level.subject_id !== editor.identityId
    ) {
      return false;
    }
  } else if (authority['kind'] === 'link') {
    const link = expectRecord(authority['link'], 'link grant');
    // Only the owner identity's own signature makes an edit link.
    if (link['signer_kind'] !== 'identity') return false;
    try {
      const statement = parseStatement(
        'link_grant',
        expectRecord(link['statement'], 'link statement')
      );
      const verified = await verifyLinkGrant({
        grant: {
          statement: { ...statement },
          signature: expectString(link['signature'], 'link signature'),
          signer: { kind: 'identity' },
        },
        levelStatement: levelBody,
        owner,
        relicId,
        linkId: statement.link_id,
        now: sealedAt,
      });
      if (verified.level !== 'edit' || statement.at > sealedAt) return false;
      const join = expectRecord(authority['join'], 'link join');
      const joined = await verifyLinkJoin({
        join: {
          statement: expectRecord(join['statement'], 'join statement'),
          link_signature: expectString(
            join['link_signature'],
            'join signature'
          ),
          identity_signature: expectString(
            join['identity_signature'],
            'join signature'
          ),
        },
        linkSigPublicKey: decodeBase64url(statement.sig_public_key),
        identity: editor,
        relicId,
        linkId: statement.link_id,
      });
      if (joined.at > sealedAt) return false;
    } catch (error) {
      if (error instanceof PublishError) throw error;
      return false;
    }
  } else {
    return false;
  }

  const blockKey = grantKey(relicId, editor.identityId);
  const blocks: Record<string, number> = {};
  for (const item of optionalList(input.blocks, 'editor block list')) {
    const signed = signedOwnerStatement(item);
    const block =
      signed === undefined
        ? undefined
        : await verifyEditorBlock({ block: signed, owner, relicId });
    if (block?.identity_id !== editor.identityId) continue;
    blocks[blockKey] = Math.max(block.at, blocks[blockKey] ?? block.at);
  }
  const floor = await observeOwnerState(input.origin, { blocks });
  const restore = authority['restored_by'];
  const restoredAt =
    restore === null || restore === undefined
      ? undefined
      : await verifyEditorRestore({
          restore: restore as SignedStatementJSON,
          owner,
          relicId,
          identityId: editor.identityId,
        });
  return editorAdmits(
    floor.blocks?.[blockKey],
    sealedAt,
    restoredAt === undefined ? [] : [restoredAt]
  );
}

async function openFetchedKey(
  body: Record<string, unknown>,
  session: DeviceSession,
  origin: string,
  relicId: string,
  version: number,
  keyId: string
): Promise<Uint8Array> {
  const pin = session.pin;
  const ownerParty = expectRecord(body['owner'], 'owner');
  const owner = await partyIdentity(
    expectRecord(ownerParty['identity'], 'owner identity')
  );
  assertOwnerPin(pin, {
    identityId: owner.identityId,
    email: expectString(ownerParty['email'], 'owner email'),
    kem: owner.kem,
    sig: owner.sig,
  });

  const signerRecord = expectRecord(body['signer'], 'seal signer');
  let verifier: Uint8Array;
  let signerId: string;
  let editor: IdentityPublicKeys | undefined;
  if (signerRecord['kind'] === 'editor') {
    editor = await editorKeys(signerRecord['editor']);
    verifier = editor.sigPublicKey;
    signerId = editor.identityId;
  } else if (signerRecord['kind'] === 'identity') {
    verifier = decodeBase64url(pin.sig_public_key);
    signerId = pin.identity_id;
  } else if (signerRecord['kind'] === 'device') {
    const device = expectRecord(signerRecord['device'], 'device');
    const sigPublicKey = expectString(
      device['sig_public_key'],
      'device signing key'
    );
    await verifyDeviceCert({
      deviceId: expectString(device['device_id'], 'device id'),
      ownerIdentityId: pin.identity_id,
      ownerSigPublicKey: decodeBase64url(pin.sig_public_key),
      kemPublicKey: expectString(device['kem_public_key'], 'device KEM key'),
      sigPublicKey,
      label: expectString(device['label'], 'device label'),
      notAfter: Number(device['not_after']),
      cert: {
        statement: expectRecord(
          expectRecord(device['cert'], 'device certificate')['statement'],
          'device certificate statement'
        ),
        identity_signature: expectString(
          expectRecord(device['cert'], 'device certificate')[
            'identity_signature'
          ],
          'device certificate signature'
        ),
      },
    });
    verifier = decodeBase64url(sigPublicKey);
    signerId = expectString(device['device_id'], 'device id');
  } else {
    throw new PublishError(
      'seal_signature_invalid',
      'the seal names no known signer'
    );
  }

  const sealBody = expectRecord(body['seal'], 'seal');
  const statement = parseStatement(
    'seal',
    expectRecord(sealBody['statement'], 'seal statement')
  );
  // The seal must cover this relic and version and be signed by the signer.
  // It need not list this device: a grant made after the seal writes its
  // wrap without re-sealing, so the wrap below is what names the recipient.
  const covered =
    statement.relic_id === relicId &&
    statement.version === version &&
    statement.signer_id === signerId;
  const signed = await verifyStatement(
    verifier,
    statementBytes('seal', statement),
    expectString(sealBody['signature'], 'seal signature')
  );
  if (!covered || !signed) {
    throw new PublishError(
      'seal_signature_invalid',
      `version ${version} of relik ${relicId} does not carry a seal this machine can verify`,
      { relic_id: relicId, version }
    );
  }
  if (
    editor !== undefined &&
    !(await editorMaySeal({
      origin,
      pin,
      relicId,
      editor,
      sealedAt: statement.at,
      authority: signerRecord['authority'],
      blocks: signerRecord['blocks'],
    }))
  ) {
    throw new PublishError(
      'seal_signature_invalid',
      `version ${version} of relik ${relicId} was published by someone the owner did not let edit it, so this machine will not open it`,
      { relic_id: relicId, version }
    );
  }

  const wrap = expectRecord(body['wrap'], 'wrap');
  if (wrap['recipient_key_id'] !== keyId) {
    throw new PublishError(
      'wrap_unopenable',
      `the wrapped key for version ${version} is not addressed to this device`,
      { relic_id: relicId, version }
    );
  }
  let key: Uint8Array;
  try {
    key = await unwrapVersionKey({
      recipient: session.signer.recipient,
      relicId,
      version,
      enc: expectString(wrap['enc'], 'wrap enc'),
      ct: expectString(wrap['ct'], 'wrap ct'),
    });
  } catch {
    throw new PublishError(
      'wrap_unopenable',
      `the wrapped key for version ${version} does not open with this device`,
      { relic_id: relicId, version }
    );
  }
  // HPKE base mode opens a wrap of any key the service chose. Only the
  // commitment the owner signed into the seal tells the right key apart.
  const commitment = await keyCommitment({ relicId, version, key });
  if (commitment !== statement.key_commitment) {
    throw new PublishError(
      'seal_key_mismatch',
      `the key wrapped for version ${version} does not match the key its seal commits to`,
      { relic_id: relicId, version }
    );
  }
  return key;
}

/**
 * Bind this machine's owner to a public relic it published, so the owner can
 * manage it from the dashboard. Authorized by the device, not a passkey.
 */
export async function bindOwner(
  input: { readonly relic_id: string },
  deps: PublishDeps
): Promise<{
  readonly relic_id: string;
  readonly owner: { readonly email: string; readonly fingerprint: string };
}> {
  const state = await loadPublishState(input.relic_id);
  if (state === undefined) {
    throw new PublishError(
      'no_local_publish_state',
      `relik ${input.relic_id} was not published from this machine, so its owner cannot be bound here.`
    );
  }
  const session = await deviceSession(deps);
  const at = Date.now();
  const nonce = freshNonce();
  const statement: StatementMap['owner_bind'] = {
    at,
    device_id: session.entry.device_id,
    nonce,
    owner_identity_id: session.pin.identity_id,
    relic_id: input.relic_id,
  };
  const signature = await signDeviceStatement(
    session.signer,
    'owner_bind',
    statement
  );
  const body = expectRecord(
    await postJson(
      deps,
      `${deps.serviceOrigin}/api/relics/${input.relic_id}/owner`,
      {
        publish_token: state.publish_token,
        device_auth: {
          device_id: session.entry.device_id,
          nonce,
          at,
          signature,
        },
      }
    ),
    'owner binding'
  );
  const ownerParty = expectRecord(body['owner'], 'owner');
  const owner = await partyIdentity(
    expectRecord(ownerParty['identity'], 'owner identity')
  );
  assertOwnerPin(session.pin, {
    identityId: owner.identityId,
    email: expectString(ownerParty['email'], 'owner email'),
    kem: owner.kem,
    sig: owner.sig,
  });
  return { relic_id: input.relic_id, owner: await ownerDisplay(session.pin) };
}

/** How `autoBindOwner` left one public relik. */
export interface AutoBindOutcome {
  readonly status:
    | 'bound'
    | 'already_owned'
    | 'no_device'
    | 'skipped'
    | 'failed';
  /** The refusal or error code behind `skipped` and `failed`. */
  readonly code?: string;
}

/** Refusals that mean the relik is not claimable, not that something broke. */
const UNCLAIMABLE: Readonly<Record<string, true>> = {
  relic_expired: true,
  relic_removed: true,
  relic_not_found: true,
  invalid_publish_token: true,
  no_local_publish_state: true,
};

/**
 * Binds this machine's owner to a public relik it published, when this machine
 * has a confirmed device, and never throws. A relik that already has an owner
 * is reported as such rather than as an error, so the call is safe to repeat.
 */
export async function autoBindOwner(
  relicId: string,
  deps: PublishDeps
): Promise<AutoBindOutcome> {
  const entry = await loadDeviceEntry(deps.serviceOrigin);
  if (entry?.owner === undefined) return { status: 'no_device' };
  try {
    await bindOwner({ relic_id: relicId }, deps);
    return { status: 'bound' };
  } catch (error) {
    const code =
      error instanceof ServerRefusal || error instanceof PublishError
        ? error.code
        : 'unexpected_error';
    if (code === 'owner_exists') return { status: 'already_owned' };
    return {
      status: Object.hasOwn(UNCLAIMABLE, code) ? 'skipped' : 'failed',
      code,
    };
  }
}

/** What `bindAllPublished` did across this machine's public reliks. */
export interface BindAllResult {
  readonly bound: number;
  readonly already_owned: number;
  readonly skipped: number;
  readonly failed: readonly {
    readonly relic_id: string;
    readonly code: string;
  }[];
}

const BIND_CONCURRENCY = 4;

/**
 * Binds the owner on every public relik this machine published and has not
 * seen expire. Runs when a device is confirmed, so reliks posted before the
 * owner was known become manageable without a call per relik.
 */
export async function bindAllPublished(
  deps: PublishDeps,
  now: number = Date.now()
): Promise<BindAllResult> {
  const { records } = await loadPublishInventory();
  const live = records.filter(({ state }) => {
    const expires = state.expires_at;
    return (
      expires === undefined || expires === null || Date.parse(expires) > now
    );
  });
  const expired = records.length - live.length;
  const tally = { bound: 0, already_owned: 0, skipped: expired };
  const failed: { relic_id: string; code: string }[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const record = live[next++];
      if (record === undefined) return;
      const outcome = await autoBindOwner(record.relic_id, deps);
      if (outcome.status === 'bound') tally.bound++;
      else if (outcome.status === 'already_owned') tally.already_owned++;
      else if (outcome.status === 'skipped') tally.skipped++;
      else
        failed.push({
          relic_id: record.relic_id,
          code: outcome.code ?? outcome.status,
        });
    }
  };
  await Promise.all(Array.from({ length: BIND_CONCURRENCY }, worker));
  return { ...tally, failed };
}

/** One private relic as the list shows it. It carries no key and no token. */
export interface PrivateRelicRow {
  readonly relic_id: string;
  readonly access: 'private';
  readonly version: number;
  readonly filename: string | null;
  readonly published_at: string | null;
  readonly expires_at: string | null;
  /** Links this machine made, as the service reports them now. */
  readonly links: readonly LocalLink[];
}

/**
 * A link this machine made. `url` is present only when the service, just now,
 * reported the link live: the local record is key material, and says nothing
 * about a link turned off or changed in the browser or on another machine.
 */
export interface LocalLink {
  readonly link_id: string;
  /** `unverified`: the service could not be asked, so nothing here is current. */
  readonly status: ServedLink['status'] | 'not_found' | 'unverified';
  /** The level in force, or the level it was made with when unverified. */
  readonly level: AccessLevel;
  readonly expires_at: string | null;
  readonly url?: string | undefined;
  readonly name?: string | undefined;
}

/** Relics asked about at once while listing. */
const LIST_LINK_CONCURRENCY = 4;

async function localLinks(
  deps: PublishDeps,
  relicId: string,
  state: PrivatePublishState,
  made: Readonly<Record<string, LinkState>>,
  now: number
): Promise<LocalLink[]> {
  const unexpired = Object.entries(made).filter(
    ([, link]) => link.expires_at === null || Date.parse(link.expires_at) > now
  );
  if (unexpired.length === 0) return [];
  let served: readonly ServedLink[] | undefined;
  // The publish token only ever goes to the service that issued it.
  if (state.service_origin === deps.serviceOrigin) {
    try {
      const session = await deviceSession(deps);
      served = (
        await fetchRecipients(deps, relicId, state.publish_token, session.pin)
      ).links;
    } catch {
      served = undefined;
    }
  }
  return unexpired.map(([linkId, link]) => {
    const current = served?.find((item) => item.linkId === linkId);
    return {
      link_id: linkId,
      status:
        served === undefined ? 'unverified' : (current?.status ?? 'not_found'),
      level: current?.level ?? link.level,
      expires_at: link.expires_at,
      ...(current?.status === 'live'
        ? {
            url: linkUrl(link.relic_origin, relicId, decodeKey(link.secret)),
          }
        : {}),
      ...(link.name === undefined ? {} : { name: link.name }),
    };
  });
}

/**
 * The private relics this machine holds. Rows come from local state; only a
 * relik with links this machine made is asked about, which spends no open.
 */
export async function listPrivateRelics(
  deps: PublishDeps
): Promise<PrivateRelicRow[]> {
  const rows = await loadPrivateInventory();
  const made = await loadLinkInventory();
  const now = Date.now();
  const listed: PrivateRelicRow[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      const row = rows[index];
      if (row === undefined) return;
      const { relic_id, state } = row;
      listed[index] = {
        relic_id,
        access: 'private',
        version: state.version,
        filename: state.filename ?? null,
        published_at: state.published_at ?? null,
        expires_at: state.expires_at ?? null,
        links: await localLinks(
          deps,
          relic_id,
          state,
          made[relic_id] ?? {},
          now
        ),
      };
    }
  };
  await Promise.all(Array.from({ length: LIST_LINK_CONCURRENCY }, worker));
  return listed;
}

/** One private relic as the show tool reports it: the current version and who can open it. */
export interface PrivateShowResult {
  readonly relic_id: string;
  readonly access: 'private';
  readonly version: number;
  readonly filename: string | null;
  readonly expires_at: string | null;
  readonly owner: { readonly email: string; readonly fingerprint: string };
  readonly recipients: readonly PrivateRecipientOutput[];
  readonly links: readonly PrivateLinkRow[];
}

/** One link as the show tool reports it. `url` only for a live link this machine made. */
export interface PrivateLinkRow {
  readonly link_id: string;
  readonly level: AccessLevel;
  readonly status: ServedLink['status'];
  readonly expires_at: string | null;
  readonly created_at: string | null;
  readonly created_by: string | null;
  readonly last_opened_at: string | null;
  readonly joined: readonly string[];
  readonly url?: string | undefined;
  readonly name?: string | undefined;
}

/**
 * One private relic, with its current version read from the service and the
 * readers the verified recipients read names. No key is returned.
 */
export async function showPrivateRelic(
  deps: PublishDeps,
  relicId: string
): Promise<PrivateShowResult> {
  const state = await loadPrivatePublishState(relicId);
  if (state === undefined) {
    throw new PublishError(
      'no_local_publish_state',
      `relik ${relicId} is not a private relik this machine holds.`
    );
  }
  const session = await deviceSession(deps);
  const snapshot = await fetchRecipients(
    deps,
    relicId,
    state.publish_token,
    session.pin
  );
  const made = (await loadLinkInventory())[relicId] ?? {};
  return {
    relic_id: relicId,
    access: 'private',
    version: snapshot.version,
    filename: state.filename ?? null,
    expires_at: state.expires_at ?? null,
    owner: await ownerDisplay(session.pin),
    recipients: recipientOutput(snapshot.readers),
    links: snapshot.links.map((link) => {
      const local = made[link.linkId];
      return {
        link_id: link.linkId,
        level: link.level,
        status: link.status,
        expires_at:
          link.expiresAt === null
            ? null
            : new Date(link.expiresAt).toISOString(),
        created_at: link.createdAt,
        created_by: link.createdBy,
        last_opened_at: link.lastOpenedAt,
        joined: link.memberEmails,
        ...(local === undefined || link.status !== 'live'
          ? {}
          : {
              url: linkUrl(
                local.relic_origin,
                relicId,
                decodeKey(local.secret)
              ),
            }),
        ...(local?.name === undefined ? {} : { name: local.name }),
      };
    }),
  };
}
