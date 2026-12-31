/**
 * Sharing links (`docs/plans/sharing-links` D1, D2 and D4): what a link secret
 * derives, the bundle that holds a link's keys, the seals only the owner opens,
 * and the checks a client runs before it trusts a link. Reached through
 * `@relic/format/private`.
 *
 * A link secret, a link KEK and a link proof never reach an error message, a
 * log line, or a string this module builds for a caller.
 */

import { RelicFormatError } from './errors.ts';
import { generateKey, KEY_BYTES } from './fragment.ts';
import { type HpkeRecipient, hpkeOpen, hpkeSeal } from './hpke.ts';
// `private.ts` re-exports this module, so nothing from it may be used at module
// scope here.
import {
  type BundledKeyPairs,
  decodeBase64url,
  deviceFingerprint,
  deviceIdOf,
  encodeBase64url,
  fingerprintsEqual,
  identityIdOf,
  InvalidStatementError,
  kemKeyIdOf,
  openKeyPairs,
  parseStatement,
  type SignedStatementBody,
  sealKeyPairs,
  type StatementMap,
  statementBytes,
  verifySignedStatement,
  verifyStatement,
} from './private.ts';
import type {
  AccessLevel,
  OwnerSealJSON,
  LinkJoinJSON,
  OwnerSignerJSON,
  SignedOwnerStatementJSON,
  SignedStatementJSON,
} from './private-wire.ts';
import { sha256Hex } from './sha256.ts';
import { isStorableTitle } from './title.ts';

/** Live links one relik may have. */
export const PRIVATE_SHARE_MAX_LINKS = 20;
/** Identities that may join one link. */
export const LINK_MAX_MEMBERS = 50;
/** UTF-8 bytes in the owner's name for a link. */
export const LINK_LABEL_MAX_BYTES = 64;

/** The request header carrying a link proof. Never logged or reported. */
export const LINK_PROOF_HEADER = 'x-relic-link';

/** The sharing error codes and the HTTP status each is served with (D6). */
export const SHARING_PROBLEM_STATUS = Object.freeze({
  link_not_found: 404,
  link_revoked: 410,
  link_expired: 410,
  link_limit: 409,
  link_full: 409,
  level_required: 403,
  sharing_unavailable: 403,
  link_publish_closed: 409,
  client_outdated: 409,
  version_moved: 409,
} as const);

export type SharingProblemCode = keyof typeof SHARING_PROBLEM_STATUS;

const RELIC_ID_RE = /^[0-9abcdefghjkmnpqrstvwxyz]{26}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const LINK_PROOF_RE = /^([0-9a-f]{64})\.([A-Za-z0-9_-]{43})$/;

const LINK_ID_LABEL = 'relic/link-id/v1';
const LINK_AUTH_LABEL = 'relic/link-auth/v1';
const LINK_KEK_LABEL = 'relic/link-kek/v1';
const LINK_BUNDLE_LABEL = 'relic/link-bundle/v1';
const LINK_ESCROW_LABEL = 'relic/link-escrow/v1';
const LINK_NAME_LABEL = 'relic/link-label/v1';
const OWNER_TITLE_LABEL = 'relic/owner-title/v1';
const CONTROL_RE = /\p{Cc}/u;

/** A link bundle did not open under this secret, relik, link and owner. */
export class LinkBundleError extends RelicFormatError {
  override readonly name = 'LinkBundleError';

  constructor() {
    super('link bundle did not open');
  }
}

/** A seal to the owner did not open, or did not hold what it should. */
export class OwnerSealError extends RelicFormatError {
  override readonly name = 'OwnerSealError';

  constructor() {
    super('owner seal did not open');
  }
}

export type LinkCheck =
  | 'statement'
  | 'owner'
  | 'relic'
  | 'link'
  | 'certificate'
  | 'device_revoked'
  | 'signer'
  | 'signature'
  | 'keys'
  | 'level'
  | 'edit_signer'
  | 'revoked'
  | 'expired';

/** A link statement that must not be trusted. No wrap goes to its link. */
export class LinkVerificationError extends RelicFormatError {
  override readonly name = 'LinkVerificationError';

  constructor(readonly check: LinkCheck) {
    super(`link refused: ${check}`);
  }
}

/** A fresh 16-byte link secret, carried in the `s1` fragment. */
export function generateLinkSecret(): Uint8Array {
  return generateKey();
}

export interface LinkSecrets {
  /** The storage key of the link, lowercase hex. */
  readonly linkId: string;
  /** Sent to the service as proof of holding the link. */
  readonly linkAuth: Uint8Array;
  /** What the service stores to check `linkAuth`. */
  readonly linkVerifier: string;
  /** Opens the link bundle. Non-extractable AES-256-GCM. */
  readonly linkKek: CryptoKey;
}

/**
 * HKDF-SHA256 over the secret with an empty salt, info
 * `label || 0x00 || relic_id`, 32 bytes each.
 */
export async function deriveLinkSecrets(
  secret: Uint8Array,
  relicId: string
): Promise<LinkSecrets> {
  if (secret.length !== KEY_BYTES) {
    throw new RelicFormatError(`link secret must be ${KEY_BYTES} bytes`);
  }
  requireRelicId(relicId);
  const material = await crypto.subtle.importKey(
    'raw',
    bufferSource(secret),
    'HKDF',
    false,
    ['deriveBits']
  );
  const derive = async (label: string): Promise<Uint8Array> =>
    new Uint8Array(
      await crypto.subtle.deriveBits(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: new Uint8Array(0),
          info: bufferSource(labelled(label, relicId)),
        },
        material,
        256
      )
    );
  const [id, linkAuth, kek] = await Promise.all([
    derive(LINK_ID_LABEL),
    derive(LINK_AUTH_LABEL),
    derive(LINK_KEK_LABEL),
  ]);
  return {
    linkId: Array.from(id, (b) => b.toString(16).padStart(2, '0')).join(''),
    linkAuth,
    linkVerifier: linkVerifierOf(linkAuth),
    linkKek: await crypto.subtle.importKey(
      'raw',
      bufferSource(kek),
      { name: 'AES-GCM' },
      false,
      ['encrypt', 'decrypt']
    ),
  };
}

/** Hex SHA-256 of the raw `link_auth`. Compare it in constant time. */
export function linkVerifierOf(linkAuth: Uint8Array): string {
  return sha256Hex(linkAuth);
}

/** The value of the `x-relic-link` header: `<link_id>.<base64url link_auth>`. */
export function encodeLinkProof(linkId: string, linkAuth: Uint8Array): string {
  if (!HEX64_RE.test(linkId) || linkAuth.length !== 32) {
    throw new RelicFormatError('not a link proof');
  }
  return `${linkId}.${encodeBase64url(linkAuth)}`;
}

/** The parts of a link proof header, or undefined when it is not one. */
export function parseLinkProof(
  header: string
): { linkId: string; linkAuth: Uint8Array } | undefined {
  const match = LINK_PROOF_RE.exec(header);
  if (match === null) return undefined;
  try {
    return {
      linkId: match[1] as string,
      linkAuth: decodeBase64url(match[2] as string),
    };
  } catch {
    return undefined;
  }
}

/** What binds a link bundle: the relik, the link and the owner its creator named. */
export interface LinkBundleBinding {
  readonly relicId: string;
  readonly linkId: string;
  readonly ownerIdentityId: string;
}

/**
 * Seal a link's private keys under its KEK. Same bundle format as an identity
 * bundle; the AAD is `relic/link-bundle/v1 || 0x00 || relic_id || link_id(32) ||
 * owner_identity_id(32)`. The keys must be extractable, as
 * `generateIdentityKeys` makes them.
 */
export async function encryptLinkBundle(
  p: LinkBundleBinding & {
    readonly kek: CryptoKey;
    readonly keys: Pick<BundledKeyPairs, 'kem' | 'sig'>;
  }
): Promise<string> {
  return sealKeyPairs(p.kek, p.keys, linkBundleAad(p));
}

/** A link's opened keys. `recipient` unwraps version keys wrapped to the link. */
export type LinkKeys = BundledKeyPairs & { readonly recipient: HpkeRecipient };

/**
 * Open a link bundle and rebuild non-extractable keys. Refuses, with
 * `LinkBundleError`, another secret, relik, link or owner, and a tampered
 * bundle. The service never holds the secret, so a bundle that opens shows
 * which owner the link's creator named.
 */
export async function decryptLinkBundle(
  p: LinkBundleBinding & { readonly kek: CryptoKey; readonly bundle: string }
): Promise<LinkKeys> {
  let keys: BundledKeyPairs;
  try {
    keys = await openKeyPairs(p.kek, p.bundle, linkBundleAad(p));
  } catch {
    throw new LinkBundleError();
  }
  const { privateKey } = keys.kem;
  return {
    ...keys,
    recipient: {
      publicKey: keys.kemPublicKey,
      async dh(peer) {
        const peerKey = await crypto.subtle.importKey(
          'raw',
          bufferSource(peer),
          { name: 'ECDH', namedCurve: 'P-256' },
          false,
          []
        );
        return new Uint8Array(
          await crypto.subtle.deriveBits(
            { name: 'ECDH', public: peerKey },
            privateKey,
            256
          )
        );
      },
    },
  };
}

/**
 * Seal a link secret to the owner's identity KEM key, so the owner can copy the
 * link again. HPKE info is `relic/link-escrow/v1 || 0x00 || relic_id ||
 * link_id(32)`; the AAD is the owner's `kemKeyId`, as for every owner seal.
 */
export async function sealLinkEscrow(p: {
  readonly secret: Uint8Array;
  readonly relicId: string;
  readonly ownerKemPublicKey: Uint8Array;
}): Promise<OwnerSealJSON> {
  const { linkId } = await deriveLinkSecrets(p.secret, p.relicId);
  return sealToOwner(
    p.ownerKemPublicKey,
    linkInfo(LINK_ESCROW_LABEL, p.relicId, linkId),
    p.secret
  );
}

/**
 * Recover a link secret as the owner. Refuses, with `OwnerSealError`, another
 * recipient, relik or link, a tampered seal, and a secret that does not derive
 * this link's ID.
 */
export async function openLinkEscrow(p: {
  readonly recipient: HpkeRecipient;
  readonly relicId: string;
  readonly linkId: string;
  readonly escrow: OwnerSealJSON;
}): Promise<Uint8Array> {
  const secret = await openFromOwner(
    p.recipient,
    linkInfo(LINK_ESCROW_LABEL, p.relicId, p.linkId),
    p.escrow
  );
  if (
    secret.length !== KEY_BYTES ||
    (await deriveLinkSecrets(secret, p.relicId)).linkId !== p.linkId
  ) {
    throw new OwnerSealError();
  }
  return secret;
}

/**
 * Seal the owner's name for a link: 1 to 64 UTF-8 bytes with no control
 * characters. HPKE info is `relic/link-label/v1 || 0x00 || relic_id ||
 * link_id(32)`.
 */
export async function sealLinkLabel(p: {
  readonly label: string;
  readonly relicId: string;
  readonly linkId: string;
  readonly ownerKemPublicKey: Uint8Array;
}): Promise<OwnerSealJSON> {
  if (!isLinkLabel(p.label)) {
    throw new RelicFormatError(
      `a link name is 1 to ${LINK_LABEL_MAX_BYTES} bytes with no control characters`
    );
  }
  return sealToOwner(
    p.ownerKemPublicKey,
    linkInfo(LINK_NAME_LABEL, p.relicId, p.linkId),
    new TextEncoder().encode(p.label)
  );
}

export async function openLinkLabel(p: {
  readonly recipient: HpkeRecipient;
  readonly relicId: string;
  readonly linkId: string;
  readonly label: OwnerSealJSON;
}): Promise<string> {
  const label = utf8Text(
    await openFromOwner(
      p.recipient,
      linkInfo(LINK_NAME_LABEL, p.relicId, p.linkId),
      p.label
    )
  );
  if (!isLinkLabel(label)) throw new OwnerSealError();
  return label;
}

/**
 * Seal a private relik's title for its owner, within the bounds of a public
 * title. HPKE info is `relic/owner-title/v1 || 0x00 || relic_id`.
 */
export async function sealOwnerTitle(p: {
  readonly title: string;
  readonly relicId: string;
  readonly ownerKemPublicKey: Uint8Array;
}): Promise<OwnerSealJSON> {
  if (!isStorableTitle(p.title)) {
    throw new RelicFormatError('not a storable title');
  }
  requireRelicId(p.relicId);
  return sealToOwner(
    p.ownerKemPublicKey,
    labelled(OWNER_TITLE_LABEL, p.relicId),
    new TextEncoder().encode(p.title)
  );
}

export async function openOwnerTitle(p: {
  readonly recipient: HpkeRecipient;
  readonly relicId: string;
  readonly ownerTitle: OwnerSealJSON;
}): Promise<string> {
  requireRelicId(p.relicId);
  const title = utf8Text(
    await openFromOwner(
      p.recipient,
      labelled(OWNER_TITLE_LABEL, p.relicId),
      p.ownerTitle
    )
  );
  if (!isStorableTitle(title)) throw new OwnerSealError();
  return title;
}

async function sealToOwner(
  ownerKemPublicKey: Uint8Array,
  info: Uint8Array,
  plaintext: Uint8Array
): Promise<OwnerSealJSON> {
  const sealed = await hpkeSeal({
    recipientPublicKey: ownerKemPublicKey,
    info,
    aad: await kemKeyIdOf(ownerKemPublicKey),
    plaintext,
  });
  return {
    enc: encodeBase64url(sealed.enc),
    ct: encodeBase64url(sealed.ct),
  };
}

/** Every failure is the same `OwnerSealError`. */
async function openFromOwner(
  recipient: HpkeRecipient,
  info: Uint8Array,
  sealed: OwnerSealJSON
): Promise<Uint8Array> {
  try {
    return await hpkeOpen({
      recipient,
      enc: decodeBase64url(sealed.enc),
      info,
      aad: await kemKeyIdOf(recipient.publicKey),
      ct: decodeBase64url(sealed.ct),
    });
  } catch {
    throw new OwnerSealError();
  }
}

function isLinkLabel(label: string): boolean {
  const bytes = new TextEncoder().encode(label).length;
  return bytes >= 1 && bytes <= LINK_LABEL_MAX_BYTES && !CONTROL_RE.test(label);
}

function utf8Text(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new OwnerSealError();
  }
}

/** An identity's public keys. Its ID is checked against them before use. */
export interface IdentityPublicKeys {
  readonly identityId: string;
  readonly kemPublicKey: Uint8Array;
  readonly sigPublicKey: Uint8Array;
}

/**
 * Check a link's revocation: signed by the pinned owner or one of the owner's
 * devices, for this relik and link. Returns undefined when it does not verify.
 */
export async function verifyLinkRevocation(p: {
  readonly revocation: SignedOwnerStatementJSON;
  readonly owner: IdentityPublicKeys;
  readonly relicId: string;
  readonly linkId: string;
}): Promise<StatementMap['link_revocation'] | undefined> {
  try {
    await requireIdentity(p.owner);
    const statement = parseStatement('link_revocation', p.revocation.statement);
    if (
      statement.relic_id !== p.relicId ||
      statement.owner_identity_id !== p.owner.identityId ||
      statement.link_id !== p.linkId
    ) {
      return undefined;
    }
    const key = await signerKey(
      p.revocation.signer,
      statement.signer_id,
      statement.at,
      p.owner
    );
    const signed = await verifyStatement(
      key,
      statementBytes('link_revocation', statement),
      p.revocation.signature
    );
    return signed ? statement : undefined;
  } catch (error) {
    if (error instanceof RelicFormatError) return undefined;
    throw error;
  }
}

/**
 * Check an editor block: signed by the pinned owner or one of the owner's
 * devices, for this relik. Returns undefined when it does not verify. Record a
 * verified block in the roster floor and refuse with `editorAdmits`.
 */
export async function verifyEditorBlock(p: {
  readonly block: SignedOwnerStatementJSON;
  readonly owner: IdentityPublicKeys;
  readonly relicId: string;
}): Promise<StatementMap['editor_block'] | undefined> {
  try {
    await requireIdentity(p.owner);
    const statement = parseStatement('editor_block', p.block.statement);
    if (
      statement.relic_id !== p.relicId ||
      statement.owner_identity_id !== p.owner.identityId
    ) {
      return undefined;
    }
    // The statement names no signer: the served certificate does.
    const key = await signerKey(
      p.block.signer,
      undefined,
      statement.at,
      p.owner
    );
    const signed = await verifyStatement(
      key,
      statementBytes('editor_block', statement),
      p.block.signature
    );
    return signed ? statement : undefined;
  } catch (error) {
    if (error instanceof RelicFormatError) return undefined;
    throw error;
  }
}

/**
 * Check a statement that adds a blocked person back: the owner identity's
 * `access_level` or `grant` for that identity on this relik. Returns its `at`
 * for `editorAdmits`, or undefined when it does not verify.
 */
export async function verifyEditorRestore(p: {
  readonly restore: SignedStatementJSON;
  readonly owner: IdentityPublicKeys;
  readonly relicId: string;
  /** The editor. */
  readonly identityId: string;
}): Promise<number | undefined> {
  await requireIdentity(p.owner);
  const { kind } = p.restore;
  if (kind !== 'access_level' && kind !== 'grant') return undefined;
  const statement = await verifySignedStatement(
    kind,
    p.restore,
    p.owner.sigPublicKey
  );
  if (
    statement === undefined ||
    statement.relic_id !== p.relicId ||
    statement.owner_identity_id !== p.owner.identityId
  ) {
    return undefined;
  }
  const namesEditor =
    'grantee_identity_id' in statement
      ? statement.grantee_identity_id === p.identityId
      : statement.subject_kind === 'identity' &&
        statement.subject_id === p.identityId;
  return namesEditor ? statement.at : undefined;
}

/**
 * The checks a client runs before it wraps a version key to a link, or opens a
 * relik through one. Refuses with `LinkVerificationError` naming the check.
 * Returns the grant and the level in force: the owner's `access_level` when one
 * is stored, else the level the link was made with.
 */
export async function verifyLinkGrant(p: {
  readonly grant: SignedOwnerStatementJSON;
  readonly revocation?: SignedOwnerStatementJSON | null | undefined;
  readonly levelStatement?: SignedStatementBody | null | undefined;
  /** The bundle's public keys, when the caller opened it. */
  readonly linkKeys?:
    | Pick<BundledKeyPairs, 'kemPublicKey' | 'sigPublicKey'>
    | undefined;
  /** The pinned owner. */
  readonly owner: IdentityPublicKeys;
  readonly relicId: string;
  readonly linkId: string;
  readonly now: number;
}): Promise<{
  readonly statement: StatementMap['link_grant'];
  readonly level: AccessLevel;
}> {
  await requireIdentity(p.owner);
  let statement: StatementMap['link_grant'];
  try {
    statement = parseStatement('link_grant', p.grant.statement);
  } catch (error) {
    if (!(error instanceof InvalidStatementError)) throw error;
    throw new LinkVerificationError(
      error.check === 'edit_signer' ? 'edit_signer' : 'statement'
    );
  }
  if (statement.relic_id !== p.relicId) {
    throw new LinkVerificationError('relic');
  }
  if (statement.owner_identity_id !== p.owner.identityId) {
    throw new LinkVerificationError('owner');
  }
  if (statement.link_id !== p.linkId) throw new LinkVerificationError('link');
  const key = await signerKey(
    p.grant.signer,
    statement.signer_id,
    statement.at,
    p.owner
  );
  if (
    !(await verifyStatement(
      key,
      statementBytes('link_grant', statement),
      p.grant.signature
    ))
  ) {
    throw new LinkVerificationError('signature');
  }
  if (
    p.linkKeys !== undefined &&
    (statement.kem_public_key !== encodeBase64url(p.linkKeys.kemPublicKey) ||
      statement.sig_public_key !== encodeBase64url(p.linkKeys.sigPublicKey))
  ) {
    throw new LinkVerificationError('keys');
  }

  let level = statement.level;
  if (p.levelStatement != null) {
    const stored = await verifySignedStatement(
      'access_level',
      p.levelStatement,
      p.owner.sigPublicKey
    );
    if (
      stored === undefined ||
      stored.relic_id !== p.relicId ||
      stored.owner_identity_id !== p.owner.identityId ||
      stored.subject_kind !== 'link' ||
      stored.subject_id !== p.linkId
    ) {
      throw new LinkVerificationError('level');
    }
    level = stored.level;
  }
  // Raising a machine-made link to edit would hand editing to whoever read the
  // transcript its secret passed through.
  if (level === 'edit' && p.grant.signer.kind !== 'identity') {
    throw new LinkVerificationError('edit_signer');
  }

  if (
    p.revocation != null &&
    (await verifyLinkRevocation({
      revocation: p.revocation,
      owner: p.owner,
      relicId: p.relicId,
      linkId: p.linkId,
    })) !== undefined
  ) {
    throw new LinkVerificationError('revoked');
  }
  if (statement.expires_at !== null && statement.expires_at <= p.now) {
    throw new LinkVerificationError('expired');
  }
  return { statement, level };
}

/**
 * Check a `link_join`: both the link's signing key and the joining identity
 * signed it, for this relik and link.
 */
export async function verifyLinkJoin(p: {
  readonly join: LinkJoinJSON;
  /** `sig_public_key` of the verified `link_grant`, decoded. */
  readonly linkSigPublicKey: Uint8Array;
  readonly identity: IdentityPublicKeys;
  readonly relicId: string;
  readonly linkId: string;
}): Promise<StatementMap['link_join']> {
  await requireIdentity(p.identity);
  let statement: StatementMap['link_join'];
  try {
    statement = parseStatement('link_join', p.join.statement);
  } catch (error) {
    if (!(error instanceof InvalidStatementError)) throw error;
    throw new LinkVerificationError('statement');
  }
  if (statement.relic_id !== p.relicId) {
    throw new LinkVerificationError('relic');
  }
  if (statement.link_id !== p.linkId) throw new LinkVerificationError('link');
  if (statement.identity_id !== p.identity.identityId) {
    throw new LinkVerificationError('signer');
  }
  const bytes = statementBytes('link_join', statement);
  if (
    !(await verifyStatement(
      p.linkSigPublicKey,
      bytes,
      p.join.link_signature
    )) ||
    !(await verifyStatement(
      p.identity.sigPublicKey,
      bytes,
      p.join.identity_signature
    ))
  ) {
    throw new LinkVerificationError('signature');
  }
  return statement;
}

/**
 * Check what an editor's seal carries (D8 item 5): the owner-signed facts in
 * `authority` chain to the pinned owner, let this editor publish, and none is
 * dated after the seal. An editor removed later keeps the versions they sealed
 * before. The caller checks the editor's keys against their identity ID.
 *
 * Returns undefined when the chain does not hold. Otherwise the latest block
 * the owner signed for the editor among `blocks`, and when they were added
 * back: record the block in the roster floor, then refuse with `editorAdmits`.
 */
export async function verifyEditorAuthority(p: {
  /** As served: nothing about its shape is trusted. */
  readonly authority: unknown;
  readonly blocks: readonly unknown[];
  readonly owner: IdentityPublicKeys;
  readonly relicId: string;
  readonly editor: IdentityPublicKeys;
  readonly sealedAt: number;
}): Promise<
  | {
      readonly blockedAt: number | undefined;
      readonly restoredAt: readonly number[];
    }
  | undefined
> {
  const { owner, relicId, editor, sealedAt } = p;
  await requireIdentity(owner);
  if (!isObject(p.authority)) return undefined;
  const authority = p.authority;
  const levelBody = authority['level_statement'] ?? undefined;
  let level: StatementMap['access_level'] | undefined;
  if (levelBody !== undefined) {
    level = isObject(levelBody)
      ? await verifySignedStatement(
          'access_level',
          levelBody as unknown as SignedStatementBody,
          owner.sigPublicKey
        )
      : undefined;
    if (level === undefined || level.at > sealedAt) return undefined;
  }

  if (authority['kind'] === 'identity') {
    if (
      level === undefined ||
      level.level !== 'edit' ||
      level.relic_id !== relicId ||
      level.owner_identity_id !== owner.identityId ||
      level.subject_kind !== 'identity' ||
      level.subject_id !== editor.identityId
    ) {
      return undefined;
    }
  } else if (authority['kind'] === 'link') {
    const { link, join } = authority;
    // Only the owner identity's own signature makes an edit link.
    if (
      !isObject(link) ||
      link['signer_kind'] !== 'identity' ||
      !isObject(link['statement']) ||
      typeof link['signature'] !== 'string' ||
      !isObject(join) ||
      !isObject(join['statement']) ||
      typeof join['link_signature'] !== 'string' ||
      typeof join['identity_signature'] !== 'string'
    ) {
      return undefined;
    }
    try {
      const statement = parseStatement('link_grant', link['statement']);
      const verified = await verifyLinkGrant({
        grant: {
          statement: link['statement'],
          signature: link['signature'],
          signer: { kind: 'identity' },
        },
        levelStatement: levelBody as SignedStatementBody | undefined,
        owner,
        relicId,
        linkId: statement.link_id,
        now: sealedAt,
      });
      if (verified.level !== 'edit' || statement.at > sealedAt)
        return undefined;
      const joined = await verifyLinkJoin({
        join: {
          statement: join['statement'],
          link_signature: join['link_signature'],
          identity_signature: join['identity_signature'],
        },
        linkSigPublicKey: decodeBase64url(statement.sig_public_key),
        identity: editor,
        relicId,
        linkId: statement.link_id,
      });
      if (joined.at > sealedAt) return undefined;
    } catch (error) {
      if (error instanceof RelicFormatError) return undefined;
      throw error;
    }
  } else {
    return undefined;
  }

  let blockedAt: number | undefined;
  for (const block of p.blocks) {
    if (!isObject(block) || !isObject(block['signer'])) continue;
    const verified = await verifyEditorBlock({
      block: block as unknown as SignedOwnerStatementJSON,
      owner,
      relicId,
    });
    if (verified?.identity_id !== editor.identityId) continue;
    blockedAt = Math.max(verified.at, blockedAt ?? verified.at);
  }
  const restore = authority['restored_by'];
  const restoredAt = isObject(restore)
    ? await verifyEditorRestore({
        restore: restore as unknown as SignedStatementJSON,
        owner,
        relicId,
        identityId: editor.identityId,
      })
    : undefined;
  return {
    blockedAt,
    restoredAt: restoredAt === undefined ? [] : [restoredAt],
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function requireIdentity(identity: IdentityPublicKeys): Promise<void> {
  const id = await identityIdOf(identity.kemPublicKey, identity.sigPublicKey);
  if (id !== identity.identityId) throw new LinkVerificationError('owner');
}

/**
 * The key a link statement must verify under: the owner identity's, or that of
 * a device the owner certified which was unexpired, and not yet revoked, at the
 * statement's time.
 */
async function signerKey(
  signer: OwnerSignerJSON,
  signerId: string | undefined,
  at: number,
  owner: IdentityPublicKeys
): Promise<Uint8Array> {
  if (signer.kind === 'identity') {
    if (signerId !== undefined && signerId !== owner.identityId) {
      throw new LinkVerificationError('signer');
    }
    return owner.sigPublicKey;
  }
  const { device } = signer;
  const cert = await verifySignedStatement(
    'device_cert',
    device.cert,
    owner.sigPublicKey
  );
  if (cert === undefined || cert.owner_identity_id !== owner.identityId) {
    throw new LinkVerificationError('certificate');
  }
  if (signerId !== undefined && cert.device_id !== signerId) {
    throw new LinkVerificationError('signer');
  }
  const sigPublicKey = decodeBase64url(cert.sig_public_key);
  if (
    (await deviceIdOf(decodeBase64url(cert.kem_public_key), sigPublicKey)) !==
      cert.device_id ||
    !fingerprintsEqual(
      cert.device_fingerprint_typed,
      await deviceFingerprint(cert.device_id)
    ) ||
    cert.not_after <= at
  ) {
    throw new LinkVerificationError('certificate');
  }
  const revocation =
    device.revocation == null
      ? undefined
      : await verifySignedStatement(
          'device_revocation',
          device.revocation,
          owner.sigPublicKey
        );
  if (
    revocation !== undefined &&
    revocation.device_id === cert.device_id &&
    revocation.owner_identity_id === owner.identityId
  ) {
    if (at >= revocation.at) {
      throw new LinkVerificationError('device_revoked');
    }
  } else if (device.revoked_at != null) {
    // A revocation nobody can date refuses everything the device signed.
    throw new LinkVerificationError('device_revoked');
  }
  return sigPublicKey;
}

function linkBundleAad(p: LinkBundleBinding): Uint8Array {
  requireRelicId(p.relicId);
  return concat(
    labelled(LINK_BUNDLE_LABEL, p.relicId),
    hex32(p.linkId),
    hex32(p.ownerIdentityId)
  );
}

/** `label || 0x00 || relic_id || link_id(32)`. */
function linkInfo(label: string, relicId: string, linkId: string): Uint8Array {
  requireRelicId(relicId);
  return concat(labelled(label, relicId), hex32(linkId));
}

/** `label || 0x00 || relic_id`. */
function labelled(label: string, relicId: string): Uint8Array {
  return new TextEncoder().encode(`${label}\0${relicId}`);
}

function requireRelicId(relicId: string): void {
  if (!RELIC_ID_RE.test(relicId)) {
    throw new RelicFormatError(
      'relik id must be 26 characters of the alphabet'
    );
  }
}

function hex32(hex: string): Uint8Array {
  if (!HEX64_RE.test(hex)) {
    throw new RelicFormatError('id must be 64 lowercase hex characters');
  }
  return Uint8Array.from({ length: 32 }, (_, i) =>
    Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  );
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function bufferSource(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer as ArrayBuffer;
}
