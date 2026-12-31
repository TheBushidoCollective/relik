/**
 * The JSON shapes private shares put on the wire (`docs/plans/private-shares`
 * section 4.6, `docs/plans/sharing-links` D6). Every field is snake_case, every
 * byte string is base64url, and every hex value is lowercase. These are types
 * only: the runtime checks live in `private.ts`, `link.ts` and in the service.
 *
 * Reachable only through `@relic/format/private`, never through the index.
 */

import type { AuthenticationResponseJSON } from './passkey.ts';
import type { SigningSummaryJSON } from './signing.ts';
import type {
  BrowserAssertionStatement,
  BrowserEnrollStatement,
  SignedStatementBody,
  StatementKind,
} from './private.ts';

export type AttestPurpose =
  | 'identity_register'
  | 'identity_bind'
  | 'identity_settings'
  | 'access_request'
  | 'grant'
  /** A removal. It may also carry one `editor_block`. */
  | 'revoke'
  | 'delete'
  | 'device_approve'
  | 'device_revoke'
  | 'recovery_designate'
  | 'owner_publish'
  | 'relic_settings'
  | 'public_copy'
  | 'public_copy_settings'
  | 'signing_request'
  | 'signing_cancel'
  | 'sign'
  /** One `link_grant` for an edit link. */
  | 'link_edit'
  /** 1 to 20 `access_level` statements. */
  | 'access_level'
  /** One `browser_cert`. */
  | 'browser_approve'
  /** One `browser_revocation`, then one `device_revocation` per cascaded machine. */
  | 'browser_revoke'
  | 'device_authority';

/** What a browser assertion is for: an attestation, a stamp or a sign-in. */
export type BrowserAssertionPurpose = AttestPurpose | 'decide' | 'sign_in';

/** An authorized browser's signature, sent where a passkey assertion would be. */
export interface BrowserAssertionJSON {
  readonly browser_id: string;
  readonly statement: BrowserAssertionStatement;
  readonly signature: string;
}

export interface SignedStatementJSON {
  readonly kind: StatementKind;
  readonly statement: Record<string, unknown>;
  readonly identity_signature: string;
}

export type AttestationBundleJSON = {
  readonly nonce: string;
  readonly statements: readonly SignedStatementJSON[];
} & (
  | {
      readonly credential: AuthenticationResponseJSON;
      readonly browser?: never;
    }
  | {
      readonly browser: BrowserAssertionJSON;
      readonly credential?: never;
    }
);

export interface DeviceAuthJSON {
  readonly device_id: string;
  readonly nonce: string;
  readonly at: number;
  readonly signature: string;
}

export interface IdentityPublicJSON {
  readonly identity_id: string;
  readonly email: string;
  readonly kem_public_key: string;
  readonly sig_public_key: string;
  readonly created_at: string;
  readonly retired_at: string | null;
}

export interface PartyJSON {
  readonly email: string;
  readonly identity: IdentityPublicJSON;
}

/** A party as a link caller reads it in key and access answers: no address. */
export interface RedactedPartyJSON {
  readonly email: null;
  readonly identity: Omit<IdentityPublicJSON, 'email'> & {
    readonly email: null;
  };
}

/** The owner as a key or access answer names them. `email` is null for a link caller. */
export type OwnerPartyJSON = PartyJSON | RedactedPartyJSON;

/** The calling browser's own sealed identity and certificate. */
export interface IdentityBrowserJSON {
  readonly browser_id: string;
  readonly sealed_bundle: string;
  readonly cert: SignedStatementBody;
}

export interface IdentityStateJSON {
  /** Whether authorized browsers are on for this account. Absent on answers from a service that predates them. */
  readonly browser_auth?: boolean;
  /** Set only for a session of an authorized browser, and only its own. */
  readonly browser?: IdentityBrowserJSON | null;
  readonly identity:
    | (IdentityPublicJSON & {
        readonly credentials: readonly {
          readonly credential_id: string;
          readonly encrypted_bundle: string;
          readonly bound_at: string;
        }[];
        readonly recovery: RecoveryJSON | null;
        readonly access_log_retention_days: number;
        readonly recipients_epoch: number;
      })
    | null;
  readonly passkeys: readonly {
    readonly credential_id: string;
    readonly bound: boolean;
  }[];
}

export interface RecoveryJSON extends PartyJSON {
  readonly designated_at: string;
  readonly designation: {
    readonly statement: Record<string, unknown>;
    readonly identity_signature: string;
  };
}

/**
 * The recovery fields of a recipients or device-context answer. `recovery` is the
 * holder in force. `recovery_statement` is the owner's newest signed designation,
 * which is a removal (all three party fields null) when the holder was removed.
 * It sits beside `recovery` on the answer, not inside it, because it is returned
 * even when there is no holder to name.
 */
export interface RecoveryAnswerJSON {
  readonly recovery: RecoveryJSON | null;
  readonly recovery_statement?: SignedStatementBody | null;
}

export interface DevicePublicJSON {
  readonly device_id: string;
  readonly owner_identity_id: string;
  readonly kem_public_key: string;
  readonly sig_public_key: string;
  readonly label: string;
  readonly backend: 'secure-enclave' | 'file';
  readonly not_after: number;
  readonly certified_at: string;
  readonly revoked_at: string | null;
  readonly cert: {
    readonly statement: Record<string, unknown>;
    readonly identity_signature: string;
  };
  /** The owner's signed revocation of this device, or null. Absent on answers from a service that predates it. */
  readonly revocation?: SignedStatementBody | null;
}

/** What removing a browser or revoking a machine also takes with it. */
export interface RemovalCascadeJSON {
  /** Other live browsers that are removed. */
  readonly browser_ids: readonly string[];
  /**
   * Other machines that are revoked and have no revocation yet. The removal
   * signs a `device_revocation` for each, so what they signed before still
   * verifies.
   */
  readonly device_ids: readonly string[];
}

/** A row of `GET /api/devices`. No other answer carries these. */
export interface DeviceListRowJSON extends DevicePublicJSON {
  /** Absent on answers from a service that predates authorized browsers. */
  readonly authorizes_browsers?: boolean;
  /** The authorized browser that approved this machine, or null. */
  readonly approved_by_browser?: string | null;
  /** The browser that granted this machine its browser authority, or null. */
  readonly authority_granted_by_browser?: string | null;
  /** When the owner gave this machine its browser authority, or null. */
  readonly browser_authority_granted_at?: string | null;
  /** What revoking this machine also removes. */
  readonly removal_cascade?: RemovalCascadeJSON;
}

// ---------------------------------------------------------------------------
// Authorized browsers (`docs/plans/authorized-browsers` 3.3 and 3.4).
// ---------------------------------------------------------------------------

/** `POST /api/browsers/enrollments`: the new browser proves the keys it enrolls. */
export interface BrowserEnrollRequestJSON {
  readonly kem_public_key: string;
  readonly sig_public_key: string;
  readonly label: string;
  readonly proof: {
    readonly statement: BrowserEnrollStatement;
    readonly signature: string;
  };
}

export interface BrowserEnrollCreatedJSON {
  readonly enrollment_id: string;
  readonly browser_id: string;
  readonly expires_at: string;
}

/** `GET /api/browsers/enrollments/{id}`. An approved answer never names the owner. */
export type BrowserEnrollmentJSON =
  | {
      readonly status: 'pending';
      readonly kem_public_key: string;
      readonly sig_public_key: string;
      readonly label: string;
      readonly created_at: string;
      readonly expires_at: string;
    }
  | { readonly status: 'approved'; readonly browser_id: string };

/**
 * `POST /api/browsers/enrollments/{id}/approve`: an owner session attests the
 * `browser_cert`, or a machine with browser authority sends it device-signed.
 */
export type BrowserApproveRequestJSON =
  | {
      readonly sealed_bundle: string;
      readonly attestation: AttestationBundleJSON;
    }
  | {
      readonly sealed_bundle: string;
      readonly cert: SignedStatementBody;
      readonly device_id: string;
      readonly device_auth: DeviceAuthJSON;
    };

/** What allowed a browser to be authorized. */
export type BrowserAuthorizerJSON =
  | { readonly kind: 'passkey'; readonly credential_id: string }
  | { readonly kind: 'browser'; readonly browser_id: string }
  | { readonly kind: 'device'; readonly device_id: string };

/** One authorized browser as its owner reads it. It never carries the sealed bundle. */
export interface BrowserJSON {
  readonly browser_id: string;
  readonly owner_identity_id: string;
  readonly kem_public_key: string;
  readonly sig_public_key: string;
  readonly label: string;
  readonly authorized_at: string;
  readonly authorized_by: BrowserAuthorizerJSON;
  readonly last_sign_in_at: string | null;
  readonly revoked_at: string | null;
  /** The browser whose removal took this one with it, or null. */
  readonly revoked_with: string | null;
  /**
   * The browser that had granted the approving machine its authority, or
   * null: removing it removes this one.
   */
  readonly authority_granted_by: string | null;
  readonly cert: SignedStatementBody;
  readonly revocation: SignedStatementBody | null;
}

/** `GET /api/browsers` */
export interface BrowserListJSON {
  readonly browsers: readonly BrowserListRowJSON[];
}

export interface BrowserListRowJSON extends BrowserJSON {
  /** What removing this browser also removes. */
  readonly removal_cascade: RemovalCascadeJSON;
}

/** `POST /api/browsers/{id}/revoke` */
export interface BrowserRevokeRequestJSON {
  readonly attestation: AttestationBundleJSON;
}

/** `POST /api/auth/browser/options` */
export interface BrowserSignInOptionsRequestJSON {
  readonly browser_id: string;
}

export interface BrowserSignInOptionsJSON {
  readonly challenge: string;
  readonly expires_at: string;
  /** The browser's owner identity, only for a live browser with the gate on. */
  readonly identity_id?: string;
}

/** `POST /api/auth/browser` */
export interface BrowserSignInRequestJSON {
  readonly assertion: BrowserAssertionJSON;
}

export interface BrowserSignInJSON {
  readonly email: string;
}

/**
 * In a browser session, what `/api/attest/nonce` and the decision options carry
 * beside `public_key: null`. `challenge` is set where the server picks it.
 */
export interface BrowserChallengeJSON {
  readonly browser_id: string;
  readonly challenge?: string;
}

/** `POST /api/devices/{id}/browser-authority`. A null bundle takes the authority away. */
export interface BrowserAuthorityRequestJSON {
  readonly attestation: AttestationBundleJSON;
  readonly sealed_bundle: string | null;
}

/** `POST /api/devices/{id}/browser-authority/open` */
export interface BrowserAuthorityOpenRequestJSON {
  readonly device_auth: DeviceAuthJSON;
}

export interface BrowserAuthorityOpenJSON {
  readonly identity_id: string;
  readonly sealed_bundle: string;
}

export interface WrapJSON {
  readonly recipient_key_id: string;
  readonly version: number;
  readonly enc: string;
  readonly ct: string;
}

export interface BackfillWrapJSON extends WrapJSON {
  readonly relic_id: string;
}

/**
 * The signed seal of one version. Its `key_commitment` (section 4.1) commits to
 * the version key the wraps carry: an opener verifies the unwrapped key against
 * it, and refuses a key that does not match, before the key is used.
 */
export interface SealJSON {
  readonly statement: Record<string, unknown>;
  readonly signature: string;
  readonly signer_kind: 'device' | 'identity' | 'editor';
}

export interface GrantJSON {
  readonly statement: Record<string, unknown>;
  readonly identity_signature: string;
  /** The owner's level for this grantee. Null or absent means `comment`. */
  readonly level?: LevelJSON | null;
  readonly granted_at: string;
  readonly revoked_at: string | null;
  /** The owner's signed revocation of this grant, or null. Revoked grants stay in the roster with it. */
  readonly revocation?: SignedStatementBody | null;
  readonly grantee: PartyJSON;
}

export interface InviteSummaryJSON {
  readonly invite_id: string;
  readonly expires_at: string;
}

export interface GrantLookupResultJSON {
  readonly email: string;
  readonly party: PartyJSON | null;
  readonly standing: AccessRole | null;
  readonly invites: readonly InviteSummaryJSON[];
}

export interface GrantLookupJSON {
  readonly results: readonly GrantLookupResultJSON[];
}

export interface InviteJSON {
  readonly invite_id: string;
  readonly invited_email: string;
  readonly versions: readonly number[];
  readonly created_at: string;
  readonly expires_at: string;
  readonly status: 'open' | 'claimed' | 'confirmed' | 'expired' | 'revoked';
  readonly claimed_by: PartyJSON | null;
  readonly claimed_at: string | null;
  readonly statement: Record<string, unknown>;
  readonly identity_signature: string;
  /** The owner's level for this invitation. Null or absent means `comment`. */
  readonly level?: LevelJSON | null;
}

export interface InviteOpenJSON {
  readonly relic_id: string;
  readonly invite_id: string;
  readonly status: 'open' | 'claimed' | 'expired' | 'revoked';
  readonly expires_at: string;
  readonly versions: readonly number[];
  readonly sealed_version: number | null;
  readonly owner: PartyJSON;
  readonly invite: {
    readonly statement: Record<string, unknown>;
    readonly identity_signature: string;
  };
  readonly claimed_by_identity_id: string | null;
}

export interface GrantsJSON {
  readonly grant: GrantJSON | null;
  readonly grants: readonly GrantJSON[];
  readonly invites: readonly InviteJSON[];
}

export interface SigningGrantJSON {
  readonly statement: Record<string, unknown>;
  readonly identity_signature: string;
}

export interface KeyJSON {
  readonly relic_id: string;
  readonly version: number;
  readonly wrap: WrapJSON;
  readonly seal: SealJSON;
  readonly signer: KeySignerJSON;
  readonly owner: OwnerPartyJSON;
}

/** The owner identity, or an owner device with its certificate. */
export type OwnerSignerJSON =
  | { readonly kind: 'identity' }
  | { readonly kind: 'device'; readonly device: DevicePublicJSON };

/** An editor identity's public keys. No address. */
export interface EditorKeysJSON {
  readonly identity_id: string;
  readonly kem_public_key: string;
  readonly sig_public_key: string;
}

/** Who sealed a version: the owner side, or an editor with the chain that let them. */
export type KeySignerJSON =
  | OwnerSignerJSON
  | {
      readonly kind: 'editor';
      readonly editor: EditorKeysJSON;
      readonly authority: SealAuthorityJSON;
      /** The owner's `editor_block` statements for this editor. */
      readonly blocks: readonly SignedOwnerStatementJSON[];
    };

export type AccessRole =
  | 'owner'
  | 'link'
  | 'grantee'
  | 'invited'
  | 'recovery'
  | 'revoked'
  | 'requested'
  | 'declined'
  | 'none';

export interface PrivateAccessJSON {
  readonly access: 'private';
  readonly relic_id: string;
  readonly current_version: number;
  readonly sealed_version: number | null;
  /** The relik's expiry, or null when it never expires. */
  readonly expires_at: string | null;
  /** Null for none, requested, declined. */
  readonly owner: OwnerPartyJSON | null;
  readonly recovery: PartyJSON | null;
  readonly me: {
    readonly role: AccessRole;
    /** Null when the caller has none. Absent on answers from a service that predates sharing. */
    readonly level?: AccessLevel | 'owner' | null;
    readonly identity: IdentityPublicJSON | null;
    readonly readable_versions: readonly number[];
    readonly deleted_versions: readonly number[];
  };
  /** The relik's live settings. Null for a caller with no standing to read it. */
  readonly settings: RelicSettingsJSON | null;
  /**
   * The relik's signing summary: the open request's version and the locked
   * versions. Null for a caller with no standing to read it. Absent on answers
   * from a service that predates signing, as `revocation` is on older answers.
   */
  readonly signing?: SigningSummaryJSON | null;
}

export interface PublicAccessJSON {
  readonly access: 'public';
  readonly relic_id: string;
  /** The session is the verified owner, by identity or by held address. */
  readonly owned_by_me: boolean;
  /** The session is the address the publisher asked the service to notify. */
  readonly notifies_me: boolean;
  /**
   * True when the signed-in session is the relik's owner identity, so it can
   * change settings. False for a relik with no owner and for everyone else.
   */
  readonly manage: boolean;
  readonly settings: RelicSettingsJSON;
}

/**
 * A relik's live settings as the service reports them. A setting nobody has
 * changed is on, except `decisions`, which is off until the author opens it.
 */
export interface RelicSettingsJSON {
  readonly suggestions: boolean;
  readonly comments: boolean;
  readonly decisions: boolean;
  readonly signing: boolean;
  readonly notifications: boolean;
  /** When the owner or publisher last changed one; null if never. */
  readonly changed_at: string | null;
  readonly changed_by: 'publisher' | 'owner' | null;
  /** The relik's expiry, or null when it never expires. */
  readonly expires_at: string | null;
}

export interface AccessEventJSON {
  readonly event_id: string;
  readonly at: string;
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
  readonly relic_id: string;
  readonly version: number | null;
  readonly actor: {
    readonly email: string | null;
    readonly identity_id: string | null;
    readonly device_id: string | null;
  };
  readonly subject_identity_id: string | null;
  readonly subject_email: string | null;
}

// ---------------------------------------------------------------------------
// Sharing links (`docs/plans/sharing-links` D2 to D9).
// ---------------------------------------------------------------------------

/** What a link, grant or invitation may do. `edit` includes `comment`, which includes `view`. */
export type AccessLevel = 'view' | 'comment' | 'edit';

/** What an `access_level` statement names. */
export type AccessSubjectKind = 'identity' | 'invite' | 'link';

/** A link statement as the browser and relic-mcp send it. */
export interface SignedByJSON {
  readonly statement: Record<string, unknown>;
  readonly signature: string;
  readonly signer_kind: 'identity' | 'device';
}

/** A served owner-side statement, with the certificate a device signer needs. */
export interface SignedOwnerStatementJSON {
  readonly statement: Record<string, unknown>;
  readonly signature: string;
  readonly signer: OwnerSignerJSON;
}

/** The owner identity's level for one subject, with its statement. */
export interface LevelJSON {
  readonly level: AccessLevel;
  readonly statement: Record<string, unknown>;
  readonly identity_signature: string;
}

/**
 * An HPKE seal to the owner identity's KEM key, which only the owner opens: a
 * link's secret (`escrow`), a link's name (`label`), a private relik's title
 * (`owner_title`).
 */
export interface OwnerSealJSON {
  readonly enc: string;
  readonly ct: string;
}

/**
 * Carried by publish and republish bodies, and by each private relik in the
 * owner's listing. Null when the relik has no title.
 */
export interface OwnerTitleFieldJSON {
  readonly owner_title: OwnerSealJSON | null;
}

/** The body of a join: the `link_join` statement and both signatures over it. */
export interface LinkJoinJSON {
  readonly statement: Record<string, unknown>;
  readonly link_signature: string;
  readonly identity_signature: string;
}

export interface LinkMemberJSON extends LinkJoinJSON {
  readonly identity_id: string;
  readonly email: string;
  readonly joined_at: string;
}

/**
 * One link as the owner session or an approved machine reads it: from the links
 * list, and from `/recipients`, where revoked links carry their revocations.
 */
export interface LinkJSON {
  readonly link_id: string;
  readonly link: SignedOwnerStatementJSON;
  readonly level: AccessLevel;
  readonly level_statement?: SignedStatementBody | null;
  readonly created_at: string;
  readonly created_by: {
    readonly kind: 'identity' | 'device';
    readonly label: string | null;
  };
  readonly last_opened_at: string | null;
  readonly revoked_at: string | null;
  readonly revocation: SignedOwnerStatementJSON | null;
  readonly members: readonly LinkMemberJSON[];
  /** The owner's name for the link. */
  readonly label: OwnerSealJSON | null;
  /** Served to the owner session only. */
  readonly escrow?: OwnerSealJSON;
}

/** `POST /api/relics/{id}/links` */
export interface CreateLinkRequestJSON extends SignedByJSON {
  readonly link_verifier: string;
  readonly encrypted_bundle: string;
  readonly escrow: OwnerSealJSON;
  readonly label: OwnerSealJSON | null;
  readonly wraps: readonly WrapJSON[];
  /** Required for an `edit` link. */
  readonly attestation?: AttestationBundleJSON;
  readonly device_auth?: DeviceAuthJSON;
}

/** The answer to creating or turning off a link. */
export interface LinkAnswerJSON {
  readonly link: LinkJSON;
}

/**
 * `POST /api/relics/{id}/links/{linkId}/send` and
 * `.../invites/{inviteId}/send`. The secret is the link's or the invitation's,
 * base64url. An invitation goes to its own address and takes no `to`.
 */
export interface SendLinkRequestJSON {
  readonly secret: string;
  readonly to?: readonly string[];
}

/** Which addresses the mail provider took, and why any other got nothing. */
export interface SentLinkJSON {
  readonly sent: readonly string[];
  readonly not_sent: readonly NotSentJSON[];
}

export interface NotSentJSON {
  readonly email: string;
  /**
   * `mail_failed`: the provider refused it. `stopped`: that address stopped
   * emails about this relik. `link_ended`: the link was turned off or expired
   * before its turn.
   */
  readonly reason: 'mail_failed' | 'stopped' | 'link_ended';
}

/** `POST /api/relics/{id}/links/list` */
export interface ListLinksRequestJSON {
  readonly device_auth?: DeviceAuthJSON;
}

export interface ListLinksJSON {
  readonly links: readonly LinkJSON[];
}

/** `POST /api/relics/{id}/links/{linkId}/revoke` */
export interface RevokeLinkRequestJSON extends SignedByJSON {
  readonly device_auth?: DeviceAuthJSON;
}

/** `POST /api/relics/{id}/links/open`, answered to a link proof. It carries no address. */
export interface LinkOpenJSON {
  readonly relic_id: string;
  readonly link: SignedOwnerStatementJSON;
  readonly level: AccessLevel;
  readonly level_statement?: SignedStatementBody | null;
  readonly encrypted_bundle: string;
  readonly expires_at: string | null;
  readonly readable_versions: readonly number[];
  readonly sealed_version: number | null;
  readonly owner: {
    readonly identity_id: string;
    readonly kem_public_key: string;
    readonly sig_public_key: string;
  };
  readonly settings: RelicSettingsJSON;
  /** Whether editing is on for this owner. */
  readonly sharing: { readonly edits: boolean };
}

/** `POST /api/relics/{id}/levels` */
export interface SetLevelsRequestJSON {
  readonly attestation: AttestationBundleJSON;
}

export interface LevelsJSON {
  readonly levels: readonly LevelJSON[];
}

/** `POST /api/relics/{id}/edits`, answered with an upload grant. */
export interface EditRequestJSON {
  readonly base_version: number;
  readonly renderer_class: string;
  readonly declared_size_bytes: number;
  readonly declared_ciphertext_bytes: number;
  readonly statement: Record<string, unknown>;
  readonly identity_signature: string;
}

/**
 * The owner-signed facts an editor sealed under. A person holds an
 * `access_level` of `edit`. A link holds its `link_grant`, the `access_level`
 * that raised it if one did, and the editor's `link_join`. No address appears.
 */
export type SealAuthorityJSON = (
  | {
      readonly kind: 'identity';
      readonly level_statement: SignedStatementBody;
    }
  | {
      readonly kind: 'link';
      readonly link: SignedByJSON;
      readonly level_statement?: SignedStatementBody | null;
      readonly join: LinkJoinJSON;
    }
) & {
  /**
   * The owner's `access_level` or `grant` for this editor dated after their
   * latest `editor_block`, which lifts it. A `grant` names an address, so only
   * an `access_level` may be served to a link caller.
   */
  readonly restored_by?: SignedStatementJSON | null;
};
