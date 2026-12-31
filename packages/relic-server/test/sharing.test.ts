/**
 * Share links and levels on a private relik (sharing-links D4, D7, D8), on both
 * stores: who may do what, what revoking cuts off, and what never expires.
 */

import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import {
  encryptedSize,
  encryptRelic,
  generateRelicId,
  linkUrl,
  type RequestOptionsJSON,
} from '@relic/format';
import { SERVER_ROUTES } from '@relic/format/error-report';
import {
  type AccessLevel,
  attestationChallenge,
  decodeBase64url,
  deriveLinkSecrets,
  deviceFingerprint,
  deviceIdOf,
  encodeBase64url,
  encodeLinkProof,
  encryptLinkBundle,
  generateIdentityKeys,
  generateInviteKeyPair,
  generateLinkSecret,
  identityFingerprint,
  type IdentityKeys,
  editPublishBodySha256,
  identityIdOf,
  inviteFragment,
  inviteIdOf,
  kemKeyIdOf,
  keyCommitment,
  LINK_PROOF_HEADER,
  verifyEditorAuthority,
  ownerPublishBodySha256,
  sealLinkEscrow,
  signStatement,
  statementBytes,
  wrapVersionKey,
} from '@relic/format/private';
import { createApp, type RelicApp } from '../src/app.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { memoryKeyWrapper } from '../src/key-wrap.ts';
import type { OutboundMail } from '../src/mail.ts';
import { MemoryStorage } from '../src/storage.ts';
import { MemoryStore, type RelicStore } from '../src/store.ts';
import { fakeAuthenticator } from './fake-authenticator.ts';
import { fakeGcs, storeOn } from './fake-gcs.ts';
import {
  attestation,
  DAY,
  grant,
  NOW,
  RELIC_ID,
  seal,
  wrap as wrapRow,
} from './private-fixtures.ts';

type FakeAuthenticator = Awaited<ReturnType<typeof fakeAuthenticator>>;
type Body = Record<string, unknown>;

const ORIGIN = 'https://relic.example';
const RP = 'relic.example';
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const sha256 = (value: string | Uint8Array) =>
  createHash('sha256').update(value).digest('hex');
const now = NOW;

let app: RelicApp;
let store: RelicStore;
let storage: MemoryStorage;
let mailed: { to: string; mail: OutboundMail }[];
/** Addresses the mail provider refuses. */
let refused: Set<string>;
/** Seconds the service's clock runs ahead of `now`. */
let ahead = 0;
/** Runs once the provider has taken a message, before the next one is built. */
let afterMail: (() => Promise<unknown>) | undefined;

interface Person {
  readonly email: string;
  readonly auth: FakeAuthenticator;
  readonly cookie: string;
  keys?: IdentityKeys;
  identityId?: string;
}

interface Auth {
  readonly cookie?: string | undefined;
  readonly proof?: string | undefined;
  /** The page the request comes from, when not the service's own. */
  readonly origin?: string;
}

async function send(
  method: string,
  path: string,
  body?: unknown,
  auth: Auth = {}
): Promise<{ status: number; body: Body; text: string }> {
  const headers = new Headers({
    'x-forwarded-for': '198.51.100.30, 130.211.0.1',
    origin: auth.origin ?? ORIGIN,
  });
  if (body !== undefined) headers.set('content-type', 'application/json');
  if (auth.cookie !== undefined) headers.set('cookie', auth.cookie);
  if (auth.proof !== undefined) headers.set(LINK_PROOF_HEADER, auth.proof);
  const response = await app.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  );
  const text = await response.text();
  return {
    status: response.status,
    body: text.startsWith('{') ? (JSON.parse(text) as Body) : {},
    text,
  };
}

async function person(email: string): Promise<Person> {
  const auth = await fakeAuthenticator({ hasPrf: true });
  await auth.register(
    {
      challenge: encodeBase64url(randomBytes(32)),
      rp: { id: RP, name: 'Relik' },
      user: { id: 'dXNlcg', name: email, displayName: email },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      extensions: { prf: {} },
    } as never,
    ORIGIN
  );
  await store.createPasskeys({
    email,
    userHandle: 'dXNlcg',
    credentials: [
      {
        credentialId: auth.credentialId,
        publicKeyJwk: auth.publicJwk,
        alg: -7,
        signCount: 0,
        createdAt: now,
      },
    ],
  });
  const token = encodeBase64url(randomBytes(32));
  await store.putSession({
    tokenHash: sha256(token),
    email,
    createdAt: now,
    expiresAt: now + 30 * DAY,
    via: 'passkey',
  });
  return { email, auth, cookie: `relic_session=${token}` };
}

function signer(keys: IdentityKeys) {
  return (bytes: Uint8Array) =>
    crypto.subtle
      .sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        keys.sig.privateKey,
        bytes as BufferSource
      )
      .then((sig) => new Uint8Array(sig));
}

const sign = (keys: IdentityKeys, kind: string, statement: unknown) =>
  signStatement(
    signer(keys),
    statementBytes(kind as never, statement as never)
  );

async function attest(
  who: Person,
  purpose: string,
  relicId: string | undefined,
  statements: { kind: string; statement: Body }[]
): Promise<Body> {
  const nonceResponse = await send(
    'POST',
    '/api/attest/nonce',
    relicId === undefined ? { purpose } : { purpose, relic_id: relicId },
    who
  );
  expect(nonceResponse.status).toBe(200);
  const nonce = nonceResponse.body['nonce'] as string;
  const bytes = statements.map((s) =>
    statementBytes(s.kind as never, s.statement as never)
  );
  const credential = await who.auth.assert(
    {
      challenge: encodeBase64url(
        await attestationChallenge(decodeBase64url(nonce), bytes)
      ),
      rpId: RP,
      timeout: 300_000,
      userVerification: 'required',
      allowCredentials: [{ type: 'public-key', id: who.auth.credentialId }],
    } as RequestOptionsJSON,
    ORIGIN
  );
  const signed = [];
  for (const [i, s] of statements.entries()) {
    signed.push({
      ...s,
      identity_signature: await signStatement(
        signer(who.keys as IdentityKeys),
        bytes[i] as Uint8Array
      ),
    });
  }
  const { clientExtensionResults: _prf, ...wire } =
    credential as unknown as Body;
  return { nonce, statements: signed, credential: wire };
}

async function register(email: string): Promise<Person> {
  const who = await person(email);
  who.keys = await generateIdentityKeys();
  who.identityId = await identityIdOf(
    who.keys.kemPublicKey,
    who.keys.sigPublicKey
  );
  const attestation = await attest(who, 'identity_register', undefined, [
    {
      kind: 'identity_register',
      statement: {
        at: now,
        email,
        identity_id: who.identityId,
        kem_public_key: encodeBase64url(who.keys.kemPublicKey),
        replaces: null,
        sig_public_key: encodeBase64url(who.keys.sigPublicKey),
      },
    },
  ]);
  const response = await send(
    'POST',
    '/api/identity',
    {
      attestation,
      encrypted_bundle: encodeBase64url(randomBytes(64)),
      replace: false,
    },
    who
  );
  expect(response.status).toBe(201);
  return who;
}

async function wrap(
  kemPublicKey: Uint8Array,
  key: Uint8Array,
  version: number
) {
  const w = await wrapVersionKey({
    recipientPublicKey: kemPublicKey,
    relicId: RELIC_ID,
    version,
    key,
  });
  return { recipient_key_id: w.recipientKeyId, version, enc: w.enc, ct: w.ct };
}

interface Published {
  readonly versionKey: Uint8Array;
  readonly publishToken: string;
  readonly deviceId: string;
  readonly deviceKeys: IdentityKeys;
}

/** A private relik published by the owner's approved machine, sealed at version 1. */
async function publishSealed(
  owner: Person,
  extras: Body = {},
  beforeUpload?: (publishToken: string) => Promise<void>
): Promise<Published> {
  const keys = await generateIdentityKeys();
  const deviceId = await deviceIdOf(keys.kemPublicKey, keys.sigPublicKey);
  const label = 'laptop';
  const enrolled = await send('POST', '/api/devices/enrollments', {
    kem_public_key: encodeBase64url(keys.kemPublicKey),
    sig_public_key: encodeBase64url(keys.sigPublicKey),
    label,
    backend: 'file',
    proof: {
      statement: { at: now, device_id: deviceId, label },
      signature: await sign(keys, 'device_enroll', {
        at: now,
        device_id: deviceId,
        label,
      }),
    },
  });
  expect(enrolled.status).toBe(201);
  const approved = await send(
    'POST',
    `/api/devices/enrollments/${String(enrolled.body['enrollment_id'])}/approve`,
    {
      attestation: await attest(owner, 'device_approve', undefined, [
        {
          kind: 'device_cert',
          statement: {
            at: now,
            device_fingerprint_typed: await deviceFingerprint(deviceId),
            device_id: deviceId,
            kem_public_key: encodeBase64url(keys.kemPublicKey),
            label,
            not_after: now + 365 * DAY,
            owner_identity_id: owner.identityId,
            sig_public_key: encodeBase64url(keys.sigPublicKey),
          },
        },
      ]),
    },
    owner
  );
  expect(approved.status).toBe(200);

  const content = randomBytes(64);
  const challenge = await send('POST', '/api/challenge');
  const nonce = challenge.body['challenge_nonce'] as string;
  const granted = await send('POST', '/api/grant', {
    challenge_nonce: nonce,
    relic_id: RELIC_ID,
    renderer_class: 'markdown',
    publishing_client: 'relic-test/1',
    access: 'private',
    declared_size_bytes: content.byteLength,
    declared_ciphertext_bytes: encryptedSize(content.byteLength),
    device_auth: {
      device_id: deviceId,
      nonce,
      at: now,
      signature: await sign(keys, 'private_publish', {
        at: now,
        challenge_nonce: nonce,
        device_id: deviceId,
        relic_id: RELIC_ID,
        ttl_days: null,
      }),
    },
    ...extras,
  });
  expect({ status: granted.status, code: granted.body['code'] }).toEqual({
    status: 200,
    code: undefined,
  });
  await beforeUpload?.(granted.body['publish_token'] as string);
  storage.put(RELIC_ID, content);

  const versionKey = randomBytes(16);
  const record = await store.getIdentity(owner.identityId as string);
  const statement = {
    access_epoch: 0,
    at: now,
    ciphertext_sha256: sha256(content),
    key_commitment: await keyCommitment({
      relicId: RELIC_ID,
      version: 1,
      key: versionKey,
    }),
    owner_epoch: record!.recipientsEpoch,
    recipient_key_ids: [
      record!.kemKeyId,
      hex(await kemKeyIdOf(keys.kemPublicKey)),
    ].sort(),
    relic_id: RELIC_ID,
    signer_id: deviceId,
    version: 1,
  };
  const sealed = await send('POST', `/api/relics/${RELIC_ID}/complete`, {
    seal: {
      statement,
      signature: await sign(keys, 'seal', statement),
      signer_kind: 'device',
    },
    wraps: [
      await wrap((owner.keys as IdentityKeys).kemPublicKey, versionKey, 1),
      await wrap(keys.kemPublicKey, versionKey, 1),
    ],
  });
  expect(sealed.status).toBe(200);
  return {
    versionKey,
    publishToken: granted.body['publish_token'] as string,
    deviceId,
    deviceKeys: keys,
  };
}

interface Link {
  readonly id: string;
  readonly secret: Uint8Array;
  readonly proof: string;
  readonly keys: IdentityKeys;
}

/** A link creation request, signed by the owner or by the publishing machine. */
async function linkRequest(
  owner: Person,
  published: Published,
  level: AccessLevel,
  by: 'identity' | 'device' = 'identity',
  expiresAt: number | null = null
): Promise<{ body: Body; link: Link }> {
  const secret = generateLinkSecret();
  const secrets = await deriveLinkSecrets(secret, RELIC_ID);
  const keys = await generateIdentityKeys();
  const ownerKeys = owner.keys as IdentityKeys;
  const statement = {
    at: now,
    expires_at: expiresAt,
    kem_public_key: encodeBase64url(keys.kemPublicKey),
    level,
    link_id: secrets.linkId,
    owner_identity_id: owner.identityId as string,
    relic_id: RELIC_ID,
    sig_public_key: encodeBase64url(keys.sigPublicKey),
    signer_id:
      by === 'device' ? published.deviceId : (owner.identityId as string),
    versions: [1],
  };
  return {
    link: {
      id: secrets.linkId,
      secret,
      proof: encodeLinkProof(secrets.linkId, secrets.linkAuth),
      keys,
    },
    body: {
      statement,
      signature: await sign(
        by === 'device' ? published.deviceKeys : ownerKeys,
        'link_grant',
        statement
      ),
      signer_kind: by,
      link_verifier: secrets.linkVerifier,
      encrypted_bundle: await encryptLinkBundle({
        relicId: RELIC_ID,
        linkId: secrets.linkId,
        ownerIdentityId: owner.identityId as string,
        kek: secrets.linkKek,
        keys,
      }),
      escrow: await sealLinkEscrow({
        secret,
        relicId: RELIC_ID,
        ownerKemPublicKey: ownerKeys.kemPublicKey,
      }),
      wraps: [await wrap(keys.kemPublicKey, published.versionKey, 1)],
      ...(level === 'edit'
        ? {
            attestation: await attest(owner, 'link_edit', RELIC_ID, [
              { kind: 'link_grant', statement },
            ]),
          }
        : {}),
    },
  };
}

const createLinkWith = (owner: Person, body: Body) =>
  send('POST', `/api/relics/${RELIC_ID}/links`, body, owner);

async function makeLink(
  owner: Person,
  published: Published,
  level: AccessLevel,
  expiresAt: number | null = null
): Promise<Link> {
  const { body, link } = await linkRequest(
    owner,
    published,
    level,
    'identity',
    expiresAt
  );
  const response = await createLinkWith(owner, body);
  expect({ status: response.status, code: response.body['code'] }).toEqual({
    status: 201,
    code: undefined,
  });
  return link;
}

async function grantTo(owner: Person, reader: Person, versionKey: Uint8Array) {
  const response = await send(
    'POST',
    `/api/relics/${RELIC_ID}/grants`,
    {
      attestation: await attest(owner, 'grant', RELIC_ID, [
        {
          kind: 'grant',
          statement: {
            at: now,
            fingerprint_typed: await identityFingerprint(
              reader.identityId as string,
              reader.email
            ),
            grantee_email: reader.email,
            grantee_identity_id: reader.identityId,
            owner_identity_id: owner.identityId,
            relic_id: RELIC_ID,
            versions: [1],
          },
        },
      ]),
      wraps: [
        await wrap((reader.keys as IdentityKeys).kemPublicKey, versionKey, 1),
      ],
    },
    owner
  );
  expect(response.status).toBe(201);
}

async function setLevel(
  owner: Person,
  subjectId: string,
  level: AccessLevel,
  subjectKind: 'identity' | 'link' = 'identity'
) {
  const response = await send(
    'POST',
    `/api/relics/${RELIC_ID}/levels`,
    {
      attestation: await attest(owner, 'access_level', RELIC_ID, [
        {
          kind: 'access_level',
          statement: {
            at: now,
            level,
            owner_identity_id: owner.identityId,
            relic_id: RELIC_ID,
            subject_id: subjectId,
            subject_kind: subjectKind,
          },
        },
      ]),
    },
    owner
  );
  expect(response.status).toBe(200);
}

async function revokeLink(owner: Person, linkId: string) {
  const statement = {
    at: now,
    link_id: linkId,
    owner_identity_id: owner.identityId,
    relic_id: RELIC_ID,
    signer_id: owner.identityId,
  };
  const response = await send(
    'POST',
    `/api/relics/${RELIC_ID}/links/${linkId}/revoke`,
    {
      statement,
      signature: await sign(
        owner.keys as IdentityKeys,
        'link_revocation',
        statement
      ),
      signer_kind: 'identity',
    },
    owner
  );
  expect(response.status).toBe(200);
}

/** Version 2, sealed, with the owner and any reader wrapped, written as a seal leaves it. */
async function sealVersionTwo(
  published: Published,
  people: readonly Person[]
): Promise<void> {
  await store.updateRelic(RELIC_ID, (row) => ({
    ...row,
    version: 2,
    sealedVersion: 2,
  }));
  storage.put(`${RELIC_ID}/v2`, randomBytes(64));
  await store.putSeal(seal(2));
  for (const who of people) {
    const sealed = await wrap(
      (who.keys as IdentityKeys).kemPublicKey,
      published.versionKey,
      2
    );
    await store.putWrap({
      ...wrapRow(sealed.recipient_key_id, 2),
      enc: sealed.enc,
      ct: sealed.ct,
    });
  }
}

/** An open invitation as a grant leaves it, with the key its link carries. */
async function openInvite(
  owner: Person,
  invitedEmail: string,
  expiresAt = now + DAY
): Promise<{ id: string; d: Uint8Array }> {
  const pair = await generateInviteKeyPair();
  const id = await inviteIdOf(pair.publicKey);
  await store.putInvite({
    relicId: RELIC_ID,
    inviteId: id,
    ownerIdentityId: owner.identityId as string,
    invitedEmail,
    invitePublicKey: encodeBase64url(pair.publicKey),
    versions: [1],
    expiresAt,
    createdAt: now,
    status: 'open',
    wraps: [],
    claimWraps: [],
    attestation: attestation(),
  });
  return { id, d: pair.d };
}

const mailLink = (
  who: Auth,
  id: string,
  secret: Uint8Array | string,
  to: unknown = ['lin@example.com']
) =>
  send(
    'POST',
    `/api/relics/${RELIC_ID}/links/${id}/send`,
    {
      secret: typeof secret === 'string' ? secret : encodeBase64url(secret),
      to,
    },
    who
  );

const mailInvite = (who: Auth, id: string, d: Uint8Array) =>
  send(
    'POST',
    `/api/relics/${RELIC_ID}/invites/${id}/send`,
    // An address in the body is ignored: an invitation has its own.
    { secret: encodeBase64url(d), to: ['mallory@example.com'] },
    who
  );

/** A claimed invitation and its index, as an atomic claim leaves them. */
async function claimInvite(
  owner: Person,
  invitee: Person,
  versions: number[],
  level: AccessLevel
): Promise<void> {
  const inviteId = randomBytes(32).toString('hex');
  await store.putInvite({
    relicId: RELIC_ID,
    inviteId,
    ownerIdentityId: owner.identityId as string,
    invitedEmail: invitee.email,
    invitePublicKey: 'public',
    versions,
    expiresAt: now + DAY,
    createdAt: now,
    status: 'claimed',
    claimantIdentityId: invitee.identityId as string,
    claimedAt: now,
    wraps: [],
    claimWraps: versions.map((version) => ({ version, enc: 'enc', ct: 'ct' })),
    level: levelRow(level),
    attestation: attestation(),
  });
  await store.addInviteClaimIndex(
    RELIC_ID,
    invitee.identityId as string,
    inviteId
  );
}

const levelRow = (level: AccessLevel) => ({
  level,
  statement: {},
  identitySignature: 'signature',
  attestation: attestation(),
});

const comment = (who: Person, version: number) =>
  send(
    'POST',
    `/api/relics/${RELIC_ID}/comments`,
    { version, ciphertext: encodeBase64url(randomBytes(40)) },
    who
  );

async function revokeDevice(owner: Person, deviceId: string) {
  return send(
    'POST',
    `/api/devices/${deviceId}/revoke`,
    {
      attestation: await attest(owner, 'device_revoke', undefined, [
        {
          kind: 'device_revocation',
          statement: {
            at: now,
            device_id: deviceId,
            owner_identity_id: owner.identityId,
          },
        },
      ]),
    },
    owner
  );
}

const republishBody = (publishToken: string) => ({
  publish_token: publishToken,
  renderer_class: 'markdown',
  declared_size_bytes: 64,
  declared_ciphertext_bytes: encryptedSize(64),
});

const stateWrite = (who: Person) => ({
  version: 1,
  reset: 0,
  account: who.email,
  writes: [
    {
      slot: encodeBase64url(randomBytes(16)),
      base_rev: 0,
      ciphertext: encodeBase64url(randomBytes(40)),
      op: encodeBase64url(randomBytes(16)),
    },
  ],
});

/** Refusals that mean "this caller may not", as opposed to a bad request. */
const ACCESS_CODES: Readonly<Record<string, true>> = {
  level_required: true,
  private_access_denied: true,
  sign_in_required: true,
  invalid_session: true,
  owner_required: true,
  link_not_found: true,
  link_revoked: true,
  link_expired: true,
  invalid_publish_token: true,
};

/** Routes a link at `need` reaches, and nothing lower does. */
type LinkNeed = 'view' | 'comment';

interface RouteCall {
  readonly method: string;
  readonly path: (ids: { commentId: string; linkId: string }) => string;
  readonly body?: (who: Person) => unknown;
}

const at = (suffix: string) => () => `/api/relics/${RELIC_ID}${suffix}`;

/** Every route a link level opens, by the level it needs. */
const LINK_ROUTES: Readonly<
  Record<string, { need: LinkNeed; call: RouteCall }>
> = {
  'GET /api/relics/:id/access': {
    need: 'view',
    call: { method: 'GET', path: at('/access') },
  },
  'POST /api/relics/:id/versions/:version/key': {
    need: 'view',
    call: { method: 'POST', path: at('/versions/1/key'), body: () => ({}) },
  },
  'POST /api/relics/:id/mint': {
    need: 'view',
    call: { method: 'POST', path: at('/mint'), body: () => ({ version: 1 }) },
  },
  'POST /api/relics/:id/links/open': {
    need: 'view',
    call: { method: 'POST', path: at('/links/open'), body: () => ({}) },
  },
  'POST /api/relics/:id/state/list': {
    need: 'view',
    call: { method: 'POST', path: at('/state/list'), body: () => ({}) },
  },
  'GET /api/relics/:id/comments': {
    need: 'comment',
    call: { method: 'GET', path: at('/comments') },
  },
  'POST /api/relics/:id/comments': {
    need: 'comment',
    call: {
      method: 'POST',
      path: at('/comments'),
      body: () => ({
        version: 1,
        ciphertext: encodeBase64url(randomBytes(40)),
      }),
    },
  },
  'PATCH /api/relics/:id/comments/:commentId': {
    need: 'comment',
    call: {
      method: 'PATCH',
      path: ({ commentId }) => `/api/relics/${RELIC_ID}/comments/${commentId}`,
      body: () => ({ ciphertext: encodeBase64url(randomBytes(40)) }),
    },
  },
  'DELETE /api/relics/:id/comments/:commentId': {
    need: 'comment',
    call: {
      method: 'DELETE',
      path: ({ commentId }) => `/api/relics/${RELIC_ID}/comments/${commentId}`,
    },
  },
  'POST /api/relics/:id/decisions': {
    need: 'comment',
    call: {
      method: 'POST',
      path: at('/decisions'),
      body: () => ({ version: 1, verdict: 'approve' }),
    },
  },
  'POST /api/relics/:id/decisions/options': {
    need: 'comment',
    call: {
      method: 'POST',
      path: at('/decisions/options'),
      body: () => ({ version: 1, verdict: 'approve' }),
    },
  },
  'POST /api/relics/:id/decisions/list': {
    need: 'comment',
    call: { method: 'POST', path: at('/decisions/list'), body: () => ({}) },
  },
  'POST /api/relics/:id/state': {
    need: 'comment',
    call: { method: 'POST', path: at('/state'), body: stateWrite },
  },
};

/** Routes no link opens at any level: owner, publisher or named identity only. */
const NEVER_BY_LINK: Readonly<Record<string, RouteCall>> = Object.fromEntries(
  (
    [
      ['POST', '/settings', { settings: { comments: false } }],
      ['POST', '/share', { recipients: [] }],
      ['POST', '/links', {}],
      ['POST', '/links/list', {}],
      ['POST', '/links/:linkId/revoke', {}],
      ['POST', '/links/:linkId/send', {}],
      ['POST', '/levels', {}],
      ['POST', '/grants', {}],
      ['POST', '/grants/lookup', {}],
      ['GET', '/grants'],
      ['POST', '/revocations', {}],
      ['GET', '/requests'],
      ['POST', '/requests/:requestId/decline', {}],
      ['GET', '/invites'],
      ['POST', '/invites/:inviteId/revoke', {}],
      ['POST', '/invites/:inviteId/send', {}],
      ['POST', '/delete', {}],
      ['DELETE', ''],
      ['POST', '/public-copies', {}],
      ['GET', '/public-copies'],
      ['POST', '/public-settings', {}],
      ['POST', '/versions/:version/upload-grant', {}],
      ['POST', '/recipients', {}],
      ['POST', '/republish', {}],
      ['POST', '/complete', {}],
      ['POST', '/cover', {}],
      ['POST', '/owner', {}],
      ['POST', '/comments/list', {}],
      ['POST', '/signing/requests', {}],
      ['POST', '/signing/cancel', {}],
      ['POST', '/signing/read', {}],
      ['POST', '/signing/options', {}],
      ['POST', '/signing/signatures', {}],
      ['POST', '/signing/certificate', {}],
      ['POST', '/receipts/opened', {}],
      ['POST', '/state/clear', {}],
    ] as const
  ).map(([method, suffix, body]) => [
    `${method} /api/relics/:id${suffix}`,
    {
      method,
      path: ({ linkId }: { linkId: string }) =>
        `/api/relics/${RELIC_ID}${suffix
          .replace(':linkId', linkId)
          .replace(':requestId', 'x'.repeat(22))
          .replace(':inviteId', 'a'.repeat(64))
          .replace(':version', '1')}`,
      ...(body === undefined ? {} : { body: () => body }),
    },
  ])
);

/**
 * Routes outside link levels: mail preferences, access requests and
 * invitations by their own keys, and editing, which takes a signed-in person
 * (joining a link, opening and cancelling a version; asserted on their own).
 */
const OUTSIDE_LEVELS = [
  'GET /api/relics/:id/unsubscribe',
  'HEAD /api/relics/:id/unsubscribe',
  'POST /api/relics/:id/unsubscribe',
  'POST /api/relics/:id/requests',
  'POST /api/relics/:id/invites/:inviteId/claim',
  'POST /api/relics/:id/invites/:inviteId/open',
  'POST /api/relics/:id/links/:linkId/join',
  'POST /api/relics/:id/edits',
  'POST /api/relics/:id/edits/cancel',
  // Carry takes a person with edit access, never a link; asserted on its own.
  'POST /api/relics/:id/state/carry',
];

test('every Relik route has a stated sharing rule', () => {
  const routes = SERVER_ROUTES.filter((route) =>
    / \/api\/relics\/:id(\/|$)/.test(route)
  );
  const classified = new Set([
    ...Object.keys(LINK_ROUTES),
    ...Object.keys(NEVER_BY_LINK),
    ...OUTSIDE_LEVELS,
  ]);
  expect(routes.filter((route) => !classified.has(route))).toEqual([]);
});

async function joinToEdit(who: Person, link: Link) {
  const statement = {
    at: now,
    identity_id: who.identityId,
    link_id: link.id,
    relic_id: RELIC_ID,
  };
  return send(
    'POST',
    `/api/relics/${RELIC_ID}/links/${link.id}/join`,
    {
      statement,
      link_signature: await sign(link.keys, 'link_join', statement),
      identity_signature: await sign(
        who.keys as IdentityKeys,
        'link_join',
        statement
      ),
    },
    { cookie: who.cookie, proof: link.proof }
  );
}

/** The owner removes a person and blocks them from editing, as the panel does. */
async function removePerson(owner: Person, editor: Person) {
  const removed = await send(
    'POST',
    `/api/relics/${RELIC_ID}/revocations`,
    {
      attestation: await attest(owner, 'revoke', RELIC_ID, [
        {
          kind: 'revocation',
          statement: {
            at: now,
            grantee_identity_id: editor.identityId,
            owner_identity_id: owner.identityId,
            relic_id: RELIC_ID,
          },
        },
        {
          kind: 'republish',
          statement: {
            at: now,
            owner_identity_id: owner.identityId,
            previous_version: 1,
            reason: 'rekey',
            relic_id: RELIC_ID,
          },
        },
        {
          kind: 'editor_block',
          statement: {
            at: now,
            identity_id: editor.identityId,
            owner_identity_id: owner.identityId,
            relic_id: RELIC_ID,
          },
        },
      ]),
      renderer_class: 'markdown',
      declared_size_bytes: 64,
      declared_ciphertext_bytes: encryptedSize(64),
    },
    owner
  );
  expect(removed.status).toBe(200);
}

/** Open a version from the browser and, when it opens, upload its bytes. */
async function openVersion(who: Person, base: number, proof?: string) {
  const content = randomBytes(64);
  const request = {
    base_version: base,
    renderer_class: 'markdown',
    declared_size_bytes: content.byteLength,
    declared_ciphertext_bytes: encryptedSize(content.byteLength),
  };
  const statement = {
    at: now,
    base_version: base,
    body_sha256: await editPublishBodySha256(request),
    editor_identity_id: who.identityId,
    relic_id: RELIC_ID,
  };
  const response = await send(
    'POST',
    `/api/relics/${RELIC_ID}/edits`,
    {
      ...request,
      statement,
      identity_signature: await sign(
        who.keys as IdentityKeys,
        'edit_publish',
        statement
      ),
    },
    { cookie: who.cookie, proof }
  );
  if (response.status === 200) {
    storage.put(`${RELIC_ID}/v${String(response.body['version'])}`, content);
  }
  return { response, content, version: Number(response.body['version']) };
}

/** The complete body an editor sends, wrapped to the roster they read. */
async function sealBody(
  who: Person,
  opened: { content: Uint8Array; version: number },
  versionKey: Uint8Array,
  proof?: string,
  at: number = now
) {
  const roster = await send(
    'POST',
    `/api/relics/${RELIC_ID}/recipients`,
    {},
    { cookie: who.cookie, proof }
  );
  expect({ status: roster.status, code: roster.body['code'] }).toEqual({
    status: 200,
    code: undefined,
  });
  const ids = roster.body['recipient_key_ids'] as string[];
  const statement = {
    access_epoch: roster.body['access_epoch'],
    at,
    ciphertext_sha256: sha256(opened.content),
    key_commitment: await keyCommitment({
      relicId: RELIC_ID,
      version: opened.version,
      key: versionKey,
    }),
    owner_epoch: roster.body['owner_epoch'],
    recipient_key_ids: ids,
    relic_id: RELIC_ID,
    signer_id: who.identityId,
    version: opened.version,
  };
  // The service checks which keys are wrapped to, never what a wrap holds.
  const sample = await wrap(
    (who.keys as IdentityKeys).kemPublicKey,
    versionKey,
    opened.version
  );
  return {
    roster,
    body: {
      seal: {
        statement,
        signature: await sign(who.keys as IdentityKeys, 'seal', statement),
        signer_kind: 'editor',
      },
      wraps: ids.map((id) => ({ ...sample, recipient_key_id: id })),
    },
  };
}

const complete = (who: Person, body: unknown, proof?: string) =>
  send('POST', `/api/relics/${RELIC_ID}/complete`, body, {
    cookie: who.cookie,
    proof,
  });

const backends: readonly {
  readonly name: string;
  /** A store, and everything it holds as text. */
  readonly make: () => { store: RelicStore; held: () => string };
}[] = [
  {
    name: 'MemoryStore',
    make: () => {
      const made = new MemoryStore();
      return {
        store: made,
        held: () => Bun.inspect(made, { depth: 20 }),
      };
    },
  },
  {
    name: 'gcsStore over the fake bucket',
    make: () => {
      const gcs = fakeGcs();
      return {
        store: storeOn(gcs, 8),
        held: () =>
          [...gcs.objects]
            .map(([name, object]) => `${name} ${object.body}`)
            .join('\n'),
      };
    },
  },
];

for (const backend of backends) {
  describe(`sharing links on ${backend.name}`, () => {
    let owner: Person;
    let held: () => string;

    beforeEach(async () => {
      ({ store, held } = backend.make());
      ahead = 0;
      afterMail = undefined;
      storage = new MemoryStorage();
      app = createApp({
        store,
        storage,
        now: () => now + ahead * 1000,
        keyWrapper: memoryKeyWrapper(),
        mailer: {
          send: async () => {},
          sendMail: async (to, mail) => {
            if (refused.has(to)) throw new Error(`refused: ${mail.text}`);
            mailed.push({ to, mail });
            await afterMail?.();
          },
        },
        config: {
          ...DEFAULT_CONFIG,
          sharingLinks: 'all',
          publicCopies: 'all',
          linkMailRateLimit: { limit: 5, windowSeconds: 3600 },
        },
      });
      mailed = [];
      refused = new Set();
      owner = await register('owner@example.com');
    });

    test('Send mails a working link, one message to each address', async () => {
      const published = await publishSealed(owner);
      const link = await makeLink(owner, published, 'comment');
      const url = linkUrl(ORIGIN, RELIC_ID, link.secret);
      const sent = await mailLink(owner, link.id, link.secret, [
        'Lin@example.com',
        'lin@example.com',
        'sam@example.com',
      ]);
      expect(sent).toMatchObject({
        status: 200,
        body: { sent: ['lin@example.com', 'sam@example.com'], not_sent: [] },
      });
      expect(mailed.map((m) => m.to)).toEqual([
        'lin@example.com',
        'sam@example.com',
      ]);
      for (const { to, mail } of mailed) {
        expect(mail.text).toContain(`Open it: ${url}\n`);
        expect(mail.html).toContain(`href="${url}"`);
        expect(mail.text).toContain('You can read it and comment.');
        const other = mailed.find((m) => m.to !== to)!.to;
        expect(mail.text).not.toContain(other);
      }
    });

    test('Send refuses every secret but the named link\u2019s own', async () => {
      const published = await publishSealed(owner);
      const link = await makeLink(owner, published, 'view');
      const other = await makeLink(owner, published, 'view');
      // The same secret on another relik names another link there.
      const elsewhere = await deriveLinkSecrets(link.secret, generateRelicId());
      expect(elsewhere.linkId).not.toBe(link.id);
      for (const secret of [
        other.secret,
        generateLinkSecret(),
        randomBytes(32),
        new Uint8Array(),
        'https://evil.example/#s1',
      ]) {
        expect(await mailLink(owner, link.id, secret)).toMatchObject({
          status: 400,
          body: { code: 'invalid_statement', statement_check: 'secret' },
        });
      }
      expect(
        (await mailLink(owner, elsewhere.linkId, link.secret)).status
      ).toBe(404);
      expect(mailed).toEqual([]);
    });

    test('only the signed-in owner can send, and only a live link', async () => {
      const published = await publishSealed(owner);
      const link = await makeLink(owner, published, 'edit');
      const reader = await register('reader@example.com');
      await grantTo(owner, reader, published.versionKey);
      mailed = [];
      const code = async (who: Auth, id = link.id) =>
        (await mailLink(who, id, link.secret)).body['code'];
      expect(await code({})).toBe('sign_in_required');
      expect(await code({ proof: link.proof })).toBe('sign_in_required');
      expect(await code(reader)).toBe('owner_required');
      // Another site's page carries the cookie but not this origin.
      const elsewhere = { ...owner, origin: 'https://evil.example' };
      expect(await code(elsewhere)).toBe('invalid_statement');
      expect(
        (await mailLink(owner, link.id, link.secret, ['nobody'])).body['code']
      ).toBe('invalid_identity');
      expect(
        (await mailLink(owner, link.id, link.secret, [])).body['code']
      ).toBe('invalid_identity');
      await store.updateLink(RELIC_ID, link.id, (row) => ({
        ...row,
        expiresAt: now,
      }));
      expect(await code(owner)).toBe('link_expired');
      await store.updateLink(RELIC_ID, link.id, (row) => ({
        ...row,
        revokedAt: now,
      }));
      expect(await code(owner)).toBe('link_revoked');
      expect(mailed).toEqual([]);
    });

    test('Send skips an address that stopped emails about the relik', async () => {
      const published = await publishSealed(owner);
      const link = await makeLink(owner, published, 'view');
      await store.putOptOut({
        relicId: RELIC_ID,
        addressHash: sha256('sam@example.com'),
        at: now,
      });
      const stopped = { email: 'sam@example.com', reason: 'stopped' };
      expect(
        (
          await mailLink(owner, link.id, link.secret, [
            'Sam@example.com',
            'lin@example.com',
          ])
        ).body
      ).toEqual({ sent: ['lin@example.com'], not_sent: [stopped] });
      expect(
        await mailLink(owner, link.id, link.secret, ['sam@example.com'])
      ).toMatchObject({ status: 200, body: { sent: [], not_sent: [stopped] } });
      expect(mailed.map((m) => m.to)).toEqual(['lin@example.com']);
    });

    for (const [how, end] of [
      [
        'turned off',
        (id: string) =>
          store.updateLink(RELIC_ID, id, (row) => ({ ...row, revokedAt: now })),
      ],
      [
        'expired',
        async (id: string) => {
          await store.updateLink(RELIC_ID, id, (row) => ({
            ...row,
            expiresAt: now + 5000,
          }));
          ahead = 5;
        },
      ],
    ] as const) {
      test(`a link ${how} during a batch goes to nobody after that`, async () => {
        const published = await publishSealed(owner);
        const link = await makeLink(owner, published, 'view');
        afterMail = () => end(link.id);
        expect(
          (
            await mailLink(owner, link.id, link.secret, [
              'lin@example.com',
              'sam@example.com',
            ])
          ).body
        ).toEqual({
          sent: ['lin@example.com'],
          not_sent: [{ email: 'sam@example.com', reason: 'link_ended' }],
        });
        expect(mailed.map((m) => m.to)).toEqual(['lin@example.com']);
      });
    }

    test('Send spends the owner\u2019s budget by address', async () => {
      const published = await publishSealed(owner);
      const link = await makeLink(owner, published, 'view');
      const invite = await openInvite(owner, 'ada@example.com');
      const to = (count: number) =>
        Array.from({ length: count }, (_, i) => `p${i}@example.com`);
      expect((await mailLink(owner, link.id, link.secret, to(4))).status).toBe(
        200
      );
      // Two more would pass the limit of five, so neither is sent.
      expect(
        (await mailLink(owner, link.id, link.secret, to(2))).body
      ).toMatchObject({ code: 'private_rate_limited' });
      expect((await mailInvite(owner, invite.id, invite.d)).status).toBe(200);
      expect((await mailInvite(owner, invite.id, invite.d)).body).toMatchObject(
        {
          code: 'private_rate_limited',
        }
      );
      expect(mailed).toHaveLength(5);
      ahead = 3601;
      expect((await mailLink(owner, link.id, link.secret)).status).toBe(200);
    });

    test('no link, invitation or secret reaches the log, the store or a refusal', async () => {
      const published = await publishSealed(owner);
      const link = await makeLink(owner, published, 'view');
      const other = await makeLink(owner, published, 'view');
      const invite = await openInvite(owner, 'ada@example.com');
      const secrets = [link.secret, other.secret, invite.d].flatMap((bytes) => [
        encodeBase64url(bytes),
        hex(bytes),
      ]);
      const before = await store.getLink(RELIC_ID, link.id);
      const said: string[] = [];
      const spies = (['log', 'info', 'warn', 'error'] as const).map((level) =>
        spyOn(console, level).mockImplementation((...args: unknown[]) => {
          said.push(args.map((arg) => Bun.inspect(arg)).join(' '));
        })
      );
      try {
        refused.add('gone@example.com');
        const some = await mailLink(owner, link.id, link.secret, [
          'gone@example.com',
          'lin@example.com',
        ]);
        expect(some.body).toEqual({
          sent: ['lin@example.com'],
          not_sent: [{ email: 'gone@example.com', reason: 'mail_failed' }],
        });
        const none = await mailLink(owner, link.id, link.secret, [
          'gone@example.com',
        ]);
        expect(none).toMatchObject({
          status: 503,
          body: { code: 'mail_failed' },
        });
        const wrong = await mailLink(owner, link.id, other.secret);
        expect(wrong.status).toBe(400);
        const invited = await mailInvite(owner, invite.id, invite.d);
        expect(invited.status).toBe(200);
        said.push(some.text, none.text, wrong.text, invited.text);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      const log = said.join('\n');
      const rows = held();
      // Both searches reach real content before they are trusted to find none.
      expect(log).toContain('link mail failed');
      expect(rows).toContain(link.id);
      expect(rows).toContain(invite.id);
      for (const secret of secrets) {
        expect(log).not.toContain(secret);
        expect(rows).not.toContain(secret);
      }
      expect(await store.getLink(RELIC_ID, link.id)).toEqual(before!);
    });

    test('Send mails an open invitation to its own address and nobody else', async () => {
      await publishSealed(owner);
      const invite = await openInvite(owner, 'ada@example.com');
      const other = await openInvite(owner, 'grace@example.com');
      expect((await mailInvite(owner, invite.id, other.d)).body).toMatchObject({
        code: 'invalid_statement',
        statement_check: 'secret',
      });
      const reader = await register('reader@example.com');
      expect((await mailInvite(reader, invite.id, invite.d)).body['code']).toBe(
        'owner_required'
      );
      expect((await mailInvite({}, invite.id, invite.d)).body['code']).toBe(
        'sign_in_required'
      );
      const elsewhere = { ...owner, origin: 'https://evil.example' };
      expect(
        (await mailInvite(elsewhere, invite.id, invite.d)).body['code']
      ).toBe('invalid_statement');
      expect(mailed).toEqual([]);
      expect((await mailInvite(owner, invite.id, invite.d)).body).toEqual({
        sent: ['ada@example.com'],
        not_sent: [],
      });
      expect(mailed.map((m) => m.to)).toEqual(['ada@example.com']);
      expect(mailed[0]!.mail.text).toContain(
        `${ORIGIN}/${RELIC_ID}?invite=${invite.id}#${inviteFragment(invite.d)}\n`
      );
      await store.updateInvite(RELIC_ID, invite.id, (row) => ({
        ...row,
        status: 'revoked',
      }));
      expect((await mailInvite(owner, invite.id, invite.d)).body['code']).toBe(
        'invite_revoked'
      );
      const past = await openInvite(owner, 'late@example.com', now);
      expect((await mailInvite(owner, past.id, past.d)).body['code']).toBe(
        'invite_expired'
      );
    });

    test('a link reaches its level and no higher, on every route', async () => {
      const published = await publishSealed(owner);
      await store.updateRelic(RELIC_ID, (row) => ({
        ...row,
        decisionsOpen: true,
      }));
      const links = {
        view: await makeLink(owner, published, 'view'),
        comment: await makeLink(owner, published, 'comment'),
        edit: await makeLink(owner, published, 'edit'),
      };
      const reader = await register('reader@example.com');
      const posted = await send(
        'POST',
        `/api/relics/${RELIC_ID}/comments`,
        { version: 1, ciphertext: encodeBase64url(randomBytes(40)) },
        { cookie: reader.cookie, proof: links.comment.proof }
      );
      expect(posted.status).toBe(201);
      const ids = {
        commentId: String(posted.body['comment_id']),
        linkId: links.edit.id,
      };
      const run = (call: RouteCall, proof: string | undefined) =>
        send(call.method, call.path(ids), call.body?.(reader), {
          cookie: reader.cookie,
          proof,
        });

      // One level down first, so nothing it needs has been changed yet.
      for (const [route, { need, call }] of Object.entries(LINK_ROUTES)) {
        const below = await run(
          call,
          need === 'view'
            ? encodeLinkProof(links.view.id, randomBytes(32))
            : links.view.proof
        );
        expect([route, below.body['code']]).toEqual([
          route,
          need === 'view' ? 'link_not_found' : 'level_required',
        ]);
      }
      // DELETE runs after PATCH, so the comment is still there for both.
      for (const [route, { need, call }] of Object.entries(LINK_ROUTES)) {
        const allowed = await run(call, links[need].proof);
        expect([
          route,
          Object.hasOwn(ACCESS_CODES, String(allowed.body['code'])),
        ]).toEqual([route, false]);
        expect([route, allowed.status < 500]).toEqual([route, true]);
      }

      const before = {
        row: await store.getRelic(RELIC_ID),
        grants: await store.listGrants(RELIC_ID),
        links: await store.listLinks(RELIC_ID),
      };
      for (const [route, call] of Object.entries(NEVER_BY_LINK)) {
        const refused = await run(call, links.edit.proof);
        expect([route, refused.status >= 400 && refused.status < 500]).toEqual([
          route,
          true,
        ]);
      }
      expect({
        row: await store.getRelic(RELIC_ID),
        grants: await store.listGrants(RELIC_ID),
        links: await store.listLinks(RELIC_ID),
      }).toEqual(before);
    });

    test('carrying saved values takes a person with edit access', async () => {
      const published = await publishSealed(owner);
      const link = await makeLink(owner, published, 'edit');
      const reader = await register('reader@example.com');
      const carry = (auth: Auth) =>
        send(
          'POST',
          `/api/relics/${RELIC_ID}/state/carry`,
          { version: 1, reset: 0, entries: [] },
          auth
        );
      expect(
        (await carry({ cookie: reader.cookie, proof: link.proof })).body['code']
      ).toBe('owner_required');

      await grantTo(owner, reader, published.versionKey);
      expect((await carry(reader)).body['code']).toBe('level_required');
      await setLevel(owner, reader.identityId as string, 'edit');
      expect((await carry(reader)).status).toBe(200);
    });

    test('below comment a link sees no comments and no addresses', async () => {
      const published = await publishSealed(owner);
      const view = await makeLink(owner, published, 'view');
      const saved = await send(
        'POST',
        `/api/relics/${RELIC_ID}/state`,
        stateWrite(owner),
        owner
      );
      expect(saved.status).toBe(200);
      const answers = [
        await send('GET', `/api/relics/${RELIC_ID}/access`, undefined, view),
        await send('POST', `/api/relics/${RELIC_ID}/links/open`, {}, view),
        await send('POST', `/api/relics/${RELIC_ID}/versions/1/key`, {}, view),
        await send('POST', `/api/relics/${RELIC_ID}/state/list`, {}, view),
      ];
      for (const answer of answers) {
        expect(answer.status).toBe(200);
        expect(answer.text).not.toContain('@example.com');
      }
      expect(answers[3]!.text).toContain('"author":null');
    });

    test('turning a link off refuses its next key, mint and comments', async () => {
      const published = await publishSealed(owner);
      const link = await makeLink(owner, published, 'comment');
      const other = await makeLink(owner, published, 'view');
      await revokeLink(owner, link.id);

      for (const [method, path, body] of [
        ['POST', '/versions/1/key', {}],
        ['POST', '/mint', { version: 1 }],
        ['GET', '/comments'],
        ['GET', '/access'],
      ] as const) {
        const answer = await send(
          method,
          `/api/relics/${RELIC_ID}${path}`,
          body,
          link
        );
        expect([path, answer.status, answer.body['code']]).toEqual([
          path,
          410,
          'link_revoked',
        ]);
      }
      expect(
        (
          await send(
            'POST',
            `/api/relics/${RELIC_ID}/mint`,
            { version: 1 },
            other
          )
        ).status
      ).toBe(200);
    });

    test('a client that would leave a live link out cannot open a version', async () => {
      const published = await publishSealed(owner);
      await makeLink(owner, published, 'view');
      const path = `/api/relics/${RELIC_ID}/republish`;
      const old = await send(
        'POST',
        path,
        republishBody(published.publishToken)
      );
      expect([old.status, old.body['code']]).toEqual([409, 'client_outdated']);
      expect((await store.getRelic(RELIC_ID))?.version).toBe(1);

      const current = await send('POST', path, {
        ...republishBody(published.publishToken),
        recipients: 2,
        base_version: 1,
      });
      expect(current.status).toBe(200);
      expect((await store.getRelic(RELIC_ID))?.version).toBe(2);
    });

    test('removing a person works while a version is open and unsealed', async () => {
      const published = await publishSealed(owner);
      const reader = await register('reader@example.com');
      await grantTo(owner, reader, published.versionKey);
      const opened = await send('POST', `/api/relics/${RELIC_ID}/republish`, {
        ...republishBody(published.publishToken),
        recipients: 2,
        base_version: 1,
      });
      expect(opened.status).toBe(200);

      const removed = await send(
        'POST',
        `/api/relics/${RELIC_ID}/revocations`,
        {
          attestation: await attest(owner, 'revoke', RELIC_ID, [
            {
              kind: 'revocation',
              statement: {
                at: now,
                grantee_identity_id: reader.identityId,
                owner_identity_id: owner.identityId,
                relic_id: RELIC_ID,
              },
            },
            {
              kind: 'republish',
              statement: {
                at: now,
                owner_identity_id: owner.identityId,
                previous_version: 1,
                reason: 'rekey',
                relic_id: RELIC_ID,
              },
            },
          ]),
          renderer_class: 'markdown',
          declared_size_bytes: 64,
          declared_ciphertext_bytes: encryptedSize(64),
        },
        owner
      );
      expect(removed.status).toBe(200);
      expect((removed.body['republish'] as Body)['version']).toBe(3);
      expect(
        (
          await send(
            'POST',
            `/api/relics/${RELIC_ID}/versions/1/key`,
            {},
            reader
          )
        ).status
      ).toBe(403);
    });

    test('a private relik with no expiry runs through grant, invite, settings, copy and delete', async () => {
      const published = await publishSealed(owner, { lifetime: 'never' });
      const expiry = async () => (await store.getRelic(RELIC_ID))?.expiresAt;
      expect(await expiry()).toBeUndefined();

      const reader = await register('reader@example.com');
      await grantTo(owner, reader, published.versionKey);

      const invite = await generateInviteKeyPair();
      const invited = await send(
        'POST',
        `/api/relics/${RELIC_ID}/grants`,
        {
          attestation: await attest(owner, 'grant', RELIC_ID, [
            {
              kind: 'invite',
              statement: {
                at: now,
                expires_at: now + 7 * DAY,
                invite_public_key: encodeBase64url(invite.publicKey),
                invited_email: 'ada@example.com',
                owner_identity_id: owner.identityId,
                relic_id: RELIC_ID,
                versions: [1],
              },
            },
          ]),
          wraps: [await wrap(invite.publicKey, published.versionKey, 1)],
        },
        owner
      );
      expect(invited.status).toBe(201);

      const settings = await send('POST', `/api/relics/${RELIC_ID}/settings`, {
        publish_token: published.publishToken,
        settings: { ttl_days: null, comments: false },
      });
      expect(settings.status).toBe(200);
      expect(await expiry()).toBeUndefined();

      const copyId = generateRelicId();
      const key = new Uint8Array(randomBytes(16));
      const content = new Uint8Array(randomBytes(100));
      const ciphertext = await encryptRelic({
        content,
        filename: 'a.bin',
        mimetype: 'application/octet-stream',
        key,
      });
      const copy: Body = {
        copy_id: copyId,
        version: 1,
        renderer_class: 'binary',
        declared_size_bytes: content.length,
        declared_ciphertext_bytes: ciphertext.length,
        ciphertext_sha256: sha256(ciphertext),
        key_commitment: await keyCommitment({
          relicId: copyId,
          version: 1,
          key,
        }),
        title: null,
        indexed: false,
        cover: null,
      };
      const created = await send(
        'POST',
        `/api/relics/${RELIC_ID}/public-copies`,
        {
          ...copy,
          attestation: await attest(owner, 'public_copy', RELIC_ID, [
            {
              kind: 'public_copy',
              statement: {
                at: now,
                body_sha256: await ownerPublishBodySha256(copy, 'attestation'),
                ciphertext_sha256: copy['ciphertext_sha256'],
                copy_id: copyId,
                key_commitment: copy['key_commitment'],
                owner_identity_id: owner.identityId,
                relic_id: RELIC_ID,
                version: 1,
              },
            },
          ]),
        },
        owner
      );
      expect(created.status).toBe(201);
      storage.put(copyId, ciphertext);
      const completed = await send(
        'POST',
        `/api/relics/${copyId}/complete`,
        {
          copy_token: created.body['copy_token'],
          key: encodeBase64url(key),
        },
        owner
      );
      expect(completed.status).toBe(200);
      expect((await store.getRelic(copyId))?.expiresAt).toBeUndefined();

      const deleted = await send(
        'POST',
        `/api/relics/${RELIC_ID}/delete`,
        {
          attestation: await attest(owner, 'delete', RELIC_ID, [
            {
              kind: 'delete',
              statement: {
                at: now,
                owner_identity_id: owner.identityId,
                relic_id: RELIC_ID,
                versions: 'all',
              },
            },
          ]),
        },
        owner
      );
      expect(deleted.status).toBe(200);
      expect(
        (await send('GET', `/api/relics/${RELIC_ID}/access`, undefined, owner))
          .status
      ).toBeGreaterThanOrEqual(400);
    });

    test('a level given on one version does not reach another', async () => {
      const published = await publishSealed(owner);
      const viewThenComment = await register('a@example.com');
      const commentThenView = await register('b@example.com');
      await claimInvite(owner, viewThenComment, [1], 'view');
      await claimInvite(owner, commentThenView, [1], 'comment');
      await sealVersionTwo(published, [
        owner,
        viewThenComment,
        commentThenView,
      ]);
      for (const [reader, level] of [
        [viewThenComment, 'comment'],
        [commentThenView, 'view'],
      ] as const) {
        await store.putGrant({
          ...grant(reader.identityId as string),
          ownerIdentityId: owner.identityId as string,
          versions: [2],
          level: levelRow(level),
        });
      }

      expect((await comment(viewThenComment, 1)).body['code']).toBe(
        'level_required'
      );
      expect((await comment(viewThenComment, 2)).status).toBe(201);
      expect((await comment(commentThenView, 1)).status).toBe(201);
      expect((await comment(commentThenView, 2)).body['code']).toBe(
        'level_required'
      );
    });

    test('saved values name their author only on versions read at comment level', async () => {
      const published = await publishSealed(owner);
      const view = await makeLink(owner, published, 'view');
      expect(
        (
          await send(
            'POST',
            `/api/relics/${RELIC_ID}/state`,
            stateWrite(owner),
            owner
          )
        ).status
      ).toBe(200);
      const reader = await register('reader@example.com');
      await sealVersionTwo(published, [owner, reader]);
      await store.putGrant({
        ...grant(reader.identityId as string),
        ownerIdentityId: owner.identityId as string,
        versions: [2],
      });

      const listed = await send(
        'POST',
        `/api/relics/${RELIC_ID}/state/list`,
        {},
        { cookie: reader.cookie, proof: view.proof }
      );
      expect(listed.status).toBe(200);
      expect((listed.body['epochs'] as unknown[]).length).toBe(1);
      expect(listed.text).not.toContain(owner.email);
      expect(listed.text).toContain('"author":null');
    });

    test('a view-only grant reads no signing request it is not named in', async () => {
      const published = await publishSealed(owner);
      const reader = await register('reader@example.com');
      await grantTo(owner, reader, published.versionKey);
      const requestId = encodeBase64url(Buffer.alloc(16, 7));
      await store.putSigningRequest(RELIC_ID, requestId, {
        statement: {
          at: now,
          ciphertext_sha256: 'a'.repeat(64),
          consent: 'relic/sign-consent/v1',
          content_mac: 'a'.repeat(64),
          layout_sha256: 'a'.repeat(64),
          order: 'parallel',
          owner_identity_id: owner.identityId,
          relic_id: RELIC_ID,
          request_id: requestId,
          require_opened: false,
          signer_id: owner.identityId,
          signers: [{ email: 'signer@example.com', identity_id: null }],
          version: 1,
        },
        signature: 'signature',
        signerKind: 'identity',
        signerId: owner.identityId as string,
        layoutCiphertext: 'layout',
        status: 'open',
        createdAt: now,
      });
      await store.updateRelic(RELIC_ID, (row) => ({
        ...row,
        signingOpen: { requestId, version: 1 },
      }));
      const read = () =>
        send('POST', `/api/relics/${RELIC_ID}/signing/read`, {}, reader);

      expect((await read()).text).toContain('signer@example.com');
      await setLevel(owner, reader.identityId as string, 'view');
      const viewed = await read();
      expect(viewed.status).toBe(403);
      expect(viewed.text).not.toContain('@example.com');
    });

    test('an editor who cannot read older values cannot hide them by carrying', async () => {
      const published = await publishSealed(owner);
      expect(
        (
          await send(
            'POST',
            `/api/relics/${RELIC_ID}/state`,
            stateWrite(owner),
            owner
          )
        ).status
      ).toBe(200);
      const editor = await register('editor@example.com');
      await sealVersionTwo(published, [owner, editor]);
      await store.putGrant({
        ...grant(editor.identityId as string),
        ownerIdentityId: owner.identityId as string,
        versions: [2],
        level: levelRow('edit'),
      });

      const carried = await send(
        'POST',
        `/api/relics/${RELIC_ID}/state/carry`,
        { version: 2, reset: 0, entries: [] },
        editor
      );
      expect(carried.status).toBe(200);
      const listed = await send(
        'POST',
        `/api/relics/${RELIC_ID}/state/list`,
        {},
        owner
      );
      expect(
        (listed.body['epochs'] as { epoch: number }[]).map((e) => e.epoch)
      ).toContain(1);
    });

    test('a signed-in reader opening a link gets the link wrap and no address', async () => {
      const published = await publishSealed(owner);
      const link = await makeLink(owner, published, 'view');
      const answer = await send(
        'POST',
        `/api/relics/${RELIC_ID}/versions/1/key`,
        {},
        { cookie: owner.cookie, proof: link.proof }
      );
      expect(answer.status).toBe(200);
      const [row] = await store.listLinks(RELIC_ID);
      expect((answer.body['wrap'] as Body)['recipient_key_id']).toBe(
        row!.kemKeyId
      );
      expect((answer.body['owner'] as Body)['email']).toBeNull();
    });

    test('a link submitted twice at once keeps the wraps of the one made', async () => {
      const published = await publishSealed(owner);
      const { body, link } = await linkRequest(owner, published, 'view');
      const putLink = store.putLink.bind(store);
      // The second submission runs whole while the first is about to store its row.
      store.putLink = async (row) => {
        store.putLink = putLink;
        expect((await createLinkWith(owner, body)).status).toBe(201);
        return putLink(row);
      };
      expect((await createLinkWith(owner, body)).status).toBe(400);
      expect(
        (await send('POST', `/api/relics/${RELIC_ID}/versions/1/key`, {}, link))
          .status
      ).toBe(200);
      expect((await createLinkWith(owner, body)).status).toBe(201);
      expect((await store.getRelic(RELIC_ID))?.linkIds).toEqual([link.id]);
    });

    test('a link a machine is still making cannot outlive the machine', async () => {
      const published = await publishSealed(owner);
      const { body } = await linkRequest(owner, published, 'view', 'device');
      const putLink = store.putLink.bind(store);
      store.putLink = async (row) => {
        store.putLink = putLink;
        expect((await revokeDevice(owner, published.deviceId)).status).toBe(
          200
        );
        return putLink(row);
      };
      const made = await createLinkWith(owner, body);
      expect(made.status).toBeGreaterThanOrEqual(400);
      const listed = await send(
        'POST',
        `/api/relics/${RELIC_ID}/links/list`,
        {},
        owner
      );
      expect(listed.body['links']).toEqual([]);
    });

    test('an upload landing after the lifetime became never is not erased early', async () => {
      await publishSealed(owner, {}, async (publishToken) => {
        const set = await send('POST', `/api/relics/${RELIC_ID}/settings`, {
          publish_token: publishToken,
          settings: { ttl_days: null },
        });
        expect(set.status).toBe(200);
      });
      const row = await store.getRelic(RELIC_ID);
      expect(row?.expiresAt).toBeUndefined();
      expect(storage.customTimeOf(RELIC_ID)).toBe(row!.privateErasureAt!);
    });

    test('a person with an edit link publishes a version everyone opens', async () => {
      const published = await publishSealed(owner);
      const viewer = await makeLink(owner, published, 'view');
      const link = await makeLink(owner, published, 'edit');
      const editor = await register('editor@example.com');

      const early = await openVersion(editor, 1, link.proof);
      expect(early.response.body['code']).toBe('level_required');
      expect((await joinToEdit(editor, link)).status).toBe(201);
      expect((await joinToEdit(editor, link)).status).toBe(201);
      expect(
        (await store.getLink(RELIC_ID, link.id))?.members.map((m) => m.email)
      ).toEqual([editor.email]);

      const opened = await openVersion(editor, 1, link.proof);
      expect(opened.response.status).toBe(200);
      const versionKey = randomBytes(16);
      const sealing = await sealBody(editor, opened, versionKey, link.proof);
      // A link editor reads the roster they wrap to, and no owner address.
      expect(sealing.roster.text).not.toContain(owner.email);
      expect((await complete(editor, sealing.body, link.proof)).status).toBe(
        200
      );
      const row = await store.getRelic(RELIC_ID);
      expect([row?.sealedVersion, row?.editorSealedVersion]).toEqual([2, 2]);

      const served = await send(
        'POST',
        `/api/relics/${RELIC_ID}/versions/2/key`,
        {},
        { proof: viewer.proof }
      );
      expect(served.status).toBe(200);
      expect(served.text).not.toContain(editor.email);
      expect(served.text).not.toContain(owner.email);
      const signerAnswer = served.body['signer'] as Body;
      expect(signerAnswer['kind']).toBe('editor');
      const ownerKeys = owner.keys as IdentityKeys;
      const editorKeys = editor.keys as IdentityKeys;
      expect(
        await verifyEditorAuthority({
          authority: signerAnswer['authority'],
          blocks: signerAnswer['blocks'] as unknown[],
          owner: {
            identityId: owner.identityId as string,
            kemPublicKey: ownerKeys.kemPublicKey,
            sigPublicKey: ownerKeys.sigPublicKey,
          },
          relicId: RELIC_ID,
          editor: {
            identityId: editor.identityId as string,
            kemPublicKey: editorKeys.kemPublicKey,
            sigPublicKey: editorKeys.sigPublicKey,
          },
          sealedAt: now,
        })
      ).toEqual({ blockedAt: undefined, restoredAt: [] });
      expect(
        (
          await send(
            'POST',
            `/api/relics/${RELIC_ID}/versions/2/key`,
            {},
            owner
          )
        ).status
      ).toBe(200);

      // The machine's next republish was made from the version before.
      const stale = await send('POST', `/api/relics/${RELIC_ID}/republish`, {
        ...republishBody(published.publishToken),
        recipients: 2,
        base_version: 1,
      });
      expect(stale.body['code']).toBe('version_moved');
    });

    test('a level lowered mid-upload refuses the seal', async () => {
      const published = await publishSealed(owner);
      const link = await makeLink(owner, published, 'edit');
      const editor = await register('editor@example.com');
      expect((await joinToEdit(editor, link)).status).toBe(201);
      const opened = await openVersion(editor, 1, link.proof);
      const sealing = await sealBody(
        editor,
        opened,
        randomBytes(16),
        link.proof
      );
      await setLevel(owner, link.id, 'comment', 'link');
      const refused = await complete(editor, sealing.body, link.proof);
      expect(refused.body['code']).toBe('level_required');
      expect((await store.getRelic(RELIC_ID))?.sealedVersion).toBe(1);
      expect(await store.getSeal(RELIC_ID, 2)).toBeUndefined();
    });

    test('a level lowered while the seal is written loses it', async () => {
      const published = await publishSealed(owner);
      const editor = await register('editor@example.com');
      await grantTo(owner, editor, published.versionKey);
      await setLevel(owner, editor.identityId as string, 'edit');
      const opened = await openVersion(editor, 1);
      const sealing = await sealBody(editor, opened, randomBytes(16));
      const putSeal = store.putSeal.bind(store);
      store.putSeal = async (row) => {
        // Past the level check, before the relik moves to the new version.
        await setLevel(owner, editor.identityId as string, 'comment');
        return putSeal(row);
      };
      const refused = await complete(editor, sealing.body);
      expect(refused.body['code']).toBe('recipients_changed');
      expect((await store.getRelic(RELIC_ID))?.sealedVersion).toBe(1);
      expect(await store.getSeal(RELIC_ID, 2)).toBeUndefined();
      expect(await store.listWraps(RELIC_ID, 2)).toEqual([]);
    });

    // Each change writes its row first and moves the relik's epoch after. The
    // seal's authority check runs before the write and its commit inside it.
    for (const change of [
      'a level on a person lowered',
      'a level on a link lowered',
      'a link turned off',
      'a person removed',
    ] as const) {
      test(`${change} never lets the editor version show`, async () => {
        const published = await publishSealed(owner);
        const link = await makeLink(owner, published, 'edit');
        const editor = await register('editor@example.com');
        const byLink = change.includes('link');
        if (byLink) {
          expect((await joinToEdit(editor, link)).status).toBe(201);
        } else {
          await grantTo(owner, editor, published.versionKey);
          await setLevel(owner, editor.identityId as string, 'edit');
        }
        const proof = byLink ? link.proof : undefined;
        const opened = await openVersion(editor, 1, proof);
        const sealing = await sealBody(editor, opened, randomBytes(16), proof);

        const written = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const pause = async <T>(result: T): Promise<T> => {
          written.resolve();
          await release.promise;
          return result;
        };
        const updateGrant = store.updateGrant.bind(store);
        const updateLink = store.updateLink.bind(store);
        const run = () =>
          change === 'a level on a person lowered'
            ? setLevel(owner, editor.identityId as string, 'comment')
            : change === 'a level on a link lowered'
              ? setLevel(owner, link.id, 'comment', 'link')
              : change === 'a link turned off'
                ? revokeLink(owner, link.id)
                : removePerson(owner, editor);
        const shown: number[] = [];
        const updateRelic = store.updateRelic.bind(store);
        store.updateRelic = async (id, mutate) => {
          const next = await updateRelic(id, mutate);
          if (next?.sealedVersion === 2) shown.push(2);
          return next;
        };
        let running: Promise<unknown> | undefined;
        const putSeal = store.putSeal.bind(store);
        store.putSeal = async (row) => {
          store.putSeal = putSeal;
          store.updateGrant = async (...args) => {
            store.updateGrant = updateGrant;
            return pause(await updateGrant(...args));
          };
          store.updateLink = async (...args) => {
            store.updateLink = updateLink;
            return pause(await updateLink(...args));
          };
          running = run();
          await written.promise;
          return putSeal(row);
        };
        const refused = await complete(editor, sealing.body, proof);
        release.resolve();
        await running;
        expect(refused.body['code']).toBe('recipients_changed');
        expect(shown).toEqual([]);
        expect((await store.getRelic(RELIC_ID))?.sealedVersion).toBe(1);
      });
    }

    test('a relik deleted while the seal is written keeps nothing of the version', async () => {
      const published = await publishSealed(owner);
      const editor = await register('editor@example.com');
      await grantTo(owner, editor, published.versionKey);
      await setLevel(owner, editor.identityId as string, 'edit');
      const opened = await openVersion(editor, 1);
      const sealing = await sealBody(editor, opened, randomBytes(16));
      const putSeal = store.putSeal.bind(store);
      store.putSeal = async (row) => {
        store.putSeal = putSeal;
        const deleted = await send(
          'POST',
          `/api/relics/${RELIC_ID}/delete`,
          {
            attestation: await attest(owner, 'delete', RELIC_ID, [
              {
                kind: 'delete',
                statement: {
                  at: now,
                  owner_identity_id: owner.identityId,
                  relic_id: RELIC_ID,
                  versions: 'all',
                },
              },
            ]),
          },
          owner
        );
        expect(deleted.status).toBe(200);
        return putSeal(row);
      };
      const refused = await complete(editor, sealing.body);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(await store.getSeal(RELIC_ID, 2)).toBeUndefined();
      expect((await store.getRelic(RELIC_ID))?.sealedVersion).not.toBe(2);
    });

    test('a failed unmark does not roll back a committed grant', async () => {
      const published = await publishSealed(owner);
      const editor = await register('editor@example.com');
      const markAuthority = store.markAuthority.bind(store);
      store.markAuthority = async (id, token, until) => {
        if (until === undefined) throw new Error('storage unavailable');
        return markAuthority(id, token, until);
      };
      await grantTo(owner, editor, published.versionKey);
      store.markAuthority = markAuthority;
      expect((await openVersion(editor, 1)).response.status).not.toBe(404);
      expect(
        (await store.getGrant(RELIC_ID, editor.identityId as string))?.revokedAt
      ).toBeUndefined();
      expect(
        await store.getGrant(RELIC_ID, editor.identityId as string)
      ).toBeDefined();
    });

    test('an upload cancelled while its seal is written does not go live', async () => {
      const published = await publishSealed(owner);
      const editor = await register('editor@example.com');
      await grantTo(owner, editor, published.versionKey);
      await setLevel(owner, editor.identityId as string, 'edit');
      const opened = await openVersion(editor, 1);
      const sealing = await sealBody(editor, opened, randomBytes(16));
      const putSeal = store.putSeal.bind(store);
      store.putSeal = async (row) => {
        store.putSeal = putSeal;
        const cancelled = await send(
          'POST',
          `/api/relics/${RELIC_ID}/edits/cancel`,
          { version: opened.version },
          editor
        );
        expect(cancelled.body).toEqual({ cancelled: true });
        return putSeal(row);
      };
      const refused = await complete(editor, sealing.body);
      expect(refused.body['code']).toBe('version_conflict');
      expect((await store.getRelic(RELIC_ID))?.sealedVersion).toBe(1);
    });

    test('a removed person added back by level publishes a version a link reader can check', async () => {
      const published = await publishSealed(owner);
      const viewer = await makeLink(owner, published, 'view');
      const link = await makeLink(owner, published, 'edit');
      const editor = await register('editor@example.com');
      await grantTo(owner, editor, published.versionKey);
      expect((await joinToEdit(editor, link)).status).toBe(201);
      await removePerson(owner, editor);
      // A plain grant names the address, so a link reader could not be shown it.
      const block = (await store.getRelic(RELIC_ID))?.editorBlocks?.[
        editor.identityId as string
      ];
      const later = Number(block?.statement['at']) + 1;
      await store.putGrant({
        ...grant(editor.identityId as string),
        ownerIdentityId: owner.identityId as string,
        versions: [1],
      });
      await store.updateGrant(
        RELIC_ID,
        editor.identityId as string,
        (current) => ({
          ...current,
          revokedAt: undefined,
          revocation: undefined,
          grantStatement: {
            statement: {
              at: later,
              fingerprint_typed: 'typed',
              grantee_email: editor.email,
              grantee_identity_id: editor.identityId,
              owner_identity_id: owner.identityId,
              relic_id: RELIC_ID,
              versions: [1],
            },
            identitySignature: 'signature',
          },
        })
      );
      const refusedOpen = await openVersion(editor, 1, link.proof);
      expect(refusedOpen.response.body['code']).toBe('level_required');

      const restoredAt = later;
      const statement = {
        at: restoredAt,
        level: 'comment' as const,
        owner_identity_id: owner.identityId as string,
        relic_id: RELIC_ID,
        subject_id: editor.identityId as string,
        subject_kind: 'identity' as const,
      };
      await store.updateGrant(
        RELIC_ID,
        editor.identityId as string,
        (current) => ({
          ...current,
          level: {
            ...levelRow('comment'),
            statement,
            identitySignature: 'pending',
          },
        })
      );
      const signature = await sign(
        owner.keys as IdentityKeys,
        'access_level',
        statement
      );
      await store.updateGrant(
        RELIC_ID,
        editor.identityId as string,
        (current) => ({
          ...current,
          level: { ...current.level!, identitySignature: signature },
        })
      );

      // The removal opened a rekey of the owner's that nothing here uploads.
      await send(
        'POST',
        `/api/relics/${RELIC_ID}/edits/cancel`,
        { version: 2 },
        owner
      );
      const current = (await store.getRelic(RELIC_ID))!.sealedVersion!;
      const opened = await openVersion(editor, current, link.proof);
      expect(opened.response.body['code']).toBeUndefined();
      const sealing = await sealBody(
        editor,
        opened,
        randomBytes(16),
        link.proof,
        restoredAt + 1
      );
      expect((await complete(editor, sealing.body, link.proof)).status).toBe(
        200
      );
      const served = await send(
        'POST',
        `/api/relics/${RELIC_ID}/versions/${opened.version}/key`,
        {},
        { proof: viewer.proof }
      );
      expect(served.status).toBe(200);
      expect(served.text).not.toContain(editor.email);
      const signerAnswer = served.body['signer'] as Body;
      const ownerKeys = owner.keys as IdentityKeys;
      const editorKeys = editor.keys as IdentityKeys;
      expect(
        await verifyEditorAuthority({
          authority: signerAnswer['authority'],
          blocks: signerAnswer['blocks'] as unknown[],
          owner: {
            identityId: owner.identityId as string,
            kemPublicKey: ownerKeys.kemPublicKey,
            sigPublicKey: ownerKeys.sigPublicKey,
          },
          relicId: RELIC_ID,
          editor: {
            identityId: editor.identityId as string,
            kemPublicKey: editorKeys.kemPublicKey,
            sigPublicKey: editorKeys.sigPublicKey,
          },
          sealedAt: restoredAt + 1,
        })
      ).toEqual({ blockedAt: restoredAt - 1, restoredAt: [restoredAt] });
    });

    test('an edit upload can only create its object', async () => {
      await publishSealed(owner);
      const opened = await openVersion(owner, 1);
      expect(opened.response.body['upload_headers']).toMatchObject({
        'x-goog-if-generation-match': '0',
      });
    });

    test('a seal dated past its link expiry is refused', async () => {
      const published = await publishSealed(owner);
      const expiresAt = now + 60_000;
      const link = await makeLink(owner, published, 'edit', expiresAt);
      const editor = await register('editor@example.com');
      expect((await joinToEdit(editor, link)).status).toBe(201);
      const opened = await openVersion(editor, 1, link.proof);
      const sealing = await sealBody(
        editor,
        opened,
        randomBytes(16),
        link.proof,
        expiresAt
      );
      const refused = await complete(editor, sealing.body, link.proof);
      expect([refused.body['code'], refused.body['seal_check']]).toEqual([
        'invalid_seal',
        'at',
      ]);
    });

    test('a link member carries no saved values while editing is switched off', async () => {
      const published = await publishSealed(owner);
      const link = await makeLink(owner, published, 'edit');
      const editor = await register('editor@example.com');
      expect((await joinToEdit(editor, link)).status).toBe(201);
      // Version 2, published through the link, so the link opens it.
      const opened = await openVersion(editor, 1, link.proof);
      const sealing = await sealBody(
        editor,
        opened,
        randomBytes(16),
        link.proof
      );
      expect((await complete(editor, sealing.body, link.proof)).status).toBe(
        200
      );
      app = createApp({
        store,
        storage,
        now: () => now,
        config: { ...DEFAULT_CONFIG, sharingLinks: [] },
      });
      const carried = await send(
        'POST',
        `/api/relics/${RELIC_ID}/state/carry`,
        { version: 2, reset: 0, entries: [] },
        { cookie: editor.cookie, proof: link.proof }
      );
      expect(carried.body['code']).toBe('level_required');
    });

    test('an edit that never commits leaves the published cover showing', async () => {
      const published = await publishSealed(owner);
      const image = randomBytes(32);
      const hash = createHash('sha256').update(image).digest('hex');
      expect(
        await store.putCover(
          RELIC_ID,
          {
            version: 1,
            sha256: hash,
            type: 'image/png',
            kind: 'markdown',
            bytes: image.byteLength,
            uploadedAt: now,
          },
          image
        )
      ).toBe('stored');
      await store.updateRelic(RELIC_ID, (row) => ({
        ...row,
        linkPreview: { title: 'Preview' },
      }));
      const cover = async () =>
        (await send('GET', `/${RELIC_ID}/cover/${hash}.png`)).status;
      const opened = await openVersion(owner, 1);
      expect(opened.response.status).toBe(200);
      expect(await cover()).toBe(200);
      await send(
        'POST',
        `/api/relics/${RELIC_ID}/edits/cancel`,
        { version: opened.version },
        owner
      );
      expect(await cover()).toBe(200);

      const editor = await register('editor@example.com');
      await grantTo(owner, editor, published.versionKey);
      await setLevel(owner, editor.identityId as string, 'edit');
      const next = await openVersion(editor, 1);
      const sealing = await sealBody(editor, next, randomBytes(16));
      expect((await complete(editor, sealing.body)).status).toBe(200);
      expect(await cover()).toBe(404);
      expect(await store.listCovers(RELIC_ID)).toEqual([]);
    });

    test('a republish an editor overtakes answers version_moved', async () => {
      const published = await publishSealed(owner);
      const editor = await register('editor@example.com');
      await grantTo(owner, editor, published.versionKey);
      await setLevel(owner, editor.identityId as string, 'edit');
      const beginVersion = store.beginVersion.bind(store);
      // The editor seals between the machine's check and its version.
      store.beginVersion = async (...args) => {
        store.beginVersion = beginVersion;
        const opened = await openVersion(editor, 1);
        const sealing = await sealBody(editor, opened, randomBytes(16));
        expect((await complete(editor, sealing.body)).status).toBe(200);
        return beginVersion(...args);
      };
      const raced = await send('POST', `/api/relics/${RELIC_ID}/republish`, {
        ...republishBody(published.publishToken),
        recipients: 2,
        base_version: 1,
      });
      expect([raced.status, raced.body['code']]).toEqual([
        409,
        'version_moved',
      ]);
      expect((await store.getRelic(RELIC_ID))?.version).toBe(2);
    });

    test('removing a person mid-upload blocks their seal and their link editing', async () => {
      const published = await publishSealed(owner);
      const link = await makeLink(owner, published, 'edit');
      const editor = await register('editor@example.com');
      await grantTo(owner, editor, published.versionKey);
      await setLevel(owner, editor.identityId as string, 'edit');
      expect((await joinToEdit(editor, link)).status).toBe(201);
      const opened = await openVersion(editor, 1, link.proof);
      const sealing = await sealBody(
        editor,
        opened,
        randomBytes(16),
        link.proof
      );
      await removePerson(owner, editor);
      const refused = await complete(editor, sealing.body, link.proof);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect((await store.getRelic(RELIC_ID))?.sealedVersion).toBe(1);
      const again = await openVersion(editor, 1, link.proof);
      expect(again.response.body['code']).toBe('level_required');
    });

    test('an editor waits for another upload, which its owner can cancel', async () => {
      const published = await publishSealed(owner);
      const first = await register('first@example.com');
      const second = await register('second@example.com');
      for (const who of [first, second]) {
        await grantTo(owner, who, published.versionKey);
        await setLevel(owner, who.identityId as string, 'edit');
      }
      const held = await openVersion(first, 1);
      expect(held.response.status).toBe(200);
      const waiting = await openVersion(second, 1);
      expect(waiting.response.body['code']).toBe('version_conflict');
      expect(waiting.response.body['retry_after_seconds']).toBeGreaterThan(0);
      expect((await openVersion(owner, 1)).response.status).toBe(200);

      const retried = await openVersion(first, 1);
      expect(retried.response.body['code']).toBe('version_conflict');
      const mine = await openVersion(owner, 1);
      expect(
        (
          await send(
            'POST',
            `/api/relics/${RELIC_ID}/edits/cancel`,
            { version: mine.version },
            owner
          )
        ).body
      ).toEqual({ cancelled: true });
      expect((await openVersion(second, 1)).response.status).toBe(200);
    });

    test('an old publisher and a new link cannot cross', async () => {
      const published = await publishSealed(owner);
      const path = `/api/relics/${RELIC_ID}/republish`;
      const first = await linkRequest(owner, published, 'view');
      const beginVersion = store.beginVersion.bind(store);
      // The link commits between the old client's check and its version.
      store.beginVersion = async (...args) => {
        store.beginVersion = beginVersion;
        expect((await createLinkWith(owner, first.body)).status).toBe(201);
        return beginVersion(...args);
      };
      const raced = await send(
        'POST',
        path,
        republishBody(published.publishToken)
      );
      expect(raced.status).toBe(409);
      expect((await store.getRelic(RELIC_ID))?.version).toBe(1);

      await revokeLink(owner, first.link.id);
      expect(
        (await send('POST', path, republishBody(published.publishToken))).status
      ).toBe(200);
      const late = await linkRequest(owner, published, 'view');
      const refused = await createLinkWith(owner, late.body);
      expect([refused.status, refused.body['code']]).toEqual([
        409,
        'version_conflict',
      ]);
    });
  });
}
