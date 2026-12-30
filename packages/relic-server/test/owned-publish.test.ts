/**
 * Owned publishing (`docs/plans/owned-publish` section 3 and the section 5
 * review checks): with the flag required nothing gets an upload URL without a
 * verified publisher, and no publisher gets a relik that is not theirs. Every
 * case runs on the memory store and on the GCS store over its fake.
 */

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { encryptedSize, generateRelicId } from '@relic/format';
import {
  attestationChallenge,
  canonicalJson,
  decodeBase64url,
  deviceIdOf,
  encodeBase64url,
  generateIdentityKeys,
  identityIdOf,
  type IdentityKeys,
  signStatement,
  statementBytes,
} from '@relic/format/private';
import { createApp } from '../src/app.ts';
import {
  assertConfig,
  DEFAULT_CONFIG,
  type RelicConfig,
} from '../src/config.ts';
import { MemoryStorage } from '../src/storage.ts';
import { MemoryStore, type RelicRow, type RelicStore } from '../src/store.ts';
import { fakeAuthenticator } from './fake-authenticator.ts';
import { fakeGcs, storeOn } from './fake-gcs.ts';
import { DAY, identity, NOW, relic } from './private-fixtures.ts';

const ORIGIN = DEFAULT_CONFIG.serviceOrigin;
const OPERATOR = 'operator-secret';
const TOKEN = 'publish-token';
const TOKEN_HASH = createHash('sha256').update(TOKEN).digest('hex');
const SIZE = 100;

type Backend = 'memory' | 'gcs';
const BACKENDS: Backend[] = ['memory', 'gcs'];
type Body = Record<string, unknown>;

const restore: (() => void)[] = [];
afterEach(() => {
  for (const undo of restore.splice(0)) undo();
});

interface Owner {
  readonly email: string;
  readonly identityId: string;
}

interface Device extends Owner {
  readonly keys: IdentityKeys;
  readonly deviceId: string;
}

const signer = (keys: IdentityKeys) => async (data: Uint8Array) =>
  new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      keys.sig.privateKey,
      data as BufferSource
    )
  );

function world(
  backend: Backend,
  publishIdentity: RelicConfig['publishIdentity'] = 'required'
) {
  const gcs = backend === 'gcs' ? fakeGcs() : undefined;
  const store: RelicStore =
    gcs === undefined ? new MemoryStore() : storeOn(gcs, 8);
  const storage = new MemoryStorage();
  const app = createApp({
    config: {
      ...DEFAULT_CONFIG,
      publishIdentity,
      publishRateLimit: { limit: 1000, windowSeconds: 60 },
    },
    store,
    storage,
    operatorTokens: new Map([['ops', OPERATOR]]),
    now: () => NOW,
  });

  async function send(
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: unknown }
  ): Promise<{ status: number; body: Body }> {
    const response = await app.fetch(
      new Request(`${ORIGIN}${path}`, {
        method: init.method ?? 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.7, 130.211.0.1',
          ...init.headers,
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      })
    );
    const text = await response.text();
    return {
      status: response.status,
      body: text.startsWith('{') ? (JSON.parse(text) as Body) : { text },
    };
  }

  async function grantBody(extra: Body = {}): Promise<Body> {
    const challenge = await send('/api/challenge', {});
    return {
      challenge_nonce: challenge.body['challenge_nonce'],
      relic_id: generateRelicId(),
      renderer_class: 'markdown',
      publishing_client: 'relic-test/1',
      declared_size_bytes: SIZE,
      declared_ciphertext_bytes: encryptedSize(SIZE),
      ...extra,
    };
  }

  const grant = (body: Body, headers: Record<string, string> = {}) =>
    send('/api/grant', { body, headers });

  const republishBody = (extra: Body = {}): Body => ({
    publish_token: TOKEN,
    renderer_class: 'markdown',
    declared_size_bytes: SIZE,
    declared_ciphertext_bytes: encryptedSize(SIZE),
    ...extra,
  });

  const republish = (
    id: string,
    body: Body,
    headers: Record<string, string> = {}
  ) => send(`/api/relics/${id}/republish`, { body, headers });

  async function seedIdentity(email: string): Promise<Owner> {
    const identityId = randomBytes(32).toString('hex');
    expect(
      await store.createIdentity(
        identity({
          identityId,
          email,
          address: email,
          kemKeyId: randomBytes(32).toString('hex'),
        })
      )
    ).toBe('created');
    return { email, identityId };
  }

  async function addDevice(
    ownerIdentityId: string,
    overrides: { notAfter?: number; revokedAt?: number } = {}
  ): Promise<{ keys: IdentityKeys; deviceId: string }> {
    const keys = await generateIdentityKeys();
    const deviceId = await deviceIdOf(keys.kemPublicKey, keys.sigPublicKey);
    await store.putDevice({
      deviceId,
      ownerIdentityId,
      kemPublicKey: encodeBase64url(keys.kemPublicKey),
      sigPublicKey: encodeBase64url(keys.sigPublicKey),
      kemKeyId: randomBytes(32).toString('hex'),
      label: 'Laptop',
      backend: 'file',
      notAfter: NOW + 365 * DAY,
      certifiedAt: NOW,
      cert: identity().registration,
      ...overrides,
    });
    return { keys, deviceId };
  }

  /** An identity with one certified device, seeded straight into the store. */
  async function enrolled(email: string): Promise<Device> {
    const owner = await seedIdentity(email);
    return { ...owner, ...(await addDevice(owner.identityId)) };
  }

  /** The body as the device sends it: its signature over method, path, body. */
  async function sign(
    device: { keys: IdentityKeys; deviceId: string },
    path: string,
    body: Body
  ): Promise<Body> {
    const nonce = encodeBase64url(randomBytes(32));
    const signature = await signStatement(
      signer(device.keys),
      statementBytes('device_request', {
        at: NOW,
        body_sha256: createHash('sha256')
          .update(canonicalJson(body))
          .digest('hex'),
        device_id: device.deviceId,
        method: 'POST',
        nonce,
        path,
      } as never)
    );
    return {
      ...body,
      device_auth: { device_id: device.deviceId, nonce, at: NOW, signature },
    };
  }

  const signedGrant = async (device: Device, extra: Body = {}) =>
    grant(await sign(device, '/api/grant', await grantBody(extra)));

  const signedRepublish = async (device: Device, id: string) =>
    republish(
      id,
      await sign(device, `/api/relics/${id}/republish`, republishBody())
    );

  /** A live session cookie for an address, plus the headers a page sends. */
  async function session(email: string): Promise<Record<string, string>> {
    const token = encodeBase64url(randomBytes(32));
    await store.putSession({
      tokenHash: createHash('sha256').update(token).digest('hex'),
      email,
      createdAt: NOW,
      expiresAt: NOW + DAY,
      via: 'passkey',
    });
    return { cookie: `relic_session=${token}`, origin: ORIGIN };
  }

  /** A stored relik whose publish token is `TOKEN`. */
  async function existing(overrides: Partial<RelicRow> = {}): Promise<string> {
    const id = generateRelicId();
    await store.createRelic(
      relic({ id, publishTokenHash: TOKEN_HASH, ...overrides })
    );
    return id;
  }

  /** A granted relik made republishable with `TOKEN`, with its bytes landed. */
  async function land(id: string): Promise<void> {
    await store.updateRelic(id, (row) => ({
      ...row,
      publishTokenHash: TOKEN_HASH,
    }));
    storage.put(id, randomBytes(40));
  }

  /** Creates the address's identity through the real registration route. */
  async function register(email: string): Promise<string> {
    const headers = await session(email);
    const auth = await fakeAuthenticator({ hasPrf: true });
    await auth.register(
      {
        challenge: encodeBase64url(randomBytes(32)),
        rp: { id: 'relic.example', name: 'Relik' },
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
          createdAt: NOW,
        },
      ],
    });
    const keys = await generateIdentityKeys();
    const identityId = await identityIdOf(keys.kemPublicKey, keys.sigPublicKey);
    const statement = {
      at: NOW,
      email,
      identity_id: identityId,
      kem_public_key: encodeBase64url(keys.kemPublicKey),
      replaces: null,
      sig_public_key: encodeBase64url(keys.sigPublicKey),
    };
    const issued = await send('/api/attest/nonce', {
      headers,
      body: { purpose: 'identity_register' },
    });
    const nonce = String(issued.body['nonce']);
    const bytes = statementBytes('identity_register', statement as never);
    const assertion = (await auth.assert(
      {
        challenge: encodeBase64url(
          await attestationChallenge(decodeBase64url(nonce), [bytes])
        ),
        rpId: 'relic.example',
        timeout: 300_000,
        userVerification: 'required',
        allowCredentials: [{ type: 'public-key', id: auth.credentialId }],
      } as never,
      ORIGIN
    )) as unknown as Body;
    const { clientExtensionResults: _prf, ...credential } = assertion;
    const response = await send('/api/identity', {
      headers,
      body: {
        attestation: {
          nonce,
          statements: [
            {
              kind: 'identity_register',
              statement,
              identity_signature: await signStatement(signer(keys), bytes),
            },
          ],
          credential,
        },
        encrypted_bundle: encodeBase64url(randomBytes(64)),
        replace: false,
      },
    });
    expect(response.status).toBe(201);
    return identityId;
  }

  const owned = async (identityId: string) =>
    (await store.listOwnedRelics(identityId)).map((row) => row.relicId);
  const held = async (email: string) =>
    (await store.listAddressOwned(email)).map((row) => row.relicId);

  /** Holds every `beginVersion` until two are in flight: the binder race. */
  function race(): void {
    const begin = store.beginVersion.bind(store);
    const both = Promise.withResolvers<void>();
    let arrived = 0;
    spyOn(store, 'beginVersion').mockImplementation(async (...args) => {
      if (++arrived === 2) both.resolve();
      await both.promise;
      return begin(...args);
    });
  }

  return {
    gcs,
    store,
    storage,
    send,
    grant,
    grantBody,
    republish,
    republishBody,
    signedGrant,
    signedRepublish,
    sign,
    enrolled,
    seedIdentity,
    addDevice,
    session,
    existing,
    land,
    register,
    owned,
    held,
    race,
  };
}

/** Captures the unowned-publish log lines. */
function logs(): string[] {
  const lines: string[] = [];
  const spy = spyOn(console, 'log').mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  restore.push(() => spy.mockRestore());
  return lines;
}

describe.each(BACKENDS)('owned publishing on the %s store', (backend) => {
  test('an unsigned grant is refused with the steps, and creates nothing', async () => {
    const w = world(backend);
    const body = await w.grantBody();
    const answer = await w.grant(body);
    expect(answer.status).toBe(401);
    expect(answer.body['code']).toBe('publish_identity_required');
    expect(answer.body['detail']).toContain('relic_enroll_device');
    expect(answer.body['upload_url']).toBeUndefined();
    expect(await w.store.getRelic(String(body['relic_id']))).toBeUndefined();
  });

  test('an unsigned republish, link or private, opens no version', async () => {
    const w = world(backend);
    const device = await w.enrolled('owner@example.com');
    for (const id of [
      await w.existing({ ownerIdentityId: device.identityId }),
      await w.existing({
        access: 'private',
        ownerIdentityId: device.identityId,
        expiresAt: NOW + 30 * DAY,
      }),
    ]) {
      // A session is no evidence for a republish.
      for (const headers of [{}, await w.session(device.email)]) {
        const answer = await w.republish(id, w.republishBody(), headers);
        expect(answer.status).toBe(401);
        expect(answer.body['code']).toBe('publish_identity_required');
        expect(answer.body['upload_url']).toBeUndefined();
      }
      expect((await w.store.getRelic(id))!.version).toBe(1);
    }
  });

  test('an enrolled device publishes and republishes as its owner', async () => {
    const w = world(backend);
    const device = await w.enrolled('owner@example.com');
    const granted = await w.signedGrant(device, { title: 'Café — 日本語' });
    expect(granted.status).toBe(200);
    expect(granted.body['owner']).toEqual({
      email: device.email,
      managed: true,
    });
    const id = String(granted.body['relic_id']);
    expect((await w.store.getRelic(id))!.ownerIdentityId).toBe(
      device.identityId
    );
    expect(await w.owned(device.identityId)).toEqual([id]);

    // A lost index heals on the next verified publish.
    await w.store.deleteOwnedRelic(device.identityId, id);
    await w.land(id);
    const next = await w.signedRepublish(device, id);
    expect(next.status).toBe(200);
    expect(next.body['version']).toBe(2);
    expect(next.body['owner']).toEqual({ email: device.email, managed: true });
    expect(await w.owned(device.identityId)).toEqual([id]);
  });

  test('a signature cannot be moved, edited or replayed', async () => {
    const w = world(backend);
    const device = await w.enrolled('owner@example.com');
    const id = await w.existing({ ownerIdentityId: device.identityId });
    const other = await w.existing({ ownerIdentityId: device.identityId });
    const path = `/api/relics/${id}/republish`;
    const refused = async (target: string, body: Body, check: string) => {
      const answer = await w.republish(target, body);
      expect(answer.body['code']).toBe('invalid_device');
      expect(answer.body['device_check']).toBe(check);
    };

    const titled = await w.sign(device, path, w.republishBody({ title: 'a' }));
    await refused(id, { ...titled, title: 'b' }, 'signature');
    await refused(other, titled, 'signature');
    // A value the signed form cannot carry is the request's fault, not a 500.
    await refused(id, { ...titled, ratio: 0.5 }, 'body');
    expect((await w.store.getRelic(id))!.version).toBe(1);
    expect((await w.store.getRelic(other))!.version).toBe(1);

    const once = await w.sign(device, path, w.republishBody());
    expect((await w.republish(id, once)).status).toBe(200);
    await refused(id, once, 'replay');
    expect((await w.store.getRelic(id))!.version).toBe(2);
  });

  test('a revoked, expired or replaced device publishes nothing', async () => {
    const w = world(backend);
    const owner = await w.seedIdentity('owner@example.com');
    const cases = [
      [{ revokedAt: NOW }, undefined],
      [{ notAfter: NOW }, 'expired'],
    ] as const;
    for (const [overrides, check] of cases) {
      const device = await w.addDevice(owner.identityId, overrides);
      const answer = await w.signedGrant({ ...owner, ...device });
      expect(answer.status).toBe(403);
      expect(answer.body['code']).toBe('device_revoked');
      expect(answer.body['device_check']).toBe(check);
    }

    const stale = await w.addDevice(owner.identityId);
    await w.store.replaceIdentity(
      identity({
        identityId: 'd'.repeat(64),
        email: owner.email,
        address: owner.email,
        kemKeyId: 'e'.repeat(64),
      }),
      owner.identityId,
      NOW
    );
    const answer = await w.signedGrant({ ...owner, ...stale });
    expect(answer.status).toBe(403);
    expect(answer.body['device_check']).toBe('owner_replaced');
  });

  test('a web publish needs a session sent from our own page', async () => {
    const w = world(backend);
    const headers = await w.session('web@example.com');
    const { origin: _origin, ...noOrigin } = headers;
    for (const hostile of [
      noOrigin,
      { ...headers, origin: 'https://evil.example' },
      { ...headers, 'content-type': 'text/plain' },
    ]) {
      const body = await w.grantBody();
      const answer = await w.grant(body, hostile);
      expect(answer.status).toBe(401);
      expect(answer.body['code']).toBe('publish_identity_required');
      expect(await w.store.getRelic(String(body['relic_id']))).toBeUndefined();
    }
  });

  test('bad device evidence is not papered over by a session', async () => {
    const w = world(backend);
    const device = await w.enrolled('owner@example.com');
    const body = await w.sign(device, '/api/grant', await w.grantBody());
    const answer = await w.grant(
      { ...body, title: 'changed' },
      await w.session('web@example.com')
    );
    expect(answer.body['code']).toBe('invalid_device');
  });

  test('a session with an identity owns outright', async () => {
    const w = world(backend);
    const owner = await w.seedIdentity('web@example.com');
    const answer = await w.grant(
      await w.grantBody(),
      await w.session(owner.email)
    );
    expect(answer.body['owner']).toEqual({ email: owner.email, managed: true });
    expect(await w.owned(owner.identityId)).toEqual([
      String(answer.body['relic_id']),
    ]);
    expect(await w.held(owner.email)).toEqual([]);
  });

  test('a session with no identity is held by address until registration claims it', async () => {
    const w = world(backend);
    const email = 'new@example.com';
    const headers = await w.session(email);
    const answer = await w.grant(await w.grantBody(), headers);
    expect(answer.body['owner']).toEqual({ email, managed: false });
    const id = String(answer.body['relic_id']);
    const before = (await w.store.getRelic(id))!;
    expect(before.ownerAddress).toBe(email);
    expect(before.ownerIdentityId).toBeUndefined();
    expect(await w.held(email)).toEqual([id]);

    const access = await w.send(`/api/relics/${id}/access`, {
      method: 'GET',
      headers,
    });
    expect(access.body['owned_by_me']).toBe(true);
    expect(access.body['manage']).toBe(false);
    const waiting = await w.send('/api/identity/relics', {
      method: 'GET',
      headers,
    });
    expect(waiting.body).toEqual({
      owned: [],
      shared_with_me: [],
      waiting: 1,
    });

    const identityId = await w.register(email);
    const after = (await w.store.getRelic(id))!;
    expect(after.ownerIdentityId).toBe(identityId);
    expect(after.ownerAddress).toBeUndefined();
    expect(await w.owned(identityId)).toEqual([id]);
    expect(await w.held(email)).toEqual([]);
  });

  test('the owned listing retries a claim that registration missed', async () => {
    const w = world(backend);
    const headers = await w.session('new@example.com');
    const answer = await w.grant(await w.grantBody(), headers);
    const id = String(answer.body['relic_id']);
    const owner = await w.seedIdentity('new@example.com');
    const listed = await w.send('/api/identity/relics', {
      method: 'GET',
      headers,
    });
    expect(listed.body['owned']).toMatchObject([{ relic_id: id }]);
    expect((await w.store.getRelic(id))!.ownerIdentityId).toBe(
      owner.identityId
    );
    expect(await w.held('new@example.com')).toEqual([]);
  });

  test('naming a notification address never makes it the owner', async () => {
    const w = world(backend);
    const device = await w.enrolled('attacker@example.com');
    // Signed in once, so the server accepts it as an address to notify.
    await w.session('victim@example.com');
    const answer = await w.signedGrant(device, {
      owner_email: 'victim@example.com',
    });
    expect(answer.status).toBe(200);
    const id = String(answer.body['relic_id']);
    expect((await w.store.getRelic(id))!.ownerIdentityId).toBe(
      device.identityId
    );
    expect(await w.held('victim@example.com')).toEqual([]);
    // Being notified is not owning, and the owner need not be notified.
    for (const [email, expected] of [
      [
        'victim@example.com',
        { owned_by_me: false, notifies_me: true, manage: false },
      ],
      [device.email, { owned_by_me: true, notifies_me: false, manage: true }],
    ] as const) {
      const access = await w.send(`/api/relics/${id}/access`, {
        method: 'GET',
        headers: await w.session(email),
      });
      expect(access.body).toMatchObject(expected);
    }
    const victim = await w.seedIdentity('victim@example.com');
    await w.send('/api/identity/relics', {
      method: 'GET',
      headers: await w.session(victim.email),
    });
    expect(await w.owned(victim.identityId)).toEqual([]);
  });

  test('republish binds an unowned relik and one held for this address', async () => {
    const w = world(backend);
    const device = await w.enrolled('owner@example.com');
    const unowned = await w.existing();
    const addressed = await w.existing({ ownerAddress: device.email });
    await w.store.putAddressOwned({
      relicId: addressed,
      ownerAddress: device.email,
      at: NOW,
    });
    const privately = await w.existing({
      access: 'private',
      expiresAt: NOW + 30 * DAY,
    });
    const ids = [unowned, addressed, privately];
    for (const id of ids) {
      const answer = await w.signedRepublish(device, id);
      expect(answer.status).toBe(200);
      const row = (await w.store.getRelic(id))!;
      expect(row.ownerIdentityId).toBe(device.identityId);
      expect(row.ownerAddress).toBeUndefined();
    }
    expect((await w.owned(device.identityId)).sort()).toEqual(ids.sort());
    expect(await w.held(device.email)).toEqual([]);
  });

  test('a token alone takes nobody else’s relik', async () => {
    const w = world(backend);
    const owner = await w.enrolled('owner@example.com');
    const thief = await w.enrolled('thief@example.com');
    const rows = [
      await w.existing({ ownerIdentityId: owner.identityId }),
      await w.existing({ ownerAddress: owner.email }),
      await w.existing({
        access: 'private',
        ownerIdentityId: owner.identityId,
        expiresAt: NOW + 30 * DAY,
      }),
    ];
    for (const id of rows) {
      const before = await w.store.getRelic(id);
      const answer = await w.signedRepublish(thief, id);
      expect(answer.status).toBe(403);
      expect(answer.body['code']).toBe('owner_required');
      expect(JSON.stringify(answer.body)).not.toContain(owner.email);
      expect(await w.store.getRelic(id)).toEqual(before);
    }
    expect(await w.owned(thief.identityId)).toEqual([]);
  });

  test('a replaced identity’s successor rebinds a link relik, not a private one', async () => {
    const w = world(backend);
    const before = await w.seedIdentity('owner@example.com');
    const link = await w.existing({ ownerIdentityId: before.identityId });
    const privately = await w.existing({
      access: 'private',
      ownerIdentityId: before.identityId,
      expiresAt: NOW + 30 * DAY,
    });
    await w.store.putOwnedRelic({
      relicId: link,
      ownerIdentityId: before.identityId,
      access: 'public',
      at: NOW,
    });
    const successor = 'd'.repeat(64);
    await w.store.replaceIdentity(
      identity({
        identityId: successor,
        email: before.email,
        address: before.email,
        kemKeyId: 'e'.repeat(64),
      }),
      before.identityId,
      NOW
    );
    const device = {
      email: before.email,
      identityId: successor,
      ...(await w.addDevice(successor)),
    };

    expect((await w.signedRepublish(device, link)).status).toBe(200);
    expect((await w.store.getRelic(link))!.ownerIdentityId).toBe(successor);
    expect(await w.owned(successor)).toEqual([link]);
    expect(await w.owned(before.identityId)).toEqual([]);

    const refused = await w.signedRepublish(device, privately);
    expect(refused.body['code']).toBe('owner_required');
    expect((await w.store.getRelic(privately))!.version).toBe(1);
  });

  test('of two racing binders one wins and the other changes nothing', async () => {
    const w = world(backend);
    const devices = [
      await w.enrolled('one@example.com'),
      await w.enrolled('two@example.com'),
    ];
    const id = await w.existing();
    w.race();
    const answers = await Promise.all(
      devices.map((device) => w.signedRepublish(device, id))
    );
    expect(answers.map((a) => a.status).sort()).toEqual([200, 403]);
    const winner = answers[0]!.status === 200 ? 0 : 1;
    const row = (await w.store.getRelic(id))!;
    expect(row.version).toBe(2);
    expect(row.ownerIdentityId).toBe(devices[winner]!.identityId);
    expect(await w.owned(devices[1 - winner]!.identityId)).toEqual([]);
  });

  test('the owner bind route refuses another address’s held relik', async () => {
    const w = world(backend);
    const thief = await w.enrolled('thief@example.com');
    const id = await w.existing({ ownerAddress: 'owner@example.com' });
    const nonce = encodeBase64url(randomBytes(32));
    const signature = await signStatement(
      signer(thief.keys),
      statementBytes('owner_bind', {
        at: NOW,
        device_id: thief.deviceId,
        nonce,
        owner_identity_id: thief.identityId,
        relic_id: id,
      } as never)
    );
    const answer = await w.send(`/api/relics/${id}/owner`, {
      body: {
        publish_token: TOKEN,
        device_auth: { device_id: thief.deviceId, nonce, at: NOW, signature },
      },
    });
    expect(answer.body['code']).toBe('owner_required');
    expect((await w.store.getRelic(id))!.ownerIdentityId).toBeUndefined();
  });

  test('takedown removes the owner index, by identity or by address', async () => {
    const w = world(backend);
    const device = await w.enrolled('owner@example.com');
    const byIdentity = await w.signedGrant(device);
    const byAddress = await w.grant(
      await w.grantBody(),
      await w.session('new@example.com')
    );
    for (const answer of [byIdentity, byAddress]) {
      const id = String(answer.body['relic_id']);
      // Takedown hashes the bytes before it deletes them.
      await w.land(id);
      const removed = await w.send(
        `/api/relics/${id}?reason=abuse&reference=r1`,
        { method: 'DELETE', headers: { authorization: `Bearer ${OPERATOR}` } }
      );
      expect(removed.status).toBe(200);
    }
    expect(await w.owned(device.identityId)).toEqual([]);
    expect(await w.held('new@example.com')).toEqual([]);
  });

  test('every spelling of a private relik’s id gets its refusals', async () => {
    const w = world(backend);
    const device = await w.enrolled('owner@example.com');
    const id = await w.existing({
      access: 'private',
      ownerIdentityId: device.identityId,
      expiresAt: NOW + 30 * DAY,
    });
    const alias = id.toUpperCase().replaceAll('1', 'L').replaceAll('0', 'O');
    expect(alias).not.toBe(id);
    for (const spelling of [id, alias]) {
      for (const extra of [{ title: 'Plaintext' }, { ttl_days: 3650 }]) {
        const path = `/api/relics/${spelling}/republish`;
        const answer = await w.republish(
          spelling,
          await w.sign(device, path, w.republishBody(extra))
        );
        expect(answer.body['code']).toBe('private_policy_violation');
      }
      const cover = await w.send(`/api/relics/${spelling}/cover`, {
        body: { publish_token: TOKEN },
      });
      expect(cover.body['code']).toBe('private_policy_violation');
    }
    expect((await w.store.getRelic(id))!.version).toBe(1);

    // The unsealed object must not be completed as a link relik's.
    w.storage.put(id, randomBytes(40));
    expect((await w.send(`/api/relics/${alias}/complete`, {})).status).not.toBe(
      200
    );
    expect((await w.store.getRelic(id))!.publishedAt).toBeUndefined();

    const next = await w.signedRepublish(device, alias);
    expect(next.body).toMatchObject({
      relic_id: id,
      version: 2,
      access: 'private',
      access_epoch: 0,
      owner_epoch: 0,
    });
  });

  test('a web publish naming its account is that account’s or nobody’s', async () => {
    for (const flag of ['off', 'required'] as const) {
      const w = world(backend, flag);
      logs();
      const owner = 'confirmed@example.com';
      for (const headers of [{}, await w.session('other@example.com')]) {
        const body = await w.grantBody({ expected_owner: owner });
        const answer = await w.grant(body, headers);
        expect(answer.status).toBe(401);
        expect(answer.body['code']).toBe('publish_identity_required');
        expect(answer.body['upload_url']).toBeUndefined();
        expect(
          await w.store.getRelic(String(body['relic_id']))
        ).toBeUndefined();
      }
      expect(await w.held('other@example.com')).toEqual([]);
      const matched = await w.grant(
        await w.grantBody({ expected_owner: 'Confirmed@Example.com' }),
        await w.session(owner)
      );
      expect(matched.body['owner']).toEqual({ email: owner, managed: false });
    }
  });

  test('a claim that outlives its identity is repaired by the successor', async () => {
    const w = world(backend);
    const email = 'new@example.com';
    const headers = await w.session(email);
    const answer = await w.grant(await w.grantBody(), headers);
    const id = String(answer.body['relic_id']);
    const before = await w.seedIdentity(email);
    const successor = 'd'.repeat(64);
    const update = w.store.updateRelic.bind(w.store);
    const spy = spyOn(w.store, 'updateRelic').mockImplementationOnce(
      async (target, change) => {
        await w.store.replaceIdentity(
          identity({
            identityId: successor,
            email,
            address: email,
            kemKeyId: 'e'.repeat(64),
          }),
          before.identityId,
          NOW
        );
        return update(target, change);
      }
    );
    restore.push(() => spy.mockRestore());
    const list = () =>
      w.send('/api/identity/relics', { method: 'GET', headers });

    await list();
    // The stale claim landed, and left the way back.
    expect((await w.store.getRelic(id))!.ownerIdentityId).toBe(
      before.identityId
    );
    expect(await w.held(email)).toEqual([id]);

    expect((await list()).body['owned']).toMatchObject([{ relic_id: id }]);
    expect((await w.store.getRelic(id))!.ownerIdentityId).toBe(successor);
    expect(await w.owned(successor)).toEqual([id]);
    expect(await w.owned(before.identityId)).toEqual([]);
    expect(await w.held(email)).toEqual([]);
  });

  test('a replaced owner’s approved device reads as revoked', async () => {
    const w = world(backend);
    const device = await w.enrolled('owner@example.com');
    await w.store.updateDevice(device.deviceId, (record) => ({
      ...record,
      cert: {
        ...record.cert,
        statements: [
          { kind: 'device_cert', statement: {}, identitySignature: 'sig' },
        ],
      },
    }));
    await w.store.putDeviceEnrollment({
      enrollmentId: 'enrollment',
      deviceId: device.deviceId,
      kemPublicKey: 'kem',
      sigPublicKey: 'sig',
      label: 'Laptop',
      backend: 'file',
      createdAt: NOW,
      expiresAt: NOW + DAY,
      status: 'approved',
    });
    const status = async () =>
      (await w.send('/api/devices/enrollments/enrollment', { method: 'GET' }))
        .body['device'];
    expect(await status()).toMatchObject({ revoked_at: null });
    await w.store.replaceIdentity(
      identity({
        identityId: 'd'.repeat(64),
        email: device.email,
        address: device.email,
        kemKeyId: 'e'.repeat(64),
      }),
      device.identityId,
      NOW
    );
    expect(await status()).toMatchObject({
      revoked_at: new Date(NOW).toISOString(),
    });
  });

  test('with the flag off, an unidentified publish goes on and logs only the client', async () => {
    const w = world(backend, 'off');
    const lines = logs();
    const granted = await w.grant(await w.grantBody());
    expect(granted.status).toBe(200);
    expect(granted.body['owner']).toBeNull();
    expect(granted.body).not.toHaveProperty('owner_check');
    const id = await w.existing();
    expect((await w.republish(id, w.republishBody())).status).toBe(200);
    expect(lines).toEqual([
      'relik: unowned publish client="relic-test/1"',
      'relik: unowned publish client="relic-mcp"',
    ]);
  });

  test('with the flag off, evidence is recorded when good and reported when not', async () => {
    const w = world(backend, 'off');
    logs();
    const owner = await w.enrolled('owner@example.com');
    const good = await w.signedGrant(owner);
    expect(good.body['owner']).toEqual({ email: owner.email, managed: true });

    const dead = await w.addDevice(owner.identityId, { revokedAt: NOW });
    const bad = await w.signedGrant({ ...owner, ...dead });
    expect(bad.status).toBe(200);
    expect(bad.body['owner']).toBeNull();
    expect(bad.body['owner_check']).toBe('device_revoked');

    const other = await w.enrolled('other@example.com');
    const id = await w.existing({ ownerIdentityId: owner.identityId });
    const taken = await w.signedRepublish(other, id);
    expect(taken.status).toBe(200);
    expect(taken.body['owner']).toBeNull();
    expect(taken.body['owner_check']).toBe('owner_required');
    expect((await w.store.getRelic(id))!.ownerIdentityId).toBe(
      owner.identityId
    );
    expect(await w.owned(other.identityId)).toEqual([]);
  });

  test('with the flag off, the losing racer still publishes and binds nothing', async () => {
    const w = world(backend, 'off');
    logs();
    const devices = [
      await w.enrolled('one@example.com'),
      await w.enrolled('two@example.com'),
    ];
    const id = await w.existing();
    w.race();
    const answers = await Promise.all(
      devices.map((device) => w.signedRepublish(device, id))
    );
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    const checks = answers.map((a) => a.body['owner_check'] ?? 'bound');
    expect(checks.sort()).toEqual(['bound', 'owner_required']);
    expect((await w.store.getRelic(id))!.version).toBe(3);
  });
});

test('a private republish keeps the owner index’s erasure time on GCS', async () => {
  const w = world('gcs');
  const device = await w.enrolled('owner@example.com');
  const expiresAt = NOW + 30 * DAY;
  const id = await w.existing({
    access: 'private',
    ownerIdentityId: device.identityId,
    expiresAt,
  });
  await w.store.putOwnedRelic({
    relicId: id,
    ownerIdentityId: device.identityId,
    access: 'private',
    at: NOW,
  });
  const erasure = () =>
    [...w.gcs!.objects].find(([name]) =>
      name.endsWith(`owner-relic/${device.identityId}/${id}.json`)
    )?.[1].customTime;
  const expected = new Date(expiresAt).toISOString();
  expect(erasure()).toBe(expected);
  expect((await w.signedRepublish(device, id)).status).toBe(200);
  expect(erasure()).toBe(expected);
});

test('production refuses to start with publish identity off', () => {
  const before = process.env['NODE_ENV'];
  process.env['NODE_ENV'] = 'production';
  try {
    const config = { ...DEFAULT_CONFIG, revision: '0'.repeat(40) };
    expect(() => assertConfig(config)).toThrow('publishIdentity');
    expect(() =>
      assertConfig({ ...config, publishIdentity: 'required' })
    ).not.toThrow();
  } finally {
    if (before === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = before;
  }
});
