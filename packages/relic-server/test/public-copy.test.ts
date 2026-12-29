/**
 * Public copies, slice 1 and 1b (`docs/plans/public-copy` 5 and 10.8): against
 * a loopback server with a scripted owner identity, on the memory store and on
 * the GCS store over its fake.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { encryptRelic, generateRelicId, openRelic } from '@relic/format';
import { COVER_HEIGHT, COVER_WIDTH } from '@relic/format/cover';
import {
  attestationChallenge,
  decodeBase64url,
  encodeBase64url,
  generateIdentityKeys,
  identityIdOf,
  keyCommitment,
  ownerPublishBodySha256,
  signStatement,
  statementBytes,
  type IdentityKeys,
} from '@relic/format/private';
import { createApp, type RelicApp } from '../src/app.ts';
import { DEFAULT_CONFIG, type RelicConfig } from '../src/config.ts';
import {
  kmsKeyWrapper,
  memoryKeyWrapper,
  publicCopyKeyAad,
} from '../src/key-wrap.ts';
import { gcsStorage } from '../src/gcs.ts';
import { MemoryStorage } from '../src/storage.ts';
import { MemoryStore, type RelicStore } from '../src/store.ts';
import { fakeAuthenticator } from './fake-authenticator.ts';
import { fakeGcs, storeOn, type FakeGcs } from './fake-gcs.ts';
import { DAY, NOW, relic } from './private-fixtures.ts';

const ORIGIN = 'https://relic.example';
const OPERATOR = 'operator-secret';

type Backend = 'memory' | 'gcs';
const BACKENDS: Backend[] = ['memory', 'gcs'];
type Body = Record<string, unknown>;

interface Person {
  readonly email: string;
  readonly auth: Awaited<ReturnType<typeof fakeAuthenticator>>;
  readonly cookie: string;
  keys?: IdentityKeys;
  identityId?: string;
}

/** Runs `hook` just before the numbered store or storage call of one request. */
interface Interleave {
  at: number;
  calls: number;
  hook: (() => Promise<void>) | undefined;
}

function interleaved<T extends object>(target: T, plan: Interleave): T {
  return new Proxy(target, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        const hook = plan.hook;
        if (hook !== undefined && plan.calls++ === plan.at) {
          plan.hook = undefined;
          await hook();
        }
        return Reflect.apply(value, object, args);
      };
    },
  });
}

let server: Bun.Server<undefined> | undefined;

afterEach(async () => {
  await server?.stop(true);
  server = undefined;
});

async function world(backend: Backend, config: Partial<RelicConfig> = {}) {
  await server?.stop(true);
  const clock = { now: NOW };
  const gcs: FakeGcs | undefined = backend === 'gcs' ? fakeGcs() : undefined;
  const store: RelicStore =
    gcs === undefined ? new MemoryStore() : storeOn(gcs, 8);
  const storage = new MemoryStorage();
  const plan: Interleave = { at: 0, calls: 0, hook: undefined };
  const settings: RelicConfig = {
    ...DEFAULT_CONFIG,
    publicCopies: 'all',
    ...config,
  };
  const app: RelicApp = createApp({
    config: settings,
    store: interleaved(store, plan),
    storage: interleaved(storage, plan),
    keyWrapper: memoryKeyWrapper(),
    operatorTokens: new Map([['ops', OPERATOR]]),
    now: () => clock.now,
  });
  // Bound to loopback alone, so no other listener can share the port.
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: app.fetch });
  const base = `http://127.0.0.1:${server.port}`;

  async function raw(
    path: string,
    init: RequestInit & { cookie?: string } = {}
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('x-forwarded-for', '198.51.100.30, 130.211.0.1');
    headers.set('connection', 'close');
    if (init.cookie !== undefined) headers.set('cookie', init.cookie);
    return fetch(`${base}${path}`, { ...init, headers });
  }

  async function send(
    path: string,
    init: RequestInit & { cookie?: string } = {}
  ): Promise<{ status: number; body: Body; headers: Headers }> {
    const response = await raw(path, init);
    const text = await response.text();
    return {
      status: response.status,
      body: text.startsWith('{') ? (JSON.parse(text) as Body) : { text },
      headers: response.headers,
    };
  }

  function post(body: unknown, cookie?: string) {
    return {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify(body),
      ...(cookie === undefined ? {} : { cookie }),
    };
  }

  async function person(email: string): Promise<Person> {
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
    const token = encodeBase64url(randomBytes(32));
    await store.putSession({
      tokenHash: createHash('sha256').update(token).digest('hex'),
      email,
      createdAt: NOW,
      expiresAt: NOW + 3000 * DAY,
      via: 'passkey',
    });
    return { email, auth, cookie: `relic_session=${token}` };
  }

  /** A passkey assertion over one statement, through the real nonce route. */
  async function attest(
    who: Person,
    kind: string,
    purpose: string,
    relicId: string | undefined,
    statement: Body
  ): Promise<Body> {
    const issued = await send(
      '/api/attest/nonce',
      post(
        relicId === undefined ? { purpose } : { purpose, relic_id: relicId },
        who.cookie
      )
    );
    expect({ status: issued.status, code: issued.body['code'] }).toEqual({
      status: 200,
      code: undefined,
    });
    const nonce = String(issued.body['nonce']);
    const bytes = statementBytes(kind as never, statement as never);
    const assertion = await who.auth.assert(
      {
        challenge: encodeBase64url(
          await attestationChallenge(decodeBase64url(nonce), [bytes])
        ),
        rpId: 'relic.example',
        timeout: 300_000,
        userVerification: 'required',
        allowCredentials: [{ type: 'public-key', id: who.auth.credentialId }],
      } as never,
      ORIGIN
    );
    const signature = await signStatement(
      async (data) =>
        new Uint8Array(
          await crypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' },
            who.keys!.sig.privateKey,
            data as BufferSource
          )
        ),
      bytes
    );
    const { clientExtensionResults: _prf, ...credential } =
      assertion as unknown as Body;
    return {
      nonce,
      statements: [{ kind, statement, identity_signature: signature }],
      credential,
    };
  }

  async function register(email: string): Promise<Person> {
    const who = await person(email);
    who.keys = await generateIdentityKeys();
    who.identityId = await identityIdOf(
      who.keys.kemPublicKey,
      who.keys.sigPublicKey
    );
    const attestation = await attest(
      who,
      'identity_register',
      'identity_register',
      undefined,
      {
        at: clock.now,
        email,
        identity_id: who.identityId,
        kem_public_key: encodeBase64url(who.keys.kemPublicKey),
        replaces: null,
        sig_public_key: encodeBase64url(who.keys.sigPublicKey),
      }
    );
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
    expect(response.status).toBe(201);
    return who;
  }

  const owner = await register('owner@example.com');

  /** An owned original: a link relik, or a private one with two sealed versions. */
  async function original(
    kind: 'link' | 'private',
    expiresAt?: number
  ): Promise<string> {
    const id = generateRelicId();
    const version = kind === 'private' ? 2 : 1;
    await store.createRelic(
      relic({
        id,
        version,
        expiresAt,
        ownerIdentityId: owner.identityId!,
        publishedAt: NOW,
        grantedAt: NOW,
        ...(kind === 'private'
          ? { access: 'private' as const, sealedVersion: 2, accessEpoch: 0 }
          : {}),
      })
    );
    storage.put(id, randomBytes(40));
    if (version === 2) storage.put(`${id}/v2`, randomBytes(40));
    return id;
  }

  async function prepare(
    originId: string,
    options: {
      cover?: Body | null;
      indexed?: boolean;
      title?: string | null;
      tamper?: Body;
    } = {}
  ) {
    const copyId = generateRelicId();
    const key = new Uint8Array(randomBytes(16));
    const content = new Uint8Array(randomBytes(100));
    const ciphertext = await encryptRelic({
      content,
      filename: 'a.bin',
      mimetype: 'application/octet-stream',
      key,
    });
    const body: Body = {
      copy_id: copyId,
      version: 1,
      renderer_class: 'binary',
      declared_size_bytes: content.length,
      declared_ciphertext_bytes: ciphertext.length,
      ciphertext_sha256: createHash('sha256').update(ciphertext).digest('hex'),
      key_commitment: await keyCommitment({
        relicId: copyId,
        version: 1,
        key,
      }),
      title: options.title ?? null,
      indexed: options.indexed ?? false,
      cover: options.cover ?? null,
    };
    const attestation = await attest(
      owner,
      'public_copy',
      'public_copy',
      originId,
      {
        at: clock.now,
        body_sha256: await ownerPublishBodySha256(body, 'attestation'),
        ciphertext_sha256: body['ciphertext_sha256'],
        copy_id: copyId,
        key_commitment: body['key_commitment'],
        owner_identity_id: owner.identityId!,
        relic_id: originId,
        version: 1,
      }
    );
    return {
      originId,
      copyId,
      key,
      content,
      ciphertext,
      body: { ...body, ...options.tamper, attestation } as Body,
    };
  }

  type Prepared = Awaited<ReturnType<typeof prepare>>;

  const create = (copy: Prepared, who: Person = owner) =>
    send(
      `/api/relics/${copy.originId}/public-copies`,
      post(copy.body, who.cookie)
    );

  const complete = (copy: Prepared, token: unknown, key?: Uint8Array) =>
    send(
      `/api/relics/${copy.copyId}/complete`,
      post(
        { copy_token: token, key: encodeBase64url(key ?? copy.key) },
        owner.cookie
      )
    );

  const cover = (copyId: string, token: unknown, png: Uint8Array) =>
    send(
      `/api/relics/${copyId}/cover`,
      post({
        publish_token: token,
        version: 1,
        kind: 'image',
        type: 'image/png',
        data: Buffer.from(png).toString('base64'),
      })
    );

  /** Create, PUT and complete. */
  async function publish(
    originId: string,
    options: Parameters<typeof prepare>[1] = {},
    png?: Uint8Array
  ) {
    const copy = await prepare(originId, options);
    const created = await create(copy);
    expect({ status: created.status, code: created.body['code'] }).toEqual({
      status: 201,
      code: undefined,
    });
    storage.put(copy.copyId, copy.ciphertext);
    const token = created.body['copy_token'];
    if (png !== undefined) {
      expect((await cover(copy.copyId, token, png)).status).toBe(200);
    }
    const done = await complete(copy, token);
    expect({ status: done.status, code: done.body['code'] }).toEqual({
      status: 200,
      code: undefined,
    });
    return { ...copy, token, created: created.body, done: done.body };
  }

  const mint = (id: string) => send(`/api/relics/${id}/mint`, post({}));

  async function revoke(copyId: string) {
    const attestation = await attest(owner, 'delete', 'delete', copyId, {
      at: clock.now,
      owner_identity_id: owner.identityId!,
      relic_id: copyId,
      versions: 'all',
    });
    return send(
      `/api/relics/${copyId}/delete`,
      post({ attestation }, owner.cookie)
    );
  }

  async function deleteOriginal(id: string, versions: 'all' | number[]) {
    const attestation = await attest(owner, 'delete', 'delete', id, {
      at: clock.now,
      owner_identity_id: owner.identityId!,
      relic_id: id,
      versions,
    });
    return send(
      `/api/relics/${id}/delete`,
      post({ attestation }, owner.cookie)
    );
  }

  const takedown = (id: string) =>
    send(`/api/relics/${id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${OPERATOR}` },
    });

  async function setLifetime(id: string, lifetime: number | 'never') {
    const attestation = await attest(
      owner,
      'relic_settings',
      'relic_settings',
      id,
      {
        at: clock.now,
        comments: true,
        decisions: false,
        lifetime,
        notifications: true,
        owner_identity_id: owner.identityId!,
        relic_id: id,
        signing: false,
        suggestions: true,
      }
    );
    return send(
      `/api/relics/${id}/settings`,
      post({ attestation }, owner.cookie)
    );
  }

  /** Nothing of the copy can be opened, and its key is gone. */
  async function expectDead(copyId: string): Promise<void> {
    const opened = await mint(copyId);
    expect(opened.status).not.toBe(200);
    expect(opened.body['content_key']).toBeUndefined();
    const row = await store.getRelic(copyId);
    expect(row?.publicCopy?.wrappedKey).toBeUndefined();
    expect(
      (await store.listOwnedRelics(owner.identityId!)).map((o) => o.relicId)
    ).not.toContain(copyId);
    expect(await store.listIndexedMarkers()).not.toContain(copyId);
  }

  return {
    clock,
    gcs,
    store,
    storage,
    plan,
    app,
    owner,
    raw,
    send,
    post,
    register,
    attest,
    original,
    prepare,
    create,
    complete,
    cover,
    publish,
    mint,
    revoke,
    deleteOriginal,
    takedown,
    setLifetime,
    expectDead,
  };
}

type World = Awaited<ReturnType<typeof world>>;

function pngChunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, tail]);
}

/** A valid cover raster whose bytes differ by `shade`. */
function png(shade = 0): Uint8Array<ArrayBuffer> {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(COVER_WIDTH, 0);
  header.writeUInt32BE(COVER_HEIGHT, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const pixels = Buffer.alloc(COVER_HEIGHT * (1 + COVER_WIDTH * 3), shade);
  for (let row = 0; row < COVER_HEIGHT; row++) {
    pixels[row * (1 + COVER_WIDTH * 3)] = 0;
  }
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', header),
      pngChunk('IDAT', deflateSync(pixels)),
      pngChunk('IEND', new Uint8Array()),
    ])
  );
}

function coverClaim(bytes: Uint8Array): Body {
  return {
    kind: 'image',
    type: 'image/png',
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
  };
}

const coverPath = (copyId: string, bytes: Uint8Array) =>
  `/${copyId}/cover/${createHash('sha256').update(bytes).digest('hex')}.png`;

describe.each(BACKENDS)('public copies on the %s store', (backend) => {
  test('an anonymous mint returns a key that decrypts the copy, and nothing names the original', async () => {
    const w = await world(backend);
    const origin = await w.original('private');
    let mints = 0;
    const consume = w.store.consumeMint.bind(w.store);
    w.store.consumeMint = (id) => {
      mints++;
      return consume(id);
    };
    const copy = await w.publish(origin, { title: 'Plan' });

    expect(copy.done['url']).toBe(`${ORIGIN}/${copy.copyId}`);
    const opened = await w.mint(copy.copyId);
    expect(opened.status).toBe(200);
    expect(opened.headers.get('cache-control')).toBe('no-store');
    const key = decodeBase64url(String(opened.body['content_key']));
    expect((await openRelic(copy.ciphertext, key)).content).toEqual(
      copy.content
    );
    // No open limit: nothing counts, so nothing can run out.
    expect(mints).toBe(0);
    expect((await w.store.getRelic(copy.copyId))?.mintsUsed).toBe(0);

    const shell = await w.send(`/${copy.copyId}`);
    const access = await w.send(`/api/relics/${copy.copyId}/access`);
    expect(access.body).toEqual({
      access: 'public_copy',
      relic_id: copy.copyId,
      manage: false,
    });
    expect(shell.body['text']).toContain('data-relic-access="public-copy"');
    expect(shell.headers.get('x-robots-tag')).toBe('noindex');
    for (const answer of [opened, shell, access]) {
      expect(JSON.stringify(answer.body)).not.toContain(origin);
    }

    // The key is held only wrapped.
    const held = [
      JSON.stringify(await w.store.getRelic(copy.copyId)),
      ...[...(w.gcs?.objects.values() ?? [])].map((object) => object.body),
    ].join('\n');
    for (const encoding of ['base64', 'base64url', 'hex'] as const) {
      expect(held).not.toContain(Buffer.from(copy.key).toString(encoding));
    }

    const managed = await w.send(`/api/relics/${copy.copyId}/access`, {
      cookie: w.owner.cookie,
    });
    expect(managed.body).toMatchObject({
      manage: true,
      origin_relic_id: origin,
      origin_version: 1,
    });
    const listed = await w.send(`/api/relics/${origin}/public-copies`, {
      cookie: w.owner.cookie,
    });
    expect(listed.body['copies']).toEqual([
      expect.objectContaining({
        relic_id: copy.copyId,
        title: 'Plan',
        version: 1,
        indexed: false,
      }),
    ]);
    const dashboard = await w.send('/api/identity/relics', {
      cookie: w.owner.cookie,
    });
    expect(dashboard.body['owned']).toEqual([
      expect.objectContaining({
        relic_id: copy.copyId,
        access: 'public_copy',
        origin_relic_id: origin,
        origin_version: 1,
        title: 'Plan',
      }),
    ]);
    // The same token and key again changes nothing.
    expect((await w.complete(copy, copy.token)).status).toBe(200);
  });

  describe.each(['link', 'private'] as const)('of a %s original', (kind) => {
    type End = readonly [
      string,
      (w: World, origin: string, copyId: string) => Promise<unknown>,
      string,
    ];
    const ends: readonly End[] = [
      ['revoke', (w, _origin, copy) => w.revoke(copy), 'relic_removed'],
      [
        'delete of the original',
        (w, origin) => w.deleteOriginal(origin, 'all'),
        'relic_removed',
      ],
      [
        'takedown of the original',
        (w, origin) => w.takedown(origin),
        'relic_removed',
      ],
      [
        'takedown of the copy',
        (w, _origin, copy) => w.takedown(copy),
        'relic_removed',
      ],
    ];
    const versionEnd: End = [
      'delete of the version',
      (w, origin) => w.deleteOriginal(origin, [1]),
      'relic_removed',
    ];

    for (const [name, end, code] of kind === 'private'
      ? [...ends, versionEnd]
      : ends) {
      test(`${name} refuses the next mint and destroys the key`, async () => {
        const w = await world(backend);
        const origin = await w.original(kind);
        const image = png();
        const copy = await w.publish(
          origin,
          { indexed: true, cover: coverClaim(image) },
          image
        );
        expect((await w.mint(copy.copyId)).status).toBe(200);

        await end(w, origin, copy.copyId);

        expect((await w.mint(copy.copyId)).body['code']).toBe(code);
        await w.expectDead(copy.copyId);
        expect(await w.storage.stat(copy.copyId)).toBeUndefined();
        expect((await w.raw(coverPath(copy.copyId, image))).status).toBe(404);
        expect(await w.store.listCovers(copy.copyId)).toEqual([]);
        expect(await w.store.listPublicCopies(origin)).toEqual([]);
      });
    }

    test('passing the expiry refuses, and leaves the key dated for erasure', async () => {
      const w = await world(backend);
      const deadline = NOW + 2 * DAY;
      const origin = await w.original(kind, deadline);
      const copy = await w.publish(origin);
      w.clock.now = deadline;

      expect((await w.mint(copy.copyId)).body['code']).toBe('relic_expired');
      expect(
        (await w.store.getRelic(copy.copyId))?.publicCopy?.wrappedKey
      ).toBeString();
      expect(w.storage.customTimeOf(copy.copyId)).toBe(deadline);
      if (w.gcs !== undefined) {
        expect(
          w.gcs.objects.get(`m/relic/${copy.copyId}.json`)?.customTime
        ).toBe(new Date(deadline).toISOString());
      }
    });
  });

  test("the original's lifetime carries to its copies", async () => {
    const w = await world(backend);
    const origin = await w.original('link', NOW + 2 * DAY);
    const image = png();
    const copy = await w.publish(
      origin,
      { indexed: true, cover: coverClaim(image) },
      image
    );
    const dated = () =>
      [
        `m/relic/${copy.copyId}.json`,
        `m/cover/${copy.copyId}/${String(coverClaim(image)['sha256'])}`,
        `m/public-copy/${origin}/${copy.copyId}.json`,
        `m/public-indexed/${copy.copyId}`,
        `m/owner-relic/${w.owner.identityId}/${copy.copyId}.json`,
      ].map((name) => w.gcs?.objects.get(name)?.customTime);
    const all = (time: number | undefined) =>
      Array<string | undefined>(5).fill(
        time === undefined ? undefined : new Date(time).toISOString()
      );
    if (w.gcs !== undefined) expect(dated()).toEqual(all(NOW + 2 * DAY));

    expect((await w.setLifetime(origin, 30)).status).toBe(200);
    w.clock.now = NOW + 3 * DAY;
    expect((await w.mint(copy.copyId)).status).toBe(200);
    expect((await w.store.getRelic(copy.copyId))?.expiresAt).toBe(
      NOW + 30 * DAY
    );
    expect(w.storage.customTimeOf(copy.copyId)).toBe(NOW + 30 * DAY);
    if (w.gcs !== undefined) expect(dated()).toEqual(all(NOW + 30 * DAY));

    expect((await w.setLifetime(origin, 1)).status).toBe(200);
    expect((await w.store.getRelic(copy.copyId))?.expiresAt).toBe(
      NOW + 4 * DAY
    );
    if (w.gcs !== undefined) expect(dated()).toEqual(all(NOW + 4 * DAY));

    expect((await w.setLifetime(origin, 'never')).status).toBe(200);
    w.clock.now = NOW + 400 * DAY;
    expect((await w.mint(copy.copyId)).status).toBe(200);
    expect(w.storage.customTimeOf(copy.copyId)).toBe(Date.UTC(2200, 0, 1));
    if (w.gcs !== undefined) expect(dated()).toEqual(all(undefined));
  });

  test('a copy made of a finite original that stops expiring mid-upload is not erased early', async () => {
    const w = await world(backend);
    const origin = await w.original('link', NOW + 2 * DAY);
    const copy = await w.prepare(origin);
    const created = await w.create(copy);
    w.storage.put(copy.copyId, copy.ciphertext);
    expect((await w.setLifetime(origin, 'never')).status).toBe(200);
    const done = await w.complete(copy, created.body['copy_token']);
    expect(done.body['relic_expires_at']).toBeNull();
    expect(w.storage.customTimeOf(copy.copyId)).toBe(Date.UTC(2200, 0, 1));
    expect((await w.store.getRelic(copy.copyId))?.expiresAt).toBeUndefined();
  });

  test('every other relik action on a copy refuses', async () => {
    const w = await world(backend);
    const origin = await w.original('link');
    const copy = await w.publish(origin);
    const routes: readonly [string, string][] = [
      ['POST', 'republish'],
      ['GET', 'comments'],
      ['POST', 'comments'],
      ['DELETE', 'comments/abc'],
      ['PATCH', 'comments/abc'],
      ['POST', 'comments/list'],
      ['POST', 'share'],
      ['GET', 'unsubscribe'],
      ['POST', 'settings'],
      ['POST', 'decisions'],
      ['POST', 'decisions/list'],
      ['POST', 'signing/requests'],
      ['POST', 'signing/signatures'],
      ['POST', 'receipts/opened'],
      ['POST', 'read-resume'],
      ['POST', 'requests'],
      ['GET', 'requests'],
      ['GET', 'invites'],
      ['POST', 'grants'],
      ['GET', 'grants'],
      ['POST', 'revocations'],
      ['POST', 'recipients'],
      ['POST', 'versions/1/key'],
      ['POST', 'versions/1/upload-grant'],
      ['POST', 'owner'],
      ['POST', 'public-copies'],
      ['GET', 'public-copies'],
      ['POST', 'cover'],
    ];
    for (const [method, action] of routes) {
      const answer = await w.send(`/api/relics/${copy.copyId}/${action}`, {
        ...w.post({ publish_token: copy.token }, w.owner.cookie),
        method,
        ...(method === 'GET' ? { body: null } : {}),
      });
      expect([action, method, answer.body['code']]).toEqual([
        action,
        method,
        'public_copy_unsupported',
      ]);
    }
  });

  test('refuses a create or complete that does not match what the owner approved', async () => {
    const w = await world(backend);
    const origin = await w.original('link');
    const stranger = await w.register('stranger@example.com');

    const tampered = await w.prepare(origin, { tamper: { title: 'Other' } });
    expect((await w.create(tampered)).body['code']).toBe('invalid_statement');
    const taken = await w.prepare(origin);
    expect((await w.create(taken, stranger)).body['code']).toBe(
      'owner_required'
    );
    const empty = await w.prepare(origin, {
      tamper: { declared_size_bytes: 0 },
    });
    expect((await w.create(empty)).body['copy_check']).toBe('empty');
    expect(await w.store.listPublicCopies(origin)).toEqual([]);

    const copy = await w.prepare(origin);
    const created = await w.create(copy);
    const token = created.body['copy_token'];
    expect((await w.mint(copy.copyId)).body['code']).toBe(
      'relic_not_yet_published'
    );
    expect((await w.complete(copy, token)).body['code']).toBe(
      'relic_not_yet_published'
    );
    const swapped = copy.ciphertext.slice();
    swapped[swapped.length - 1]! ^= 1;
    w.storage.put(copy.copyId, swapped);
    expect((await w.complete(copy, token)).body['code']).toBe(
      'seal_digest_mismatch'
    );
    w.storage.put(copy.copyId, copy.ciphertext);
    expect((await w.complete(copy, 'wrong')).body['copy_check']).toBe('token');
    expect(
      (await w.complete(copy, token, new Uint8Array(16))).body['copy_check']
    ).toBe('key');
    expect((await w.complete(copy, token)).status).toBe(200);
  });

  test('creation is gated by the address list, and the limit counts twenty', async () => {
    const off = await world(backend, { publicCopies: ['other@example.com'] });
    const refused = await off.prepare(await off.original('link'));
    expect((await off.create(refused)).body['code']).toBe(
      'public_copies_disabled'
    );

    const w = await world(backend);
    const origin = await w.original('link');
    for (let index = 0; index < 20; index++) {
      expect((await w.create(await w.prepare(origin))).status).toBe(201);
    }
    const extra = await w.prepare(origin);
    expect((await w.create(extra)).body['code']).toBe('public_copy_limit');
    expect((await w.store.listPublicCopies(origin)).length).toBe(20);
    // Uploads abandoned for a day make room.
    w.clock.now = NOW + DAY;
    expect((await w.create(await w.prepare(origin))).status).toBe(201);
    expect((await w.store.listPublicCopies(origin)).length).toBe(1);
  });

  test('a takedown says what it reached and keeps the record of the copy', async () => {
    const w = await world(backend);
    const origin = await w.original('link');
    const first = await w.publish(origin);
    const second = await w.publish(origin);

    // A copy taken down leaves the original to the operator, and names it.
    const one = await w.takedown(first.copyId);
    expect(one.body).toMatchObject({
      deleted: true,
      origin_relic_id: origin,
      ciphertext_hash: first.body['ciphertext_sha256'],
    });
    expect(await w.store.getTombstone(origin)).toBeUndefined();
    expect((await w.mint(second.copyId)).status).toBe(200);
    expect((await w.takedown(first.copyId)).body['already_deleted']).toBe(true);

    const all = await w.takedown(origin);
    expect(all.body['public_copies_deleted']).toBe(1);
    expect(await w.store.getTombstone(second.copyId)).toMatchObject({
      operator: 'ops',
      reasonClass: 'abuse',
      ciphertextHash: second.body['ciphertext_sha256'],
    });
    expect(
      await w.store.isBlocklisted(String(second.body['ciphertext_sha256']))
    ).toBe(true);
    // The operator's record stays; its key does not.
    const row = await w.store.getRelic(second.copyId);
    expect(row?.publicCopy?.destroyedAt).toBe(NOW);
    expect(row?.publicCopy?.wrappedKey).toBeUndefined();
  });

  test('indexing is off until the owner turns it on', async () => {
    const w = await world(backend);
    const origin = await w.original('link');
    const copy = await w.publish(origin);
    const robots = async () => (await w.send('/robots.txt')).body['text'];
    expect(await robots()).toBe('User-agent: *\nDisallow: /\n');

    const toggle = async (indexed: boolean) => {
      const attestation = await w.attest(
        w.owner,
        'public_copy_settings',
        'public_copy_settings',
        copy.copyId,
        {
          at: w.clock.now,
          indexed,
          owner_identity_id: w.owner.identityId!,
          relic_id: copy.copyId,
        }
      );
      return w.send(
        `/api/relics/${copy.copyId}/public-settings`,
        w.post({ attestation }, w.owner.cookie)
      );
    };
    expect((await toggle(true)).body).toEqual({ indexed: true });
    expect(await robots()).toBe(
      `User-agent: *\nAllow: /${copy.copyId}$\nDisallow: /\n`
    );
    expect(
      (await w.send(`/${copy.copyId}`)).headers.get('x-robots-tag')
    ).toBeNull();
    expect((await toggle(false)).body).toEqual({ indexed: false });
    expect(await robots()).toBe('User-agent: *\nDisallow: /\n');
  });

  test('a cover is taken only when its exact bytes were approved', async () => {
    const w = await world(backend);
    const origin = await w.original('private');
    const image = png();

    const bare = await w.prepare(origin);
    const bareToken = (await w.create(bare)).body['copy_token'];
    w.storage.put(bare.copyId, bare.ciphertext);
    expect((await w.cover(bare.copyId, bareToken, image)).body['code']).toBe(
      'public_copy_unsupported'
    );

    const copy = await w.prepare(origin, { cover: coverClaim(image) });
    const token = (await w.create(copy)).body['copy_token'];
    w.storage.put(copy.copyId, copy.ciphertext);
    expect((await w.cover(copy.copyId, token, png(1))).body).toMatchObject({
      code: 'invalid_public_copy',
      copy_check: 'cover',
    });
    expect((await w.cover(copy.copyId, token, image)).status).toBe(200);
    expect((await w.cover(copy.copyId, token, image)).status).toBe(200);
    // A pending copy serves no image.
    expect((await w.raw(coverPath(copy.copyId, image))).status).toBe(404);
    expect((await w.complete(copy, token)).status).toBe(200);

    const served = await w.raw(coverPath(copy.copyId, image));
    expect(served.status).toBe(200);
    expect(served.headers.get('cache-control')).toBe('public, max-age=300');
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(image);
    expect((await w.send(`/${copy.copyId}`)).body['text']).toContain(
      `${ORIGIN}${coverPath(copy.copyId, image)}`
    );
    const index = await w.send(`/api/covers?ids=${copy.copyId}`);
    expect(index.body['covers']).toEqual({
      [copy.copyId]: coverPath(copy.copyId, image),
    });
  });
});

describe('the storage grants of a copy', () => {
  test('a create-only upload cannot replace, and a read names one generation', async () => {
    const gcs = fakeGcs();
    const storage = gcsStorage({
      bucket: 'relics',
      signer: {
        clientEmail: 'app@example.com',
        sign: async () => new Uint8Array(1),
      },
    });
    const upload = await storage.signUpload('copy', 3, 60, NOW, NOW, true);
    expect(upload.headers['x-goog-if-generation-match']).toBe('0');
    const put = (bytes: string) =>
      gcs.fetch(upload.url, {
        method: 'PUT',
        headers: upload.headers,
        body: bytes,
      });
    expect((await put('one')).status).toBe(200);
    expect((await put('two')).status).toBe(412);

    const generation = String([...gcs.objects.values()][0]!.generation);
    const read = await storage.signDownload('copy', 60, NOW, generation);
    expect(await (await gcs.fetch(read.url)).text()).toBe('one');
    // Torn down, then restored with the still-valid upload grant.
    gcs.objects.clear();
    expect((await put('two')).status).toBe(200);
    expect((await gcs.fetch(read.url)).status).toBe(404);
  });
});

describe.each(BACKENDS)('public copy races on the %s store', (backend) => {
  test('only the verified bytes are served', async () => {
    const w = await world(backend);
    const origin = await w.original('link');
    const copy = await w.publish(origin);
    const verified = (await w.storage.stat(copy.copyId))!.generation!;
    const opened = await w.mint(copy.copyId);
    expect(
      new URL(String(opened.body['url'])).searchParams.get('generation')
    ).toBe(verified);

    w.storage.put(copy.copyId, copy.ciphertext.slice());
    const replaced = await w.mint(copy.copyId);
    expect(replaced.body['code']).toBe('relic_removed');
    expect(replaced.body['content_key']).toBeUndefined();
  });

  test('a lifetime write that lands late is written over', async () => {
    for (let at = 0; ; at++) {
      const w = await world(backend);
      const origin = await w.original('link', NOW + 2 * DAY);
      const image = png();
      const copy = await w.publish(
        origin,
        { indexed: true, cover: coverClaim(image) },
        image
      );
      // A second change commits and finishes while the first one's numbered
      // write is still on its way.
      let calls = 0;
      let ran = false;
      const sync = w.store.syncPublicCopyTimes.bind(w.store);
      w.store.syncPublicCopyTimes = async (ref, expiresAt, only) => {
        if (calls++ === at) {
          ran = true;
          expect((await w.setLifetime(origin, 1)).status).toBe(200);
        }
        return sync(ref, expiresAt, only);
      };
      expect((await w.setLifetime(origin, 'never')).status).toBe(200);
      if (!ran) break;
      const { expiresAt } = (await w.store.getRelic(origin))!;
      expect([at, (await w.store.getRelic(copy.copyId))?.expiresAt]).toEqual([
        at,
        expiresAt,
      ]);
      if (w.gcs !== undefined) {
        const wanted =
          expiresAt === undefined
            ? undefined
            : new Date(expiresAt).toISOString();
        const dated = [
          `m/relic/${copy.copyId}.json`,
          `m/cover/${copy.copyId}/${String(coverClaim(image)['sha256'])}`,
          `m/public-copy/${origin}/${copy.copyId}.json`,
          `m/public-indexed/${copy.copyId}`,
          `m/owner-relic/${w.owner.identityId}/${copy.copyId}.json`,
        ].map((name) => w.gcs!.objects.get(name)?.customTime);
        expect([at, dated]).toEqual([at, Array(5).fill(wanted)]);
      }
    }
  }, 60_000);

  test('a lifetime change that fails gives the copies back the old one', async () => {
    const w = await world(backend);
    const origin = await w.original('link', NOW + 2 * DAY);
    const copy = await w.publish(origin);
    const update = w.store.updateRelic.bind(w.store);
    w.store.updateRelic = async (id, change) => {
      if (id === origin) throw new Error('store down');
      return update(id, change);
    };
    expect((await w.setLifetime(origin, 30)).status).toBe(500);
    expect((await w.store.getRelic(copy.copyId))?.expiresAt).toBe(
      NOW + 2 * DAY
    );
  });

  const crossings: readonly [
    string,
    (w: World, origin: string, copyId: string) => Promise<unknown>,
  ][] = [
    ['a revoke', (w, _origin, copy) => w.revoke(copy)],
    [
      'a delete of the original',
      (w, origin) => w.deleteOriginal(origin, 'all'),
    ],
    ['a takedown', (w, origin) => w.takedown(origin)],
    [
      'the expiry',
      async (w) => {
        w.clock.now = NOW + 2 * DAY;
      },
    ],
  ];
  for (const [name, cross] of crossings) {
    test(`${name} crossing a mint keeps the key`, async () => {
      const w = await world(backend);
      const origin = await w.original('link', NOW + 2 * DAY);
      const copy = await w.publish(origin);
      const append = w.store.appendMintLog.bind(w.store);
      let armed = true;
      w.store.appendMintLog = async (event) => {
        if (armed) {
          armed = false;
          await cross(w, origin, copy.copyId);
        }
        return append(event);
      };
      const opened = await w.mint(copy.copyId);
      expect(armed).toBe(false);
      expect(opened.status).not.toBe(200);
      expect(opened.body['content_key']).toBeUndefined();
    });
  }

  /** Every `robots.txt` path the store would let a crawler list. */
  const robots = async (w: World) =>
    String((await w.send('/robots.txt')).body['text']);
  const NOTHING = 'User-agent: *\nDisallow: /\n';

  const optIn = async (w: World, copyId: string, indexed: boolean) => {
    const attestation = await w.attest(
      w.owner,
      'public_copy_settings',
      'public_copy_settings',
      copyId,
      {
        at: w.clock.now,
        indexed,
        owner_identity_id: w.owner.identityId!,
        relic_id: copyId,
      }
    );
    return w.send(
      `/api/relics/${copyId}/public-settings`,
      w.post({ attestation }, w.owner.cookie)
    );
  };

  test('an opt-out that overtakes an opt-in leaves nothing listed', async () => {
    const w = await world(backend);
    const copy = await w.publish(await w.original('link'));
    const set = w.store.setIndexedMarker.bind(w.store);
    let armed = true;
    w.store.setIndexedMarker = async (id, on, expiresAt) => {
      if (armed && on) {
        armed = false;
        expect((await optIn(w, copy.copyId, false)).status).toBe(200);
      }
      return set(id, on, expiresAt);
    };
    expect((await optIn(w, copy.copyId, true)).status).toBe(200);
    expect(armed).toBe(false);
    expect(await w.store.listIndexedMarkers()).toEqual([]);
    expect(await robots(w)).toBe(NOTHING);
  });

  test('a marker left behind lists neither an opted-out nor a dead copy', async () => {
    const w = await world(backend);
    const origin = await w.original('link', NOW + 2 * DAY);
    const out = await w.publish(origin);
    await w.store.setIndexedMarker(out.copyId, true);
    expect(await robots(w)).toBe(NOTHING);

    const expiring = await w.publish(origin, { indexed: true });
    expect(await robots(w)).toContain(expiring.copyId);
    w.clock.now = NOW + 2 * DAY;
    expect(await robots(w)).toBe(NOTHING);
  });

  test('a completion whose listing was erased lists the copy again', async () => {
    const w = await world(backend);
    const origin = await w.original('link');
    const copy = await w.prepare(origin);
    const created = await w.create(copy);
    w.storage.put(copy.copyId, copy.ciphertext);
    await w.store.deletePublicCopyIndex(origin, copy.copyId);
    expect((await w.complete(copy, created.body['copy_token'])).status).toBe(
      200
    );
    expect(
      (await w.store.listPublicCopies(origin)).map((ref) => ref.copyId)
    ).toEqual([copy.copyId]);
  });
});

test('an abandoned upload is dated for erasure, and publishing moves it', async () => {
  const w = await world('gcs');
  const origin = await w.original('link');
  const image = png();
  const copy = await w.prepare(origin, { cover: coverClaim(image) });
  const token = (await w.create(copy)).body['copy_token'];
  w.storage.put(copy.copyId, copy.ciphertext);
  expect((await w.cover(copy.copyId, token, image)).status).toBe(200);
  const dated = () =>
    [
      `m/relic/${copy.copyId}.json`,
      `m/cover/${copy.copyId}/${String(coverClaim(image)['sha256'])}`,
      `m/public-copy/${origin}/${copy.copyId}.json`,
    ].map((name) => w.gcs!.objects.get(name)?.customTime);
  const created = new Date(NOW).toISOString();
  expect(dated()).toEqual([created, created, created]);
  expect(w.storage.customTimeOf(copy.copyId)).toBe(NOW);

  expect((await w.complete(copy, token)).status).toBe(200);
  expect(dated()).toEqual([undefined, undefined, undefined]);
  expect(w.storage.customTimeOf(copy.copyId)).toBe(Date.UTC(2200, 0, 1));
});

describe('a completion for an id with no row', () => {
  /** A request body that says whether anyone read it. */
  function watched(text: string) {
    let read = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          read = true;
          controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      },
      { highWaterMark: 0 }
    );
    return { body, read: () => read };
  }

  const post = (w: World, id: string, body: ReadableStream<Uint8Array>) =>
    w.app.fetch(
      new Request(`${ORIGIN}/api/relics/${id}/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        duplex: 'half',
      } as RequestInit)
    );

  const code = async (response: Response) =>
    ((await response.json()) as Body)['code'];

  test('reads no body unless the id was removed, and then within bounds', async () => {
    const w = await world('memory', {
      publishRateLimit: { limit: 2, windowSeconds: 3600 },
    });
    const unknown = watched('{"copy_token":"t"}');
    expect(await code(await post(w, generateRelicId(), unknown.body))).toBe(
      'relic_not_found'
    );
    expect(unknown.read()).toBe(false);

    const gone = generateRelicId();
    await w.store.putTombstone({ kind: 'owner', id: gone, deletedAt: NOW });
    const huge = `{"copy_token":"${'a'.repeat(70_000)}"}`;
    expect(await code(await post(w, gone, watched(huge).body))).toBe(
      'invalid_public_copy'
    );
    const limited = watched('{"copy_token":"t"}');
    expect(await code(await post(w, gone, limited.body))).toBe(
      'publish_rate_limited'
    );
    expect(limited.read()).toBe(false);
  });
});

/** A copy left by any step of a request that a delete crossed. */
async function crossed(
  backend: Backend,
  kind: 'link' | 'private',
  during: 'create' | 'complete',
  end: (w: World, origin: string, copyId: string) => Promise<{ status: number }>
): Promise<void> {
  for (let at = 0; ; at++) {
    const w = await world(backend);
    const origin = await w.original(kind);
    const copy = await w.prepare(origin, { indexed: true });
    let ended: number | undefined;
    let reached = false;
    /** One request with the delete armed; `reached` when it got that far. */
    const armed = async <T>(request: () => Promise<T>): Promise<T> => {
      w.plan.at = at;
      w.plan.calls = 0;
      w.plan.hook = async () => {
        reached = true;
        ended = (await end(w, origin, copy.copyId)).status;
      };
      const answer = await request();
      w.plan.hook = undefined;
      return answer;
    };

    const created =
      during === 'create'
        ? await armed(() => w.create(copy))
        : await w.create(copy);
    if (created.status === 201) {
      w.storage.put(copy.copyId, copy.ciphertext);
      const finish = () => w.complete(copy, created.body['copy_token']);
      await (during === 'complete' ? armed(finish) : finish());
    }
    // Past the last call: the delete lands after the request has answered.
    const past = !reached;
    if (past) ended = (await end(w, origin, copy.copyId)).status;
    // A revoke of an id that does not exist yet removes nothing.
    if (ended === 200) await w.expectDead(copy.copyId);
    if (past) return;
  }
}

describe.each(BACKENDS)(
  'a delete crossing a copy at every step, on the %s store',
  (backend) => {
    for (const during of ['create', 'complete'] as const) {
      test(`delete of the original during ${during}`, async () => {
        for (const kind of ['link', 'private'] as const) {
          await crossed(backend, kind, during, (w, origin) =>
            w.deleteOriginal(origin, 'all')
          );
        }
      }, 120_000);

      test(`delete of the version during ${during}`, async () => {
        await crossed(backend, 'private', during, (w, origin) =>
          w.deleteOriginal(origin, [1])
        );
      }, 120_000);

      test(`takedown of the original during ${during}`, async () => {
        await crossed(backend, 'link', during, (w, origin) =>
          w.takedown(origin)
        );
      }, 120_000);

      test(`takedown of the copy during ${during}`, async () => {
        await crossed(backend, 'link', during, (w, _origin, copy) =>
          w.takedown(copy)
        );
      }, 120_000);

      test(`revoke during ${during}`, async () => {
        await crossed(backend, 'link', during, async (w, _origin, copy) => {
          // The owner cannot name a copy whose row does not exist yet.
          if ((await w.store.getRelic(copy)) === undefined) {
            return { status: 404 };
          }
          return w.revoke(copy);
        });
      }, 120_000);
    }
  }
);

describe('key wrapping', () => {
  test('a wrapped key does not open under another copy', async () => {
    const wrapper = memoryKeyWrapper();
    const key = new Uint8Array(randomBytes(16));
    const wrapped = await wrapper.wrap(key, publicCopyKeyAad('a'.repeat(26)));
    expect(
      await wrapper.unwrap(wrapped, publicCopyKeyAad('a'.repeat(26)))
    ).toEqual(key);
    await expect(
      wrapper.unwrap(wrapped, publicCopyKeyAad('b'.repeat(26)))
    ).rejects.toThrow();
  });

  test('KMS receives the key and its binding, and a refusal throws', async () => {
    const calls: { url: string; body: Body }[] = [];
    let status = 200;
    const wrapper = kmsKeyWrapper({
      keyName: 'projects/p/locations/l/keyRings/r/cryptoKeys/k',
      getAccessToken: async () => 'token',
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, body: JSON.parse(String(init.body)) as Body });
        return Response.json(
          url.endsWith(':encrypt')
            ? { ciphertext: 'd3JhcHBlZA==' }
            : { plaintext: 'AQID' },
          { status }
        );
      }) as unknown as typeof globalThis.fetch,
    });
    const aad = publicCopyKeyAad('a'.repeat(26));
    const additionalAuthenticatedData = Buffer.from(
      `relic/public-copy-key/v1\0${'a'.repeat(26)}\0\0\0\x01`
    ).toString('base64');

    expect(await wrapper.wrap(new Uint8Array([1, 2, 3]), aad)).toBe(
      'd3JhcHBlZA=='
    );
    expect(await wrapper.unwrap('d3JhcHBlZA==', aad)).toEqual(
      new Uint8Array([1, 2, 3])
    );
    const root =
      'https://cloudkms.googleapis.com/v1/projects/p/locations/l/keyRings/r/cryptoKeys/k';
    expect(calls).toEqual([
      {
        url: `${root}:encrypt`,
        body: { plaintext: 'AQID', additionalAuthenticatedData },
      },
      {
        url: `${root}:decrypt`,
        body: { ciphertext: 'd3JhcHBlZA==', additionalAuthenticatedData },
      },
    ]);
    status = 403;
    await expect(wrapper.unwrap('d3JhcHBlZA==', aad)).rejects.toThrow('403');
  });
});

describe('a delete crossing a cover upload, at each of its three writes', () => {
  const ends: readonly [
    string,
    (w: World, origin: string, copyId: string) => Promise<{ status: number }>,
  ][] = [
    ['revoke', (w, _origin, copy) => w.revoke(copy)],
    ['delete of the original', (w, origin) => w.deleteOriginal(origin, 'all')],
    ['takedown of the original', (w, origin) => w.takedown(origin)],
  ];
  for (const [name, end] of ends) {
    for (const step of ['image', 'row', 'settle', 'after'] as const) {
      test(`${name} before the ${step} step leaves no servable cover`, async () => {
        const w = await world('gcs');
        const gcs = w.gcs!;
        const origin = await w.original('link');
        const image = png();
        const copy = await w.prepare(origin, { cover: coverClaim(image) });
        const token = (await w.create(copy)).body['copy_token'];
        w.storage.put(copy.copyId, copy.ciphertext);
        const object = `m/cover/${copy.copyId}/${String(coverClaim(image)['sha256'])}`;
        let ran = false;
        const cross = async () => {
          ran = true;
          expect((await end(w, origin, copy.copyId)).status).toBe(200);
        };
        if (step === 'image') gcs.beforeNextUpload(object, cross);
        if (step === 'row') {
          gcs.beforeNextReplace(`m/relic/${copy.copyId}.json`, cross);
        }
        if (step === 'settle') gcs.beforeNextReplace(object, cross);
        await w.cover(copy.copyId, token, image);
        if (step === 'after') await cross();
        expect(ran).toBe(true);

        await w.complete(copy, token);
        expect((await w.raw(coverPath(copy.copyId, image))).status).toBe(404);
        const left = gcs.objects.get(object);
        if (left !== undefined) {
          expect(Date.parse(left.customTime!)).toBeLessThanOrEqual(w.clock.now);
        }
        await w.expectDead(copy.copyId);
      });
    }
  }

  test('an image whose row never landed is dated for erasure', async () => {
    const w = await world('gcs');
    const origin = await w.original('link');
    const image = png();
    const copy = await w.prepare(origin, { cover: coverClaim(image) });
    const token = (await w.create(copy)).body['copy_token'];
    w.storage.put(copy.copyId, copy.ciphertext);
    const object = `m/cover/${copy.copyId}/${String(coverClaim(image)['sha256'])}`;
    w.gcs!.beforeNextReplace(`m/relic/${copy.copyId}.json`, async () => {
      throw new Error('crash before the row names the image');
    });
    expect((await w.cover(copy.copyId, token, image)).status).toBe(500);
    expect(w.gcs!.objects.get(object)?.customTime).toBe(
      new Date(w.clock.now).toISOString()
    );
  });
});
