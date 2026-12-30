/**
 * Share links this machine makes and turns off (`docs/plans/sharing-links` D1,
 * D2 and D9). A link is its own key pair: version keys are wrapped to it, and
 * its private half is sealed under a secret that only the URL carries. The
 * secret never reaches the service and is saved in publish-state.json (0600).
 *
 * The approved device may make view and comment links. An edit link needs the
 * owner identity's own signature, so it is made only in the browser.
 */

import { isValidRelicId, linkUrl } from '@relic/format';
import {
  type AccessLevel,
  decodeBase64url,
  deriveLinkSecrets,
  encodeBase64url,
  encryptLinkBundle,
  generateIdentityKeys,
  generateLinkSecret,
  LINK_LABEL_MAX_BYTES,
  sealLinkEscrow,
  sealLinkLabel,
  type StatementMap,
  wrapVersionKey,
  type WrapJSON,
} from '@relic/format/private';
import { grantKey, observeOwnerState, signDeviceStatement } from './device.ts';
import {
  deviceSession,
  fetchRecipients,
  type PrivatePublishInput,
  type PrivatePublishResult,
  privateVersionKey,
  publishPrivate,
} from './private.ts';
import { PublishError, type PublishDeps, ServerRefusal } from './publish.ts';
import { postAsPublisher } from './publisher.ts';
import {
  loadPrivatePublishState,
  removeLinkState,
  saveLinkState,
} from './state.ts';

/** The longest lifetime a link may be given, in days. */
export const LINK_MAX_EXPIRES_DAYS = 3650;

const DAY_MS = 86_400_000;
const LINK_ID_RE = /^[0-9a-f]{64}$/;

export interface CreateLinkInput {
  readonly relic_id: string;
  readonly level: AccessLevel;
  /** The sealed current version (and later ones), or every earlier one too. */
  readonly versions?: 'current' | 'all' | undefined;
  readonly expires_days?: number | undefined;
  /** The owner's name for the link, sealed so only the owner reads it. */
  readonly name?: string | undefined;
}

export interface CreateLinkResult {
  readonly relic_id: string;
  /** Null when the level needs the owner's browser. `url` is the credential. */
  readonly link: {
    readonly url: string;
    readonly link_id: string;
    readonly level: 'view' | 'comment';
    readonly expires_at: string | null;
  } | null;
  readonly versions?: readonly number[] | undefined;
  /** The owner's browser page where an edit link is made. */
  readonly edit_url?: string | undefined;
}

function requireRelicId(relicId: string): void {
  if (!isValidRelicId(relicId)) {
    throw new PublishError(
      'local_link_invalid',
      'relic_id is the 26-character relik id, never a share URL.'
    );
  }
}

/** Refuse a link name or lifetime before anything is read or sent. */
function checkLinkOptions(input: CreateLinkInput): void {
  const { name, expires_days: days } = input;
  if (
    name !== undefined &&
    (name === '' ||
      Buffer.byteLength(name, 'utf8') > LINK_LABEL_MAX_BYTES ||
      /\p{Cc}/u.test(name))
  ) {
    throw new PublishError(
      'local_link_name_invalid',
      `a link name is 1 to ${LINK_LABEL_MAX_BYTES} bytes with no control characters`
    );
  }
  if (
    days !== undefined &&
    (!Number.isSafeInteger(days) || days < 1 || days > LINK_MAX_EXPIRES_DAYS)
  ) {
    throw new PublishError(
      'local_link_invalid',
      `expires_days is 1 to ${LINK_MAX_EXPIRES_DAYS}`
    );
  }
}

/**
 * Make a view or comment link on a private relik this machine published. The
 * version keys are wrapped to a fresh link key pair; nothing is re-uploaded.
 * Asking for `edit` returns the browser page instead.
 */
export async function createLink(
  input: CreateLinkInput,
  deps: PublishDeps
): Promise<CreateLinkResult> {
  const relicId = input.relic_id;
  requireRelicId(relicId);
  if (input.level === 'edit') {
    return {
      relic_id: relicId,
      link: null,
      edit_url: `${deps.relicOrigin}/${relicId}?access=share&level=edit`,
    };
  }
  const level = input.level;
  checkLinkOptions(input);
  const state = await loadPrivatePublishState(relicId);
  if (state === undefined || state.service_origin !== deps.serviceOrigin) {
    throw new PublishError(
      'no_local_publish_state',
      `relik ${relicId} was not published privately from this machine, so no link can be made for it here. A link relik already has its key link.`
    );
  }
  const session = await deviceSession(deps);
  const { pin, entry, signer } = session;
  if (pin.identity_id !== state.owner_identity_id) {
    throw new PublishError(
      'owner_pin_mismatch',
      'this device is certified for a different owner than the one that published this relik'
    );
  }
  const snapshot = await fetchRecipients(
    deps,
    relicId,
    state.publish_token,
    pin
  );
  const sealed = snapshot.sealedVersion;
  const all = input.versions === 'all';
  if (
    sealed === undefined ||
    (all && !(snapshot.sealedVersions?.includes(sealed) ?? false))
  ) {
    throw new PublishError(
      'app_response_unusable',
      'the service did not name the sealed versions, so no link was made',
      { relic_id: relicId }
    );
  }
  const versions = all
    ? [...(snapshot.sealedVersions as readonly number[])].sort((a, b) => a - b)
    : [sealed];

  const secret = generateLinkSecret();
  const { linkId, linkVerifier, linkKek } = await deriveLinkSecrets(
    secret,
    relicId
  );
  const keys = await generateIdentityKeys();
  const ownerKemPublicKey = decodeBase64url(pin.kem_public_key);
  const wraps: WrapJSON[] = [];
  for (const version of versions) {
    const wrapped = await wrapVersionKey({
      recipientPublicKey: keys.kemPublicKey,
      relicId,
      version,
      key: await privateVersionKey(deps, relicId, state, version),
    });
    wraps.push({
      recipient_key_id: wrapped.recipientKeyId,
      version,
      enc: wrapped.enc,
      ct: wrapped.ct,
    });
  }

  const at = Date.now();
  const expiresAt =
    input.expires_days === undefined ? null : at + input.expires_days * DAY_MS;
  const statement: StatementMap['link_grant'] = {
    at,
    expires_at: expiresAt,
    kem_public_key: encodeBase64url(keys.kemPublicKey),
    level,
    link_id: linkId,
    owner_identity_id: pin.identity_id,
    relic_id: relicId,
    sig_public_key: encodeBase64url(keys.sigPublicKey),
    signer_id: entry.device_id,
    versions,
  };
  const body = {
    statement,
    signature: await signDeviceStatement(signer, 'link_grant', statement),
    signer_kind: 'device',
    link_verifier: linkVerifier,
    encrypted_bundle: await encryptLinkBundle({
      kek: linkKek,
      keys,
      relicId,
      linkId,
      ownerIdentityId: pin.identity_id,
    }),
    escrow: await sealLinkEscrow({ secret, relicId, ownerKemPublicKey }),
    label:
      input.name === undefined
        ? null
        : await sealLinkLabel({
            label: input.name,
            relicId,
            linkId,
            ownerKemPublicKey,
          }),
    wraps,
  };

  const expires_at =
    expiresAt === null ? null : new Date(expiresAt).toISOString();
  // Saved before the request, so a link the service accepted is never lost.
  await saveLinkState(relicId, linkId, {
    secret: encodeBase64url(secret),
    service_origin: deps.serviceOrigin,
    relic_origin: deps.relicOrigin,
    level,
    expires_at,
    created_at: new Date(at).toISOString(),
    ...(input.name === undefined ? {} : { name: input.name }),
  });
  try {
    await postAsPublisher(deps, `/api/relics/${relicId}/links`, body);
  } catch (error) {
    // A refusal made nothing. A lost answer may have, so the secret is kept.
    if (error instanceof ServerRefusal) {
      await removeLinkState(relicId, linkId);
    }
    throw error;
  }

  return {
    relic_id: relicId,
    link: {
      url: linkUrl(deps.relicOrigin, relicId, secret),
      link_id: linkId,
      level,
      expires_at,
    },
    versions,
  };
}

/**
 * Turn off one link of a relik this owner holds. Its next request is refused;
 * what a reader already fetched cannot be taken back.
 */
export async function revokeLink(
  input: { readonly relic_id: string; readonly link_id: string },
  deps: PublishDeps
): Promise<{ readonly relic_id: string; readonly link_id: string }> {
  const { relic_id: relicId, link_id: linkId } = input;
  requireRelicId(relicId);
  if (!LINK_ID_RE.test(linkId)) {
    throw new PublishError(
      'local_link_invalid',
      'link_id is the 64-character id relic_show reports, never the link URL.'
    );
  }
  const { pin, entry, signer } = await deviceSession(deps);
  const statement: StatementMap['link_revocation'] = {
    at: Date.now(),
    link_id: linkId,
    owner_identity_id: pin.identity_id,
    relic_id: relicId,
    signer_id: entry.device_id,
  };
  await postAsPublisher(deps, `/api/relics/${relicId}/links/${linkId}/revoke`, {
    statement,
    signature: await signDeviceStatement(signer, 'link_revocation', statement),
    signer_kind: 'device',
  });
  // Remembered, so a service cannot bring the link back to this machine.
  await observeOwnerState(deps.serviceOrigin, {
    links: {
      [grantKey(relicId, linkId)]: { at: statement.at, revoked: true },
    },
  });
  await removeLinkState(relicId, linkId);
  return { relic_id: relicId, link_id: linkId };
}

/**
 * Publish a private relik and, when asked, make its link. A link that fails
 * never fails the publish: the relik is already live, so the result says why.
 */
export async function publishPrivateWithLink(
  input: PrivatePublishInput & {
    readonly link_expires_days?: number | undefined;
  },
  deps: PublishDeps
): Promise<PrivatePublishResult> {
  const level = input.link;
  if (level !== undefined) {
    checkLinkOptions({
      relic_id: '',
      level,
      expires_days: input.link_expires_days,
    });
  }
  const published = await publishPrivate(input, deps);
  if (level === undefined) return published;
  try {
    const created = await createLink(
      {
        relic_id: published.relic_id,
        level,
        expires_days: input.link_expires_days,
      },
      deps
    );
    return { ...published, link: created.link };
  } catch (error) {
    if (!(error instanceof PublishError || error instanceof ServerRefusal)) {
      throw error;
    }
    return {
      ...published,
      link_error: { code: error.code, message: error.message },
    };
  }
}
