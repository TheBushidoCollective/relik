/**
 * The server's record of a relic's life.
 *
 * The server holds only ciphertext and metadata, plus optional unencrypted
 * cover images stored in object storage for link previews. Nothing here is
 * finer than the ten-value renderer class and the publishing client name,
 * which is the whole of what the frame conceded (`spec/format.md` 3.2).
 * A filename or a declared mimetype appearing in this file is drift.
 */

import {
  type AuthenticationResponseJSON,
  type DecisionVerdict,
  normalizeEmail,
  type RendererClass,
} from '@relic/format';
import type {
  AccessLevel,
  AttestPurpose,
  BrowserAssertionJSON,
  SealAuthorityJSON,
  SignedStatementBody,
  StatementKind,
} from '@relic/format/private';
import type { CoverKind, CoverType } from '@relic/format/cover';
import type { StateRow } from '@relic/format/state';
import { sha256Hex } from './gcs.ts';
import { OWNER_MISMATCH_DETAIL, ProblemError } from './problems.ts';

export type { DecisionVerdict };

export function looksLikeEmail(value: string): boolean {
  return value.length <= 320 && /^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(value);
}
/** Why a relic was removed. Private; the public code is always the same. */
export type ReasonClass =
  | 'abuse'
  | 'legal'
  | 'blocklist_match'
  | 'operator_error';

export interface RelicCover {
  readonly version: number;
  readonly sha256: string /* lowercase hex of stored bytes */;
  readonly type: CoverType;
  readonly kind: CoverKind;
  readonly bytes: number;
  readonly uploadedAt: number;
}

/** What makes a row a public copy. Present exactly when `access` says so. */
export interface PublicCopyFields {
  readonly originId: string;
  readonly originVersion: number;
  /** Attested by the owner, then verified against the stored object. */
  readonly ciphertextSha256: string;
  /** `keyCommitment({relicId: copyId, version: 1, key})`. */
  readonly keyCommitment: string;
  /**
   * The wrapped content key, base64. Absent while the copy is pending and
   * after it is destroyed. It lives in the row so that destroying it is one
   * compare-and-swap and a late write cannot bring it back.
   */
  readonly wrappedKey?: string | undefined;
  /**
   * The object generation `complete` verified. Every read grant names it, so
   * replaced or restored bytes are never served.
   */
  readonly generation?: string | undefined;
  readonly indexed: boolean;
  readonly destroyedAt?: number | undefined;
  /** The one cover image the owner approved. */
  readonly cover?:
    | {
        readonly kind: CoverKind;
        readonly type: CoverType;
        readonly sha256: string;
        readonly bytes: number;
      }
    | undefined;
  readonly attestation: StoredAttestation;
}

/** `public-copy/{originId}/{copyId}.json`: how an original finds its copies. */
export interface PublicCopyIndexRow {
  readonly copyId: string;
  readonly originId: string;
  readonly originVersion: number;
  readonly ownerIdentityId: string;
  readonly createdAt: number;
}

export interface RelicRow {
  readonly id: string;
  readonly publishIp: string;
  /** The app server's own clock. The publishing client's is never trusted. */
  readonly grantedAt: number;
  /**
   * When the publisher asked for a lifetime. Undefined means the relic never
   * expires on its own; only deletion ends it.
   */
  readonly expiresAt: number | undefined;
  readonly rendererClass: RendererClass;
  readonly publishingClient: string;
  readonly declaredSizeBytes: number;
  /**
   * Which version of the ciphertext the row serves, 1-based. Version 1 is
   * the original grant's upload; every republish increments. The number
   * never resets, and the cap counts across all of it, so a republished
   * relic cannot buy fresh egress.
   */
  readonly version: number;
  /**
   * SHA-256 of the publish token, hex. The token itself leaves the server
   * exactly once, in the first grant response, and possession of it is the
   * only way to republish. The store is a bucket of JSON documents, so what
   * lands here must not be replayable as that credential.
   */
  readonly publishTokenHash: string;
  /** Set when the object actually lands. Absent means granted, never filled. */
  publishedAt?: number | undefined;
  objectLength?: number | undefined;
  objectCrc32c?: string | undefined;
  /** Mints consumed against the per-relic cap, across all versions. */
  mintsUsed: number;
  /**
   * A plaintext field about a relic the service holds. Publisher-declared,
   * stored in the clear so previews show a human-chosen name rather than a
   * blank card. A removal must take it with the row.
   */
  title?: string | undefined;
  /**
   * Verified email address of the relic's creator, if provided at publish/republish.
   * Used to notify the creator when comments arrive.
   */
  ownerEmail?: string | undefined;
  cover?: RelicCover | undefined;
  /**
   * True from a republish that asked for change notices (the default) until
   * claimVersionNotice consumes it. Absent on version 1, legacy rows, and after notify: false.
   */
  readonly noticePending?: boolean | undefined;
  readonly shareVerifier?: string | undefined;
  /**
   * True when the publisher asked for decisions on this relic. Decisions are
   * closed unless it is set: the verifier alone does not open them, because
   * the author, not the client version, decides whether a relic takes a
   * verdict. Absent on legacy rows, which stay closed until republished.
   */
  readonly decisionsOpen?: boolean | undefined;
  readonly settings?: {
    readonly suggestions: boolean;
    readonly comments: boolean;
    /** Unset until the owner chooses, or a signature request turns it on. */
    readonly signing?: boolean | undefined;
    readonly notifications: boolean;
  };
  readonly settingsChangedAt?: number;
  readonly settingsChangedBy?: 'publisher' | 'owner';
  readonly signingOpen?: {
    readonly requestId: string;
    readonly version: number;
  };
  readonly lockedVersions?: readonly number[];
  /**
   * Number of enrolled share addresses reserved against the per-relic cap.
   * Advanced atomically via compare-and-swap when reserving share capacity.
   */
  sharesCount?: number | undefined;
  versionDigests?: Readonly<Record<string, string>> | undefined;
  /** Private relics only: the access mode the server declares. Absent on public relics. */
  readonly access?: 'private' | 'public_copy' | undefined;
  readonly publicCopy?: PublicCopyFields | undefined;
  readonly ownerIdentityId?: string | undefined;
  /**
   * The verified address of a web publisher who had no identity yet, held until
   * they make one. Never set beside `ownerIdentityId`, and never `ownerEmail`,
   * which any publisher may name and which only addresses notices.
   */
  readonly ownerAddress?: string | undefined;
  /** Latest private lifecycle deadline, which cannot move earlier on shortening. */
  readonly privateErasureAt?: number;
  /** Bumped by every grant and revocation. A seal or grant that read an older value loses. */
  readonly accessEpoch?: number | undefined;
  /**
   * Per normalized grantee address: the latest revocation or regrant that
   * fenced the address's invitations, the access epoch it committed at, and the
   * nonce of its attestation. Written in the same compare-and-swap as the
   * epoch, so the fence and the epoch never disagree.
   */
  readonly accessFence?:
    | Readonly<
        Record<string, { readonly epoch: number; readonly nonce: string }>
      >
    | undefined;
  /** The highest version whose seal the server recorded. It is provisional until the owner-epoch recheck passes. */
  readonly sealedVersion?: number | undefined;
  /** Versions the owner deleted. The row keeps the number so it is never reused. */
  readonly deletedVersions?: readonly number[] | undefined;
  /** Rises each time saved values are cleared; older saves are refused. */
  readonly stateReset?: number | undefined;
  /** Private relics only: the link preview the publisher asked for. Covers are accepted only while it is set. */
  readonly linkPreview?: { readonly title: string } | undefined;
  /** Private relics only: the title sealed to the owner, for their own listing. */
  readonly ownerTitle?:
    | { readonly enc: string; readonly ct: string }
    | undefined;
  /** The highest version an editor, not the owner, sealed. */
  readonly editorSealedVersion?: number | undefined;
  /** When the latest version was opened, and the identity that opened it. An editor waits for another's upload. */
  readonly versionOpenedAt?: number | undefined;
  readonly openedBy?: string | undefined;
  /**
   * Owner writes that can take editing away: how many have begun, and those
   * still in flight, by token, each with the time it is given up on. An editor's
   * seal commits only when neither moved since its authority was read.
   */
  readonly authoritySeq?: number | undefined;
  readonly authorityPending?: Readonly<Record<string, number>> | undefined;
  /**
   * The links whose creation committed. A link row not named here is invisible:
   * it belongs to a create that has not committed, or lost.
   */
  readonly linkIds?: readonly string[] | undefined;
  /**
   * A version opened by a publisher that cannot wrap to links. No link is made
   * while its upload can still land.
   */
  readonly legacyUpload?:
    | { readonly version: number; readonly until: number }
    | undefined;
  /** Identity ID to the owner's latest signed `editor_block` for that person. */
  readonly editorBlocks?:
    | Readonly<
        Record<
          string,
          {
            readonly statement: Record<string, unknown>;
            readonly identitySignature: string;
          }
        >
      >
    | undefined;
}

export interface SettingsChangeRow {
  readonly at: number;
  readonly by: 'publisher' | 'owner';
  readonly settings: NonNullable<RelicRow['settings']> & {
    readonly decisions: boolean;
  };
  readonly expiresAt: number | undefined;
  readonly attestation?: StoredAttestation;
}

export interface SigningRequestRow {
  readonly statement: Record<string, unknown>;
  readonly signature: string;
  readonly signerKind: 'identity' | 'device';
  readonly signerId: string;
  readonly attestation?: StoredAttestation;
  readonly layoutCiphertext: string;
  readonly status: 'open' | 'complete' | 'cancelled';
  readonly createdAt: number;
  readonly completedAt?: number;
  readonly cancelledAt?: number;
  readonly cancellation?: {
    readonly statement: Record<string, unknown>;
    readonly signature: string;
    readonly signerKind: 'identity' | 'device';
    readonly attestation?: StoredAttestation;
  };
  readonly completionMailedAt?: number;
  /** Signatures admitted by the request CAS; unlisted signature objects are orphans. */
  readonly signedBy?: readonly number[];
}

export interface ReceiptRow {
  readonly version: number;
  readonly identityId: string;
  readonly kind: 'served' | 'opened';
  readonly at: number;
  readonly statement?: Record<string, unknown>;
  readonly identitySignature?: string;
}

export interface SignatureRow {
  readonly signerIndex: number;
  readonly email: string;
  readonly attestation: StoredAttestation;
  readonly markCiphertext: string;
  readonly recordedAt: number;
  readonly openedReceipt?: ReceiptRow;
}

export function assertVersionUnlocked(row: RelicRow, version: number): void {
  if (row.signingOpen?.version === version)
    throw new ProblemError('signing_in_progress', { locked_version: version });
  if (row.lockedVersions?.includes(version))
    throw new ProblemError('version_locked', { locked_version: version });
}

/**
 * Applies a republisher's ownership to the row being written. Refuses when
 * another binder got there first.
 */
export function bindRowOwner(
  row: RelicRow,
  binding: OwnerBinding | undefined
): RelicRow {
  if (binding === undefined) return row;
  if (
    row.ownerIdentityId !== undefined &&
    row.ownerIdentityId !== binding.ownerIdentityId &&
    row.ownerIdentityId !== binding.replaces
  ) {
    throw new ProblemError('owner_required', {
      relic_id: row.id,
      detail: OWNER_MISMATCH_DETAIL,
    });
  }
  const { ownerAddress: _claimed, ...rest } = row;
  return { ...rest, ownerIdentityId: binding.ownerIdentityId };
}

export function assertPublicRepublishUnlocked(row: RelicRow): void {
  if (row.access === 'private') return;
  if (row.signingOpen !== undefined)
    throw new ProblemError('signing_in_progress', {
      locked_version: row.signingOpen.version,
    });
  if (row.lockedVersions?.includes(row.version))
    throw new ProblemError('version_locked', { locked_version: row.version });
}

export function updateSigningStatus(
  current: SigningRequestRow,
  change: (row: SigningRequestRow) => SigningRequestRow
): SigningRequestRow {
  const next = change(structuredClone(current));
  for (const key of [
    'statement',
    'signature',
    'signerKind',
    'signerId',
    'attestation',
    'layoutCiphertext',
    'createdAt',
  ] as const) {
    if (JSON.stringify(next[key]) !== JSON.stringify(current[key]))
      throw new Error(`signing request ${key} is immutable`);
  }
  return next;
}

export interface DecisionRow {
  readonly id: string;
  readonly relicId: string;
  readonly version: number;
  readonly verdict: DecisionVerdict;
  readonly author: string;
  readonly createdAt: number;
  readonly versionDigest: string;
  /** The passkey that confirmed it; absent when an authorized browser did. */
  readonly credentialId?: string | undefined;
  /** The authorized browser that confirmed it. */
  readonly browserId?: string | undefined;
}

export interface PasskeyCredential {
  readonly credentialId: string;
  readonly publicKeyJwk: JsonWebKey;
  readonly alg: -7 | -257;
  readonly signCount: number;
  readonly transports?: readonly string[];
  readonly createdAt: number;
  readonly lastUsedAt?: number;
  readonly registeredWith?: string;
}

export interface PasskeyRecord {
  readonly email: string;
  readonly address?: string;
  readonly userHandle: string;
  readonly credentials: readonly PasskeyCredential[];
}

export interface WebauthnChallengeRow {
  readonly challengeHash: string;
  /**
   * The normalized address; absent only on a usernameless `sign_in` challenge.
   */
  readonly email?: string;
  readonly purpose:
    | 'register'
    | 'enroll'
    | 'decide'
    | 'sign_in'
    | 'browser_sign_in'
    | 'attest';
  /** The authorized browser whose session this challenge was issued to. */
  readonly browserId?: string;
  readonly expiresAt: number;
  readonly userHandle?: string;
  readonly assertedBy?: string;
  readonly relicId?: string;
  readonly signingRequestId?: string;
  readonly version?: number;
  readonly verdict?: DecisionVerdict;
  /** Set when `purpose` is `attest`: the statement family the challenge answers. */
  readonly attestPurpose?: AttestPurpose;
  readonly credentialId?: string;
  readonly enrollmentId?: string;
}

export interface ShareRow {
  readonly relicId: string;
  /** trimmed, lowercased */
  readonly email: string;
  readonly addedAt: number;
  readonly sharedBy: 'publisher' | 'reader';
}

export interface OptOutRow {
  readonly relicId: string;
  /** sha256 hex of the normalized address */
  readonly addressHash: string;
  readonly at: number;
}

/** The attestation a stored record was verified from. It re-verifies offline from the store alone. */
interface AttestationBase {
  readonly statements: readonly {
    readonly kind: StatementKind;
    readonly statement: Record<string, unknown>;
    readonly identitySignature: string;
  }[];
  readonly nonce: string;
  readonly rpId: string;
  readonly origin: string;
  readonly verifiedAt: number;
}
/** Made with a passkey assertion. */
export interface PasskeyAttestation extends AttestationBase {
  readonly credential: AuthenticationResponseJSON;
  readonly credentialId: string;
  readonly credentialPublicKeyJwk: JsonWebKey;
  readonly credentialAlg: -7 | -257;
  readonly browser?: never;
}
/** Made with an authorized browser's signature. */
export interface BrowserAttestation extends AttestationBase {
  readonly browser: {
    readonly assertion: BrowserAssertionJSON;
    /** Base64url SEC1, the key the assertion verifies under. */
    readonly sigPublicKey: string;
    readonly label: string;
    /** The owner identity's `browser_cert` for that key. */
    readonly cert: SignedStatementBody;
  };
  readonly credential?: never;
  readonly credentialId?: never;
  readonly credentialPublicKeyJwk?: never;
  readonly credentialAlg?: never;
}
export type StoredAttestation = PasskeyAttestation | BrowserAttestation;

export interface BrowserEnrollmentRow {
  readonly enrollmentId: string;
  readonly browserId: string;
  readonly kemPublicKey: string;
  readonly sigPublicKey: string;
  readonly label: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly status: 'pending' | 'approved';
}
/** What allowed a browser to be authorized. */
export type BrowserAuthorizer =
  | { readonly kind: 'passkey'; readonly credentialId: string }
  | { readonly kind: 'browser'; readonly browserId: string }
  | { readonly kind: 'device'; readonly deviceId: string };
export interface BrowserRecord {
  readonly browserId: string;
  readonly ownerIdentityId: string;
  readonly kemPublicKey: string;
  readonly sigPublicKey: string;
  readonly label: string;
  readonly authorizedAt: number;
  readonly authorizedBy: BrowserAuthorizer;
  readonly cert: SignedStatementBody;
  /** Absent for a browser a machine approved. */
  readonly attestation?: StoredAttestation | undefined;
  /** The owner identity sealed to this browser's key. Deleted on removal. */
  readonly sealedBundle?: string | undefined;
  readonly lastSignInAt?: number | undefined;
  readonly revokedAt?: number | undefined;
  readonly revocation?: StoredAttestation | undefined;
  /** The browser whose removal took this one with it. */
  readonly revokedWith?: string | undefined;
  /**
   * For a browser a machine approved: the browser that had given that machine
   * its authority. Removing it removes this one.
   */
  readonly authorityGrantedBy?: string | undefined;
}
export interface IdentityCredentialBinding {
  readonly credentialId: string;
  readonly encryptedBundle: string;
  readonly boundAt: number;
  readonly attestation: StoredAttestation;
}
export interface RecoveryDesignation {
  readonly recoveryIdentityId: string;
  readonly recoveryEmail: string;
  readonly designatedAt: number;
  readonly attestation: StoredAttestation;
}
/** Stored with its email normalized (see `normalizeIdentityRecord`). */
export interface IdentityRecord {
  readonly identityId: string;
  readonly email: string;
  readonly address: string;
  readonly kemPublicKey: string;
  readonly sigPublicKey: string;
  readonly kemKeyId: string;
  readonly createdAt: number;
  readonly retiredAt?: number | undefined;
  readonly replacedBy?: string | undefined;
  readonly registration: StoredAttestation;
  readonly credentials: readonly IdentityCredentialBinding[];
  readonly recovery?: RecoveryDesignation | undefined;
  /**
   * The owner's latest signed recovery_designation, a removal included (the
   * roster's `recovery_statement`). Absent on an identity that never designated.
   */
  readonly recoveryStatement?: StoredAttestation | undefined;
  /**
   * KEM key ids of recovery holders the owner has replaced or removed whose
   * wraps are not yet swept (PS2-06). Cleared only after the sweep succeeds, so
   * a failed sweep is finished by the next designation.
   */
  readonly pendingRecoverySweep?: readonly string[] | undefined;
  readonly accessLogRetentionDays: number;
  readonly recipientsEpoch: number;
}
export interface DeviceEnrollmentRow {
  readonly enrollmentId: string;
  readonly deviceId: string;
  readonly kemPublicKey: string;
  readonly sigPublicKey: string;
  readonly label: string;
  readonly backend: 'secure-enclave' | 'file';
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly status: 'pending' | 'approved';
}
export interface DeviceRecord {
  readonly deviceId: string;
  readonly ownerIdentityId: string;
  readonly kemPublicKey: string;
  readonly sigPublicKey: string;
  readonly kemKeyId: string;
  readonly label: string;
  readonly backend: 'secure-enclave' | 'file';
  readonly notAfter: number;
  readonly certifiedAt: number;
  readonly cert: StoredAttestation;
  readonly revokedAt?: number | undefined;
  readonly revocation?: StoredAttestation | undefined;
  /** Set while the owner lets this machine authorize browsers. */
  readonly browserAuthority?:
    | {
        readonly sealedBundle: string;
        readonly attestation: StoredAttestation;
        readonly grantedAt: number;
      }
    | undefined;
}
/** Who holds a KEM public key: at most one identity or device ever does. */
export interface KemHolder {
  readonly kind: 'identity' | 'device';
  readonly id: string;
}
export interface WrapRow {
  readonly relicId: string;
  readonly version: number;
  readonly recipientKeyId: string;
  readonly enc: string;
  readonly ct: string;
  readonly createdAt: number;
  readonly source: 'seal' | 'grant' | 'backfill';
  /** The access epoch the write committed at. Absent reads as 0. */
  readonly epoch?: number | undefined;
}
export interface SealRow {
  readonly relicId: string;
  readonly version: number;
  readonly statement: Record<string, unknown>;
  readonly signature: string;
  readonly signerKind: 'device' | 'identity' | 'editor';
  /** The owner-side signer, or the editor's identity ID. */
  readonly signerId: string;
  readonly sealedAt: number;
  /** For an editor's seal: the owner-signed facts that let them publish. */
  readonly authority?: SealAuthorityJSON | undefined;
}
/** The owner's level for one grant, invitation or link. Absent means `comment`, or the link's own level. */
export interface LevelRecord {
  readonly level: AccessLevel;
  readonly statement: Record<string, unknown>;
  readonly identitySignature: string;
  readonly attestation: StoredAttestation;
}
/** One identity that joined a link. */
export interface LinkMember {
  readonly identityId: string;
  readonly email: string;
  readonly statement: Record<string, unknown>;
  readonly linkSignature: string;
  readonly identitySignature: string;
  readonly joinedAt: number;
}
/** A share link: its owner-signed grant and what the holder of its secret is checked against. */
export interface LinkRow {
  readonly relicId: string;
  /** Lowercase hex, derived from the secret. */
  readonly linkId: string;
  readonly ownerIdentityId: string;
  readonly kemPublicKey: string;
  readonly sigPublicKey: string;
  /** The `recipient_key_id` of this link's wraps. */
  readonly kemKeyId: string;
  readonly statement: Record<string, unknown>;
  readonly signature: string;
  readonly signerKind: 'identity' | 'device';
  readonly signerId: string;
  /** Hex SHA-256 of the link's `link_auth`. */
  readonly verifier: string;
  readonly encryptedBundle: string;
  /** The link secret sealed to the owner's identity key. */
  readonly escrow: { readonly enc: string; readonly ct: string };
  /** The owner's name for the link, sealed to them. */
  readonly label?: { readonly enc: string; readonly ct: string } | undefined;
  readonly versions: readonly number[];
  readonly expiresAt?: number | undefined;
  readonly createdAt: number;
  readonly attestation?: StoredAttestation | undefined;
  readonly level?: LevelRecord | undefined;
  readonly revokedAt?: number | undefined;
  readonly revocation?:
    | {
        readonly statement: Record<string, unknown>;
        readonly signature: string;
        readonly signerKind: 'identity' | 'device';
        readonly signerId: string;
      }
    | undefined;
  readonly lastOpenedAt?: number | undefined;
  readonly members: readonly LinkMember[];
}

export interface GrantRow {
  readonly relicId: string;
  readonly level?: LevelRecord | undefined;
  readonly granteeIdentityId: string;
  readonly ownerIdentityId: string;
  readonly versions: readonly number[];
  readonly grantedAt: number;
  readonly attestation: StoredAttestation;
  readonly grantStatement?: {
    readonly statement: Record<string, unknown>;
    readonly identitySignature: string;
  };
  readonly revokedAt?: number | undefined;
  readonly revocation?: StoredAttestation | undefined;
}
/**
 * An invitation for an address with no private-share key yet (plan 3.2). Its
 * temporary and claimant wraps live inside the row, not in `m/wrap/`. The
 * row's `customTime` follows invitation expiry until claim, then relik expiry.
 */
export interface InviteRow {
  readonly relicId: string;
  readonly level?: LevelRecord | undefined;
  /** Lowercase hex of the invitation's KEM key id. */
  readonly inviteId: string;
  readonly ownerIdentityId: string;
  /** Normalized address the invitation is bound to. */
  readonly invitedEmail: string;
  /** Base64url SEC1 public key the owner signed in the invitation statement. */
  readonly invitePublicKey: string;
  /** Versions listed, minus any deleted since. */
  readonly versions: readonly number[];
  readonly expiresAt: number;
  readonly createdAt: number;
  /** The relik access epoch observed when this invitation was created. */
  readonly createdAccessEpoch?: number | undefined;
  readonly status: 'open' | 'claimed' | 'revoked';
  /** Wraps of the listed versions to the invite key. Empty once claimed or revoked. */
  readonly wraps: readonly {
    readonly version: number;
    readonly enc: string;
    readonly ct: string;
  }[];
  /** Wraps to the claimant's identity, committed atomically with the claim. */
  readonly claimWraps?:
    | readonly {
        readonly version: number;
        readonly enc: string;
        readonly ct: string;
      }[]
    | undefined;
  readonly claim?:
    | {
        readonly statement: Record<string, unknown>;
        readonly identitySignature: string;
      }
    | undefined;
  /** The owner's attested grant tap. Its single statement is the `invite` statement. */
  readonly attestation: StoredAttestation;
  readonly claimedAt?: number | undefined;
  readonly claimantIdentityId?: string | undefined;
  readonly revokedAt?: number | undefined;
}

/** Lookup index only. Invitation rows themselves decide claim authority. */
export interface InviteClaimIndex {
  readonly relicId: string;
  readonly identityId: string;
  readonly inviteIds: readonly string[];
}
export interface AccessRequestRow {
  readonly relicId: string;
  readonly requesterIdentityId: string;
  readonly requestedAt: number;
  readonly status: 'pending' | 'granted' | 'declined';
  readonly decidedAt?: number | undefined;
  readonly attestation: StoredAttestation;
}
export interface OwnedRelicRow {
  readonly relicId: string;
  readonly ownerIdentityId: string;
  readonly access: 'public' | 'private' | 'public_copy';
  readonly at: number;
}
/** `owner-address/{sha256(address)}/{relicId}`: reliks awaiting an identity. */
export interface AddressOwnedRow {
  readonly relicId: string;
  readonly ownerAddress: string;
  readonly at: number;
}
/**
 * What a private relik's republish holds the row to as it opens a version,
 * checked in the same write.
 */
export interface RecipientFence {
  /**
   * A publisher that cannot wrap to links: no link may have committed since
   * the row it was checked against, and none may be made while its upload can
   * land.
   */
  readonly legacy?: { readonly links: number; readonly until: number };
  /** No editor version may have been sealed since the check. Absent replaces it. */
  readonly editor?: { readonly sealedVersion: number | undefined };
  /** Who opened the version: an editor waits for it. */
  readonly opened: { readonly by: string; readonly at: number };
}

/**
 * The cover showing what readers see now: the row's version, or, while a later
 * one is still being uploaded, the last sealed one.
 */
export function currentCover(row: RelicRow): RelicRow['cover'] {
  const { cover } = row;
  return cover !== undefined &&
    (cover.version === row.version || cover.version === row.sealedVersion)
    ? cover
    : undefined;
}

/**
 * The row with an authority write marked in flight until `until`, or its mark
 * taken off when `until` is absent.
 */
export function withAuthorityMark(
  row: RelicRow,
  token: string,
  until: number | undefined
): RelicRow {
  if (until === undefined) {
    const { [token]: _done, ...pending } = row.authorityPending ?? {};
    return { ...row, authorityPending: pending };
  }
  return {
    ...row,
    authoritySeq: (row.authoritySeq ?? 0) + 1,
    authorityPending: { ...row.authorityPending, [token]: until },
  };
}

/** The new version's row, fenced as the republish asked. */
export function fencedForRecipients(
  row: RelicRow,
  next: RelicRow,
  fence: RecipientFence | undefined
): RelicRow {
  if (fence === undefined) return next;
  const { legacy, editor, opened } = fence;
  if (legacy !== undefined && (row.linkIds?.length ?? 0) !== legacy.links) {
    throw new ProblemError('version_conflict');
  }
  if (
    editor !== undefined &&
    row.editorSealedVersion !== editor.sealedVersion
  ) {
    throw new ProblemError('version_moved', {
      relic_id: row.id,
      current_version: row.sealedVersion ?? row.version,
    });
  }
  return {
    ...next,
    openedBy: opened.by,
    versionOpenedAt: opened.at,
    ...(legacy === undefined
      ? {}
      : { legacyUpload: { version: next.version, until: legacy.until } }),
  };
}

/** The owner a verified republish writes, inside the new version's own write. */
export interface OwnerBinding {
  readonly ownerIdentityId: string;
  /** The retired identity this binding may take over from. */
  readonly replaces?: string | undefined;
}
/** One line of the owner's access log. Erased at `retainUntil` by the bucket's lifecycle rule. */
export interface AccessEvent {
  readonly eventId: string;
  readonly ownerIdentityId: string;
  readonly relicId: string;
  readonly at: number;
  readonly kind:
    | 'request'
    | 'grant'
    | 'share'
    | 'invite'
    | 'claim'
    | 'revoke'
    | 'wrap_fetch'
    | 'delete'
    | 'settings'
    | 'link_create'
    | 'link_revoke'
    | 'level'
    | 'edit';
  readonly version?: number | undefined;
  readonly actorIdentityId?: string | undefined;
  readonly actorDeviceId?: string | undefined;
  readonly actorEmail?: string | undefined;
  readonly subjectIdentityId?: string | undefined;
  readonly subjectEmail?: string | undefined;
  readonly retainUntil: number;
}
/**
 * A relic removed by the operator. Rows written before owner deletion existed
 * carry no `kind` and read as this shape.
 */
export interface OperatorTombstone {
  readonly kind?: 'operator' | undefined;
  readonly id: string;
  readonly publishIp: string;
  readonly publishedAt: number | undefined;
  readonly publishingClient: string;
  readonly rendererClass: RendererClass;
  readonly ciphertextHash: string;
  readonly deletedAt: number;
  readonly operator: string;
  readonly reasonClass: ReasonClass;
  readonly reportReference: string | undefined;
}
/** A relic its owner deleted: the id and the time, nothing else. */
export interface OwnerTombstone {
  readonly kind: 'owner';
  readonly id: string;
  readonly deletedAt: number;
}
export type Tombstone = OperatorTombstone | OwnerTombstone;

/** The record as stored: email normalized, so the address lookup can compare it exactly. */
export function normalizeIdentityRecord(
  record: IdentityRecord
): IdentityRecord {
  return { ...record, email: normalizeEmail(record.email) };
}

/** Joins key parts into one map key. The separator cannot occur in a hex or base64url part. */
function compositeKey(...parts: readonly string[]): string {
  return parts.join('\u0000');
}

/** Updates one entry of a map in place of a store document, returning the new value. */
function updateEntry<T>(
  map: Map<string, T>,
  key: string,
  change: (value: T) => T
): T | undefined {
  const current = map.get(key);
  if (current === undefined) return undefined;
  const next = change(current);
  map.set(key, next);
  return next;
}

/**
 * One record per mint attempt, granted or refused.
 *
 * `spec/service.md` 1.2: cap exhaustion, expiry, and all three flavors of
 * deletion share one HTTP status, so no view that groups by status can ever
 * tell them apart. This record is where the distinction survives, which is
 * why every dashboard and alert keys on `code` rather than on the status.
 */
export interface MintLogEntry {
  readonly relicId: string;
  readonly ip: string;
  readonly at: number;
  readonly endpoint: string;
  readonly outcome: 'granted' | 'refused';
  readonly code: string | undefined;
  readonly countedAsOpen: boolean;
  /** Which rule dropped it, when it was not counted. */
  readonly dropReason:
    | 'publishing_ip_match'
    | 'post_publish_window'
    | 'dedup'
    | 'search'
    | 'refused'
    | undefined;
  readonly consumedCap: boolean;
  readonly capRemaining: number;
  readonly occurrenceId: string;
}

export interface AbuseReport {
  readonly relicId: string;
  readonly category:
    | 'malware'
    | 'phishing'
    | 'csam'
    | 'copyright'
    | 'legal_process'
    | 'other';
  readonly description: string;
  readonly contact: string | undefined;
  readonly authority: string | undefined;
  readonly reference: string | undefined;
  readonly receivedAt: number;
}

/**
 * One comment on one relic.
 *
 * `ciphertext` is opaque. `format.md` 3.13 puts the comment key behind the
 * fragment, which never reaches the server, so this field cannot be read
 * here and must not be validated as anything but base64url. The caps on the
 * plaintext are enforced by `@relic/format` before encryption, and there is
 * no way to re-check them from this side.
 *
 * `author` is the whole of the participation record: a verified email
 * address for a human, or the literal `publisher` for a comment authorized
 * by the publish token. `frame.md`'s identity entry names holding this as a
 * real cost rather than a free one, so nothing beyond it is stored.
 */
export interface CommentRow {
  readonly id: string;
  readonly relicId: string;
  readonly author: string;
  readonly createdAt: number;
  readonly ciphertext: string;
  readonly version?: number | undefined;
  /**
   * Optional service-minted id of the comment this one answers.
   * Provided in the clear as a routing hint for notifications.
   * Never returned on public comment reads; the sealed copy in ciphertext is authoritative.
   */
  readonly addresses?: string | undefined;
  /**
   * When the sealed body was last replaced, in epoch millis like
   * `createdAt`. There is no edit history (`frame.md`): the service holds
   * one ciphertext per comment and an edit overwrites it, so the honest
   * record is that an edit happened, not what it replaced. Absent until the
   * first edit.
   */
  readonly editedAt?: number | undefined;
  /**
   * When the comment was marked resolved, and by whom. Deliberately clear
   * data: the resolution decides whether a republish is blocked, which the
   * service answers before any key exists on its side, so the operator
   * learns that a comment was settled and by which address and still
   * cannot read a word of it.
   */
  readonly resolvedAt?: number | undefined;
  readonly resolvedBy?: string | undefined;
}

/**
 * A change to a comment after the fact.
 *
 * `undefined` on a field means leave it alone; only `resolved` uses an
 * explicit null, to mean clear it. A two-way boolean cannot express "leave
 * any resolution alone" and "clear it" apart, and an edit and its stamp are
 * one fact, so the caller stamps `editedAt` alongside the new ciphertext
 * rather than the store guessing at a clock.
 */
export interface CommentPatch {
  /** Replaces the sealed body. */
  readonly ciphertext?: string;
  /** Stamped with `ciphertext` by the caller, never cleared by either. */
  readonly editedAt?: number;
  /** An object sets the resolution, null clears it, undefined leaves it. */
  readonly resolved?: { readonly at: number; readonly by: string } | null;
}

/**
 * Merge a patch into a comment row, returning a new row. Pure, and shared
 * by both stores so the merge rules (in particular: clearing a resolution
 * must not touch the edit stamp, and clearing omits the keys rather than
 * writing nulls) cannot drift between memory and GCS.
 */
export function applyCommentPatch(
  row: CommentRow,
  patch: CommentPatch
): CommentRow {
  let next: CommentRow = {
    ...row,
    ...(patch.ciphertext !== undefined ? { ciphertext: patch.ciphertext } : {}),
    ...(patch.editedAt !== undefined ? { editedAt: patch.editedAt } : {}),
  };
  if (patch.resolved !== undefined) {
    if (patch.resolved === null) {
      const { resolvedAt: _at, resolvedBy: _by, ...cleared } = next;
      next = cleared;
    } else {
      next = {
        ...next,
        resolvedAt: patch.resolved.at,
        resolvedBy: patch.resolved.by,
      };
    }
  }
  return next;
}

/** Summary of an author's engagement with a relic. */
export interface CommentedRelic {
  readonly relicId: string;
  readonly lastCommentAt: number;
}

/**
 * A verified email session, minted by following a magic link or by a passkey sign-in.
 *
 * The link's token is single use and short lived; the session that replaces
 * it is the thing a browser carries. Both are stored hashed, so this file
 * cannot hand anybody a replayable credential.
 */
export interface SessionRow {
  readonly tokenHash: string;
  readonly email: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** What started the session. Absent on rows from before passkey sign-in, all of which a link started. */
  readonly via?: 'link' | 'passkey' | 'code' | 'browser';
  /** Set with `via: 'browser'`: the session ends when that browser does. */
  readonly browserId?: string | undefined;
}

/** A pending magic link, before anybody has followed it. */
export interface AuthLinkRow {
  readonly tokenHash: string;
  readonly email: string;
  readonly expiresAt: number;
  readonly returnTo: string;
}

/**
 * A typed sign-in code, mailed beside a magic link and bound to the browser
 * that asked for it. Filed under a hash of the request nonce, which lives only
 * in that browser's HttpOnly cookie; the code is kept as an HMAC keyed by the
 * same nonce, so a reader of the bucket can test no guess offline.
 */
export interface SignInCodeRow {
  /** sha256Hex(`relic-sign-in-request:v1:${nonce}`); also the row's name. */
  readonly requestHash: string;
  /** Hex HMAC-SHA256 keyed by the nonce's 32 bytes over `relic-sign-in-code:v1:${code}`. */
  readonly codeMac: string;
  /** The link mailed with this code. Verifying the code spends that link. */
  readonly linkTokenHash: string;
  /** sha256Hex(normalizeEmail(address)): the attempt budget this code draws on. */
  readonly addressHash: string;
  /** The link's own expiry: the two die together. */
  readonly expiresAt: number;
}

/** Code attempts charged to one address in its current window. */
export interface SignInCodeBudgetRow {
  readonly addressHash: string;
  readonly windowStart: number;
  readonly attempts: number;
}

interface Challenge {
  readonly nonce: string;
  readonly issuedAt: number;
  readonly ip: string;
}

export interface DedupEntry {
  readonly url: string;
  readonly urlExpiresAt: number;
  readonly at: number;
  /**
   * The relic version the stored URL was signed for. A mint after a
   * republish is a first look at new content, not a reload, so an entry
   * from an older version no longer dedupes. Optional because entries
   * written before versions existed carry none, and those degrade the
   * safe way: one open counted once, then the entry is overwritten.
   */
  readonly version?: number;
}

/**
 * The store, as an interface so tests run against memory and production runs
 * against a real database without the routes knowing which.
 */
/**
 * Shared state: one document per relik and epoch, so a poll is one read and
 * each cascade one delete. Epoch 0 is a link relik; a private relik has one
 * epoch per version, because each version has its own key.
 */
export interface StateDoc {
  readonly relicId: string;
  readonly epoch: number;
  /** Rises on every change and is never reused, even after a clear. */
  readonly rev: number;
  /** False while earlier epochs still hold values this one has not carried. */
  readonly complete: boolean;
  /** The row's `stateReset` this was written under; any other is cleared. */
  readonly reset?: number;
  readonly entries: Readonly<Record<string, StateRow>>;
}

export interface RelicStore {
  getRelic(id: string): Promise<RelicRow | undefined>;
  readState(id: string, epoch: number): Promise<StateDoc | undefined>;
  /** The epochs that hold a document, ascending. */
  listStateEpochs(id: string): Promise<readonly number[]>;
  /**
   * Compare-and-swap one document. `change` may run more than once, each time
   * with the relik's row as just read; returning undefined writes nothing and
   * throwing aborts. Refuses a removed relik or a deleted version, leaving no
   * document behind.
   */
  mergeState(
    id: string,
    epoch: number,
    change: (
      current: StateDoc | undefined,
      row: RelicRow
    ) => StateDoc | undefined
  ): Promise<StateDoc | undefined>;
  /** Deletes one epoch, or every epoch. Returns how many documents went. */
  deleteState(id: string, epoch?: number): Promise<number>;
  putSigningRequest(
    id: string,
    requestId: string,
    row: SigningRequestRow
  ): Promise<boolean>;
  getSigningRequest(
    id: string,
    requestId: string
  ): Promise<SigningRequestRow | undefined>;
  listSigningRequests(id: string): Promise<readonly SigningRequestRow[]>;
  updateSigningRequest(
    id: string,
    requestId: string,
    change: (row: SigningRequestRow) => SigningRequestRow
  ): Promise<SigningRequestRow | undefined>;
  putSignature(
    id: string,
    requestId: string,
    row: SignatureRow
  ): Promise<boolean>;
  /**
   * Overwrites the row for `row.signerIndex` only while what is stored is
   * still `replacing`. False when it is not.
   */
  replaceSignature(
    id: string,
    requestId: string,
    row: SignatureRow,
    replacing: SignatureRow
  ): Promise<boolean>;
  listSignatures(
    id: string,
    requestId: string
  ): Promise<readonly SignatureRow[]>;
  putCertificate(
    id: string,
    requestId: string,
    certificate: Record<string, unknown>
  ): Promise<boolean>;
  getCertificate(
    id: string,
    requestId: string
  ): Promise<Record<string, unknown> | undefined>;
  putReceipt(id: string, row: ReceiptRow): Promise<boolean>;
  listReceipts(id: string, version?: number): Promise<readonly ReceiptRow[]>;
  deleteSigningForRelic(id: string): Promise<number>;
  /** Reconcile public signing record erasure with a requested expiry, or clear it for never. */
  syncPublicSigningLifetime(
    id: string,
    expiresAt: number | undefined
  ): Promise<void>;
  appendSettingsChange(id: string, row: SettingsChangeRow): Promise<void>;
  deleteSettingsChanges(id: string): Promise<void>;
  extendPrivateLifetime(id: string, expiresAt: number): Promise<void>;
  putRelic(row: RelicRow): Promise<void>;
  /** Atomically reserve a relic ID without replacing an existing row. */
  createRelic(row: RelicRow): Promise<boolean>;
  markPublished(
    id: string,
    at: number,
    objectLength: number,
    crc32c: string
  ): Promise<void>;
  consumeMint(id: string): Promise<number>;
  putCover(
    id: string,
    cover: RelicCover,
    bytes: Uint8Array
  ): Promise<'stored' | 'stale_version' | 'not_found'>;
  getCoverBytes(id: string, sha256: string): Promise<Uint8Array | undefined>;
  listCovers(id: string): Promise<readonly string[]>; // sha256 of every stored object for id
  deleteCovers(id: string): Promise<number>; // deletes every object, clears row.cover by CAS, returns the count

  /**
   * Marks or unmarks an authority write on the row (`withAuthorityMark`). Its
   * own call, so it is never taken for the commit of anything.
   */
  markAuthority(id: string, token: string, until?: number): Promise<void>;

  /**
   * Open the relic's next version: increment `version`, adopt the new
   * renderer class and declared size, and clear the publish markers so the
   * row says about the new version exactly what it says after a first
   * grant. Returns the updated row, or undefined if the relic is gone.
   */
  beginVersion(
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
  ): Promise<RelicRow | undefined>;
  claimVersionNotice(
    id: string,
    version: number
  ): Promise<RelicRow | undefined>;
  putShare(row: ShareRow): Promise<boolean>;
  listShares(relicId: string): Promise<readonly ShareRow[]>;
  deleteSharesForRelic(relicId: string): Promise<number>;
  putOptOut(row: OptOutRow): Promise<void>;
  listOptOuts(relicId: string): Promise<readonly string[]>;
  deleteOptOutsForRelic(relicId: string): Promise<number>;
  isOptedOut(relicId: string, addressHash: string): Promise<boolean>;
  reserveShares(
    relicId: string,
    count: number,
    maxLimit: number
  ): Promise<{ allowed: boolean; currentCount: number }>;
  releaseShares(relicId: string, count: number): Promise<void>;
  unsubscribeKey(): Promise<Uint8Array>;
  getTombstone(id: string): Promise<Tombstone | undefined>;
  putTombstone(stone: Tombstone): Promise<void>;

  issueChallenge(ip: string, now: number): Promise<string>;
  consumeChallenge(nonce: string, now: number, ttl: number): Promise<boolean>;

  appendMintLog(entry: MintLogEntry): Promise<void>;
  readMintLog(): Promise<readonly MintLogEntry[]>;

  recentMint(
    id: string,
    ip: string,
    now: number,
    windowSeconds: number
  ): Promise<DedupEntry | undefined>;
  rememberMint(id: string, ip: string, entry: DedupEntry): Promise<void>;

  isBlocklisted(hash: string): Promise<boolean>;
  blocklist(hash: string): Promise<void>;

  putAbuseReport(report: AbuseReport): Promise<void>;
  readAbuseReports(): Promise<readonly AbuseReport[]>;

  putComment(row: CommentRow): Promise<void>;
  getComment(
    relicId: string,
    commentId: string
  ): Promise<CommentRow | undefined>;
  /** Oldest first, which is the order a thread is read in. */
  listComments(relicId: string): Promise<readonly CommentRow[]>;
  deleteComment(relicId: string, commentId: string): Promise<void>;
  /**
   * Apply a patch to one comment and return the updated row, or undefined
   * if the comment is gone. Concurrent writers must lose to each other
   * loudly where the store can tell, never silently overwrite.
   */
  updateComment(
    relicId: string,
    commentId: string,
    patch: CommentPatch
  ): Promise<CommentRow | undefined>;
  /**
   * Every comment on a relic, removed together with it. A comment outliving
   * the thing it comments on is a retention defect, not a leftover.
   */
  deleteCommentsForRelic(relicId: string): Promise<number>;
  /**
   * Relics an author has commented on, ordered by most recent engagement first.
   * Scoped strictly to the author address.
   */
  listCommentedRelics(author: string): Promise<readonly CommentedRelic[]>;

  putAuthLink(row: AuthLinkRow): Promise<void>;
  listCommenters(relicId: string): Promise<readonly string[]>;
  deleteCommenter(relicId: string, author: string): Promise<void>;
  /**
   * Single use: reading it consumes it, whether or not it had expired.
   * Exactly one of any number of concurrent consumers, on any instance, gets the row.
   */
  consumeAuthLink(tokenHash: string): Promise<AuthLinkRow | undefined>;
  putSignInCode(row: SignInCodeRow): Promise<void>;
  getSignInCode(requestHash: string): Promise<SignInCodeRow | undefined>;
  deleteSignInCode(requestHash: string): Promise<void>;
  /**
   * Charge one code attempt to the address before the code is compared.
   * True when the address had fewer than `limit` attempts in the window
   * containing `now` (a window opens at the first attempt after the previous
   * one ended, and lasts `windowMs`). Charges whether or not it allows, so a
   * refused attempt costs the same store work. Compare-and-swap safe across
   * instances; throws rather than allow when it cannot win a write.
   */
  reserveSignInCodeAttempt(
    addressHash: string,
    now: number,
    limit: number,
    windowMs: number
  ): Promise<boolean>;
  putSession(row: SessionRow): Promise<void>;
  getSession(tokenHash: string): Promise<SessionRow | undefined>;
  hasVerifiedIdentity(email: string): Promise<boolean>;
  recordVerifiedIdentity(email: string, at?: number): Promise<void>;
  appendDecision(row: DecisionRow): Promise<void>;
  listDecisions(relicId: string): Promise<readonly DecisionRow[]>;
  deleteDecisionsForRelic(relicId: string): Promise<number>;
  deleteDecision(relicId: string, decisionId: string): Promise<boolean>;
  recordVersionDigest(
    id: string,
    version: number,
    sha256: string
  ): Promise<string | undefined>;
  getPasskeys(email: string): Promise<PasskeyRecord | undefined>;
  createPasskeys(record: PasskeyRecord): Promise<boolean>;
  updatePasskeys(
    email: string,
    change: (r: PasskeyRecord) => PasskeyRecord
  ): Promise<PasskeyRecord | undefined>;
  putWebauthnChallenge(row: WebauthnChallengeRow): Promise<void>;
  consumeWebauthnChallenge(
    challengeHash: string
  ): Promise<WebauthnChallengeRow | undefined>;
  getPasskeysByUserHandle(
    userHandle: string
  ): Promise<PasskeyRecord | undefined>;
  passkeyDecoyKey(): Promise<Uint8Array>;
  /**
   * Compare-and-swap on one relic row. `change` may throw a ProblemError to
   * abort: the row is left as it was and the error propagates.
   */
  /** A signing request must check deletedVersions while setting signingOpen in this CAS. */
  updateRelic(
    id: string,
    change: (row: RelicRow) => RelicRow
  ): Promise<RelicRow | undefined>;
  deleteRelicRow(id: string): Promise<void>;

  /**
   * The cascade index of one original's public copies. Create-only: false
   * when the copy is already listed. Written before anything else of a copy,
   * deleted last.
   */
  putPublicCopyIndex(
    row: PublicCopyIndexRow,
    expiresAt: number | undefined
  ): Promise<boolean>;
  listPublicCopies(originId: string): Promise<readonly PublicCopyIndexRow[]>;
  deletePublicCopyIndex(originId: string, copyId: string): Promise<void>;
  /** The markers `robots.txt` is built from. */
  setIndexedMarker(id: string, on: boolean, expiresAt?: number): Promise<void>;
  listIndexedMarkers(): Promise<readonly string[]>;
  /**
   * Stores a public copy's cover. A cover is readable pixels, so it is never
   * left without a deadline until the row that names it is known to be live.
   */
  putCopyCover(
    id: string,
    cover: RelicCover,
    bytes: Uint8Array,
    now: number
  ): Promise<'stored' | 'stale_version' | 'not_found'>;
  /**
   * Gives a copy's satellite objects its lifetime; undefined clears it.
   * `'index'` moves only the entry its original finds it by.
   */
  syncPublicCopyTimes(
    ref: PublicCopyIndexRow,
    expiresAt: number | undefined,
    only?: 'index'
  ): Promise<void>;

  getIdentity(identityId: string): Promise<IdentityRecord | undefined>;
  /** The current, non-retired identity holding this address. */
  getIdentityForAddress(email: string): Promise<IdentityRecord | undefined>;
  /**
   * `address_taken` when the address or the identity id is already stored;
   * `kem_taken` when another identity or device holds the KEM key. The KEM
   * claim is written with the identity, so a refused create claims nothing.
   */
  createIdentity(
    record: IdentityRecord
  ): Promise<'created' | 'address_taken' | 'kem_taken'>;
  /**
   * Retire `retiringIdentityId` and make `record` the holder of its address.
   * `conflict` when the address no longer belongs to that identity, it is
   * already retired, or a write race was lost. `kem_taken` when the KEM key
   * is held by anything other than the retiring identity, which keeps its
   * claim by transferring it to `record`. Nothing is left half-written.
   */
  replaceIdentity(
    record: IdentityRecord,
    retiringIdentityId: string,
    at: number
  ): Promise<'replaced' | 'conflict' | 'kem_taken'>;
  updateIdentity(
    identityId: string,
    change: (r: IdentityRecord) => IdentityRecord
  ): Promise<IdentityRecord | undefined>;
  /** Create-only. */
  putDeviceEnrollment(row: DeviceEnrollmentRow): Promise<boolean>;
  getDeviceEnrollment(
    enrollmentId: string
  ): Promise<DeviceEnrollmentRow | undefined>;
  updateDeviceEnrollment(
    enrollmentId: string,
    change: (r: DeviceEnrollmentRow) => DeviceEnrollmentRow
  ): Promise<DeviceEnrollmentRow | undefined>;
  /**
   * Create-only, and writes the owner index. `exists` when the device id is
   * taken; `kem_taken` when another identity or device holds its KEM key.
   */
  putDevice(record: DeviceRecord): Promise<'created' | 'exists' | 'kem_taken'>;
  /**
   * Create-only. Records a device request or owner-bind nonce, keyed by the
   * hash of device and nonce, until `expiresAt`. `false` means already used.
   */
  putDeviceNonce(nonceHash: string, expiresAt: number): Promise<boolean>;
  getDevice(deviceId: string): Promise<DeviceRecord | undefined>;
  updateDevice(
    deviceId: string,
    change: (r: DeviceRecord) => DeviceRecord
  ): Promise<DeviceRecord | undefined>;
  listDevicesForOwner(
    ownerIdentityId: string
  ): Promise<readonly DeviceRecord[]>;
  /** Create-only. */
  putBrowserEnrollment(row: BrowserEnrollmentRow): Promise<boolean>;
  getBrowserEnrollment(
    enrollmentId: string
  ): Promise<BrowserEnrollmentRow | undefined>;
  updateBrowserEnrollment(
    enrollmentId: string,
    change: (r: BrowserEnrollmentRow) => BrowserEnrollmentRow
  ): Promise<BrowserEnrollmentRow | undefined>;
  /** Create-only, and writes the owner index. `false` when the id is taken. */
  putBrowser(record: BrowserRecord): Promise<boolean>;
  getBrowser(browserId: string): Promise<BrowserRecord | undefined>;
  updateBrowser(
    browserId: string,
    change: (r: BrowserRecord) => BrowserRecord
  ): Promise<BrowserRecord | undefined>;
  /** Every browser the identity ever authorized, removed ones included. */
  listBrowsersForOwner(
    ownerIdentityId: string
  ): Promise<readonly BrowserRecord[]>;
  /** Create-only. */
  putWrap(row: WrapRow): Promise<boolean>;
  getWrap(
    relicId: string,
    version: number,
    recipientKeyId: string
  ): Promise<WrapRow | undefined>;
  listWraps(relicId: string, version?: number): Promise<readonly WrapRow[]>;
  /** Deletes every wrap matching the filter, across versions when no version is given. */
  deleteWraps(
    relicId: string,
    filter: { readonly version?: number; readonly recipientKeyId?: string }
  ): Promise<number>;
  /**
   * Creates the wrap if absent, replaces it when `replaceIf` holds, and keeps
   * it otherwise. A concurrent write or delete is judged again. GCS reads the
   * relik's erasure time for each write. A missing relik row is refused.
   * Create-only writes use `putWrap`.
   */
  ensureWrap(
    row: WrapRow,
    replaceIf: (current: WrapRow) => boolean
  ): Promise<'created' | 'replaced' | 'kept'>;
  /**
   * Deletes the wrap at this name when `matches` holds for it. A concurrent
   * write makes the delete judge the wrap again, so a wrap is removed only
   * after it was judged.
   */
  deleteWrapIf(
    relicId: string,
    version: number,
    recipientKeyId: string,
    matches: (current: WrapRow) => boolean
  ): Promise<boolean>;
  /** Create-only. */
  putSeal(row: SealRow): Promise<boolean>;
  getSeal(relicId: string, version: number): Promise<SealRow | undefined>;
  deleteSeals(relicId: string, version?: number): Promise<number>;
  /** Create-only. Also writes the grantee index. */
  putGrant(row: GrantRow): Promise<boolean>;
  getGrant(
    relicId: string,
    granteeIdentityId: string
  ): Promise<GrantRow | undefined>;
  listGrants(relicId: string): Promise<readonly GrantRow[]>;
  updateGrant(
    relicId: string,
    granteeIdentityId: string,
    change: (r: GrantRow) => GrantRow
  ): Promise<GrantRow | undefined>;
  /** Removes the grant, then its grantee index entry. */
  deleteGrant(relicId: string, granteeIdentityId: string): Promise<void>;
  /** Deletes only the matching grant, leaving its grantee index entry. */
  deleteGrantIf(
    relicId: string,
    granteeIdentityId: string,
    matches: (r: GrantRow) => boolean
  ): Promise<boolean>;
  deleteGrantsForRelic(relicId: string): Promise<number>;
  listGrantsForGrantee(granteeIdentityId: string): Promise<readonly GrantRow[]>;
  /** Create-only. */
  putLink(row: LinkRow): Promise<boolean>;
  getLink(relicId: string, linkId: string): Promise<LinkRow | undefined>;
  listLinks(relicId: string): Promise<readonly LinkRow[]>;
  updateLink(
    relicId: string,
    linkId: string,
    change: (r: LinkRow) => LinkRow
  ): Promise<LinkRow | undefined>;
  deleteLink(relicId: string, linkId: string): Promise<void>;
  deleteLinksForRelic(relicId: string): Promise<number>;
  /** Create-only. Invitation wraps are embedded in the row. */
  putInvite(row: InviteRow): Promise<boolean>;
  getInvite(relicId: string, inviteId: string): Promise<InviteRow | undefined>;
  listInvites(relicId: string): Promise<readonly InviteRow[]>;
  updateInvite(
    relicId: string,
    inviteId: string,
    change: (r: InviteRow) => InviteRow
  ): Promise<InviteRow | undefined>;
  deleteInvite(relicId: string, inviteId: string): Promise<void>;
  deleteInvitesForRelic(relicId: string): Promise<number>;
  /** Adds an invitation id idempotently, before the invitation is claimed. */
  addInviteClaimIndex(
    relicId: string,
    identityId: string,
    inviteId: string
  ): Promise<void>;
  getInviteClaimIndex(
    relicId: string,
    identityId: string
  ): Promise<InviteClaimIndex | undefined>;
  deleteInviteClaimsForRelic(relicId: string): Promise<number>;
  /** Create-only. */
  putAccessRequest(row: AccessRequestRow): Promise<boolean>;
  getAccessRequest(
    relicId: string,
    requesterIdentityId: string
  ): Promise<AccessRequestRow | undefined>;
  listAccessRequests(relicId: string): Promise<readonly AccessRequestRow[]>;
  updateAccessRequest(
    relicId: string,
    requesterIdentityId: string,
    change: (r: AccessRequestRow) => AccessRequestRow
  ): Promise<AccessRequestRow | undefined>;
  deleteAccessRequestsForRelic(relicId: string): Promise<number>;
  /** Supplying options pins the private index expiry, including its absence. */
  putOwnedRelic(
    row: OwnedRelicRow,
    options?: { readonly expiresAt: number | undefined }
  ): Promise<void>;
  listOwnedRelics(ownerIdentityId: string): Promise<readonly OwnedRelicRow[]>;
  deleteOwnedRelic(ownerIdentityId: string, relicId: string): Promise<void>;
  /** Addresses are normalized by the store. */
  putAddressOwned(row: AddressOwnedRow): Promise<void>;
  listAddressOwned(address: string): Promise<readonly AddressOwnedRow[]>;
  deleteAddressOwned(address: string, relicId: string): Promise<void>;
  appendAccessEvent(event: AccessEvent): Promise<void>;
  /** Events whose `retainUntil` is still in the future, oldest first. */
  listAccessEvents(
    ownerIdentityId: string,
    now: number,
    relicId?: string
  ): Promise<readonly AccessEvent[]>;
}

export class MemoryStore implements RelicStore {
  private readonly signingRequests = new Map<string, SigningRequestRow>();
  private readonly signatures = new Map<string, SignatureRow>();
  private readonly certificates = new Map<string, Record<string, unknown>>();
  private readonly receipts = new Map<string, ReceiptRow>();
  private signingKey(id: string, ...parts: (string | number)[]): string {
    return [id, ...parts].join('/');
  }
  private requireLiveSigningRelic(id: string): void {
    if (this.tombstones.has(id) || !this.relics.has(id))
      throw new ProblemError('relic_removed');
  }
  async putSigningRequest(
    id: string,
    requestId: string,
    row: SigningRequestRow
  ): Promise<boolean> {
    this.requireLiveSigningRelic(id);
    const key = this.signingKey(id, requestId);
    if (this.signingRequests.has(key)) return false;
    this.signingRequests.set(key, structuredClone(row));
    return true;
  }
  async getSigningRequest(
    id: string,
    requestId: string
  ): Promise<SigningRequestRow | undefined> {
    const row = this.signingRequests.get(this.signingKey(id, requestId));
    return row === undefined ? undefined : structuredClone(row);
  }
  async listSigningRequests(id: string): Promise<readonly SigningRequestRow[]> {
    return [...this.signingRequests]
      .filter(([key]) => key.startsWith(`${id}/`))
      .map(([, row]) => structuredClone(row))
      .sort((a, b) => b.createdAt - a.createdAt);
  }
  async updateSigningRequest(
    id: string,
    requestId: string,
    change: (row: SigningRequestRow) => SigningRequestRow
  ): Promise<SigningRequestRow | undefined> {
    this.requireLiveSigningRelic(id);
    const key = this.signingKey(id, requestId);
    const row = this.signingRequests.get(key);
    if (row === undefined) return undefined;
    const next = updateSigningStatus(row, change);
    this.signingRequests.set(key, structuredClone(next));
    return structuredClone(next);
  }
  async putSignature(
    id: string,
    requestId: string,
    row: SignatureRow
  ): Promise<boolean> {
    this.requireLiveSigningRelic(id);
    const key = this.signingKey(id, requestId, row.signerIndex);
    if (this.signatures.has(key)) return false;
    this.signatures.set(key, structuredClone(row));
    return true;
  }
  async replaceSignature(
    id: string,
    requestId: string,
    row: SignatureRow,
    replacing: SignatureRow
  ): Promise<boolean> {
    this.requireLiveSigningRelic(id);
    const key = this.signingKey(id, requestId, row.signerIndex);
    const stored = this.signatures.get(key);
    if (JSON.stringify(stored) !== JSON.stringify(replacing)) return false;
    this.signatures.set(key, structuredClone(row));
    return true;
  }
  async listSignatures(
    id: string,
    requestId: string
  ): Promise<readonly SignatureRow[]> {
    const prefix = `${this.signingKey(id, requestId)}/`;
    return [...this.signatures]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, row]) => structuredClone(row))
      .sort((a, b) => a.signerIndex - b.signerIndex);
  }
  async putCertificate(
    id: string,
    requestId: string,
    certificate: Record<string, unknown>
  ): Promise<boolean> {
    this.requireLiveSigningRelic(id);
    const key = this.signingKey(id, requestId);
    if (this.certificates.has(key)) return false;
    this.certificates.set(key, structuredClone(certificate));
    return true;
  }
  async getCertificate(
    id: string,
    requestId: string
  ): Promise<Record<string, unknown> | undefined> {
    const row = this.certificates.get(this.signingKey(id, requestId));
    return row === undefined ? undefined : structuredClone(row);
  }
  async putReceipt(id: string, row: ReceiptRow): Promise<boolean> {
    this.requireLiveSigningRelic(id);
    const key = this.signingKey(id, row.version, row.identityId, row.kind);
    if (this.receipts.has(key)) return false;
    this.receipts.set(key, structuredClone(row));
    return true;
  }
  async listReceipts(
    id: string,
    version?: number
  ): Promise<readonly ReceiptRow[]> {
    const prefix =
      version === undefined ? `${id}/` : `${this.signingKey(id, version)}/`;
    return [...this.receipts]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, row]) => structuredClone(row));
  }
  async deleteSigningForRelic(id: string): Promise<number> {
    let count = 0;
    for (const map of [
      this.signingRequests,
      this.signatures,
      this.certificates,
      this.receipts,
    ]) {
      for (const key of map.keys()) {
        if (key.startsWith(`${id}/`)) {
          map.delete(key);
          count++;
        }
      }
    }
    return count;
  }
  async syncPublicSigningLifetime(
    _id: string,
    _expiresAt: number | undefined
  ): Promise<void> {
    // Memory objects do not have lifecycle metadata.
  }
  async appendSettingsChange(
    id: string,
    row: SettingsChangeRow
  ): Promise<void> {
    const changes = this.settingsChanges.get(id) ?? [];
    changes.push(row);
    this.settingsChanges.set(id, changes);
  }
  async deleteSettingsChanges(id: string): Promise<void> {
    this.settingsChanges.delete(id);
  }

  async extendPrivateLifetime(_id: string, _expiresAt: number): Promise<void> {
    // The in-memory store does not attach lifecycle metadata to objects.
  }
  private readonly states = new Map<string, StateDoc>();
  async readState(id: string, epoch: number): Promise<StateDoc | undefined> {
    const doc = this.states.get(`${id}/${epoch}`);
    return doc === undefined ? undefined : structuredClone(doc);
  }
  async listStateEpochs(id: string): Promise<readonly number[]> {
    return [...this.states.values()]
      .filter((doc) => doc.relicId === id)
      .map((doc) => doc.epoch)
      .sort((a, b) => a - b);
  }
  async mergeState(
    id: string,
    epoch: number,
    change: (
      current: StateDoc | undefined,
      row: RelicRow
    ) => StateDoc | undefined
  ): Promise<StateDoc | undefined> {
    this.requireLiveSigningRelic(id);
    const row = this.relics.get(id)!;
    if (row.deletedVersions?.includes(epoch) === true) {
      throw new ProblemError('version_deleted', { version: epoch });
    }
    const key = `${id}/${epoch}`;
    const current = this.states.get(key);
    const next = change(
      current === undefined ? undefined : structuredClone(current),
      structuredClone(row)
    );
    if (next !== undefined) this.states.set(key, structuredClone(next));
    return next ?? (await this.readState(id, epoch));
  }
  async deleteState(id: string, epoch?: number): Promise<number> {
    let count = 0;
    for (const [key, doc] of this.states) {
      if (doc.relicId !== id) continue;
      if (epoch !== undefined && doc.epoch !== epoch) continue;
      this.states.delete(key);
      count++;
    }
    return count;
  }
  private readonly relics = new Map<string, RelicRow>();
  private readonly settingsChanges = new Map<string, SettingsChangeRow[]>();
  private readonly tombstones = new Map<string, Tombstone>();
  private readonly challenges = new Map<string, Challenge>();
  private readonly mintLog: MintLogEntry[] = [];
  private readonly dedup = new Map<string, DedupEntry>();
  private readonly blocked = new Set<string>();
  private readonly reports: AbuseReport[] = [];
  private readonly comments = new Map<string, CommentRow[]>();
  private readonly authLinks = new Map<string, AuthLinkRow>();
  private readonly sessions = new Map<string, SessionRow>();
  private readonly verifiedEmails = new Set<string>();
  private readonly covers = new Map<
    string,
    Map<string, { bytes: Uint8Array; type: CoverType }>
  >();
  private readonly shares = new Map<string, Map<string, ShareRow>>();
  private readonly optOuts = new Map<string, Map<string, OptOutRow>>();
  private unsubscribeSecret: Uint8Array | undefined;
  private readonly commenters = new Map<string, Map<string, string>>();
  private readonly commenterMarkers = new Set<string>();
  private readonly decisions = new Map<string, Map<string, DecisionRow>>();
  private readonly passkeys = new Map<string, PasskeyRecord>();
  private readonly webauthnChallenges = new Map<string, WebauthnChallengeRow>();
  private readonly passkeyHandles = new Map<string, string>();
  private passkeyDecoySecret: Uint8Array | undefined;
  private readonly signInCodes = new Map<string, SignInCodeRow>();
  private readonly signInCodeBudgets = new Map<string, SignInCodeBudgetRow>();
  private readonly identities = new Map<string, IdentityRecord>();
  private readonly identityAddresses = new Map<string, string>();
  private readonly kemClaims = new Map<string, KemHolder>();
  private readonly deviceNonces = new Map<string, number>();
  private readonly deviceEnrollments = new Map<string, DeviceEnrollmentRow>();
  private readonly devices = new Map<string, DeviceRecord>();
  private readonly browserEnrollments = new Map<string, BrowserEnrollmentRow>();
  private readonly browsers = new Map<string, BrowserRecord>();
  private readonly wraps = new Map<string, WrapRow>();
  private readonly seals = new Map<string, SealRow>();
  private readonly grants = new Map<string, GrantRow>();
  private readonly invites = new Map<string, InviteRow>();
  private readonly links = new Map<string, LinkRow>();
  private readonly inviteClaims = new Map<string, InviteClaimIndex>();
  private readonly accessRequests = new Map<string, AccessRequestRow>();
  private readonly ownedRelics = new Map<string, OwnedRelicRow>();
  private readonly addressOwned = new Map<string, AddressOwnedRow>();
  private readonly accessEvents: AccessEvent[] = [];
  async getRelic(id: string): Promise<RelicRow | undefined> {
    return this.relics.get(id);
  }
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
    const row = this.relics.get(id);
    if (row === undefined) return undefined;
    assertPublicRepublishUnlocked(row);
    const nextTitle = titleUpdate !== undefined ? titleUpdate.title : row.title;
    const nextOwnerEmail =
      ownerUpdate !== undefined ? ownerUpdate.ownerEmail : row.ownerEmail;
    const nextShareVerifier =
      shareVerifierUpdate !== undefined
        ? shareVerifierUpdate.shareVerifier
        : row.shareVerifier;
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
      title: nextTitle,
      ownerEmail: nextOwnerEmail,
      shareVerifier: nextShareVerifier,
      decisionsOpen:
        decisionsUpdate !== undefined
          ? decisionsUpdate.decisionsOpen
          : row.decisionsOpen,
      ...(noticePending === true ? { noticePending: true } : {}),
    };
    const fenced = fencedForRecipients(row, next, recipientFence);
    this.relics.set(id, fenced);
    return fenced;
  }

  async markAuthority(
    id: string,
    token: string,
    until?: number
  ): Promise<void> {
    const row = this.relics.get(id);
    if (row === undefined) return;
    this.relics.set(id, withAuthorityMark(row, token, until));
  }

  async claimVersionNotice(
    id: string,
    version: number
  ): Promise<RelicRow | undefined> {
    const row = this.relics.get(id);
    if (row === undefined) return undefined;
    if (row.version !== version || row.noticePending !== true) return undefined;
    const { noticePending: _pending, ...restRow } = row;
    const next: RelicRow = {
      ...restRow,
    };
    this.relics.set(id, next);
    return next;
  }

  async putShare(row: ShareRow): Promise<boolean> {
    let map = this.shares.get(row.relicId);
    if (map === undefined) {
      map = new Map();
      this.shares.set(row.relicId, map);
    }
    if (map.has(row.email)) return false;
    map.set(row.email, row);
    return true;
  }

  async listShares(relicId: string): Promise<readonly ShareRow[]> {
    const map = this.shares.get(relicId);
    if (map === undefined) return [];
    return [...map.values()].sort(
      (a, b) => a.addedAt - b.addedAt || a.email.localeCompare(b.email)
    );
  }

  async deleteSharesForRelic(relicId: string): Promise<number> {
    const count = this.shares.get(relicId)?.size ?? 0;
    this.shares.delete(relicId);
    const row = this.relics.get(relicId);
    if (row !== undefined) {
      this.relics.set(relicId, {
        ...row,
        sharesCount: 0,
      });
    }
    return count;
  }

  async reserveShares(
    relicId: string,
    count: number,
    maxLimit: number
  ): Promise<{ allowed: boolean; currentCount: number }> {
    const row = this.relics.get(relicId);
    if (row === undefined) {
      return { allowed: false, currentCount: 0 };
    }
    const currentCount = row.sharesCount ?? this.shares.get(relicId)?.size ?? 0;
    if (currentCount + count > maxLimit) {
      return { allowed: false, currentCount };
    }
    const next: RelicRow = {
      ...row,
      sharesCount: currentCount + count,
    };
    this.relics.set(relicId, next);
    return { allowed: true, currentCount: currentCount + count };
  }

  async releaseShares(relicId: string, count: number): Promise<void> {
    const row = this.relics.get(relicId);
    if (row === undefined) return;
    const currentCount = row.sharesCount ?? this.shares.get(relicId)?.size ?? 0;
    const next: RelicRow = {
      ...row,
      sharesCount: Math.max(0, currentCount - count),
    };
    this.relics.set(relicId, next);
  }

  async putOptOut(row: OptOutRow): Promise<void> {
    let map = this.optOuts.get(row.relicId);
    if (map === undefined) {
      map = new Map();
      this.optOuts.set(row.relicId, map);
    }
    if (!map.has(row.addressHash)) {
      map.set(row.addressHash, row);
    }
  }

  async listOptOuts(relicId: string): Promise<readonly string[]> {
    const map = this.optOuts.get(relicId);
    if (map === undefined) return [];
    return [...map.keys()];
  }

  async deleteOptOutsForRelic(relicId: string): Promise<number> {
    const count = this.optOuts.get(relicId)?.size ?? 0;
    this.optOuts.delete(relicId);
    return count;
  }

  async isOptedOut(relicId: string, addressHash: string): Promise<boolean> {
    const map = this.optOuts.get(relicId);
    return map?.has(addressHash) ?? false;
  }
  async unsubscribeKey(): Promise<Uint8Array> {
    if (this.unsubscribeSecret === undefined) {
      const bytes = new Uint8Array(32);
      crypto.getRandomValues(bytes);
      this.unsubscribeSecret = bytes;
    }
    return new Uint8Array(this.unsubscribeSecret);
  }

  async putRelic(row: RelicRow): Promise<void> {
    this.relics.set(row.id, row);
  }

  async createRelic(row: RelicRow): Promise<boolean> {
    if (this.relics.has(row.id) || this.tombstones.has(row.id)) return false;
    this.relics.set(row.id, row);
    return true;
  }

  async markPublished(
    id: string,
    at: number,
    objectLength: number,
    crc32c: string
  ): Promise<void> {
    const row = this.relics.get(id);
    if (row === undefined) return;
    row.publishedAt = at;
    row.objectLength = objectLength;
    row.objectCrc32c = crc32c;
  }

  async consumeMint(id: string): Promise<number> {
    const row = this.relics.get(id);
    if (row === undefined) return 0;
    row.mintsUsed += 1;
    return row.mintsUsed;
  }
  async putCover(
    id: string,
    cover: RelicCover,
    bytes: Uint8Array
  ): Promise<'stored' | 'stale_version' | 'not_found'> {
    let coversForRelic = this.covers.get(id);
    if (coversForRelic === undefined) {
      coversForRelic = new Map();
      this.covers.set(id, coversForRelic);
    }
    coversForRelic.set(cover.sha256, { bytes, type: cover.type });

    const row = this.relics.get(id);
    if (row === undefined) {
      coversForRelic.delete(cover.sha256);
      return 'not_found';
    }
    if (row.version !== cover.version) {
      coversForRelic.delete(cover.sha256);
      return 'stale_version';
    }

    row.cover = cover;
    for (const hash of [...coversForRelic.keys()]) {
      if (hash !== cover.sha256) {
        coversForRelic.delete(hash);
      }
    }
    return 'stored';
  }

  async getCoverBytes(
    id: string,
    sha256: string
  ): Promise<Uint8Array | undefined> {
    return this.covers.get(id)?.get(sha256)?.bytes;
  }

  async listCovers(id: string): Promise<readonly string[]> {
    const coversForRelic = this.covers.get(id);
    if (coversForRelic === undefined) return [];
    return [...coversForRelic.keys()];
  }

  async deleteCovers(id: string): Promise<number> {
    const coversForRelic = this.covers.get(id);
    const count = coversForRelic?.size ?? 0;
    this.covers.delete(id);
    const row = this.relics.get(id);
    if (row !== undefined) {
      row.cover = undefined;
    }
    return count;
  }

  private readonly publicCopies = new Map<string, PublicCopyIndexRow>();
  private readonly indexedMarkers = new Set<string>();

  async putPublicCopyIndex(
    row: PublicCopyIndexRow,
    _expiresAt: number | undefined
  ): Promise<boolean> {
    const key = `${row.originId}/${row.copyId}`;
    if (this.publicCopies.has(key)) return false;
    this.publicCopies.set(key, row);
    return true;
  }

  async listPublicCopies(
    originId: string
  ): Promise<readonly PublicCopyIndexRow[]> {
    return [...this.publicCopies.values()].filter(
      (row) => row.originId === originId
    );
  }

  async deletePublicCopyIndex(originId: string, copyId: string): Promise<void> {
    this.publicCopies.delete(`${originId}/${copyId}`);
  }

  async setIndexedMarker(
    id: string,
    on: boolean,
    _expiresAt?: number
  ): Promise<void> {
    if (on) this.indexedMarkers.add(id);
    else this.indexedMarkers.delete(id);
  }

  async listIndexedMarkers(): Promise<readonly string[]> {
    return [...this.indexedMarkers];
  }

  async putCopyCover(
    id: string,
    cover: RelicCover,
    bytes: Uint8Array,
    _now: number
  ): Promise<'stored' | 'stale_version' | 'not_found'> {
    const row = this.relics.get(id);
    if (
      row === undefined ||
      row.publicCopy === undefined ||
      row.publicCopy.destroyedAt !== undefined
    )
      return 'not_found';
    if (row.version !== cover.version) return 'stale_version';
    this.covers.set(id, new Map([[cover.sha256, { bytes, type: cover.type }]]));
    this.relics.set(id, { ...row, cover });
    return 'stored';
  }

  async syncPublicCopyTimes(
    _ref: PublicCopyIndexRow,
    _expiresAt: number | undefined
  ): Promise<void> {
    // Memory objects do not have lifecycle metadata.
  }

  async getTombstone(id: string): Promise<Tombstone | undefined> {
    return this.tombstones.get(id);
  }

  async putTombstone(stone: Tombstone): Promise<void> {
    this.tombstones.set(stone.id, stone);
  }

  async issueChallenge(ip: string, now: number): Promise<string> {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const nonce = [...bytes]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    this.challenges.set(nonce, { nonce, issuedAt: now, ip });
    return nonce;
  }

  async consumeChallenge(
    nonce: string,
    now: number,
    ttl: number
  ): Promise<boolean> {
    const challenge = this.challenges.get(nonce);
    if (challenge === undefined) return false;
    this.challenges.delete(nonce);
    return now - challenge.issuedAt <= ttl * 1000;
  }

  async appendMintLog(entry: MintLogEntry): Promise<void> {
    this.mintLog.push(entry);
  }

  async readMintLog(): Promise<readonly MintLogEntry[]> {
    return this.mintLog;
  }

  async recentMint(
    id: string,
    ip: string,
    now: number,
    windowSeconds: number
  ): Promise<DedupEntry | undefined> {
    const entry = this.dedup.get(`${id}\x00${ip}`);
    if (entry === undefined) return undefined;
    if (now - entry.at > windowSeconds * 1000) return undefined;
    return entry;
  }

  async rememberMint(id: string, ip: string, entry: DedupEntry): Promise<void> {
    this.dedup.set(`${id}\x00${ip}`, entry);
  }

  async isBlocklisted(hash: string): Promise<boolean> {
    return this.blocked.has(hash);
  }

  async blocklist(hash: string): Promise<void> {
    // Idempotent, so a scanner-triggered delete does not re-add its own hash.
    this.blocked.add(hash);
  }

  async putAbuseReport(report: AbuseReport): Promise<void> {
    this.reports.push(report);
  }

  async readAbuseReports(): Promise<readonly AbuseReport[]> {
    return this.reports;
  }

  async putComment(row: CommentRow): Promise<void> {
    const thread = this.comments.get(row.relicId) ?? [];
    // Copied whole rather than field by field. Rebuilding it here meant this
    // store silently dropped every field added to the row afterwards, which
    // is how the clear routing hint went missing in development and how an
    // edit stamp and a resolution would have followed it. A store that
    // writes less than its own row type is a lie about what was stored.
    thread.push({
      ...row,
      version: typeof row.version === 'number' ? row.version : undefined,
    });
    this.comments.set(row.relicId, thread);

    if (row.author !== 'publisher' && looksLikeEmail(row.author)) {
      const normalized = row.author.trim().toLowerCase();
      const hash = await sha256Hex(normalized);
      let map = this.commenters.get(row.relicId);
      if (map === undefined) {
        map = new Map();
        this.commenters.set(row.relicId, map);
      }
      if (!map.has(hash)) {
        map.set(hash, normalized);
      }
    }
  }

  async getComment(
    relicId: string,
    commentId: string
  ): Promise<CommentRow | undefined> {
    return this.comments.get(relicId)?.find((c) => c.id === commentId);
  }
  async listComments(relicId: string): Promise<readonly CommentRow[]> {
    // Sorted rather than trusting insertion order, because a real store
    // returns rows in whatever order it likes and the thread's contract is
    // oldest first. Ties break on id so the order is total, not merely
    // mostly-sorted, which is what makes the list reproducible.
    return [...(this.comments.get(relicId) ?? [])].sort(
      (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1)
    );
  }

  async deleteComment(relicId: string, commentId: string): Promise<void> {
    const thread = this.comments.get(relicId);
    if (thread === undefined) return;
    const kept = thread.filter((c) => c.id !== commentId);
    if (kept.length === 0) this.comments.delete(relicId);
    else this.comments.set(relicId, kept);
  }

  async updateComment(
    relicId: string,
    commentId: string,
    patch: CommentPatch
  ): Promise<CommentRow | undefined> {
    const thread = this.comments.get(relicId);
    const index = thread?.findIndex((c) => c.id === commentId) ?? -1;
    if (thread === undefined || index === -1) return undefined;
    // The merge rules live in one function shared with the GCS store, so a
    // clearing patch behaves identically no matter where the row lives.
    const updated = applyCommentPatch(thread[index] as CommentRow, patch);
    thread[index] = updated;
    return updated;
  }

  async deleteCommentsForRelic(relicId: string): Promise<number> {
    const removed = this.comments.get(relicId)?.length ?? 0;
    this.comments.delete(relicId);
    this.commenters.delete(relicId);
    this.commenterMarkers.delete(relicId);
    return removed;
  }

  async listCommenters(relicId: string): Promise<readonly string[]> {
    if (!this.commenterMarkers.has(relicId)) {
      const thread = this.comments.get(relicId) ?? [];
      let map = this.commenters.get(relicId);
      if (map === undefined) {
        map = new Map();
        this.commenters.set(relicId, map);
      }
      for (const comment of thread) {
        if (comment.author !== 'publisher' && looksLikeEmail(comment.author)) {
          const normalized = comment.author.trim().toLowerCase();
          const hash = await sha256Hex(normalized);
          if (!map.has(hash)) {
            map.set(hash, normalized);
          }
        }
      }
      this.commenterMarkers.add(relicId);
    }
    const map = this.commenters.get(relicId);
    if (map === undefined) return [];
    return [...map.values()].sort();
  }

  async deleteCommenter(relicId: string, author: string): Promise<void> {
    const hash = await sha256Hex(author.trim().toLowerCase());
    this.commenters.get(relicId)?.delete(hash);
  }

  async listCommentedRelics(
    author: string
  ): Promise<readonly CommentedRelic[]> {
    const results: CommentedRelic[] = [];
    for (const [relicId, thread] of this.comments) {
      let lastCommentAt: number | undefined;
      for (const comment of thread) {
        if (comment.author === author) {
          if (
            lastCommentAt === undefined ||
            comment.createdAt > lastCommentAt
          ) {
            lastCommentAt = comment.createdAt;
          }
        }
      }
      if (lastCommentAt !== undefined) {
        results.push({ relicId, lastCommentAt });
      }
    }
    return results.sort(
      (a, b) =>
        b.lastCommentAt - a.lastCommentAt || (a.relicId < b.relicId ? -1 : 1)
    );
  }

  async putAuthLink(row: AuthLinkRow): Promise<void> {
    this.authLinks.set(row.tokenHash, row);
  }

  async consumeAuthLink(tokenHash: string): Promise<AuthLinkRow | undefined> {
    const row = this.authLinks.get(tokenHash);
    // Deleted whether or not it was still valid. A link that has been
    // presented once is spent, so a replay finds nothing rather than
    // finding an expired row it might be tempted to forgive.
    this.authLinks.delete(tokenHash);
    return row;
  }
  async putSignInCode(row: SignInCodeRow): Promise<void> {
    this.signInCodes.set(row.requestHash, row);
  }

  async getSignInCode(requestHash: string): Promise<SignInCodeRow | undefined> {
    return this.signInCodes.get(requestHash);
  }

  async deleteSignInCode(requestHash: string): Promise<void> {
    this.signInCodes.delete(requestHash);
  }

  async reserveSignInCodeAttempt(
    addressHash: string,
    now: number,
    limit: number,
    windowMs: number
  ): Promise<boolean> {
    const current = this.signInCodeBudgets.get(addressHash);
    // A caller whose `now` is earlier than the window's start still draws on
    // that window: requests finish out of order, and counting one as outside
    // the window would let it reset the row and forget every attempt already
    // charged.
    const inWindow =
      current !== undefined && now < current.windowStart + windowMs;
    const before = inWindow ? current.attempts : 0;
    const windowStart = inWindow ? current.windowStart : now;
    const next: SignInCodeBudgetRow = {
      addressHash,
      windowStart,
      attempts: before + 1,
    };
    this.signInCodeBudgets.set(addressHash, next);
    return before < limit;
  }

  async putSession(row: SessionRow): Promise<void> {
    this.sessions.set(row.tokenHash, row);
    this.verifiedEmails.add(row.email.toLowerCase().trim());
  }

  async getSession(tokenHash: string): Promise<SessionRow | undefined> {
    return this.sessions.get(tokenHash);
  }

  async recordVerifiedIdentity(email: string, _at?: number): Promise<void> {
    this.verifiedEmails.add(email.toLowerCase().trim());
  }

  async hasVerifiedIdentity(email: string): Promise<boolean> {
    const normalized = email.toLowerCase().trim();
    if (this.verifiedEmails.has(normalized)) return true;
    for (const session of this.sessions.values()) {
      if (session.email.toLowerCase().trim() === normalized) return true;
    }
    return false;
  }
  async appendDecision(row: DecisionRow): Promise<void> {
    let map = this.decisions.get(row.relicId);
    if (map === undefined) {
      map = new Map();
      this.decisions.set(row.relicId, map);
    }
    if (map.has(row.id)) {
      throw new Error(`decision ${row.id} already exists`);
    }
    map.set(row.id, row);
  }

  async listDecisions(relicId: string): Promise<readonly DecisionRow[]> {
    const map = this.decisions.get(relicId);
    if (map === undefined) return [];
    return [...map.values()].sort(
      (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)
    );
  }

  async deleteDecisionsForRelic(relicId: string): Promise<number> {
    const map = this.decisions.get(relicId);
    const count = map?.size ?? 0;
    this.decisions.delete(relicId);
    return count;
  }

  async deleteDecision(relicId: string, decisionId: string): Promise<boolean> {
    const map = this.decisions.get(relicId);
    if (map === undefined) return false;
    const deleted = map.delete(decisionId);
    if (map.size === 0) {
      this.decisions.delete(relicId);
    }
    return deleted;
  }

  async recordVersionDigest(
    id: string,
    version: number,
    sha256: string
  ): Promise<string | undefined> {
    const row = this.relics.get(id);
    if (row === undefined) return undefined;
    const vKey = String(version);
    const existing = row.versionDigests?.[vKey];
    if (existing !== undefined) {
      return existing;
    }
    const versionDigests = {
      ...(row.versionDigests ?? {}),
      [vKey]: sha256,
    };
    row.versionDigests = versionDigests;
    return sha256;
  }

  async getPasskeys(email: string): Promise<PasskeyRecord | undefined> {
    return this.passkeys.get(normalizeEmail(email));
  }

  async createPasskeys(record: PasskeyRecord): Promise<boolean> {
    const norm = normalizeEmail(record.email);
    if (this.passkeys.has(norm)) {
      return false;
    }
    this.passkeys.set(norm, record);
    this.passkeyHandles.set(record.userHandle, norm);
    return true;
  }

  async updatePasskeys(
    email: string,
    change: (r: PasskeyRecord) => PasskeyRecord
  ): Promise<PasskeyRecord | undefined> {
    const norm = normalizeEmail(email);
    const current = this.passkeys.get(norm);
    if (current === undefined) return undefined;

    const next = change(current);

    for (const nextCred of next.credentials) {
      const stored = current.credentials.find(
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

    this.passkeys.set(norm, next);
    this.passkeyHandles.set(next.userHandle, norm);
    return next;
  }

  async getPasskeysByUserHandle(
    userHandle: string
  ): Promise<PasskeyRecord | undefined> {
    const norm = this.passkeyHandles.get(userHandle);
    if (norm === undefined) return undefined;
    const record = this.passkeys.get(norm);
    if (record === undefined || record.userHandle !== userHandle) {
      return undefined;
    }
    return record;
  }

  async passkeyDecoyKey(): Promise<Uint8Array> {
    if (this.passkeyDecoySecret === undefined) {
      const bytes = new Uint8Array(32);
      crypto.getRandomValues(bytes);
      this.passkeyDecoySecret = bytes;
    }
    return new Uint8Array(this.passkeyDecoySecret);
  }

  async putWebauthnChallenge(row: WebauthnChallengeRow): Promise<void> {
    this.webauthnChallenges.set(row.challengeHash, row);
  }

  async consumeWebauthnChallenge(
    challengeHash: string
  ): Promise<WebauthnChallengeRow | undefined> {
    const row = this.webauthnChallenges.get(challengeHash);
    if (row === undefined) return undefined;
    this.webauthnChallenges.delete(challengeHash);
    return row;
  }

  async updateRelic(
    id: string,
    change: (row: RelicRow) => RelicRow
  ): Promise<RelicRow | undefined> {
    const row = this.relics.get(id);
    if (row === undefined) return undefined;
    const next = change(row);
    this.relics.set(id, next);
    return next;
  }

  async deleteRelicRow(id: string): Promise<void> {
    this.relics.delete(id);
  }

  async getIdentity(identityId: string): Promise<IdentityRecord | undefined> {
    return this.identities.get(identityId);
  }

  async getIdentityForAddress(
    email: string
  ): Promise<IdentityRecord | undefined> {
    const normalized = normalizeEmail(email);
    const identityId = this.identityAddresses.get(normalized);
    if (identityId === undefined) return undefined;
    const record = this.identities.get(identityId);
    if (
      record === undefined ||
      record.email !== normalized ||
      record.retiredAt !== undefined
    ) {
      return undefined;
    }
    return record;
  }

  async createIdentity(
    record: IdentityRecord
  ): Promise<'created' | 'address_taken' | 'kem_taken'> {
    const stored = normalizeIdentityRecord(record);
    if (
      this.identityAddresses.has(stored.email) ||
      this.identities.has(stored.identityId)
    ) {
      return 'address_taken';
    }
    if (this.kemClaims.has(stored.kemKeyId)) return 'kem_taken';
    this.identities.set(stored.identityId, stored);
    this.identityAddresses.set(stored.email, stored.identityId);
    this.kemClaims.set(stored.kemKeyId, {
      kind: 'identity',
      id: stored.identityId,
    });
    return 'created';
  }

  async replaceIdentity(
    record: IdentityRecord,
    retiringIdentityId: string,
    at: number
  ): Promise<'replaced' | 'conflict' | 'kem_taken'> {
    const stored = normalizeIdentityRecord(record);
    const retiring = this.identities.get(retiringIdentityId);
    if (
      this.identityAddresses.get(stored.email) !== retiringIdentityId ||
      retiring === undefined ||
      retiring.retiredAt !== undefined ||
      retiring.email !== stored.email ||
      this.identities.has(stored.identityId)
    ) {
      return 'conflict';
    }
    // The retiring identity may carry its KEM claim over to the new record.
    const claim = this.kemClaims.get(stored.kemKeyId);
    if (
      claim !== undefined &&
      !(claim.kind === 'identity' && claim.id === retiringIdentityId)
    ) {
      return 'kem_taken';
    }
    this.identities.set(retiringIdentityId, {
      ...retiring,
      retiredAt: at,
      replacedBy: stored.identityId,
    });
    this.identities.set(stored.identityId, stored);
    this.identityAddresses.set(stored.email, stored.identityId);
    this.kemClaims.set(stored.kemKeyId, {
      kind: 'identity',
      id: stored.identityId,
    });
    return 'replaced';
  }

  async updateIdentity(
    identityId: string,
    change: (r: IdentityRecord) => IdentityRecord
  ): Promise<IdentityRecord | undefined> {
    return updateEntry(this.identities, identityId, change);
  }

  async putDeviceEnrollment(row: DeviceEnrollmentRow): Promise<boolean> {
    if (this.deviceEnrollments.has(row.enrollmentId)) return false;
    this.deviceEnrollments.set(row.enrollmentId, row);
    return true;
  }

  async getDeviceEnrollment(
    enrollmentId: string
  ): Promise<DeviceEnrollmentRow | undefined> {
    return this.deviceEnrollments.get(enrollmentId);
  }

  async updateDeviceEnrollment(
    enrollmentId: string,
    change: (r: DeviceEnrollmentRow) => DeviceEnrollmentRow
  ): Promise<DeviceEnrollmentRow | undefined> {
    return updateEntry(this.deviceEnrollments, enrollmentId, change);
  }

  async putDevice(
    record: DeviceRecord
  ): Promise<'created' | 'exists' | 'kem_taken'> {
    if (this.devices.has(record.deviceId)) return 'exists';
    if (this.kemClaims.has(record.kemKeyId)) return 'kem_taken';
    this.devices.set(record.deviceId, record);
    this.kemClaims.set(record.kemKeyId, {
      kind: 'device',
      id: record.deviceId,
    });
    return 'created';
  }

  async putDeviceNonce(nonceHash: string, expiresAt: number): Promise<boolean> {
    if (this.deviceNonces.has(nonceHash)) return false;
    this.deviceNonces.set(nonceHash, expiresAt);
    return true;
  }

  async getDevice(deviceId: string): Promise<DeviceRecord | undefined> {
    return this.devices.get(deviceId);
  }

  async updateDevice(
    deviceId: string,
    change: (r: DeviceRecord) => DeviceRecord
  ): Promise<DeviceRecord | undefined> {
    return updateEntry(this.devices, deviceId, change);
  }

  async listDevicesForOwner(
    ownerIdentityId: string
  ): Promise<readonly DeviceRecord[]> {
    return [...this.devices.values()]
      .filter((d) => d.ownerIdentityId === ownerIdentityId)
      .sort(
        (a, b) =>
          a.certifiedAt - b.certifiedAt || (a.deviceId < b.deviceId ? -1 : 1)
      );
  }

  async putBrowserEnrollment(row: BrowserEnrollmentRow): Promise<boolean> {
    if (this.browserEnrollments.has(row.enrollmentId)) return false;
    this.browserEnrollments.set(row.enrollmentId, row);
    return true;
  }

  async getBrowserEnrollment(
    enrollmentId: string
  ): Promise<BrowserEnrollmentRow | undefined> {
    return this.browserEnrollments.get(enrollmentId);
  }

  async updateBrowserEnrollment(
    enrollmentId: string,
    change: (r: BrowserEnrollmentRow) => BrowserEnrollmentRow
  ): Promise<BrowserEnrollmentRow | undefined> {
    return updateEntry(this.browserEnrollments, enrollmentId, change);
  }

  async putBrowser(record: BrowserRecord): Promise<boolean> {
    if (this.browsers.has(record.browserId)) return false;
    this.browsers.set(record.browserId, record);
    return true;
  }

  async getBrowser(browserId: string): Promise<BrowserRecord | undefined> {
    return this.browsers.get(browserId);
  }

  async updateBrowser(
    browserId: string,
    change: (r: BrowserRecord) => BrowserRecord
  ): Promise<BrowserRecord | undefined> {
    return updateEntry(this.browsers, browserId, change);
  }

  async listBrowsersForOwner(
    ownerIdentityId: string
  ): Promise<readonly BrowserRecord[]> {
    return [...this.browsers.values()]
      .filter((b) => b.ownerIdentityId === ownerIdentityId)
      .sort(
        (a, b) =>
          a.authorizedAt - b.authorizedAt ||
          (a.browserId < b.browserId ? -1 : 1)
      );
  }

  async putWrap(row: WrapRow): Promise<boolean> {
    const k = compositeKey(
      row.relicId,
      String(row.version),
      row.recipientKeyId
    );
    if (this.wraps.has(k)) return false;
    this.wraps.set(k, row);
    return true;
  }

  async getWrap(
    relicId: string,
    version: number,
    recipientKeyId: string
  ): Promise<WrapRow | undefined> {
    return this.wraps.get(
      compositeKey(relicId, String(version), recipientKeyId)
    );
  }

  async listWraps(
    relicId: string,
    version?: number
  ): Promise<readonly WrapRow[]> {
    return [...this.wraps.values()]
      .filter(
        (w) =>
          w.relicId === relicId &&
          (version === undefined || w.version === version)
      )
      .sort(
        (a, b) =>
          a.version - b.version ||
          (a.recipientKeyId < b.recipientKeyId ? -1 : 1)
      );
  }

  async deleteWraps(
    relicId: string,
    filter: { readonly version?: number; readonly recipientKeyId?: string }
  ): Promise<number> {
    let removed = 0;
    for (const [k, w] of this.wraps) {
      if (w.relicId !== relicId) continue;
      if (filter.version !== undefined && w.version !== filter.version)
        continue;
      if (
        filter.recipientKeyId !== undefined &&
        w.recipientKeyId !== filter.recipientKeyId
      ) {
        continue;
      }
      this.wraps.delete(k);
      removed += 1;
    }
    return removed;
  }

  async ensureWrap(
    row: WrapRow,
    replaceIf: (current: WrapRow) => boolean
  ): Promise<'created' | 'replaced' | 'kept'> {
    if (!this.relics.has(row.relicId)) {
      throw new ProblemError('relic_removed', { relic_id: row.relicId });
    }
    const k = compositeKey(
      row.relicId,
      String(row.version),
      row.recipientKeyId
    );
    const current = this.wraps.get(k);
    if (current !== undefined && !replaceIf(current)) return 'kept';
    this.wraps.set(k, row);
    return current === undefined ? 'created' : 'replaced';
  }

  async deleteWrapIf(
    relicId: string,
    version: number,
    recipientKeyId: string,
    matches: (current: WrapRow) => boolean
  ): Promise<boolean> {
    const k = compositeKey(relicId, String(version), recipientKeyId);
    const current = this.wraps.get(k);
    if (current === undefined || !matches(current)) return false;
    this.wraps.delete(k);
    return true;
  }

  async putSeal(row: SealRow): Promise<boolean> {
    const k = compositeKey(row.relicId, String(row.version));
    if (this.seals.has(k)) return false;
    this.seals.set(k, row);
    return true;
  }

  async getSeal(
    relicId: string,
    version: number
  ): Promise<SealRow | undefined> {
    return this.seals.get(compositeKey(relicId, String(version)));
  }

  async deleteSeals(relicId: string, version?: number): Promise<number> {
    let removed = 0;
    for (const [k, s] of this.seals) {
      if (s.relicId !== relicId) continue;
      if (version !== undefined && s.version !== version) continue;
      this.seals.delete(k);
      removed += 1;
    }
    return removed;
  }

  async putGrant(row: GrantRow): Promise<boolean> {
    const k = compositeKey(row.relicId, row.granteeIdentityId);
    if (this.grants.has(k)) return false;
    this.grants.set(k, row);
    return true;
  }

  async getGrant(
    relicId: string,
    granteeIdentityId: string
  ): Promise<GrantRow | undefined> {
    return this.grants.get(compositeKey(relicId, granteeIdentityId));
  }

  async listGrants(relicId: string): Promise<readonly GrantRow[]> {
    return [...this.grants.values()]
      .filter((g) => g.relicId === relicId)
      .sort(
        (a, b) =>
          a.grantedAt - b.grantedAt ||
          (a.granteeIdentityId < b.granteeIdentityId ? -1 : 1)
      );
  }

  async updateGrant(
    relicId: string,
    granteeIdentityId: string,
    change: (r: GrantRow) => GrantRow
  ): Promise<GrantRow | undefined> {
    return updateEntry(
      this.grants,
      compositeKey(relicId, granteeIdentityId),
      change
    );
  }

  async deleteGrant(relicId: string, granteeIdentityId: string): Promise<void> {
    this.grants.delete(compositeKey(relicId, granteeIdentityId));
  }

  async deleteGrantIf(
    relicId: string,
    granteeIdentityId: string,
    matches: (r: GrantRow) => boolean
  ): Promise<boolean> {
    const key = compositeKey(relicId, granteeIdentityId);
    const current = this.grants.get(key);
    return current !== undefined && matches(current) && this.grants.delete(key);
  }

  async deleteGrantsForRelic(relicId: string): Promise<number> {
    let removed = 0;
    for (const [k, g] of this.grants) {
      if (g.relicId !== relicId) continue;
      this.grants.delete(k);
      removed += 1;
    }
    return removed;
  }

  async putInvite(row: InviteRow): Promise<boolean> {
    const k = compositeKey(row.relicId, row.inviteId);
    if (this.invites.has(k)) return false;
    this.invites.set(k, row);
    return true;
  }

  async getInvite(
    relicId: string,
    inviteId: string
  ): Promise<InviteRow | undefined> {
    return this.invites.get(compositeKey(relicId, inviteId));
  }

  async listInvites(relicId: string): Promise<readonly InviteRow[]> {
    return [...this.invites.values()]
      .filter((r) => r.relicId === relicId)
      .sort(
        (a, b) =>
          a.createdAt - b.createdAt || (a.inviteId < b.inviteId ? -1 : 1)
      );
  }

  async updateInvite(
    relicId: string,
    inviteId: string,
    change: (r: InviteRow) => InviteRow
  ): Promise<InviteRow | undefined> {
    return updateEntry(this.invites, compositeKey(relicId, inviteId), change);
  }

  async deleteInvite(relicId: string, inviteId: string): Promise<void> {
    this.invites.delete(compositeKey(relicId, inviteId));
  }

  async deleteInvitesForRelic(relicId: string): Promise<number> {
    let removed = 0;
    for (const [k, r] of this.invites) {
      if (r.relicId !== relicId) continue;
      this.invites.delete(k);
      removed += 1;
    }
    return removed;
  }

  async addInviteClaimIndex(
    relicId: string,
    identityId: string,
    inviteId: string
  ): Promise<void> {
    const key = compositeKey(relicId, identityId);
    const current = this.inviteClaims.get(key);
    if (current?.inviteIds.includes(inviteId)) return;
    this.inviteClaims.set(key, {
      relicId,
      identityId,
      inviteIds: [...(current?.inviteIds ?? []), inviteId],
    });
  }

  async getInviteClaimIndex(
    relicId: string,
    identityId: string
  ): Promise<InviteClaimIndex | undefined> {
    return this.inviteClaims.get(compositeKey(relicId, identityId));
  }

  async deleteInviteClaimsForRelic(relicId: string): Promise<number> {
    let removed = 0;
    for (const [k, r] of this.inviteClaims) {
      if (r.relicId !== relicId) continue;
      this.inviteClaims.delete(k);
      removed += 1;
    }
    return removed;
  }

  async putLink(row: LinkRow): Promise<boolean> {
    const k = compositeKey(row.relicId, row.linkId);
    if (this.links.has(k)) return false;
    this.links.set(k, row);
    return true;
  }

  async getLink(relicId: string, linkId: string): Promise<LinkRow | undefined> {
    return this.links.get(compositeKey(relicId, linkId));
  }

  async listLinks(relicId: string): Promise<readonly LinkRow[]> {
    return [...this.links.values()]
      .filter((r) => r.relicId === relicId)
      .sort(
        (a, b) => a.createdAt - b.createdAt || (a.linkId < b.linkId ? -1 : 1)
      );
  }

  async updateLink(
    relicId: string,
    linkId: string,
    change: (r: LinkRow) => LinkRow
  ): Promise<LinkRow | undefined> {
    return updateEntry(this.links, compositeKey(relicId, linkId), change);
  }

  async deleteLink(relicId: string, linkId: string): Promise<void> {
    this.links.delete(compositeKey(relicId, linkId));
  }

  async deleteLinksForRelic(relicId: string): Promise<number> {
    let removed = 0;
    for (const [k, r] of this.links) {
      if (r.relicId !== relicId) continue;
      this.links.delete(k);
      removed += 1;
    }
    return removed;
  }

  async listGrantsForGrantee(
    granteeIdentityId: string
  ): Promise<readonly GrantRow[]> {
    return [...this.grants.values()]
      .filter((g) => g.granteeIdentityId === granteeIdentityId)
      .sort(
        (a, b) => a.grantedAt - b.grantedAt || (a.relicId < b.relicId ? -1 : 1)
      );
  }

  async putAccessRequest(row: AccessRequestRow): Promise<boolean> {
    const k = compositeKey(row.relicId, row.requesterIdentityId);
    if (this.accessRequests.has(k)) return false;
    this.accessRequests.set(k, row);
    return true;
  }

  async getAccessRequest(
    relicId: string,
    requesterIdentityId: string
  ): Promise<AccessRequestRow | undefined> {
    return this.accessRequests.get(compositeKey(relicId, requesterIdentityId));
  }

  async listAccessRequests(
    relicId: string
  ): Promise<readonly AccessRequestRow[]> {
    return [...this.accessRequests.values()]
      .filter((r) => r.relicId === relicId)
      .sort(
        (a, b) =>
          a.requestedAt - b.requestedAt ||
          (a.requesterIdentityId < b.requesterIdentityId ? -1 : 1)
      );
  }

  async updateAccessRequest(
    relicId: string,
    requesterIdentityId: string,
    change: (r: AccessRequestRow) => AccessRequestRow
  ): Promise<AccessRequestRow | undefined> {
    return updateEntry(
      this.accessRequests,
      compositeKey(relicId, requesterIdentityId),
      change
    );
  }

  async deleteAccessRequestsForRelic(relicId: string): Promise<number> {
    let removed = 0;
    for (const [k, r] of this.accessRequests) {
      if (r.relicId !== relicId) continue;
      this.accessRequests.delete(k);
      removed += 1;
    }
    return removed;
  }

  async putOwnedRelic(
    row: OwnedRelicRow,
    _options?: { readonly expiresAt: number | undefined }
  ): Promise<void> {
    this.ownedRelics.set(compositeKey(row.ownerIdentityId, row.relicId), row);
  }

  async listOwnedRelics(
    ownerIdentityId: string
  ): Promise<readonly OwnedRelicRow[]> {
    return [...this.ownedRelics.values()]
      .filter((r) => r.ownerIdentityId === ownerIdentityId)
      .sort((a, b) => a.at - b.at || (a.relicId < b.relicId ? -1 : 1));
  }

  async deleteOwnedRelic(
    ownerIdentityId: string,
    relicId: string
  ): Promise<void> {
    this.ownedRelics.delete(compositeKey(ownerIdentityId, relicId));
  }

  async putAddressOwned(row: AddressOwnedRow): Promise<void> {
    const ownerAddress = normalizeEmail(row.ownerAddress);
    this.addressOwned.set(compositeKey(ownerAddress, row.relicId), {
      ...row,
      ownerAddress,
    });
  }

  async listAddressOwned(address: string): Promise<readonly AddressOwnedRow[]> {
    const normalized = normalizeEmail(address);
    return [...this.addressOwned.values()]
      .filter((r) => r.ownerAddress === normalized)
      .sort((a, b) => a.at - b.at || (a.relicId < b.relicId ? -1 : 1));
  }

  async deleteAddressOwned(address: string, relicId: string): Promise<void> {
    this.addressOwned.delete(compositeKey(normalizeEmail(address), relicId));
  }

  async appendAccessEvent(event: AccessEvent): Promise<void> {
    this.accessEvents.push(event);
  }

  async listAccessEvents(
    ownerIdentityId: string,
    now: number,
    relicId?: string
  ): Promise<readonly AccessEvent[]> {
    return this.accessEvents
      .filter(
        (e) =>
          e.ownerIdentityId === ownerIdentityId &&
          e.retainUntil > now &&
          (relicId === undefined || e.relicId === relicId)
      )
      .sort((a, b) => a.at - b.at || (a.eventId < b.eventId ? -1 : 1));
  }
}
