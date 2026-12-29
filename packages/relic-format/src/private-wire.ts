/**
 * The JSON shapes private shares put on the wire (`docs/plans/private-shares`
 * section 4.6). Every field is snake_case, every byte string is base64url, and
 * every hex value is lowercase. These are types only: the runtime checks live in
 * `private.ts` and in the service.
 *
 * Reachable only through `@relic/format/private`, never through the index.
 */

import type { AuthenticationResponseJSON } from './passkey.ts';
import type { SigningSummaryJSON } from './signing.ts';
import type { SignedStatementBody, StatementKind } from './private.ts';

export type AttestPurpose =
  | 'identity_register'
  | 'identity_bind'
  | 'identity_settings'
  | 'access_request'
  | 'grant'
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
  | 'sign';

export interface SignedStatementJSON {
  readonly kind: StatementKind;
  readonly statement: Record<string, unknown>;
  readonly identity_signature: string;
}

export interface AttestationBundleJSON {
  readonly nonce: string;
  readonly statements: readonly SignedStatementJSON[];
  readonly credential: AuthenticationResponseJSON;
}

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

export interface IdentityStateJSON {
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
  readonly signer_kind: 'device' | 'identity';
}

export interface GrantJSON {
  readonly statement: Record<string, unknown>;
  readonly identity_signature: string;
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
  readonly signer:
    | { readonly kind: 'identity' }
    | { readonly kind: 'device'; readonly device: DevicePublicJSON };
  readonly owner: PartyJSON;
}

export type AccessRole =
  | 'owner'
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
  readonly expires_at: string;
  /** Null for none, requested, declined. */
  readonly owner: PartyJSON | null;
  readonly recovery: PartyJSON | null;
  readonly me: {
    readonly role: AccessRole;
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
    | 'settings';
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
