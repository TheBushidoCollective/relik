/**
 * Reading a private relik through a sharing link (`docs/plans/sharing-links`
 * D1, D2 and D4). The secret never leaves this page: what goes to the service
 * is the proof derived from it, as a header on this relik's API calls only.
 *
 * Nothing the service says is trusted until the link's own keys agree with it:
 * the bundle opens only under this secret and the owner its creator named, and
 * the grant must be that owner's (or one of the owner's devices').
 */

import { parseLinkFragment, RelicFormatError } from '@relic/format';
import {
  type AccessLevel,
  decodeBase64url,
  decryptLinkBundle,
  deriveLinkSecrets,
  encodeLinkProof,
  type HpkeRecipient,
  kemKeyIdOf,
  LINK_PROOF_HEADER,
  type LinkOpenJSON,
  type RelicSettingsJSON,
  verifyLinkGrant,
} from '@relic/format/private';
import type { ViewerDeps } from '../viewer.ts';
import { nowMs, postJson, readField } from './keys.ts';
import { InvalidKeyResponseError } from './open.ts';

/** What `open.ts` needs to open a version through this link. */
export interface LinkOpener {
  /** The wrap this link is addressed by. */
  readonly linkKeyId: string;
  readonly recipient: HpkeRecipient;
  /** The owner the link's creator named, which every version must be signed under. */
  readonly ownerId: string;
}

export interface LinkSession {
  readonly linkId: string;
  readonly kek: CryptoKey;
  /** The page's deps, with the link proof on this relik's API calls. */
  readonly deps: ViewerDeps;
}

export interface SharedLink {
  readonly level: AccessLevel;
  /** When the link itself stops working, or null. */
  readonly linkExpiresAt: number | null;
  /** The newest sealed version. */
  readonly currentVersion: number;
  readonly readableVersions: readonly number[];
  readonly settings: RelicSettingsJSON;
  readonly opener: LinkOpener;
  /** Whether editing is on for this owner. */
  readonly edits: boolean;
  /** Sign as the link, which joining it to edit needs beside the identity. */
  sign(bytes: Uint8Array): Promise<Uint8Array>;
}

/**
 * A `fetch` that adds the proof to calls under this relik's API path, and to
 * nothing else: not the storage URL a mint signs, and not another relik.
 */
function withProof(
  deps: ViewerDeps,
  relicId: string,
  proof: string
): typeof globalThis.fetch {
  const prefix = `${deps.serviceOrigin}/api/relics/${encodeURIComponent(relicId)}/`;
  const send = deps.fetch;
  const fetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (!url.startsWith(prefix)) return send(input, init);
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );
    headers.set(LINK_PROOF_HEADER, proof);
    return send(input, { ...init, headers });
  };
  return Object.assign(fetch, { preconnect: () => {} });
}

/** Derive what the secret gives and wrap `deps.fetch` once with its proof. */
export async function startLinkSession(
  deps: ViewerDeps,
  relicId: string,
  secret: Uint8Array
): Promise<LinkSession> {
  const derived = await deriveLinkSecrets(secret, relicId);
  const proof = encodeLinkProof(derived.linkId, derived.linkAuth);
  return {
    linkId: derived.linkId,
    kek: derived.linkKek,
    deps: { ...deps, fetch: withProof(deps, relicId, proof) },
  };
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new InvalidKeyResponseError('string');
  return value;
}

function whole(value: unknown): number {
  if (!Number.isSafeInteger(value)) throw new InvalidKeyResponseError('number');
  return value as number;
}

function object(value: unknown): object {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InvalidKeyResponseError('object');
  }
  return value;
}

/** The shape `verifyLinkGrant` walks. Its values are checked there. */
function parseLinkOpen(value: unknown, relicId: string): LinkOpenJSON {
  if (text(readField(value, 'relic_id')) !== relicId) {
    throw new InvalidKeyResponseError('relic');
  }
  const link = object(readField(value, 'link'));
  object(readField(link, 'statement'));
  text(readField(link, 'signature'));
  const signer = object(readField(link, 'signer'));
  const kind = readField(signer, 'kind');
  if (kind !== 'identity') {
    if (kind !== 'device') throw new InvalidKeyResponseError('signer');
    object(readField(object(readField(signer, 'device')), 'cert'));
  }
  const owner = object(readField(value, 'owner'));
  for (const field of ['identity_id', 'kem_public_key', 'sig_public_key']) {
    text(readField(owner, field));
  }
  const level = readField(value, 'level');
  if (level !== 'view' && level !== 'comment' && level !== 'edit') {
    throw new InvalidKeyResponseError('level');
  }
  const versions = readField(value, 'readable_versions');
  if (!Array.isArray(versions)) throw new InvalidKeyResponseError('versions');
  versions.forEach(whole);
  const sealed = readField(value, 'sealed_version');
  if (sealed !== null) whole(sealed);
  text(readField(value, 'encrypted_bundle'));
  object(readField(value, 'settings'));
  return value as LinkOpenJSON;
}

const LEVEL_RANK: Record<AccessLevel, number> = {
  view: 0,
  comment: 1,
  edit: 2,
};

/** Open the link: fetch it, open its bundle, and verify the owner's grant. */
export async function openSharedLink(
  session: LinkSession,
  relicId: string
): Promise<SharedLink> {
  const answer = parseLinkOpen(
    await postJson(
      session.deps,
      `/api/relics/${encodeURIComponent(relicId)}/links/open`,
      {}
    ),
    relicId
  );
  let kem: Uint8Array;
  let sig: Uint8Array;
  try {
    kem = decodeBase64url(answer.owner.kem_public_key);
    sig = decodeBase64url(answer.owner.sig_public_key);
  } catch {
    throw new InvalidKeyResponseError('owner');
  }
  const ownerId = answer.owner.identity_id;
  const keys = await decryptLinkBundle({
    relicId,
    linkId: session.linkId,
    ownerIdentityId: ownerId,
    kek: session.kek,
    bundle: answer.encrypted_bundle,
  });
  const { statement, level } = await verifyLinkGrant({
    grant: answer.link,
    levelStatement: answer.level_statement,
    linkKeys: keys,
    owner: { identityId: ownerId, kemPublicKey: kem, sigPublicKey: sig },
    relicId,
    linkId: session.linkId,
    now: nowMs(session.deps),
  });
  return {
    // The service enforces what it says; the statement caps what is shown.
    level: LEVEL_RANK[answer.level] < LEVEL_RANK[level] ? answer.level : level,
    linkExpiresAt: statement.expires_at,
    currentVersion: answer.sealed_version ?? 0,
    readableVersions: answer.readable_versions,
    settings: answer.settings,
    edits: readField(readField(answer, 'sharing'), 'edits') === true,
    sign: async (bytes) =>
      new Uint8Array(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          keys.sig.privateKey,
          new Uint8Array(bytes)
        )
      ),
    opener: {
      linkKeyId: Array.from(await kemKeyIdOf(keys.kemPublicKey), (byte) =>
        byte.toString(16).padStart(2, '0')
      ).join(''),
      recipient: keys.recipient,
      ownerId,
    },
  };
}

/** What a reader typed or pasted into the keyless page. */
export type LinkInput =
  | {
      readonly kind: 'link';
      readonly secret: Uint8Array;
      readonly entry?: string;
    }
  | { readonly kind: 'other_relic' }
  | { readonly kind: 'not_a_link' };

/**
 * Read a whole sharing link, its fragment, or its 12 words. Never throws: the
 * input holds a secret, so no error of it is passed on.
 */
export async function parseLinkInput(
  input: string,
  relicId: string
): Promise<LinkInput> {
  const typed = input.trim();
  try {
    if (typed.includes('#') || typed.startsWith('s1')) {
      let fragment = typed;
      if (!typed.startsWith('#') && !typed.startsWith('s1')) {
        const url = new URL(
          /^[a-z]+:\/\//i.test(typed) ? typed : `https://${typed}`
        );
        if (url.pathname.split('/')[1] !== relicId) {
          return { kind: 'other_relic' };
        }
        fragment = url.hash;
      }
      return { kind: 'link', ...parseLinkFragment(fragment) };
    }
    // Loaded only when words are typed: the 2048-word list stays in its own
    // chunk, as `copy-link.ts` keeps it.
    const { mnemonicToKey } = await import('@relic/format/mnemonic');
    return { kind: 'link', secret: mnemonicToKey(typed.toLowerCase()) };
  } catch (error) {
    if (error instanceof RelicFormatError || error instanceof TypeError) {
      return { kind: 'not_a_link' };
    }
    throw error;
  }
}
