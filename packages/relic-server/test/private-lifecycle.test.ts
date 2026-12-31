import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import {
  attestationChallenge,
  decodeBase64url,
  deviceFingerprint,
  deviceIdOf,
  encodeBase64url,
  generateIdentityKeys,
  identityFingerprint,
  identityIdOf,
  kemKeyIdOf,
  signStatement,
  statementBytes,
  keyCommitment,
  unwrapVersionKey,
  wrapVersionKey,
  type IdentityKeys,
} from '@relic/format/private';
import {
  encryptedSize,
  generateRelicId,
  type RequestOptionsJSON,
} from '@relic/format';
import { createApp, type RelicApp } from '../src/app.ts';
import { removeWrapsUpTo, sweepWrapsFor } from '../src/private/access.ts';
import type { PrivateEnv } from '../src/private/context.ts';
import {
  verifyAttestation,
  verifyStoredAttestation,
} from '../src/private/attest.ts';
import { verifyAssertion } from '../src/webauthn.ts';
import { MemoryStorage } from '../src/storage.ts';
import { MemoryStore, type RelicStore } from '../src/store.ts';
import { fakeAuthenticator } from './fake-authenticator.ts';
import { fakeGcs, storeOn } from './fake-gcs.ts';
import { attestation, DAY, NOW, RELIC_ID, relic } from './private-fixtures.ts';

type FakeAuthenticator = Awaited<ReturnType<typeof fakeAuthenticator>>;

const ORIGIN = 'https://relic.example';
const RP = 'relic.example';
const PRF_FIRST = Buffer.from('relic/identity-prf/v1').toString('base64url');
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

let now = NOW;
let app: RelicApp;
let store: RelicStore;
let storage: MemoryStorage;

beforeEach(() => {
  now = NOW;
  store = new MemoryStore();
  storage = new MemoryStorage();
  app = createApp({ store, storage, now: () => now });
});

test('signing owner nonces on public reliks require the bound identity and sign is not public', async () => {
  const owner = await person('owner@example.com');
  const stranger = await person('stranger@example.com');
  await registerIdentity(owner);
  await registerIdentity(stranger);
  await store.putRelic(relic({ ownerIdentityId: owner.identityId as string }));
  for (const purpose of ['signing_request', 'signing_cancel']) {
    const allowed = await send(
      '/api/attest/nonce',
      post({ purpose, relic_id: RELIC_ID }, owner.cookie)
    );
    expect(allowed.status).toBe(200);
    const denied = await send(
      '/api/attest/nonce',
      post({ purpose, relic_id: RELIC_ID }, stranger.cookie)
    );
    expect(denied.status).toBe(403);
    expect(denied.body['code']).toBe('owner_required');
  }
  const sign = await send(
    '/api/attest/nonce',
    post({ purpose: 'sign', relic_id: RELIC_ID }, owner.cookie)
  );
  expect(sign.status).toBe(400);
  expect(sign.body['statement_check']).toBe('purpose');
});

test('paused signing nonce requests do not write a challenge', async () => {
  const owner = await person('owner@example.com');
  await registerIdentity(owner);
  await store.putRelic(relic({ ownerIdentityId: owner.identityId as string }));
  app = createApp({
    store,
    storage,
    now: () => now,
    config: { killSwitchEngaged: true },
  });
  const writes = spyOn(store, 'putWebauthnChallenge');
  try {
    for (const purpose of ['signing_request', 'signing_cancel']) {
      const response = await send(
        '/api/attest/nonce',
        post({ purpose, relic_id: RELIC_ID }, owner.cookie)
      );
      expect(response.status).toBe(503);
      expect(response.body['code']).toBe('service_paused');
    }
    expect(writes).not.toHaveBeenCalled();
  } finally {
    writes.mockRestore();
  }
});

test('fresh and stored signing attestations reject signed trailing data, while identity attestations keep their existing behavior', async () => {
  const owner = await person('owner@example.com');
  await registerIdentity(owner);
  await store.putRelic(relic({ ownerIdentityId: owner.identityId as string }));
  const keys = owner.keys as IdentityKeys;
  const identityId = owner.identityId as string;
  const digest = 'a'.repeat(64);
  const requestId = Buffer.alloc(16, 3).toString('base64url');
  const cases = [
    {
      purpose: 'signing_request',
      kind: 'signing_request',
      statement: {
        at: now,
        ciphertext_sha256: digest,
        consent: 'relic/sign-consent/v1',
        content_mac: digest,
        layout_sha256: digest,
        order: 'parallel',
        owner_identity_id: identityId,
        relic_id: RELIC_ID,
        request_id: requestId,
        require_opened: false,
        signer_id: identityId,
        signers: [{ email: owner.email, identity_id: null }],
        version: 1,
      },
    },
    {
      purpose: 'signing_cancel',
      kind: 'signing_cancel',
      statement: {
        at: now,
        owner_identity_id: identityId,
        relic_id: RELIC_ID,
        request_id: requestId,
        signer_id: identityId,
      },
    },
    {
      purpose: 'sign',
      kind: 'signature',
      statement: {
        at: now,
        ciphertext_sha256: digest,
        consent: 'relic/sign-consent/v1',
        content_mac: digest,
        mark_sha256: digest,
        opened_receipt_sha256: null,
        relic_id: RELIC_ID,
        request_id: requestId,
        request_sha256: digest,
        signer_email: owner.email,
        signer_identity_id: null,
        signer_index: 0,
        version: 1,
      },
    },
    {
      purpose: 'identity_bind',
      kind: 'identity_bind',
      statement: {
        at: now,
        credential_id: owner.auth.credentialId,
        identity_id: identityId,
      },
    },
  ] as const;
  const passkeys = await store.getPasskeys(owner.email);
  expect(passkeys).toBeDefined();
  for (const entry of cases) {
    const nonce = encodeBase64url(randomBytes(32));
    await store.putWebauthnChallenge({
      challengeHash: hex(
        new Uint8Array(createHash('sha256').update(nonce).digest())
      ),
      email: owner.email,
      purpose: 'attest',
      attestPurpose: entry.purpose,
      relicId: RELIC_ID,
      ...(entry.purpose === 'sign' ? { signingRequestId: requestId } : {}),
      expiresAt: now + 60_000,
    });
    const bytes = statementBytes(entry.kind, entry.statement as never);
    const challenge = encodeBase64url(
      await attestationChallenge(decodeBase64url(nonce), [bytes])
    );
    const base = await owner.auth.assert({ challenge, rpId: RP }, ORIGIN);
    const data = Buffer.concat([
      Buffer.from(base.response.authenticatorData, 'base64url'),
      Buffer.from([0xff]),
    ]);
    const signed = await owner.auth.resign({
      ...base,
      response: {
        ...base.response,
        authenticatorData: data.toString('base64url'),
      },
    });
    const { clientExtensionResults: _, ...credential } = signed;
    const identitySignature =
      entry.purpose === 'sign' ? '' : await signStatement(signer(keys), bytes);
    const bundle = {
      nonce,
      credential,
      statements: [
        {
          kind: entry.kind,
          statement: entry.statement,
          identity_signature: identitySignature,
        },
      ],
    };
    const privateEnv = {
      store,
      storage,
      now,
      config: app.config,
      assertPasskey: async () => {
        await verifyAssertion(credential, {
          challenge,
          origin: ORIGIN,
          rpId: RP,
          stored: {
            credentialId: owner.auth.credentialId,
            publicKeyJwk: owner.auth.publicJwk,
            alg: -7,
          },
          userHandle: 'dXNlcg',
        });
        return { ok: true as const, credentialId: owner.auth.credentialId };
      },
    } as never;
    const input = {
      bundle,
      purpose: entry.purpose,
      email: owner.email,
      passkeys,
      signerKey: () => keys.sigPublicKey,
      relicId: RELIC_ID,
      ...(entry.purpose === 'sign'
        ? { identityFree: true, signingRequestId: requestId }
        : {}),
    };
    const stored = {
      statements: [
        { kind: entry.kind, statement: entry.statement, identitySignature },
      ],
      nonce,
      credential,
      credentialId: owner.auth.credentialId,
      credentialPublicKeyJwk: owner.auth.publicJwk,
      credentialAlg: -7 as const,
      rpId: RP,
      origin: ORIGIN,
      verifiedAt: now,
    };
    if (entry.purpose === 'identity_bind') {
      await expect(verifyAttestation(privateEnv, input)).resolves.toBeDefined();
      expect(
        await verifyStoredAttestation(stored, () => keys.sigPublicKey)
      ).toBe(true);
    } else {
      await expect(verifyAttestation(privateEnv, input)).rejects.toMatchObject({
        code: 'invalid_passkey',
        options: { passkey_check: 'auth_data' },
      });
      expect(
        await verifyStoredAttestation(
          stored,
          () => keys.sigPublicKey,
          entry.purpose === 'sign'
        )
      ).toBe(false);
    }
  }
});

/** A signed-in person: a passkey, a session, and a fresh identity when wanted. */
interface Person {
  readonly email: string;
  readonly auth: FakeAuthenticator;
  readonly cookie: string;
  keys?: IdentityKeys;
  identityId?: string;
}

async function person(email: string): Promise<Person> {
  const auth = await fakeAuthenticator({ hasPrf: true });
  // A passkey made with prf requested, as the registration path does.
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
    tokenHash: hex(new Uint8Array(createHash('sha256').update(token).digest())),
    email,
    createdAt: now,
    expiresAt: now + 30 * DAY,
    via: 'passkey',
  });
  return { email, auth, cookie: `relic_session=${token}` };
}

function req(
  path: string,
  init: RequestInit & { cookie?: string } = {}
): Request {
  const headers = new Headers(init.headers);
  headers.set('x-forwarded-for', '198.51.100.30, 130.211.0.1');
  if (init.cookie !== undefined) headers.set('cookie', init.cookie);
  return new Request(`https://relic.example${path}`, { ...init, headers });
}

function post(
  body: unknown,
  cookie?: string
): RequestInit & { cookie?: string } {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...(cookie === undefined ? {} : { cookie }),
  };
}

type TestResponse = { status: number; body: Record<string, unknown> };

async function send(
  path: string,
  init: RequestInit & { cookie?: string } = {}
): Promise<TestResponse> {
  const response = await app.fetch(req(path, init));
  const text = await response.text();
  return {
    status: response.status,
    body:
      text.length === 0 ? {} : (JSON.parse(text) as Record<string, unknown>),
  };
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

/** Makes the person's identity keys and registers the identity over the API. */
async function registerIdentity(who: Person): Promise<void> {
  const keys = await generateIdentityKeys();
  who.keys = keys;
  who.identityId = await identityIdOf(keys.kemPublicKey, keys.sigPublicKey);
  const statement = {
    at: now,
    email: who.email,
    identity_id: who.identityId,
    kem_public_key: encodeBase64url(keys.kemPublicKey),
    replaces: null,
    sig_public_key: encodeBase64url(keys.sigPublicKey),
  };
  const attestation = await attest(who, 'identity_register', undefined, [
    { kind: 'identity_register', statement, sign: false },
  ]);
  const response = await send(
    '/api/identity',
    post(
      {
        attestation,
        encrypted_bundle: encodeBase64url(randomBytes(64)),
        replace: false,
      },
      who.cookie
    )
  );
  expect({ status: response.status, code: response.body['code'] }).toEqual({
    status: 201,
    code: undefined,
  });
}

/**
 * A WebAuthn assertion over the statements, through the real nonce route.
 * `sign: false` means the statement names its own key and is signed here by
 * the caller's identity key, which is the registration case.
 */
async function attest(
  who: Person,
  purpose: string,
  relicId: string | undefined,
  statements: {
    kind: string;
    statement: Record<string, unknown>;
    sign?: boolean;
  }[]
): Promise<Record<string, unknown>> {
  const nonceResponse = await send(
    '/api/attest/nonce',
    post(
      relicId === undefined ? { purpose } : { purpose, relic_id: relicId },
      who.cookie
    )
  );
  expect(nonceResponse.status).toBe(200);
  const nonce = nonceResponse.body['nonce'] as string;
  const bytes = statements.map((s) =>
    statementBytes(s.kind as never, s.statement as never)
  );
  const challenge = encodeBase64url(
    await attestationChallenge(decodeBase64url(nonce), bytes)
  );
  const credential = await who.auth.assert(
    {
      challenge,
      rpId: RP,
      timeout: 300_000,
      userVerification: 'required',
      allowCredentials: [{ type: 'public-key', id: who.auth.credentialId }],
      extensions: { prf: { eval: { first: PRF_FIRST } } },
    } as RequestOptionsJSON,
    ORIGIN
  );
  const signed = [];
  for (let i = 0; i < statements.length; i++) {
    const s = statements[i] as (typeof statements)[number];
    const signature =
      s.sign === false
        ? await signStatement(
            signer(who.keys as IdentityKeys),
            bytes[i] as Uint8Array
          )
        : await signStatement(
            signer(who.keys as IdentityKeys),
            bytes[i] as Uint8Array
          );
    signed.push({
      kind: s.kind,
      statement: s.statement,
      identity_signature: signature,
    });
  }
  // The browser serializer omits clientExtensionResults (plan 4.4), so the PRF output never reaches the server.
  const { clientExtensionResults: _prfOutput, ...wire } =
    credential as unknown as Record<string, unknown>;
  return { nonce, statements: signed, credential: wire };
}

/** Device enrollment and approval by the owner, through the API. */
async function certifyDevice(
  owner: Person
): Promise<{ keys: IdentityKeys; deviceId: string }> {
  const keys = await generateIdentityKeys();
  const deviceId = await deviceIdOf(keys.kemPublicKey, keys.sigPublicKey);
  const label = 'laptop';
  const proofStatement = { at: now, device_id: deviceId, label };
  const proofSignature = await signStatement(
    signer(keys),
    statementBytes('device_enroll', proofStatement as never)
  );
  const enrolled = await send(
    '/api/devices/enrollments',
    post({
      kem_public_key: encodeBase64url(keys.kemPublicKey),
      sig_public_key: encodeBase64url(keys.sigPublicKey),
      label,
      backend: 'file',
      proof: { statement: proofStatement, signature: proofSignature },
    })
  );
  expect(enrolled.status).toBe(201);
  const enrollmentId = String(enrolled.body['enrollment_id']);
  const certStatement = {
    at: now,
    device_fingerprint_typed: await deviceFingerprint(deviceId),
    device_id: deviceId,
    kem_public_key: encodeBase64url(keys.kemPublicKey),
    label,
    not_after: now + 365 * DAY,
    owner_identity_id: owner.identityId,
    sig_public_key: encodeBase64url(keys.sigPublicKey),
  };
  const attestation = await attest(owner, 'device_approve', undefined, [
    { kind: 'device_cert', statement: certStatement },
  ]);
  const approved = await send(
    `/api/devices/enrollments/${enrollmentId}/approve`,
    post({ attestation }, owner.cookie)
  );
  expect(approved.status).toBe(200);
  return { keys, deviceId };
}

/** One saved-value document, for the deletes that must take it. */
async function seedState(epoch: number): Promise<void> {
  await store.mergeState(RELIC_ID, epoch, () => ({
    relicId: RELIC_ID,
    epoch,
    rev: 1,
    complete: true,
    entries: {},
  }));
}

/**
 * A private relic published by the owner's device and sealed at version 1,
 * with the owner and the device as its recipients.
 */
async function sealedPrivateRelic(
  owner: Person,
  beforeSeal?: (publishToken: string) => Promise<void>
): Promise<{
  deviceKeys: IdentityKeys;
  deviceId: string;
  versionKey: Uint8Array;
  digest: string;
  publishToken: string;
}> {
  const { keys: deviceKeys, deviceId } = await certifyDevice(owner);
  const content = randomBytes(64);
  const challenge = await send('/api/challenge', { method: 'POST' });
  const nonce = challenge.body['challenge_nonce'] as string;
  const publish = {
    challenge_nonce: nonce,
    relic_id: RELIC_ID,
    renderer_class: 'markdown',
    publishing_client: 'relic-test/1',
    access: 'private',
    declared_size_bytes: content.byteLength,
    declared_ciphertext_bytes: encryptedSize(content.byteLength),
  };
  const deviceAuth = {
    device_id: deviceId,
    nonce,
    at: now,
    signature: await signStatement(
      signer(deviceKeys),
      statementBytes('private_publish', {
        at: now,
        challenge_nonce: nonce,
        device_id: deviceId,
        relic_id: RELIC_ID,
        ttl_days: null,
      } as never)
    ),
  };
  const granted = await send(
    '/api/grant',
    post({ ...publish, device_auth: deviceAuth })
  );
  expect(granted.status).toBe(200);
  expect(granted.body['access']).toBe('private');
  expect(granted.body['access_epoch']).toBe(0);

  // The owner's store-side bytes, as the browser or the MCP would upload them.
  storage.put(RELIC_ID, content);
  if (beforeSeal !== undefined)
    await beforeSeal(granted.body['publish_token'] as string);
  const digest = hex(
    new Uint8Array(createHash('sha256').update(content).digest())
  );
  const versionKey = randomBytes(16);
  const owner32 = owner.keys as IdentityKeys;
  const ownerRecord = await store.getIdentity(owner.identityId as string);
  const recipients = [
    ownerRecord!.kemKeyId,
    await deviceKeyId(deviceKeys),
  ].sort();
  const sealStatement = {
    access_epoch: 0,
    at: now,
    ciphertext_sha256: digest,
    key_commitment: await keyCommitment({
      relicId: RELIC_ID,
      version: 1,
      key: versionKey,
    }),
    owner_epoch: ownerRecord!.recipientsEpoch,
    recipient_key_ids: recipients,
    relic_id: RELIC_ID,
    signer_id: deviceId,
    version: 1,
  };
  const wraps = [
    await wrap(owner32.kemPublicKey, versionKey, 1),
    await wrap(deviceKeys.kemPublicKey, versionKey, 1),
  ];
  const sealed = await send(
    `/api/relics/${RELIC_ID}/complete`,
    post({
      seal: {
        statement: sealStatement,
        signature: await signStatement(
          signer(deviceKeys),
          statementBytes('seal', sealStatement as never)
        ),
        signer_kind: 'device',
      },
      wraps,
    })
  );
  expect(sealed.status).toBe(200);
  return {
    deviceKeys,
    deviceId,
    versionKey,
    digest,
    publishToken: granted.body['publish_token'] as string,
  };
}

async function deviceKeyId(keys: IdentityKeys): Promise<string> {
  return hex(await kemKeyIdOf(keys.kemPublicKey));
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

describe("a private relik: publish, seal and the owner's own read", () => {
  test('remembered unlock requires current access and survives a new session', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    await sealedPrivateRelic(owner);
    const path = `/api/relics/${RELIC_ID}/read-resume`;
    const request = (
      cookie: string | undefined,
      credentialId = owner.auth.credentialId,
      origin = ORIGIN,
      version = 1
    ) =>
      req(path, {
        ...post({ version, credential_id: credentialId }, cookie),
        headers: { 'content-type': 'application/json', origin },
      });
    const first = await app.fetch(request(owner.cookie));
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    const firstBody = (await first.json()) as {
      seed: string;
      expires_at: string;
    };
    expect(decodeBase64url(firstBody.seed)).toHaveLength(32);

    const token = encodeBase64url(randomBytes(32));
    await store.putSession({
      tokenHash: hex(
        new Uint8Array(createHash('sha256').update(token).digest())
      ),
      email: owner.email,
      createdAt: now,
      expiresAt: now + DAY,
      via: 'code',
    });
    const renewed = await app.fetch(request(`relic_session=${token}`));
    expect(renewed.status).toBe(200);
    expect(await renewed.json()).toEqual(firstBody);
    expect((await app.fetch(request(undefined))).status).toBe(401);
    expect(
      (
        await app.fetch(
          request(owner.cookie, owner.auth.credentialId, 'https://evil.example')
        )
      ).status
    ).toBe(400);
    expect((await app.fetch(request(owner.cookie, 'unknown'))).status).toBe(
      403
    );
    expect(
      (
        await app.fetch(
          request(owner.cookie, owner.auth.credentialId, ORIGIN, 2)
        )
      ).status
    ).toBe(409);

    const other = await person('other@example.com');
    await registerIdentity(other);
    expect(
      (await app.fetch(request(other.cookie, other.auth.credentialId))).status
    ).toBe(403);
    await store.updatePasskeys(owner.email, (record) => ({
      ...record,
      credentials: [],
    }));
    expect((await app.fetch(request(owner.cookie))).status).toBe(403);
    const row = await store.getRelic(RELIC_ID);
    await store.putRelic({ ...row!, expiresAt: now });
    expect((await app.fetch(request(owner.cookie))).status).toBe(410);
  });

  test('the identity seed is one per passkey and needs a live session', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const request = (
      cookie: string | undefined,
      credentialId = owner.auth.credentialId,
      origin = ORIGIN
    ) =>
      req('/api/identity/read-resume', {
        ...post({ credential_id: credentialId }, cookie),
        headers: { 'content-type': 'application/json', origin },
      });
    const first = await app.fetch(request(owner.cookie));
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    const { seed } = (await first.json()) as { seed: string };
    expect(decodeBase64url(seed)).toHaveLength(32);

    // A later session gets the same seed, so the saved unlock keeps working.
    const token = encodeBase64url(randomBytes(32));
    await store.putSession({
      tokenHash: hex(
        new Uint8Array(createHash('sha256').update(token).digest())
      ),
      email: owner.email,
      createdAt: now,
      expiresAt: now + DAY,
      via: 'code',
    });
    const renewed = await app.fetch(request(`relic_session=${token}`));
    expect(await renewed.json()).toEqual({ seed });
    now += 2 * DAY;
    expect((await app.fetch(request(`relic_session=${token}`))).status).toBe(
      401
    );
    expect((await app.fetch(request(undefined))).status).toBe(401);

    expect(
      (
        await app.fetch(
          request(owner.cookie, owner.auth.credentialId, 'https://evil.example')
        )
      ).status
    ).toBe(400);
    const refusal = async (response: Response) => [
      response.status,
      ((await response.json()) as { code: string }).code,
    ];
    // A passkey the identity does not hold is its own refusal: the browser
    // drops the unlock that passkey made and asks for a tap.
    const stale = [409, 'passkey_not_bound'];
    expect(
      await refusal(await app.fetch(request(owner.cookie, 'unknown')))
    ).toEqual(stale);
    const other = await person('other@example.com');
    await registerIdentity(other);
    expect(await refusal(await app.fetch(request(other.cookie)))).toEqual(
      stale
    );
    const theirs = await app.fetch(
      request(other.cookie, other.auth.credentialId)
    );
    expect(((await theirs.json()) as { seed: string }).seed).not.toBe(seed);

    await store.updatePasskeys(owner.email, (record) => ({
      ...record,
      credentials: [],
    }));
    expect(await refusal(await app.fetch(request(owner.cookie)))).toEqual(
      stale
    );
  });

  test('the identity seed is rate limited before the session and before any key read', async () => {
    const budget = (limit: number) => ({ limit, windowSeconds: 3600 });
    const limited = async (account: number, ip: number) => {
      store = new MemoryStore();
      app = createApp({
        store,
        storage,
        now: () => now,
        config: {
          resumeRateLimit: budget(account),
          resumeIpRateLimit: budget(ip),
        },
      });
      const owner = await person('owner@example.com');
      await registerIdentity(owner);
      return () =>
        app.fetch(
          req('/api/identity/read-resume', {
            ...post({ credential_id: owner.auth.credentialId }, owner.cookie),
            headers: {
              'content-type': 'application/json',
              origin: ORIGIN,
              cookie: owner.cookie,
            },
          })
        );
    };

    for (const [account, ip, sessionRead] of [
      [1, 100, true],
      [100, 1, false],
    ] as const) {
      const resume = await limited(account, ip);
      expect((await resume()).status).toBe(200);
      const sessions = spyOn(store, 'getSession');
      const passkeys = spyOn(store, 'getPasskeys');
      const keys = spyOn(store, 'unsubscribeKey');
      const refused = await resume();
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(sessions.mock.calls.length > 0).toBe(sessionRead);
      expect(passkeys).not.toHaveBeenCalled();
      expect(keys).not.toHaveBeenCalled();
    }
  });

  test('the identity seed stops reading an oversized body', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    let pulled = 0;
    const chunk = new TextEncoder().encode('x'.repeat(1024));
    const head = new TextEncoder().encode(
      `{"credential_id":"${owner.auth.credentialId}","ignored":"`
    );
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled === 1) controller.enqueue(head);
        else if (pulled <= 1024) controller.enqueue(chunk);
        else {
          controller.enqueue(new TextEncoder().encode('"}'));
          controller.close();
        }
      },
    });
    const response = await app.fetch(
      req('/api/identity/read-resume', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: ORIGIN,
          cookie: owner.cookie,
        },
        body,
      })
    );
    expect(response.status).toBe(400);
    expect(pulled).toBeLessThan(20);
  });

  test('a pending upload sealed after shortening keeps its original erasure time', async () => {
    class StrictStorage extends MemoryStorage {
      override async setCustomTime(id: string, time: number): Promise<void> {
        const previous = this.customTimeOf(id);
        if (previous !== undefined && time < previous)
          throw new Error('customTime cannot move earlier');
        return super.setCustomTime(id, time);
      }
    }
    storage = new StrictStorage();
    app = createApp({ store, storage, now: () => now });
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    let original = 0;
    await sealedPrivateRelic(owner, async (token) => {
      original = (await store.getRelic(RELIC_ID))?.expiresAt as number;
      await storage.setCustomTime(RELIC_ID, original);
      expect(original).toBe(now + 30 * DAY);
      await expect(storage.setCustomTime(RELIC_ID, now + DAY)).rejects.toThrow(
        'cannot move earlier'
      );
      const changed = await send(
        `/api/relics/${RELIC_ID}/settings`,
        post({ publish_token: token, settings: { ttl_days: 1 } })
      );
      expect(changed.status).toBe(200);
    });
    expect(storage.customTimeOf(RELIC_ID)).toBe(original);
    expect((await store.getRelic(RELIC_ID))?.expiresAt).toBe(now + DAY);
    now += 2 * DAY;
    expect(
      (
        await send(
          `/api/relics/${RELIC_ID}/mint`,
          post({ version: 1 }, owner.cookie)
        )
      ).body['code']
    ).toBe('relic_expired');
  });

  test('the seal stores the wraps, sets the ciphertext customTime, and the owner can read the key', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const sealed = await sealedPrivateRelic(owner);

    const key = await send(
      `/api/relics/${RELIC_ID}/versions/1/key`,
      post({}, owner.cookie)
    );
    expect(key.status).toBe(200);
    expect(key.body['version']).toBe(1);
    expect(typeof (key.body['wrap'] as Record<string, unknown>)['enc']).toBe(
      'string'
    );
    const firstReceipt = (await store.listReceipts(RELIC_ID, 1)).find(
      (receipt) => receipt.kind === 'served'
    );
    expect(firstReceipt).toEqual({
      version: 1,
      identityId: owner.identityId as string,
      kind: 'served',
      at: now,
    });
    now += 1000;
    app = createApp({ store, storage, now: () => now });
    const again = await send(
      `/api/relics/${RELIC_ID}/versions/1/key`,
      post({}, owner.cookie)
    );
    expect(again.status).toBe(200);
    expect(await store.listReceipts(RELIC_ID, 1)).toEqual([firstReceipt!]);

    expect(storage.customTimeOf(RELIC_ID)).toBe(
      (await store.getRelic(RELIC_ID))!.expiresAt
    );
    expect(sealed.digest).toHaveLength(64);
  });

  test('a grant against a version that is no longer the sealed one is refused and leaves nothing behind', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    await sealedPrivateRelic(owner);
    const reader = await person('reader@example.com');
    await registerIdentity(reader);

    // Version 2 is opened but never sealed, so version 1 stays the sealed one
    // and a grant that names only version 2 cannot land.
    const bogus = await attest(owner, 'grant', RELIC_ID, [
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
          versions: [2],
        },
      },
    ]);
    const refused = await send(
      `/api/relics/${RELIC_ID}/grants`,
      post(
        {
          attestation: bogus,
          wraps: [],
        },
        owner.cookie
      )
    );
    expect(refused.status).toBe(409);
    expect(refused.body['code']).toBe('private_seal_required');
    expect(
      await store.getGrant(RELIC_ID, reader.identityId as string)
    ).toBeUndefined();
    expect(await store.listWraps(RELIC_ID, 2)).toHaveLength(0);
  });
});

describe('grant, offline re-verification, revocation and key refusal', () => {
  test('shortened expiry closes private comment reads and writes for a grantee', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const sealed = await sealedPrivateRelic(owner);
    const reader = await person('reader@example.com');
    await registerIdentity(reader);
    const readerRecord = (await store.getIdentity(
      reader.identityId as string
    ))!;
    const proof = await attest(owner, 'grant', RELIC_ID, [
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
    ]);
    expect(
      (
        await send(
          `/api/relics/${RELIC_ID}/grants`,
          post(
            {
              attestation: proof,
              wraps: [
                await wrap(
                  decodeBase64url(readerRecord.kemPublicKey),
                  sealed.versionKey,
                  1
                ),
              ],
            },
            owner.cookie
          )
        )
      ).status
    ).toBe(201);
    const created = await send(
      `/api/relics/${RELIC_ID}/comments`,
      post({ ciphertext: 'YWJjZA', version: 1 }, reader.cookie)
    );
    expect(created.status).toBe(201);
    expect(
      (
        await send(`/api/relics/${RELIC_ID}/comments`, {
          cookie: reader.cookie,
        })
      ).status
    ).toBe(200);
    expect(
      (
        await send(
          `/api/relics/${RELIC_ID}/settings`,
          post({
            publish_token: sealed.publishToken,
            settings: { ttl_days: 1 },
          })
        )
      ).status
    ).toBe(200);
    now += 2 * DAY;
    const get = await send(`/api/relics/${RELIC_ID}/comments`, {
      cookie: reader.cookie,
    });
    expect(get.status).toBe(410);
    expect(get.body['code']).toBe('relic_expired');
    expect(
      (
        await send(
          `/api/relics/${RELIC_ID}/comments`,
          post({ ciphertext: 'YWJjZA', version: 1 }, reader.cookie)
        )
      ).body['code']
    ).toBe('relic_expired');
    const commentId = created.body['comment_id'] as string;
    expect(
      (
        await send(`/api/relics/${RELIC_ID}/comments/${commentId}`, {
          ...post({ ciphertext: 'ZWZnaA' }, reader.cookie),
          method: 'PATCH',
        })
      ).body['code']
    ).toBe('relic_expired');
  });

  test('a grant wraps the reader, re-verifies from the stored bytes alone, and revocation cuts access at once', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const sealed = await sealedPrivateRelic(owner);
    const reader = await person('reader@example.com');
    await registerIdentity(reader);
    const readerKeyId = (await store.getIdentity(reader.identityId as string))!
      .kemKeyId;
    const readerKem = (await store.getIdentity(reader.identityId as string))!
      .kemPublicKey;

    const attestation = await attest(owner, 'grant', RELIC_ID, [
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
    ]);
    const granted = await send(
      `/api/relics/${RELIC_ID}/grants`,
      post(
        {
          attestation,
          wraps: [await wrap(decodeBase64url(readerKem), sealed.versionKey, 1)],
        },
        owner.cookie
      )
    );
    expect(granted.status).toBe(201);

    // The stored grant verifies from its own bytes, with only the owner's key.
    const stored = await store.getGrant(RELIC_ID, reader.identityId as string);
    expect(stored).toBeDefined();
    const ownerSig = decodeBase64url(
      (await store.getIdentity(owner.identityId as string))!.sigPublicKey
    );
    expect(
      await verifyStoredAttestation(stored!.attestation, () => ownerSig)
    ).toBe(true);

    // The reader opens version 1, and the key fetch and the mint both work.
    const readerKey = await send(
      `/api/relics/${RELIC_ID}/versions/1/key`,
      post({}, reader.cookie)
    );
    expect(readerKey.status).toBe(200);
    expect(await store.getWrap(RELIC_ID, 1, readerKeyId)).toBeDefined();
    const minted = await send(
      `/api/relics/${RELIC_ID}/mint`,
      post({ version: 1 }, reader.cookie)
    );
    expect(minted.status).toBe(200);
    const resume = () =>
      app.fetch(
        req(`/api/relics/${RELIC_ID}/read-resume`, {
          ...post(
            { version: 1, credential_id: reader.auth.credentialId },
            reader.cookie
          ),
          headers: { 'content-type': 'application/json', origin: ORIGIN },
        })
      );
    expect((await resume()).status).toBe(200);

    // Revoke: the reader's wrap is gone, and both key fetch and mint refuse at once.
    const revocation = await attest(owner, 'revoke', RELIC_ID, [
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
    ]);
    const revoked = await send(
      `/api/relics/${RELIC_ID}/revocations`,
      post(
        {
          attestation: revocation,
          renderer_class: 'markdown',
          declared_size_bytes: 64,
          declared_ciphertext_bytes: encryptedSize(64),
        },
        owner.cookie
      )
    );
    expect(revoked.status).toBe(200);
    expect(revoked.body['revoked_identity_id']).toBe(reader.identityId);
    const republish = revoked.body['republish'] as Record<string, unknown>;
    expect(republish['version']).toBe(2);
    expect(String(republish['upload_url'])).toContain('upload');

    expect(await store.getWrap(RELIC_ID, 1, readerKeyId)).toBeUndefined();
    const denied = await send(
      `/api/relics/${RELIC_ID}/versions/1/key`,
      post({}, reader.cookie)
    );
    expect(denied.status).toBe(403);
    const deniedMint = await send(
      `/api/relics/${RELIC_ID}/mint`,
      post({ version: 1 }, reader.cookie)
    );
    expect(deniedMint.status).toBe(403);
    expect((await resume()).status).toBe(403);
    // The identity seed is not tied to a relik. The refusals above keep it shut.
    const identityResume = await app.fetch(
      req('/api/identity/read-resume', {
        ...post({ credential_id: reader.auth.credentialId }, reader.cookie),
        headers: { 'content-type': 'application/json', origin: ORIGIN },
      })
    );
    expect(identityResume.status).toBe(200);

    // The owner's upload grant for the open version re-issues after expiry.
    const reissued = await send(
      `/api/relics/${RELIC_ID}/versions/2/upload-grant`,
      post({}, owner.cookie)
    );
    expect(reissued.status).toBe(200);
    expect(String(reissued.body['upload_url'])).toBeDefined();
  });
});

describe('owner hard delete', () => {
  test('removes the row, wraps, seals and objects, leaves an id-only tombstone, and keeps the access log', async () => {
    const fake = fakeGcs();
    store = storeOn(fake);
    app = createApp({ store, storage, now: () => now });
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const sealed = await sealedPrivateRelic(owner);
    expect(
      (
        await send(
          `/api/relics/${RELIC_ID}/settings`,
          post({
            publish_token: sealed.publishToken,
            settings: { comments: false },
          })
        )
      ).status
    ).toBe(200);
    expect(
      [...fake.objects.keys()].some((name) =>
        name.startsWith(`m/settings/${RELIC_ID}/`)
      )
    ).toBe(true);
    await seedState(1);

    const attestation = await attest(owner, 'delete', RELIC_ID, [
      {
        kind: 'delete',
        statement: {
          at: now,
          owner_identity_id: owner.identityId,
          relic_id: RELIC_ID,
          versions: 'all',
        },
      },
    ]);
    const deleted = await send(
      `/api/relics/${RELIC_ID}/delete`,
      post({ attestation }, owner.cookie)
    );
    expect(deleted.status).toBe(200);
    expect(deleted.body['relic_deleted']).toBe(true);
    expect(
      [...fake.objects.keys()].some((name) =>
        name.startsWith(`m/settings/${RELIC_ID}/`)
      )
    ).toBe(false);

    expect(await store.getRelic(RELIC_ID)).toBeUndefined();
    expect(await store.listStateEpochs(RELIC_ID)).toEqual([]);
    expect(await store.listWraps(RELIC_ID)).toHaveLength(0);
    expect(await store.getSeal(RELIC_ID, 1)).toBeUndefined();
    expect(await storage.stat(RELIC_ID)).toBeUndefined();
    const stone = await store.getTombstone(RELIC_ID);
    expect(stone).toEqual({ kind: 'owner', id: RELIC_ID, deletedAt: now });
    const events = await store.listAccessEvents(
      owner.identityId as string,
      now
    );
    expect(events.some((e) => e.kind === 'delete')).toBe(true);
  });
});

describe('owner hard delete of a public relik', () => {
  const deleteStatement = (owner: Person, versions: 'all' | number[]) => [
    {
      kind: 'delete',
      statement: {
        at: now,
        owner_identity_id: owner.identityId,
        relic_id: RELIC_ID,
        versions,
      },
    },
  ];

  test('the bound owner removes the stored file and the relik, and leaves an id-only tombstone', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    await store.putRelic(
      relic({ ownerIdentityId: owner.identityId as string })
    );
    storage.put(RELIC_ID, new Uint8Array([1, 2, 3]));
    expect(await storage.stat(RELIC_ID)).toBeDefined();

    const attestation = await attest(
      owner,
      'delete',
      RELIC_ID,
      deleteStatement(owner, 'all')
    );
    const deleted = await send(
      `/api/relics/${RELIC_ID}/delete`,
      post({ attestation }, owner.cookie)
    );
    expect(deleted.status).toBe(200);
    expect(deleted.body['relic_deleted']).toBe(true);
    expect(await storage.stat(RELIC_ID)).toBeUndefined();
    expect(await store.getRelic(RELIC_ID)).toBeUndefined();
    expect(await store.getTombstone(RELIC_ID)).toEqual({
      kind: 'owner',
      id: RELIC_ID,
      deletedAt: now,
    });
  });

  test('someone who is not the bound owner cannot delete it, and the file stays', async () => {
    const owner = await person('owner@example.com');
    const stranger = await person('stranger@example.com');
    await registerIdentity(owner);
    await registerIdentity(stranger);
    await store.putRelic(
      relic({ ownerIdentityId: owner.identityId as string })
    );
    storage.put(RELIC_ID, new Uint8Array([1, 2, 3]));

    const nonce = await send(
      '/api/attest/nonce',
      post({ purpose: 'delete', relic_id: RELIC_ID }, stranger.cookie)
    );
    expect(nonce.status).toBe(403);
    expect(nonce.body['code']).toBe('owner_required');
    const refused = await send(
      `/api/relics/${RELIC_ID}/delete`,
      post({ attestation: {} }, stranger.cookie)
    );
    expect(refused.status).toBe(403);
    expect(refused.body['code']).toBe('owner_required');
    expect(await storage.stat(RELIC_ID)).toBeDefined();
    expect(await store.getRelic(RELIC_ID)).toBeDefined();
  });

  test('a public relik has no versions to prune, so a version list is refused', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    await store.putRelic(
      relic({ ownerIdentityId: owner.identityId as string })
    );
    storage.put(RELIC_ID, new Uint8Array([1, 2, 3]));

    const attestation = await attest(
      owner,
      'delete',
      RELIC_ID,
      deleteStatement(owner, [1])
    );
    const refused = await send(
      `/api/relics/${RELIC_ID}/delete`,
      post({ attestation }, owner.cookie)
    );
    expect(refused.status).toBe(400);
    expect(refused.body['statement_check']).toBe('versions');
    expect(await storage.stat(RELIC_ID)).toBeDefined();
  });

  test('a public relik with no bound owner cannot be deleted by anyone', async () => {
    const someone = await person('someone@example.com');
    await registerIdentity(someone);
    await store.putRelic(relic());
    storage.put(RELIC_ID, new Uint8Array([1, 2, 3]));
    const refused = await send(
      `/api/relics/${RELIC_ID}/delete`,
      post({ attestation: {} }, someone.cookie)
    );
    expect(refused.status).toBe(403);
    expect(refused.body['code']).toBe('owner_required');
    expect(await storage.stat(RELIC_ID)).toBeDefined();
  });
});

describe('private gating: comments, shell, cover and republish', () => {
  test('comments on a private relik are refused to anyone without access, and served to the owner', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    await sealedPrivateRelic(owner);

    const anonymous = await send(`/api/relics/${RELIC_ID}/comments`);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body['code']).toBe('sign_in_required');

    const outsider = await person('outsider@example.com');
    await registerIdentity(outsider);
    const refused = await send(`/api/relics/${RELIC_ID}/comments`, {
      cookie: outsider.cookie,
    });
    expect(refused.status).toBe(403);
    expect(refused.body['code']).toBe('private_access_denied');

    const listed = await send(`/api/relics/${RELIC_ID}/comments`, {
      cookie: owner.cookie,
    });
    expect(listed.status).toBe(200);
  });

  test('the shell of a private relik shows the generic card, never the title', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    await sealedPrivateRelic(owner);
    const response = await app.fetch(req(`/${RELIC_ID}`));
    const html = await response.text();
    expect(html).toContain('data-relic-access="private"');
    expect(html).not.toContain('data-private-bfcache-reauthorization');
    const enabled = createApp({
      store,
      storage,
      now: () => now,
      config: { privateBfcacheReauthorization: true },
    });
    const enabledHtml = await (await enabled.fetch(req(`/${RELIC_ID}`))).text();
    expect(enabledHtml).toContain(
      'data-private-bfcache-reauthorization="true"'
    );
    expect(html).toContain('A private relik. Sign in to open it.');
    expect(html).not.toContain('Secret title');
  });

  test('a cover upload to a private relik is refused', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    await sealedPrivateRelic(owner);
    const response = await send(
      `/api/relics/${RELIC_ID}/cover`,
      post({ version: 1 }, owner.cookie)
    );
    expect(response.status).toBe(400);
    expect(response.body['code']).toBe('private_policy_violation');
  });

  test('a republish of a private relik with a title is refused before any version opens', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    await sealedPrivateRelic(owner);
    const response = await send(
      `/api/relics/${RELIC_ID}/republish`,
      post({
        publish_token: 'not-the-token',
        title: 'Board pack',
      })
    );
    expect(response.status).toBe(400);
    expect(response.body['code']).toBe('private_policy_violation');
    expect((await store.getRelic(RELIC_ID))!.version).toBe(1);
  });
});

/** A device's signed context request. A fresh 32-byte nonce unless one is named. */
async function contextRequest(
  device: { keys: IdentityKeys; deviceId: string },
  nonce: string = encodeBase64url(randomBytes(32))
): Promise<{ status: number; body: Record<string, unknown> }> {
  const path = `/api/devices/${device.deviceId}/context`;
  const signature = await signStatement(
    signer(device.keys),
    statementBytes('device_request', {
      at: now,
      body_sha256: createHash('sha256').update('{}').digest('hex'),
      device_id: device.deviceId,
      method: 'POST',
      nonce,
      path,
    } as never)
  );
  return send(
    path,
    post({
      device_auth: { device_id: device.deviceId, nonce, at: now, signature },
    })
  );
}

/** An owner-bind request a device signs for one unowned relic. */
async function ownerBind(
  device: { keys: IdentityKeys; deviceId: string },
  options: {
    readonly relicId: string;
    readonly token: string;
    readonly ownerIdentityId: string;
    readonly nonce?: string;
  }
): Promise<{ status: number; body: Record<string, unknown> }> {
  const nonce = options.nonce ?? encodeBase64url(randomBytes(32));
  const signature = await signStatement(
    signer(device.keys),
    statementBytes('owner_bind', {
      at: now,
      device_id: device.deviceId,
      nonce,
      owner_identity_id: options.ownerIdentityId,
      relic_id: options.relicId,
    } as never)
  );
  return send(
    `/api/relics/${options.relicId}/owner`,
    post({
      publish_token: options.token,
      device_auth: { device_id: device.deviceId, nonce, at: now, signature },
    })
  );
}

/** An unowned private relic whose publish token is `token`. */
function unownedPrivateRelic(token: string, id: string = RELIC_ID) {
  return relic({
    id,
    access: 'private',
    expiresAt: NOW + 30 * DAY,
    publishTokenHash: createHash('sha256').update(token).digest('hex'),
  });
}

/** The owner's revocation of one reader, as the browser signs it. */
async function revocationRequest(owner: Person, reader: Person) {
  const attested = await attest(owner, 'revoke', RELIC_ID, [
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
  ]);
  return post(
    {
      attestation: attested,
      renderer_class: 'markdown',
      declared_size_bytes: 64,
      declared_ciphertext_bytes: encryptedSize(64),
    },
    owner.cookie
  );
}

/** Prepare an owner-signed delete without sending it. */
async function deleteRequest(owner: Person, versions: number[] | 'all') {
  const attestation = await attest(owner, 'delete', RELIC_ID, [
    {
      kind: 'delete',
      statement: {
        at: now,
        owner_identity_id: owner.identityId,
        relic_id: RELIC_ID,
        versions,
      },
    },
  ]);
  return post({ attestation }, owner.cookie);
}

/** Prepare a version 1 grant before interleaving another signed operation. */
async function grantVersionOneRequest(
  owner: Person,
  reader: Person,
  versionKey: Uint8Array
) {
  const readerRecord = (await store.getIdentity(reader.identityId as string))!;
  return post(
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
        await wrap(decodeBase64url(readerRecord.kemPublicKey), versionKey, 1),
      ],
    },
    owner.cookie
  );
}

/** A grant for version 1, signed and submitted as the owner. */
async function grantVersionOne(
  owner: Person,
  reader: Person,
  versionKey: Uint8Array
) {
  return send(
    `/api/relics/${RELIC_ID}/grants`,
    await grantVersionOneRequest(owner, reader, versionKey)
  );
}

/** Fetch and decrypt the returned wrap as the reader. */
async function expectReaderOpens(reader: Person, versionKey: Uint8Array) {
  const response = await send(
    `/api/relics/${RELIC_ID}/versions/1/key`,
    post({}, reader.cookie)
  );
  expect(response.status).toBe(200);
  const saved = response.body['wrap'] as { enc: string; ct: string };
  const keys = reader.keys as IdentityKeys;
  const opened = await unwrapVersionKey({
    recipient: {
      publicKey: keys.kemPublicKey,
      dh: async (peer) => {
        const publicKey = await crypto.subtle.importKey(
          'raw',
          peer as BufferSource,
          { name: 'ECDH', namedCurve: 'P-256' },
          false,
          []
        );
        return new Uint8Array(
          await crypto.subtle.deriveBits(
            { name: 'ECDH', public: publicKey },
            keys.kem.privateKey,
            256
          )
        );
      },
    },
    relicId: RELIC_ID,
    version: 1,
    enc: saved.enc,
    ct: saved.ct,
  });
  expect(Buffer.from(opened)).toEqual(Buffer.from(versionKey));
}

/** Makes the next wrap sweep throw, as a failed storage write would. Returns the restore. */
function failNextSweep(): () => void {
  const real = store.deleteWrapIf.bind(store);
  store.deleteWrapIf = async () => {
    throw new Error('store unavailable');
  };
  return () => {
    store.deleteWrapIf = real;
  };
}

describe('security review: server fixes', () => {
  test('a wrap alone does not open a version: a stranger with a leftover wrap is refused the key and the mint', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    await sealedPrivateRelic(owner);
    const stranger = await person('stranger@example.com');
    await registerIdentity(stranger);
    const strangerKeyId = (await store.getIdentity(
      stranger.identityId as string
    ))!.kemKeyId;
    await store.putWrap({
      relicId: RELIC_ID,
      version: 1,
      recipientKeyId: strangerKeyId,
      enc: 'enc',
      ct: 'ct',
      createdAt: now,
      source: 'backfill',
    });

    const key = await send(
      `/api/relics/${RELIC_ID}/versions/1/key`,
      post({}, stranger.cookie)
    );
    expect(key.status).toBe(403);
    expect(key.body['code']).toBe('private_access_denied');
    const minted = await send(
      `/api/relics/${RELIC_ID}/mint`,
      post({ version: 1 }, stranger.cookie)
    );
    expect(minted.status).toBe(403);
    expect(minted.body['code']).toBe('private_access_denied');
  });

  test('a KEM public key another identity holds is refused at registration', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const ownerKeys = owner.keys as IdentityKeys;
    const stranger = await person('stranger@example.com');
    const fresh = await generateIdentityKeys();
    const keys: IdentityKeys = {
      ...fresh,
      kemPublicKey: ownerKeys.kemPublicKey,
    };
    stranger.keys = keys;
    stranger.identityId = await identityIdOf(
      keys.kemPublicKey,
      keys.sigPublicKey
    );
    const statement = {
      at: now,
      email: stranger.email,
      identity_id: stranger.identityId,
      kem_public_key: encodeBase64url(keys.kemPublicKey),
      replaces: null,
      sig_public_key: encodeBase64url(keys.sigPublicKey),
    };
    const attested = await attest(stranger, 'identity_register', undefined, [
      { kind: 'identity_register', statement, sign: false },
    ]);
    const response = await send(
      '/api/identity',
      post(
        {
          attestation: attested,
          encrypted_bundle: encodeBase64url(randomBytes(64)),
          replace: false,
        },
        stranger.cookie
      )
    );
    expect(response.status).toBe(400);
    expect(response.body['code']).toBe('invalid_statement');
    expect(await store.getIdentityForAddress(stranger.email)).toBeUndefined();
  });

  test('a failed wrap sweep leaves the grant revoked and returns the republish upload', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const sealed = await sealedPrivateRelic(owner);
    const reader = await person('reader@example.com');
    await registerIdentity(reader);
    const readerKem = (await store.getIdentity(reader.identityId as string))!
      .kemPublicKey;
    const granted = await send(
      `/api/relics/${RELIC_ID}/grants`,
      post(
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
          wraps: [await wrap(decodeBase64url(readerKem), sealed.versionKey, 1)],
        },
        owner.cookie
      )
    );
    expect(granted.status).toBe(201);

    const restore = failNextSweep();
    const revoked = await send(
      `/api/relics/${RELIC_ID}/revocations`,
      await revocationRequest(owner, reader)
    );
    restore();
    expect(revoked.status).toBe(200);
    expect(revoked.body['revoked_identity_id']).toBe(reader.identityId);
    expect(revoked.body['republish']).toBeDefined();
    expect(
      (await store.getGrant(RELIC_ID, reader.identityId as string))?.revokedAt
    ).toBeDefined();
    const denied = await send(
      `/api/relics/${RELIC_ID}/versions/1/key`,
      post({}, reader.cookie)
    );
    expect(denied.status).toBe(403);
  });

  test.each([
    'after a refused create',
    'after reading the old generation',
  ] as const)('a regrant survives its revocation sweep %s', async (window) => {
    const fake = fakeGcs();
    store = storeOn(fake);
    app = createApp({ store, storage, now: () => now });
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const sealed = await sealedPrivateRelic(owner);
    const reader = await person('reader@example.com');
    await registerIdentity(reader);
    const readerKey = (await store.getIdentity(reader.identityId as string))!
      .kemKeyId;
    expect(
      (await grantVersionOne(owner, reader, sealed.versionKey)).status
    ).toBe(201);

    const restore = failNextSweep();
    const revoked = await (async () => {
      try {
        return await send(
          `/api/relics/${RELIC_ID}/revocations`,
          await revocationRequest(owner, reader)
        );
      } finally {
        restore();
      }
    })();
    expect(revoked.status).toBe(200);
    const revokeEpoch = (await store.getRelic(RELIC_ID))!.accessEpoch ?? 0;
    const old = await store.getWrap(RELIC_ID, 1, readerKey);
    expect(old).toBeDefined();
    expect(old!.epoch ?? 0).toBeLessThanOrEqual(revokeEpoch);

    let fired = false;
    let deleted = false;
    const sweep = async () => {
      fired = true;
      await removeWrapsUpTo(
        { store, now } as unknown as PrivateEnv,
        RELIC_ID,
        readerKey,
        revokeEpoch
      );
      deleted = (await store.getWrap(RELIC_ID, 1, readerKey)) === undefined;
    };
    const name = `m/wrap/${RELIC_ID}/1/${readerKey}.json`;
    if (window === 'after a refused create') {
      fake.afterNextCreateConflict(name, sweep);
    } else {
      fake.beforeNextReplace(name, sweep);
    }

    const granted = await grantVersionOne(owner, reader, sealed.versionKey);
    expect(granted.status).toBe(201);
    expect(fired).toBe(true);
    expect(deleted).toBe(true);
    expect(await store.getWrap(RELIC_ID, 1, readerKey)).toMatchObject({
      source: 'grant',
      epoch: revokeEpoch + 1,
    });
    await expectReaderOpens(reader, sealed.versionKey);
  });

  test.each([
    'after a refused create',
    'after reading the old generation',
  ] as const)(
    'a grant survives a former recovery holder sweep %s',
    async (window) => {
      const fake = fakeGcs();
      store = storeOn(fake);
      app = createApp({ store, storage, now: () => now });
      const owner = await person('owner@example.com');
      await registerIdentity(owner);
      const sealed = await sealedPrivateRelic(owner);
      const holder = await person('recovery@example.com');
      await registerIdentity(holder);
      const holderRecord = (await store.getIdentity(
        holder.identityId as string
      ))!;
      await store.updateIdentity(owner.identityId as string, (current) => ({
        ...current,
        recovery: {
          recoveryIdentityId: holder.identityId as string,
          recoveryEmail: holder.email,
          designatedAt: now,
          attestation: attestation(),
        },
      }));
      const old = await wrap(holder.keys!.kemPublicKey, sealed.versionKey, 1);
      const epoch = (await store.getRelic(RELIC_ID))!.accessEpoch ?? 0;
      expect(
        await store.putWrap({
          relicId: RELIC_ID,
          version: 1,
          recipientKeyId: holderRecord.kemKeyId,
          enc: old.enc,
          ct: old.ct,
          createdAt: now,
          source: 'backfill',
          epoch,
        })
      ).toBe(true);
      const freshOwner = await store.updateIdentity(
        owner.identityId as string,
        (current) => ({
          ...current,
          recovery: undefined,
          recipientsEpoch: current.recipientsEpoch + 1,
          pendingRecoverySweep: [holderRecord.kemKeyId],
        })
      );
      expect(freshOwner).toBeDefined();

      let fired = false;
      let deleted = false;
      const sweep = async () => {
        fired = true;
        await sweepWrapsFor(
          { store, now } as unknown as PrivateEnv,
          freshOwner!,
          [holderRecord.kemKeyId]
        );
        deleted =
          (await store.getWrap(RELIC_ID, 1, holderRecord.kemKeyId)) ===
          undefined;
      };
      const name = `m/wrap/${RELIC_ID}/1/${holderRecord.kemKeyId}.json`;
      if (window === 'after a refused create') {
        fake.afterNextCreateConflict(name, sweep);
      } else {
        fake.beforeNextReplace(name, sweep);
      }

      const granted = await grantVersionOne(owner, holder, sealed.versionKey);
      expect(granted.status).toBe(201);
      expect(fired).toBe(true);
      expect(deleted).toBe(true);
      expect(
        await store.getWrap(RELIC_ID, 1, holderRecord.kemKeyId)
      ).toMatchObject({ source: 'grant', epoch: epoch + 1 });
      await expectReaderOpens(holder, sealed.versionKey);
    }
  );

  test.each([
    'before the first create',
    'after a refused create',
    'after reading the old generation',
    'after the deletion check but before the epoch commit',
  ] as const)(
    'a version delete fences a crossing regrant %s',
    async (window) => {
      const fake = fakeGcs();
      store = storeOn(fake);
      app = createApp({ store, storage, now: () => now });
      const owner = await person('owner@example.com');
      await registerIdentity(owner);
      const sealed = await sealedPrivateRelic(owner);
      const reader = await person('reader@example.com');
      await registerIdentity(reader);
      const readerKey = (await store.getIdentity(reader.identityId as string))!
        .kemKeyId;
      expect(
        (await grantVersionOne(owner, reader, sealed.versionKey)).status
      ).toBe(201);

      const restore =
        window === 'before the first create' ? undefined : failNextSweep();
      let revoked: TestResponse;
      try {
        revoked = await send(
          `/api/relics/${RELIC_ID}/revocations`,
          await revocationRequest(owner, reader)
        );
      } finally {
        restore?.();
      }
      expect(revoked.status).toBe(200);
      expect((await store.getRelic(RELIC_ID))?.version).toBe(2);
      const name = `m/wrap/${RELIC_ID}/1/${readerKey}.json`;
      expect(fake.objects.has(name)).toBe(window !== 'before the first create');

      // The grant assertion must be made first: its counter is verified before
      // the delete assertion during the interleaving.
      const grantRequest = await grantVersionOneRequest(
        owner,
        reader,
        sealed.versionKey
      );
      const deletionRequest = await deleteRequest(owner, [1]);
      await seedState(1);
      await seedState(2);
      const deletionState: { response?: TestResponse } = {};
      const removeVersion = async () => {
        deletionState.response = await send(
          `/api/relics/${RELIC_ID}/delete`,
          deletionRequest
        );
      };
      if (window === 'before the first create') {
        fake.beforeNextUpload(name, removeVersion);
      } else if (window === 'after a refused create') {
        fake.afterNextCreateConflict(name, removeVersion);
      } else if (window === 'after reading the old generation') {
        fake.beforeNextReplace(name, removeVersion);
      } else {
        fake.beforeNextReplace(`m/relic/${RELIC_ID}.json`, removeVersion);
      }

      const granted = await send(
        `/api/relics/${RELIC_ID}/grants`,
        grantRequest
      );
      expect(deletionState.response?.status).toBe(200);
      expect(await store.listStateEpochs(RELIC_ID)).toEqual([2]);
      expect(granted.status).toBe(410);
      expect(granted.body['code']).toBe('version_deleted');
      expect(fake.objects.has(name)).toBe(false);
      expect(
        (await store.getGrant(RELIC_ID, reader.identityId as string))?.revokedAt
      ).toBeDefined();
      const key = await send(
        `/api/relics/${RELIC_ID}/versions/1/key`,
        post({}, reader.cookie)
      );
      expect(key.status).toBe(410);
      expect(key.body['code']).toBe('version_deleted');
    }
  );

  test('a whole-relik delete fences a grant after its sweep but before row removal', async () => {
    const fake = fakeGcs();
    store = storeOn(fake);
    app = createApp({ store, storage, now: () => now });
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const sealed = await sealedPrivateRelic(owner);
    const reader = await person('reader@example.com');
    await registerIdentity(reader);
    const readerKey = (await store.getIdentity(reader.identityId as string))!
      .kemKeyId;
    const grantRequest = await grantVersionOneRequest(
      owner,
      reader,
      sealed.versionKey
    );
    const deletionRequest = await deleteRequest(owner, 'all');
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    fake.beforeNextDelete(`m/relic/${RELIC_ID}.json`, async () => {
      reached.resolve();
      await gate.promise;
    });

    const deletionState: { promise?: Promise<TestResponse> } = {};
    const name = `m/wrap/${RELIC_ID}/1/${readerKey}.json`;
    fake.beforeNextUpload(name, async () => {
      const deletion = send(`/api/relics/${RELIC_ID}/delete`, deletionRequest);
      deletionState.promise = deletion;
      const outcome = await Promise.race([
        reached.promise.then(() => 'reached' as const),
        deletion.then(
          () => 'finished' as const,
          () => 'failed' as const
        ),
      ]);
      expect(outcome).toBe('reached');
    });

    let granted: TestResponse;
    try {
      granted = await send(`/api/relics/${RELIC_ID}/grants`, grantRequest);
    } finally {
      gate.resolve();
    }
    expect(deletionState.promise).toBeDefined();
    expect((await deletionState.promise)?.status).toBe(200);
    expect(granted.status).toBe(410);
    expect(granted.body['code']).toBe('relic_removed');
    expect(
      [...fake.objects.keys()].some(
        (object) =>
          object.startsWith(`m/wrap/${RELIC_ID}/`) ||
          object.startsWith(`m/grant/${RELIC_ID}/`)
      )
    ).toBe(false);
  });

  test('a stale grant without an owner deletion keeps its wrap', async () => {
    const fake = fakeGcs();
    store = storeOn(fake);
    app = createApp({ store, storage, now: () => now });
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const sealed = await sealedPrivateRelic(owner);
    const reader = await person('reader@example.com');
    await registerIdentity(reader);
    const readerKey = (await store.getIdentity(reader.identityId as string))!
      .kemKeyId;
    fake.beforeNextReplace(`m/relic/${RELIC_ID}.json`, async () => {
      await store.updateRelic(RELIC_ID, (row) => ({
        ...row,
        accessEpoch: (row.accessEpoch ?? 0) + 1,
      }));
    });

    const granted = await grantVersionOne(owner, reader, sealed.versionKey);
    expect(granted.status).toBe(409);
    expect(granted.body['code']).toBe('grant_stale_version');
    expect(await store.getWrap(RELIC_ID, 1, readerKey)).toBeDefined();
    expect(
      await store.getGrant(RELIC_ID, reader.identityId as string)
    ).toBeUndefined();
    expect(
      (
        await send(
          `/api/relics/${RELIC_ID}/versions/1/key`,
          post({}, reader.cookie)
        )
      ).status
    ).toBe(403);
  });

  test('a grant preserves a same-epoch wrap and the reader can open it', async () => {
    const fake = fakeGcs();
    store = storeOn(fake);
    app = createApp({ store, storage, now: () => now });
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const sealed = await sealedPrivateRelic(owner);
    const reader = await person('reader@example.com');
    await registerIdentity(reader);
    const readerRecord = (await store.getIdentity(
      reader.identityId as string
    ))!;
    const existing = await wrap(
      reader.keys!.kemPublicKey,
      sealed.versionKey,
      1
    );
    const row = {
      relicId: RELIC_ID,
      version: 1,
      recipientKeyId: readerRecord.kemKeyId,
      enc: existing.enc,
      ct: existing.ct,
      createdAt: now,
      source: 'grant' as const,
      epoch: ((await store.getRelic(RELIC_ID))!.accessEpoch ?? 0) + 1,
    };
    expect(await store.putWrap(row)).toBe(true);

    expect(
      (await grantVersionOne(owner, reader, sealed.versionKey)).status
    ).toBe(201);
    expect(await store.getWrap(RELIC_ID, 1, readerRecord.kemKeyId)).toEqual(
      row
    );
    await expectReaderOpens(reader, sealed.versionKey);
  });

  test('a failed wrap sweep leaves the device revoked and fenced, and the retry sweeps its wraps', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const sealed = await sealedPrivateRelic(owner);
    const device = sealed.deviceId;
    const revocationFor = async () =>
      post(
        {
          attestation: await attest(owner, 'device_revoke', undefined, [
            {
              kind: 'device_revocation',
              statement: {
                at: now,
                device_id: device,
                owner_identity_id: owner.identityId,
              },
            },
          ]),
        },
        owner.cookie
      );
    const path = `/api/devices/${device}/revoke`;

    const restore = failNextSweep();
    const sweep = spyOn(store, 'deleteWrapIf');
    // Reverse the former rejection assertion: the boundary returns a generic 500.
    const failedResponse = await app.fetch(req(path, await revocationFor()));
    expect(sweep).toHaveBeenCalled();
    expect(failedResponse.status).toBe(500);
    expect(failedResponse.headers.get('content-type')).toBe('text/plain');
    expect(await failedResponse.text()).toBe('Something went wrong!');
    sweep.mockRestore();
    restore();
    expect((await store.getDevice(device))?.revokedAt).toBeDefined();

    const retried = await send(path, await revocationFor());
    expect(retried.status).toBe(200);
    expect((await store.getDevice(device))?.revokedAt).toBeDefined();
  });

  test('a private republish refuses owner_email and a lifetime past the private maximum', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const sealed = await sealedPrivateRelic(owner);
    const path = `/api/relics/${RELIC_ID}/republish`;

    const withOwner = await send(
      path,
      post({
        publish_token: sealed.publishToken,
        owner_email: 'someone@example.com',
      })
    );
    expect(withOwner.status).toBe(400);
    expect(withOwner.body['code']).toBe('private_policy_violation');

    const longLived = await send(
      path,
      post({ publish_token: sealed.publishToken, ttl_days: 366 })
    );
    expect(longLived.status).toBe(400);
    expect(longLived.body['code']).toBe('private_policy_violation');
    expect((await store.getRelic(RELIC_ID))?.version).toBe(1);
  });

  test('a device request nonce works once, and a 16-byte nonce is refused', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const device = await certifyDevice(owner);
    const nonce = encodeBase64url(randomBytes(32));

    expect((await contextRequest(device, nonce)).status).toBe(200);
    const replayed = await contextRequest(device, nonce);
    expect(replayed.status).toBe(400);
    expect(replayed.body['code']).toBe('invalid_device');

    const short = await contextRequest(
      device,
      encodeBase64url(randomBytes(16))
    );
    expect(short.status).toBe(400);
    expect(short.body['code']).toBe('invalid_device');
  });

  test('a refused mint of a private relik writes no raw-IP mint log', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    await sealedPrivateRelic(owner);

    const refused = await send(
      `/api/relics/${RELIC_ID}/mint`,
      post({ version: 99 })
    );
    expect(refused.body['code']).toBe('invalid_relic_version');
    expect(await store.readMintLog()).toEqual([]);
  });

  test('the recipients and device context routes return the owner-signed recovery designation', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const sealed = await sealedPrivateRelic(owner);
    const recovery = await person('recovery@example.com');
    await registerIdentity(recovery);
    const designation = {
      at: now,
      fingerprint_typed: await identityFingerprint(
        recovery.identityId as string,
        recovery.email
      ),
      owner_identity_id: owner.identityId,
      recovery_email: recovery.email,
      recovery_identity_id: recovery.identityId,
    };
    await store.updateIdentity(owner.identityId as string, (current) => ({
      ...current,
      recovery: {
        recoveryIdentityId: recovery.identityId as string,
        recoveryEmail: recovery.email,
        designatedAt: now,
        attestation: {
          ...attestation(),
          statements: [
            {
              kind: 'recovery_designation',
              statement: designation,
              identitySignature: 'owner-signature',
            },
          ],
        },
      },
    }));
    const designated = {
      designation: {
        statement: designation,
        identity_signature: 'owner-signature',
      },
    };

    const recipients = await send(
      `/api/relics/${RELIC_ID}/recipients`,
      post({ publish_token: sealed.publishToken })
    );
    expect(recipients.status).toBe(200);
    expect(recipients.body['recovery']).toMatchObject(designated);

    const context = await contextRequest({
      keys: sealed.deviceKeys,
      deviceId: sealed.deviceId,
    });
    expect(context.status).toBe(200);
    expect(context.body['recovery']).toMatchObject(designated);
  });

  test('the recovery lookup needs an identity of the caller', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const stranger = await person('stranger@example.com');
    const path = '/api/identity/recovery/lookup';

    const refused = await send(
      path,
      post({ email: owner.email }, stranger.cookie)
    );
    expect(refused.status).toBe(409);
    expect(refused.body['code']).toBe('identity_required');

    const found = await send(path, post({ email: owner.email }, owner.cookie));
    expect(found.status).toBe(200);
    expect(found.body['party']).toMatchObject({ email: owner.email });
  });

  test('an owner bind gives an unowned private relik the device owner, once, and a nonce binds one relik only', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const device = await certifyDevice(owner);
    const token = encodeBase64url(randomBytes(32));
    const ownerId = owner.identityId as string;
    await store.putRelic(unownedPrivateRelic(token));
    const nonce = encodeBase64url(randomBytes(32));

    const bound = await ownerBind(device, {
      relicId: RELIC_ID,
      token,
      ownerIdentityId: ownerId,
      nonce,
    });
    expect(bound.status).toBe(200);
    expect(bound.body['owner']).toMatchObject({ email: owner.email });
    expect((await store.getRelic(RELIC_ID))?.ownerIdentityId).toBe(ownerId);
    expect(
      (await store.listOwnedRelics(ownerId)).map((o) => o.relicId)
    ).toContain(RELIC_ID);

    const again = await ownerBind(device, {
      relicId: RELIC_ID,
      token,
      ownerIdentityId: ownerId,
    });
    expect(again.status).toBe(409);
    expect(again.body['code']).toBe('owner_exists');

    const otherRelic = generateRelicId();
    await store.putRelic(unownedPrivateRelic(token, otherRelic));
    const replayed = await ownerBind(device, {
      relicId: otherRelic,
      token,
      ownerIdentityId: ownerId,
      nonce,
    });
    expect(replayed.status).toBe(400);
    expect(replayed.body['code']).toBe('invalid_device');
    expect((await store.getRelic(otherRelic))?.ownerIdentityId).toBeUndefined();
  });

  test('an owner bind with the wrong publish token is refused', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const device = await certifyDevice(owner);
    await store.putRelic(unownedPrivateRelic(encodeBase64url(randomBytes(32))));

    const refused = await ownerBind(device, {
      relicId: RELIC_ID,
      token: encodeBase64url(randomBytes(32)),
      ownerIdentityId: owner.identityId as string,
    });
    expect(refused.status).toBe(403);
    expect(refused.body['code']).toBe('invalid_publish_token');
    expect((await store.getRelic(RELIC_ID))?.ownerIdentityId).toBeUndefined();
  });

  test('an owner bind from a revoked device is refused', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const device = await certifyDevice(owner);
    const token = encodeBase64url(randomBytes(32));
    await store.putRelic(unownedPrivateRelic(token));
    const revoked = await send(
      `/api/devices/${device.deviceId}/revoke`,
      post(
        {
          attestation: await attest(owner, 'device_revoke', undefined, [
            {
              kind: 'device_revocation',
              statement: {
                at: now,
                device_id: device.deviceId,
                owner_identity_id: owner.identityId,
              },
            },
          ]),
        },
        owner.cookie
      )
    );
    expect(revoked.status).toBe(200);

    const refused = await ownerBind(device, {
      relicId: RELIC_ID,
      token,
      ownerIdentityId: owner.identityId as string,
    });
    expect(refused.status).toBe(403);
    expect(refused.body['code']).toBe('device_revoked');
    expect((await store.getRelic(RELIC_ID))?.ownerIdentityId).toBeUndefined();
  });
});

/** An unowned public relic whose publish token is `token`. */
function unownedPublicRelic(token: string, id: string = RELIC_ID) {
  return relic({
    id,
    publishTokenHash: createHash('sha256').update(token).digest('hex'),
  });
}

describe('owner bind on a public relik', () => {
  test('binds an unowned public relik to the device owner, indexes it as public, and leaves its access alone', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const device = await certifyDevice(owner);
    const token = encodeBase64url(randomBytes(32));
    const ownerId = owner.identityId as string;
    await store.putRelic(unownedPublicRelic(token));

    const bound = await ownerBind(device, {
      relicId: RELIC_ID,
      token,
      ownerIdentityId: ownerId,
    });
    expect(bound.status).toBe(200);
    expect(bound.body['owner']).toMatchObject({ email: owner.email });
    const row = await store.getRelic(RELIC_ID);
    expect(row?.ownerIdentityId).toBe(ownerId);
    expect(row?.access).toBeUndefined();
    expect(await store.listOwnedRelics(ownerId)).toEqual([
      {
        relicId: RELIC_ID,
        ownerIdentityId: ownerId,
        access: 'public',
        at: now,
      },
    ]);

    const dashboard = await send('/api/identity/relics', {
      method: 'GET',
      cookie: owner.cookie,
    });
    expect(dashboard.body['owned']).toEqual([
      expect.objectContaining({ relic_id: RELIC_ID, access: 'public' }),
    ]);
  });

  test('a bound public relik serves, refuses and accepts exactly as an unbound one, and no response names the owner', async () => {
    const owner = await person('owner@example.com');
    await registerIdentity(owner);
    const device = await certifyDevice(owner);
    const ownerId = owner.identityId as string;
    const unboundToken = encodeBase64url(randomBytes(32));
    const boundToken = encodeBase64url(randomBytes(32));
    const unbound = RELIC_ID;
    const bound = generateRelicId();
    await store.putRelic(unownedPublicRelic(unboundToken, unbound));
    await store.putRelic(unownedPublicRelic(boundToken, bound));
    const first = await ownerBind(device, {
      relicId: bound,
      token: boundToken,
      ownerIdentityId: ownerId,
    });
    expect(first.status).toBe(200);
    const again = await ownerBind(device, {
      relicId: bound,
      token: boundToken,
      ownerIdentityId: ownerId,
    });
    expect(again.status).toBe(409);
    expect(again.body['code']).toBe('owner_exists');

    // The same requests against each relic. Status, error code and the shape of
    // the body must match, and no body may name the owner.
    const runs = (id: string, token: string) => [
      () => send(`/api/relics/${id}/mint`, post({ version: 1 })),
      () => send(`/api/relics/${id}/access`, { method: 'GET' }),
      () => send(`/api/relics/${id}/comments`, { method: 'GET' }),
      () =>
        send(
          `/api/relics/${id}/republish`,
          post({
            publish_token: token,
            renderer_class: 'markdown',
            publishing_client: 'relic-test/1',
            declared_size_bytes: 1,
          })
        ),
    ];
    const outcome = (r: { status: number; body: Record<string, unknown> }) => ({
      status: r.status,
      code: r.body['code'],
      keys: Object.keys(r.body).sort(),
    });
    const plain: { status: number; body: Record<string, unknown> }[] = [];
    for (const run of runs(unbound, unboundToken)) plain.push(await run());
    const linked: { status: number; body: Record<string, unknown> }[] = [];
    for (const run of runs(bound, boundToken)) linked.push(await run());

    expect(linked.map(outcome)).toEqual(plain.map(outcome));
    for (const response of linked) {
      expect(JSON.stringify(response.body)).not.toContain(owner.email);
    }
  });
});
