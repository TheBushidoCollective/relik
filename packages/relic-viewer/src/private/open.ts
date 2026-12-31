/**
 * Opening one sealed version of a private relic.
 *
 * Nothing is decrypted until every link in the chain checks out: the owner's
 * public keys hash to the owner's identity id, the owner is the one this
 * browser pinned, the signer is the owner or one of the owner's certified
 * devices, the seal is signed by that signer, the wrap is addressed to this
 * reader's key and opens under it, and the ciphertext's digest is the one the
 * seal signed. A failure at any step refuses the version with a named error,
 * and the content of a refused version is never shown.
 */

import {
  type Envelope,
  type FolderHeader,
  PLAINTEXT_CAP_BYTES,
  streamAnyRelicContent,
} from '@relic/format';
import {
  type DevicePublicJSON,
  decodeBase64url,
  deviceFingerprint,
  deviceIdOf,
  editorAdmits,
  fingerprintsEqual,
  type HpkeRecipient,
  identityIdOf,
  type IdentityPublicKeys,
  type KeyJSON,
  keyCommitment,
  type OwnerPartyJSON,
  parseStatement,
  type SealJSON,
  type SealStatement,
  statementBytes,
  unwrapVersionKey,
  type SignedStatementBody,
  verifyEditorAuthority,
  verifySignedStatement,
  verifyStatement,
  WrapOpenError,
} from '@relic/format/private';
import { deriveSigningKey } from '@relic/format/signing';
import {
  openContentStore,
  type ContentSink,
  type RelicContent,
} from '../content.ts';
import { ciphertextBlob } from './ciphertext-blob.ts';
import type { LinkOpener } from './link-session.ts';
import { mint, type MintResponse, type ViewerDeps } from '../viewer.ts';
import { inviteKeyBody } from './invite-wire.ts';
import {
  postJson,
  readField,
  recipientOf,
  type UnlockedIdentity,
} from './keys.ts';
import { observeRosterFloor } from './roster-floor.ts';

/** A seal, wrap or owner key that does not verify. Nothing from it is shown. */
export class SealMismatchError extends Error {}

/** The owner's key for this relic is not the one this browser first saw. */
export class OwnerChangedError extends Error {
  constructor(
    readonly pinned: PinnedOwner,
    readonly reported: { readonly identityId: string; readonly email: string }
  ) {
    super('owner_changed');
  }
}

/** No wrap in the key response is addressed to this reader's key. */
export class RecipientMissingError extends Error {}

/** The service sent a response that is not a key response at all. */
export class InvalidKeyResponseError extends Error {}

/** The ciphertext could not be fetched whole, so nothing was checked. */
export class TransferError extends Error {}

/** The version cannot be served to this reader, for the code the service named. */
export class VersionUnavailableError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** The owner a browser first saw for a relic. */
export interface PinnedOwner {
  readonly identityId: string;
  readonly email: string;
  readonly firstSeen: number;
}

/**
 * A reader who has no identity of their own here: an invitation's key, or a
 * sharing link's. Either names the owner the version must be signed under.
 */
export type KeyOpener =
  | {
      readonly inviteId: string;
      readonly recipient: HpkeRecipient;
      readonly ownerId: string;
    }
  | LinkOpener;

/** The unwrapped key for a version, with the parsed key response it came from. */
export interface VerifiedKey {
  readonly key: Uint8Array;
  readonly keyJson: KeyJSON;
  readonly seal: SealStatement;
}

/** One decrypted version, its digest checked against the seal. */
export type OpenedVersion =
  | {
      readonly envelope: Envelope;
      readonly content: Uint8Array;
      readonly digest: string;
      readonly keyCommitment: string;
      readonly signingKey: Uint8Array;
    }
  | {
      readonly envelope: FolderHeader;
      readonly folderContent: RelicContent;
      readonly digest: string;
      readonly keyCommitment: string;
      readonly signingKey: Uint8Array;
    };

const PIN_STORAGE_KEY = 'relic:owner-pins';

/** Pins live in this page and, when storage keeps them, across reloads. */
const pagePins = new Map<string, PinnedOwner>();

interface StoredPin {
  readonly identity_id: string;
  readonly email: string;
  readonly first_seen: number;
}

function pinStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function storedPins(): Record<string, StoredPin> {
  const raw = pinStorage()?.getItem(PIN_STORAGE_KEY);
  if (raw === null || raw === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null
      ? Object.fromEntries(Object.entries(parsed))
      : {};
  } catch {
    return {};
  }
}

/** The owner this browser pinned for a relic, if it has seen one. */
export function pinnedOwnerFor(relicId: string): PinnedOwner | undefined {
  const fromPage = pagePins.get(relicId);
  if (fromPage !== undefined) return fromPage;
  const stored = storedPins()[relicId];
  if (stored === undefined) return undefined;
  return {
    identityId: stored.identity_id,
    email: stored.email,
    firstSeen: stored.first_seen,
  };
}

function pinOwner(relicId: string, pin: PinnedOwner): void {
  pagePins.set(relicId, pin);
  const storage = pinStorage();
  if (storage === undefined) return;
  try {
    storage.setItem(
      PIN_STORAGE_KEY,
      JSON.stringify({
        ...storedPins(),
        [relicId]: {
          identity_id: pin.identityId,
          email: pin.email,
          first_seen: pin.firstSeen,
        },
      })
    );
  } catch {
    // Storage refusing a write keeps the pin for this page only.
  }
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
    ''
  );
}

function requireString(value: unknown): string {
  if (typeof value !== 'string') throw new InvalidKeyResponseError('string');
  return value;
}

function nullableString(value: unknown): string | null {
  return value === null ? null : requireString(value);
}

function requireNumber(value: unknown): number {
  if (typeof value !== 'number') throw new InvalidKeyResponseError('number');
  return value;
}

function recordOf(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InvalidKeyResponseError('object');
  }
  return Object.fromEntries(Object.entries(value));
}

/** `redacted` accepts a null address, which only a link caller is served. */
function parseParty(value: unknown, redacted: boolean): OwnerPartyJSON {
  const address = redacted ? nullableString : requireString;
  const identity = readField(value, 'identity');
  return {
    email: address(readField(value, 'email')),
    identity: {
      identity_id: requireString(readField(identity, 'identity_id')),
      email: address(readField(identity, 'email')),
      kem_public_key: requireString(readField(identity, 'kem_public_key')),
      sig_public_key: requireString(readField(identity, 'sig_public_key')),
      created_at: requireString(readField(identity, 'created_at')),
      retired_at: nullableString(readField(identity, 'retired_at')),
    },
    // The parser enforced that the two addresses are both strings unless redacted.
  } as OwnerPartyJSON;
}

function parseDevice(value: unknown): DevicePublicJSON {
  const backend = requireString(readField(value, 'backend'));
  if (backend !== 'secure-enclave' && backend !== 'file') {
    throw new InvalidKeyResponseError('backend');
  }
  const cert = readField(value, 'cert');
  return {
    device_id: requireString(readField(value, 'device_id')),
    owner_identity_id: requireString(readField(value, 'owner_identity_id')),
    kem_public_key: requireString(readField(value, 'kem_public_key')),
    sig_public_key: requireString(readField(value, 'sig_public_key')),
    label: requireString(readField(value, 'label')),
    backend,
    not_after: requireNumber(readField(value, 'not_after')),
    certified_at: requireString(readField(value, 'certified_at')),
    revoked_at: nullableString(readField(value, 'revoked_at')),
    cert: {
      statement: recordOf(readField(cert, 'statement')),
      identity_signature: requireString(readField(cert, 'identity_signature')),
    },
    revocation: parseRevocation(value),
  };
}

function parseRevocation(value: unknown): SignedStatementBody | null {
  const revocation = readField(value, 'revocation');
  if (revocation === undefined || revocation === null) return null;
  return {
    statement: recordOf(readField(revocation, 'statement')),
    identity_signature: requireString(
      readField(revocation, 'identity_signature')
    ),
  };
}

/** A device's revocation the owner signed for this device, verified: its time, or undefined. */
export async function signedDeviceRevocationAt(
  ownerSigKey: Uint8Array,
  ownerIdentityId: string,
  device: DevicePublicJSON
): Promise<number | undefined> {
  if (device.revocation === undefined || device.revocation === null) {
    return undefined;
  }
  const statement = await verifySignedStatement(
    'device_revocation',
    device.revocation,
    ownerSigKey
  );
  if (
    statement === undefined ||
    statement.device_id !== device.device_id ||
    statement.owner_identity_id !== ownerIdentityId
  ) {
    return undefined;
  }
  return statement.at;
}

function parseSeal(value: unknown): SealJSON {
  const signerKind = requireString(readField(value, 'signer_kind'));
  if (
    signerKind !== 'device' &&
    signerKind !== 'identity' &&
    signerKind !== 'editor'
  ) {
    throw new InvalidKeyResponseError('signer_kind');
  }
  return {
    statement: recordOf(readField(value, 'statement')),
    signature: requireString(readField(value, 'signature')),
    signer_kind: signerKind,
  };
}

function parseSigner(value: unknown): KeyJSON['signer'] {
  const kind = requireString(readField(value, 'kind'));
  if (kind === 'identity') return { kind: 'identity' };
  if (kind === 'device') {
    return { kind: 'device', device: parseDevice(readField(value, 'device')) };
  }
  if (kind === 'editor') {
    const editor = readField(value, 'editor');
    const blocks = readField(value, 'blocks');
    if (!Array.isArray(blocks)) throw new InvalidKeyResponseError('blocks');
    return {
      kind: 'editor',
      editor: {
        identity_id: requireString(readField(editor, 'identity_id')),
        kem_public_key: requireString(readField(editor, 'kem_public_key')),
        sig_public_key: requireString(readField(editor, 'sig_public_key')),
      },
      // `verifyEditorAuthority` trusts nothing about these two shapes.
      authority: recordOf(readField(value, 'authority')),
      blocks,
    } as unknown as KeyJSON['signer'];
  }
  throw new InvalidKeyResponseError('signer_kind');
}

/**
 * A seal by someone the owner lets edit: the facts it carries chain to the
 * pinned owner, and no block this browser has seen covers it.
 */
async function requireEditorAuthority(
  signer: Extract<KeyJSON['signer'], { kind: 'editor' }>,
  owner: IdentityPublicKeys,
  editor: IdentityPublicKeys,
  relicId: string,
  sealedAt: number
): Promise<void> {
  const verified = await verifyEditorAuthority({
    authority: signer.authority,
    blocks: signer.blocks,
    owner,
    relicId,
    editor,
    sealedAt,
  });
  if (verified === undefined) throw new SealMismatchError('editor_authority');
  const key = `${relicId}/${editor.identityId}`;
  const floor = observeRosterFloor(owner.identityId, {
    blocks:
      verified.blockedAt === undefined ? {} : { [key]: verified.blockedAt },
  });
  if (!editorAdmits(floor.blocks?.[key], sealedAt, verified.restoredAt)) {
    throw new SealMismatchError('editor_blocked');
  }
}

/**
 * The key response, parsed field by field. Any unexpected shape is refused,
 * including an answer that does not name the owner: a signed-in reader's does.
 * Only a link caller's answer may leave the owner's address out.
 */
function parseKey(
  value: unknown,
  relicId: string,
  version: number,
  redacted: boolean
): KeyJSON {
  if (
    requireString(readField(value, 'relic_id')) !== relicId ||
    requireNumber(readField(value, 'version')) !== version
  ) {
    throw new InvalidKeyResponseError('relic_or_version');
  }
  const wrap = readField(value, 'wrap');
  const wrapVersion = requireNumber(readField(wrap, 'version'));
  if (wrapVersion !== version) {
    throw new InvalidKeyResponseError('wrap_version');
  }
  return {
    relic_id: relicId,
    version,
    wrap: {
      recipient_key_id: requireString(readField(wrap, 'recipient_key_id')),
      version: wrapVersion,
      enc: requireString(readField(wrap, 'enc')),
      ct: requireString(readField(wrap, 'ct')),
    },
    seal: parseSeal(readField(value, 'seal')),
    signer: parseSigner(readField(value, 'signer')),
    owner: parseParty(readField(value, 'owner'), redacted),
  };
}

/**
 * Confirms a device certificate is the pinned owner's, names this device and
 * this record, and was still in force when the seal was made. Mirrors relic-mcp's
 * `verifyDeviceCert` and adds the expiry and revocation checks against the
 * seal's time. Revoking a device ends what it may seal from then on, not what it
 * sealed before, and only the owner's signature says when that was: a bare flag
 * from the service is refused.
 */
export async function verifyDeviceCert(
  device: DevicePublicJSON,
  ownerSigKey: Uint8Array,
  ownerIdentityId: string,
  sealedAt: number
): Promise<void> {
  const statement = parseStatement('device_cert', device.cert.statement);
  const signed = await verifyStatement(
    ownerSigKey,
    statementBytes('device_cert', statement),
    device.cert.identity_signature
  );
  if (!signed) throw new SealMismatchError('device_cert_signature');
  if (
    statement.device_id !== device.device_id ||
    statement.owner_identity_id !== ownerIdentityId ||
    statement.kem_public_key !== device.kem_public_key ||
    statement.sig_public_key !== device.sig_public_key ||
    statement.label !== device.label ||
    statement.not_after !== device.not_after
  ) {
    throw new SealMismatchError('device_cert_scope');
  }
  const revokedAt = await signedDeviceRevocationAt(
    ownerSigKey,
    ownerIdentityId,
    device
  );
  if (
    revokedAt === undefined ? device.revoked_at !== null : revokedAt <= sealedAt
  ) {
    throw new SealMismatchError('device_cert_revoked');
  }
  if (statement.not_after <= sealedAt) {
    throw new SealMismatchError('device_cert_expired');
  }
  const kem = decodeBase64url(device.kem_public_key);
  const sig = decodeBase64url(device.sig_public_key);
  if ((await deviceIdOf(kem, sig)) !== device.device_id) {
    throw new SealMismatchError('device_keys');
  }
  if (
    !fingerprintsEqual(
      statement.device_fingerprint_typed,
      await deviceFingerprint(device.device_id)
    )
  ) {
    throw new SealMismatchError('device_cert_fingerprint');
  }
}

/**
 * Verifies the wrap, seal and owner for one version, and returns the unwrapped
 * key. Pins the owner on the first verified version of a relic.
 */
export async function verifyVersionKey(
  deps: ViewerDeps,
  relicId: string,
  version: number,
  identity: UnlockedIdentity | undefined,
  opener?: KeyOpener
): Promise<VerifiedKey> {
  const link = opener !== undefined && 'linkKeyId' in opener;
  const inviteId =
    opener !== undefined && 'inviteId' in opener ? opener.inviteId : undefined;
  const keyJson = parseKey(
    await postJson(
      deps,
      `/api/relics/${encodeURIComponent(relicId)}/versions/${version}/key`,
      inviteId === undefined ? {} : inviteKeyBody(inviteId)
    ),
    relicId,
    version,
    link
  );

  const ownerKem = decodeBase64url(keyJson.owner.identity.kem_public_key);
  const ownerSig = decodeBase64url(keyJson.owner.identity.sig_public_key);
  const ownerId = keyJson.owner.identity.identity_id;
  if ((await identityIdOf(ownerKem, ownerSig)) !== ownerId) {
    throw new SealMismatchError('owner_keys');
  }
  if (opener !== undefined && opener.ownerId !== ownerId) {
    throw new SealMismatchError(link ? 'link_owner' : 'invite_owner');
  }

  const pinned = pinnedOwnerFor(relicId);
  const ownerEmail = keyJson.owner.identity.email;
  if (pinned !== undefined && pinned.identityId !== ownerId) {
    if (ownerEmail === null) throw new SealMismatchError('link_owner');
    throw new OwnerChangedError(pinned, {
      identityId: ownerId,
      email: ownerEmail,
    });
  }

  const seal = parseStatement('seal', keyJson.seal.statement);
  let signerKey = ownerSig;
  let signerId = ownerId;
  let editor: IdentityPublicKeys | undefined;
  if (keyJson.signer.kind === 'device') {
    const device = keyJson.signer.device;
    await verifyDeviceCert(device, ownerSig, ownerId, seal.at);
    signerKey = decodeBase64url(device.sig_public_key);
    signerId = device.device_id;
  } else if (keyJson.signer.kind === 'editor') {
    const keys = keyJson.signer.editor;
    editor = {
      identityId: keys.identity_id,
      kemPublicKey: decodeBase64url(keys.kem_public_key),
      sigPublicKey: decodeBase64url(keys.sig_public_key),
    };
    if (
      (await identityIdOf(editor.kemPublicKey, editor.sigPublicKey)) !==
      editor.identityId
    ) {
      throw new SealMismatchError('editor_keys');
    }
    signerKey = editor.sigPublicKey;
    signerId = editor.identityId;
  }
  if (
    seal.relic_id !== relicId ||
    seal.version !== version ||
    seal.signer_id !== signerId
  ) {
    throw new SealMismatchError('seal_scope');
  }
  const sealed = await verifyStatement(
    signerKey,
    statementBytes('seal', seal),
    keyJson.seal.signature
  );
  if (!sealed) throw new SealMismatchError('seal_signature');
  if (keyJson.signer.kind === 'editor' && editor !== undefined) {
    await requireEditorAuthority(
      keyJson.signer,
      { identityId: ownerId, kemPublicKey: ownerKem, sigPublicKey: ownerSig },
      editor,
      relicId,
      seal.at
    );
  }

  // The wrap is HPKE-sealed to this reader's key and bound to the relic, the
  // version and the recipient, so unwrapping it proves that the holder of the
  // version key addressed it. The seal is not consulted for membership: a
  // grant made after a version was sealed writes its wrap without re-sealing.
  let myKeyId: string;
  let recipient: HpkeRecipient;
  if (opener !== undefined) {
    myKeyId = 'linkKeyId' in opener ? opener.linkKeyId : opener.inviteId;
    recipient = opener.recipient;
  } else if (identity !== undefined) {
    myKeyId = hex(identity.kemKeyId);
    recipient = recipientOf(identity);
  } else {
    throw new RecipientMissingError('recipient');
  }
  if (keyJson.wrap.recipient_key_id !== myKeyId) {
    throw new RecipientMissingError('recipient');
  }

  let key: Uint8Array;
  try {
    key = await unwrapVersionKey({
      recipient,
      relicId,
      version,
      enc: keyJson.wrap.enc,
      ct: keyJson.wrap.ct,
    });
  } catch (error) {
    if (error instanceof WrapOpenError) throw new SealMismatchError('wrap');
    throw error;
  }

  // The seal commits to the key the owner sealed. HPKE base mode opens a wrap
  // of any key the service chose, so only this comparison refuses one.
  const commitment = await keyCommitment({ relicId, version, key });
  if (commitment !== seal.key_commitment) {
    throw new SealMismatchError('key_commitment');
  }

  // A link names its owner itself, and its reader is told no address to pin.
  if (pinned === undefined && !link && ownerEmail !== null) {
    pinOwner(relicId, {
      identityId: ownerId,
      email: ownerEmail,
      firstSeen: Date.now(),
    });
  }
  return { key, keyJson, seal };
}

/**
 * The key for one version, after every check in `verifyVersionKey` passed.
 * Returned for a version this reader can read, and nothing else.
 */
export async function fetchVersionKey(
  deps: ViewerDeps,
  relicId: string,
  version: number,
  identity: UnlockedIdentity
): Promise<{ key: Uint8Array; keyJson: KeyJSON }> {
  const verified = await verifyVersionKey(deps, relicId, version, identity);
  return { key: verified.key, keyJson: verified.keyJson };
}

function concat(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** Fetches a sealed version's ciphertext, checks its digest, and decrypts it. */
export async function fetchAndDecryptVersion(
  deps: ViewerDeps,
  relicId: string,
  version: number,
  identity: UnlockedIdentity | undefined,
  opener?: KeyOpener
): Promise<OpenedVersion> {
  const verified = await verifyVersionKey(
    deps,
    relicId,
    version,
    identity,
    opener
  );
  const minted = await mint(
    relicId,
    deps,
    version,
    opener !== undefined && 'inviteId' in opener ? opener.inviteId : undefined
  );
  if ('dead' in minted) throw new VersionUnavailableError(minted.dead.code);
  const signed: MintResponse = minted.mint;
  if (signed.version !== version) {
    throw new VersionUnavailableError('version_mismatch');
  }

  let response: Response;
  try {
    response = await deps.fetch(signed.url);
  } catch {
    throw new TransferError('service_unreachable');
  }
  if (!response.ok) throw new TransferError('removed_after_mint');
  if (!response.body) throw new TransferError('truncated_transfer');
  let ciphertext: Blob;
  let digest: string;
  try {
    ({ blob: ciphertext, digest } = await ciphertextBlob(
      response.body,
      signed.object_length
    ));
  } catch {
    throw new TransferError('truncated_transfer');
  }
  if (ciphertext.size !== signed.object_length) {
    throw new TransferError('truncated_transfer');
  }
  if (digest !== verified.seal.ciphertext_sha256) {
    throw new SealMismatchError('ciphertext_digest');
  }

  const chunks: Uint8Array[] = [];
  let received = 0;
  let folderSink: ContentSink | undefined;
  const store = await openContentStore();
  const envelope = await streamAnyRelicContent(
    ciphertext.stream(),
    verified.key,
    {
      objectLength: ciphertext.size,
      maxContentBytes: PLAINTEXT_CAP_BYTES,
      onEnvelope: (opened) => {
        if (!('entries' in opened))
          folderSink = store.createSink(opened.contentLength);
      },
      onContent: (chunk) => {
        if (folderSink) folderSink.write(chunk);
        else {
          chunks.push(chunk);
          received += chunk.length;
        }
      },
    }
  );
  const signingKey = await deriveSigningKey(verified.key);
  const keyCommitment = verified.seal.key_commitment;
  if (!('entries' in envelope)) {
    if (!folderSink) throw new Error('folder sink missing');
    return {
      envelope,
      folderContent: await folderSink.finish(),
      digest,
      keyCommitment,
      signingKey,
    };
  }
  return {
    envelope,
    content: concat(chunks, received),
    digest,
    keyCommitment,
    signingKey,
  };
}
