import { describe, expect, test } from 'bun:test';
import {
  attestationChallenge,
  browserFingerprint,
  decodeBase64url,
  deriveKek,
  deviceIdOf,
  encodeBase64url,
  encryptIdentityBundle,
  generateIdentityKeys,
  handOffIdentity,
  type Holder,
  type IdentityKeys,
  identityIdOf,
  openHandedIdentity,
  parseStatement,
  signStatement,
  statementBytes,
  verifyStatement,
} from '@relic/format/private';
import {
  finishEnrollment,
  parseAuthorizeFragment,
} from '../src/private/authorize-browser.ts';
import {
  type BrowserKeyRecord,
  type BrowserKeyStore,
  browserLabel,
  enrollBrowser,
  ensureBrowserSession,
  generateBrowserKey,
} from '../src/private/browser-key.ts';
import { safeReturnPath } from '../src/private/browser-marker.ts';
import { attest, loadIdentityState, unlock } from '../src/private/keys.ts';
import type { ViewerDeps } from '../src/viewer.ts';

const ORIGIN = 'https://relik.example';
const EMAIL = 'ines@harbor.example';
const ENROLLMENT = 'k3vtn8xq0r5mwy2hfd7cjb4ase';
const RAW_ID = new Uint8Array([1, 2, 3, 4]);
const PRF = new Uint8Array(32).fill(7);

function memoryStore(): BrowserKeyStore & { record?: BrowserKeyRecord } {
  const store: BrowserKeyStore & { record?: BrowserKeyRecord } = {
    marker: () => store.record?.state,
    read: async () => store.record,
    write: async (record) => {
      store.record = record;
    },
    remove: async () => {
      delete store.record;
    },
  };
  return store;
}

interface Owner {
  readonly keys: IdentityKeys;
  readonly identityId: string;
  readonly kek: CryptoKey;
  readonly bundle: string;
  sign(bytes: Uint8Array): Promise<Uint8Array>;
}

/** An owner's identity, bundled under a passkey as the service holds it. */
async function owner(): Promise<Owner> {
  const keys = await generateIdentityKeys();
  const identityId = await identityIdOf(keys.kemPublicKey, keys.sigPublicKey);
  const kek = await deriveKek(PRF, RAW_ID);
  const bundle = await encryptIdentityBundle(kek, keys, RAW_ID);
  const sign = async (bytes: Uint8Array) =>
    new Uint8Array(
      await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        keys.sig.privateKey,
        new Uint8Array(bytes)
      )
    );
  return { keys, identityId, kek, bundle, sign };
}

/**
 * The slice of the service these flows touch. It checks the browser's
 * signatures itself, so a wrong statement or key fails here as it would there.
 */
async function service(deps: { store: BrowserKeyStore }) {
  const me = await owner();
  const state = {
    status: 'pending' as 'pending' | 'approved' | 'gone',
    revoked: false,
    session: null as { email: string; browser_id: string | null } | null,
    browser: undefined as
      | { browser_id: string; sealed_bundle: string; cert: object }
      | undefined,
    requests: [] as string[],
    proofValid: false,
    off: false,
  };
  const verify = async (assertion: {
    statement: Record<string, unknown>;
    signature: string;
  }) => {
    const record = await deps.store.read();
    if (record === undefined) return false;
    const statement = parseStatement('browser_assertion', assertion.statement);
    return (
      statement.origin === ORIGIN &&
      statement.identity_id === me.identityId &&
      (await verifyStatement(
        record.sigPublicKey,
        statementBytes('browser_assertion', statement),
        assertion.signature
      ))
    );
  };
  const nonce = encodeBase64url(new Uint8Array(32).fill(9));
  const fetch = async (input: unknown, init?: RequestInit) => {
    const path = String(input).slice(ORIGIN.length);
    state.requests.push(`${init?.method ?? 'GET'} ${path}`);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (path === '/api/browsers/enrollments') {
      const record = await deps.store.read();
      state.proofValid = await verifyStatement(
        decodeBase64url(body.sig_public_key),
        statementBytes(
          'browser_enroll',
          parseStatement('browser_enroll', body.proof.statement)
        ),
        body.proof.signature
      );
      return Response.json(
        {
          enrollment_id: ENROLLMENT,
          browser_id: record?.browserId,
          expires_at: new Date(Date.now() + 900_000).toISOString(),
        },
        { status: 201 }
      );
    }
    if (path === `/api/browsers/enrollments/${ENROLLMENT}`) {
      if (state.status === 'gone') return new Response('{}', { status: 404 });
      return Response.json(
        state.status === 'pending'
          ? { status: 'pending' }
          : { status: 'approved', browser_id: state.browser?.browser_id }
      );
    }
    if (path === '/api/auth/session') {
      return Response.json(state.session ?? { email: null, browser_id: null });
    }
    if (path === '/api/auth/browser/options') {
      return Response.json({
        challenge: nonce,
        expires_at: new Date().toISOString(),
        ...(state.revoked || state.browser?.browser_id !== body.browser_id
          ? {}
          : { identity_id: me.identityId }),
      });
    }
    if (path === '/api/auth/browser' && state.off) {
      return Response.json(
        { code: 'browser_auth_unavailable' },
        { status: 403 }
      );
    }
    if (path === '/api/auth/browser') {
      if (
        state.browser?.browser_id !== body.assertion.browser_id ||
        !(await verify(body.assertion))
      ) {
        return Response.json(
          { code: 'browser_sign_in_failed' },
          { status: 401 }
        );
      }
      if (state.revoked) {
        return Response.json({ code: 'browser_revoked' }, { status: 401 });
      }
      state.session = { email: EMAIL, browser_id: body.assertion.browser_id };
      return Response.json({ email: EMAIL });
    }
    if (path === '/api/identity') {
      return Response.json({
        identity: {
          identity_id: me.identityId,
          email: EMAIL,
          credentials: [
            {
              credential_id: encodeBase64url(RAW_ID),
              encrypted_bundle: me.bundle,
              bound_at: new Date().toISOString(),
            },
          ],
        },
        passkeys: [],
        browser:
          state.session?.browser_id === state.browser?.browser_id
            ? (state.browser ?? null)
            : null,
      });
    }
    if (path === '/api/attest/nonce') {
      return Response.json(
        state.session?.browser_id
          ? {
              nonce,
              public_key: null,
              browser: { browser_id: state.session.browser_id },
            }
          : {
              nonce,
              public_key: { rpId: 'relik.example', allowCredentials: [] },
            }
      );
    }
    return new Response('{}', { status: 404 });
  };
  /** What an owner's approval leaves behind: the seal and the certificate. */
  const approve = async (
    record: BrowserKeyRecord,
    seal: { identity: Owner } = { identity: me }
  ) => {
    const cert = {
      at: Date.now(),
      browser_fingerprint: await browserFingerprint(record.browserId),
      browser_id: record.browserId,
      kem_public_key: encodeBase64url(record.kemPublicKey),
      label: record.label,
      owner_identity_id: me.identityId,
      sig_public_key: encodeBase64url(record.sigPublicKey),
    };
    state.status = 'approved';
    state.browser = {
      browser_id: record.browserId,
      sealed_bundle: await handOffIdentity({
        source: {
          kind: 'passkey',
          kek: seal.identity.kek,
          bundle: seal.identity.bundle,
          rawCredentialId: RAW_ID,
        },
        identityId: seal.identity.identityId,
        to: {
          kind: 'browser',
          id: record.browserId,
          kemPublicKey: record.kemPublicKey,
        },
      }),
      cert: {
        statement: cert,
        identity_signature: await signStatement(
          me.sign,
          statementBytes('browser_cert', cert)
        ),
      },
    };
  };
  return { me, state, fetch, approve };
}

async function setup(privateKeys?: ViewerDeps['privateKeys']) {
  const store = memoryStore();
  const server = await service({ store });
  const deps = {
    serviceOrigin: ORIGIN,
    locationHref: `${ORIGIN}/`,
    fetch: server.fetch,
    browserKeys: store,
    credentials: {
      get: () => Promise.reject(new Error('no passkey in this browser')),
      create: () => Promise.reject(new Error('no passkey in this browser')),
    },
    ...(privateKeys === undefined ? {} : { privateKeys }),
  } as unknown as ViewerDeps;
  return { store, server, deps };
}

async function authorized() {
  const context = await setup();
  const pending = await enrollBrowser(context.deps, 'Tern');
  await context.server.approve(pending);
  await finishEnrollment(context.deps, pending);
  return context;
}

describe('the fragment', () => {
  const fingerprint = '7qk4m2xd9rte4hwn6pzcvb3j8ygk5dfs';
  const state = 'A'.repeat(43);
  const label = (text: string) =>
    encodeBase64url(new TextEncoder().encode(text));

  test('reads each shape it names', () => {
    expect(parseAuthorizeFragment(`#a=${ENROLLMENT}.${fingerprint}`)).toEqual({
      kind: 'approve',
      enrollmentId: ENROLLMENT,
      fingerprint,
    });
    expect(parseAuthorizeFragment(`#m=5123.${state}.${label('Tern')}`)).toEqual(
      { kind: 'machine', port: 5123, state, label: 'Tern' }
    );
    expect(parseAuthorizeFragment(`#d=${ENROLLMENT}`)).toEqual({
      kind: 'done',
      enrollmentId: ENROLLMENT,
    });
    expect(parseAuthorizeFragment('')).toEqual({ kind: 'home' });
  });

  test.each([
    `#a=${ENROLLMENT}`,
    `#a=${ENROLLMENT}.${fingerprint.toUpperCase()}`,
    `#a=${ENROLLMENT}.${fingerprint}.x`,
    `#a=../../admin.${fingerprint}`,
    `#m=0.${state}`,
    `#m=70000.${state}`,
    `#m=80@evil.example.${state}`,
    `#m=5123.${state}x`,
    '#d=../../api',
    '#javascript:alert(1)',
    '#<img src=x onerror=alert(1)>',
  ])('refuses %s', (fragment) => {
    expect(parseAuthorizeFragment(fragment)).toEqual({ kind: 'invalid' });
  });

  test('maps an unknown or inherited refusal name to the plain one', () => {
    for (const code of ['nope', '__proto__', 'toString', '<script>', '']) {
      expect(parseAuthorizeFragment(`#x=${code}`)).toEqual({
        kind: 'refused',
        code: 'failed',
      });
    }
  });

  test('cleans a hostile machine label, and drops one that is not text', () => {
    const hostile = 'Tern\u202e gnp.exe\n\u0000\u200b<b>';
    const read = parseAuthorizeFragment(`#m=5123.${state}.${label(hostile)}`);
    expect(read.kind === 'machine' && read.label).toBe('Tern gnp.exe <b>');
    const bad = parseAuthorizeFragment(`#m=5123.${state}._w`);
    expect(bad.kind === 'machine' && bad.label).toBeUndefined();
  });

  test('a label stays within 64 UTF-8 bytes and passes the signed rule', () => {
    const long = browserLabel('\u00e9'.repeat(100));
    expect(new TextEncoder().encode(long).length).toBe(64);
    expect(() =>
      parseStatement('browser_enroll', {
        at: 1,
        browser_id: 'a'.repeat(64),
        label: long,
      })
    ).not.toThrow();
  });
});

test.each([
  '//evil.example/x',
  '/\\evil.example',
  'https://evil.example/',
  'javascript:alert(1)',
  '/\t/evil.example',
  '/.//evil.example',
  '/authorize-browser#a=1',
  'relative',
])('a return path refuses %j', (path) => {
  expect(safeReturnPath(path, ORIGIN)).toBeUndefined();
});

test('a return path keeps its query and fragment', () => {
  expect(safeReturnPath('/abc123?v=2#key', ORIGIN)).toBe('/abc123?v=2#key');
});

describe('authorizing by code', () => {
  test('enrolls with a valid proof, waits, then signs in and becomes active', async () => {
    const { deps, store, server } = await setup();
    const pending = await enrollBrowser(deps, 'Tern');
    expect(server.state.proofValid).toBe(true);
    expect(store.record?.state).toBe('pending');
    expect(await finishEnrollment(deps, pending)).toEqual({ kind: 'waiting' });
    await server.approve(pending);
    expect(await finishEnrollment(deps, pending)).toEqual({
      kind: 'authorized',
      email: EMAIL,
    });
    expect(store.record?.state).toBe('active');
    expect(store.record?.identityId).toBe(server.me.identityId);
    expect(store.record?.enrollmentId).toBeUndefined();
    expect(store.record?.sig.privateKey.extractable).toBe(false);
    expect(store.record?.kem.privateKey.extractable).toBe(false);
  });

  test("refuses a certificate the owner's identity did not sign", async () => {
    const { deps, store, server } = await setup();
    const pending = await enrollBrowser(deps, 'Tern');
    await server.approve(pending);
    const other = await owner();
    const browser = server.state.browser as {
      cert: { statement: object; identity_signature: string };
    };
    browser.cert.identity_signature = await signStatement(
      other.sign,
      statementBytes(
        'browser_cert',
        parseStatement('browser_cert', browser.cert.statement)
      )
    );
    await expect(finishEnrollment(deps, pending)).rejects.toMatchObject({
      code: 'browser_grant_invalid',
    });
    expect(store.record?.state).toBe('pending');
  });

  test('refuses a bundle holding somebody else\u2019s keys', async () => {
    const { deps, store, server } = await setup();
    const pending = await enrollBrowser(deps, 'Tern');
    await server.approve(pending, { identity: await owner() });
    await expect(finishEnrollment(deps, pending)).rejects.toThrow();
    expect(store.record?.state).toBe('pending');
  });

  test('a request the service no longer holds reads as expired', async () => {
    const { deps, server } = await setup();
    const pending = await enrollBrowser(deps, 'Tern');
    server.state.status = 'gone';
    expect(await finishEnrollment(deps, pending)).toEqual({ kind: 'expired' });
  });

  test('a request approved while the page was closed still completes', async () => {
    const { deps, store, server } = await setup();
    const pending = await enrollBrowser(deps, 'Tern');
    await server.approve(pending);
    server.state.status = 'gone';
    expect(await finishEnrollment(deps, pending)).toEqual({
      kind: 'authorized',
      email: EMAIL,
    });
    expect(store.record?.state).toBe('active');
  });
});

describe('the session', () => {
  test('signs back in with the key after the cookie is gone', async () => {
    const { deps, server } = await authorized();
    server.state.session = null;
    expect(await ensureBrowserSession(deps)).toMatchObject({
      kind: 'signed_in',
      email: EMAIL,
      identityId: server.me.identityId,
    });
    expect(server.state.requests).toContain('POST /api/auth/browser');
  });

  test('replaces an email session of the same address with its own', async () => {
    const { deps, server } = await authorized();
    server.state.session = { email: EMAIL, browser_id: null };
    await ensureBrowserSession(deps);
    expect(server.state.session?.browser_id).not.toBeNull();
  });

  test('leaves another address signed in', async () => {
    const { deps, server } = await authorized();
    server.state.session = { email: 'theo@other.example', browser_id: null };
    server.state.requests.length = 0;
    expect(await ensureBrowserSession(deps)).toEqual({
      kind: 'other_account',
      email: 'theo@other.example',
    });
    expect(server.state.requests).toEqual(['GET /api/auth/session']);
  });

  test('a removed browser deletes its keys', async () => {
    const { deps, store, server } = await authorized();
    server.state.session = null;
    server.state.revoked = true;
    expect(await ensureBrowserSession(deps)).toEqual({ kind: 'removed' });
    expect(store.record).toBeUndefined();
  });

  test('a visitor with no key asks the service nothing', async () => {
    const { deps, server } = await setup();
    expect(await ensureBrowserSession(deps)).toEqual({ kind: 'none' });
    expect(server.state.requests).toEqual([]);
  });
});

describe('in an authorized browser', () => {
  test('unlock opens the identity with no passkey', async () => {
    const { deps, server } = await authorized();
    server.state.session = null;
    const state = await (async () => {
      await ensureBrowserSession(deps);
      return loadIdentityState(deps);
    })();
    const identity = await unlock(deps, state);
    expect(identity.identityId).toBe(server.me.identityId);
    expect(identity.credentialId).toBe('');
    expect(identity.browserId).toBeDefined();
  });

  test('attest signs with the browser key and hands the identity on', async () => {
    const { deps, store, server } = await authorized();
    const device = await generateBrowserKey('studio-mac');
    const to: Holder = {
      kind: 'device',
      id: await deviceIdOf(device.kemPublicKey, device.sigPublicKey),
      kemPublicKey: device.kemPublicKey,
    };
    const tapped = await attest(deps, {
      purpose: 'device_authority',
      confirmed: true,
      handOffTo: to,
      build: (identityId) => [
        {
          kind: 'device_authority',
          statement: {
            at: 5,
            authorize_browsers: true,
            device_id: to.id,
            owner_identity_id: identityId,
          },
        },
      ],
    });
    const { bundle } = tapped;
    expect(bundle.credential).toBeUndefined();
    const assertion = bundle.browser;
    if (assertion === undefined) throw new Error('no browser assertion');
    const signed = bundle.statements[0];
    if (signed === undefined) throw new Error('no statement');
    const bytes = statementBytes(
      'device_authority',
      parseStatement('device_authority', signed.statement)
    );
    expect(
      await verifyStatement(
        server.me.keys.sigPublicKey,
        bytes,
        signed.identity_signature
      )
    ).toBe(true);
    expect(assertion.statement.challenge).toBe(
      encodeBase64url(
        await attestationChallenge(decodeBase64url(bundle.nonce), [bytes])
      )
    );
    expect(assertion.statement.purpose).toBe('device_authority');
    expect(
      await verifyStatement(
        store.record?.sigPublicKey as Uint8Array,
        statementBytes('browser_assertion', assertion.statement),
        assertion.signature
      )
    ).toBe(true);
    const opened = await openHandedIdentity({
      holder: to,
      recipient: {
        publicKey: device.kemPublicKey,
        dh: async (peer) =>
          new Uint8Array(
            await crypto.subtle.deriveBits(
              {
                name: 'ECDH',
                public: await crypto.subtle.importKey(
                  'raw',
                  new Uint8Array(peer),
                  { name: 'ECDH', namedCurve: 'P-256' },
                  false,
                  []
                ),
              },
              device.kem.privateKey,
              256
            )
          ),
      },
      sealed: tapped.sealed ?? '',
      identityId: server.me.identityId,
    });
    expect(opened.sigPublicKey).toEqual(server.me.keys.sigPublicKey);
  });
});

/** The same page with a passkey that answers. */
function withPasskey(deps: ViewerDeps): ViewerDeps {
  const credential = {
    id: encodeBase64url(RAW_ID),
    rawId: RAW_ID.buffer,
    type: 'public-key',
    response: {
      clientDataJSON: new ArrayBuffer(1),
      authenticatorData: new ArrayBuffer(1),
      signature: new ArrayBuffer(1),
      userHandle: null,
    },
    getClientExtensionResults: () => ({
      prf: { results: { first: PRF.slice().buffer } },
    }),
  };
  return {
    ...deps,
    credentials: {
      get: async () => credential as unknown as Credential,
      create: async () => null,
    },
  } as ViewerDeps;
}

test.each(['browser_revoke', 'device_authority'] as const)(
  'with browser sign-in off, a passkey session in an authorized browser still does %s',
  async (purpose) => {
    const { deps, server, store } = await authorized();
    server.state.off = true;
    server.state.session = { email: EMAIL, browser_id: null };

    const tapped = await attest(withPasskey(deps), {
      purpose,
      confirmed: true,
      build: (identityId) => [
        {
          kind: 'browser_revocation',
          statement: {
            at: 1,
            browser_id: 'f'.repeat(64),
            owner_identity_id: identityId,
          },
        },
      ],
    });

    expect(tapped.bundle.credential).toBeDefined();
    expect(tapped.bundle.browser).toBeUndefined();
    expect(server.state.session).toEqual({ email: EMAIL, browser_id: null });
    // The key stays for when the feature comes back.
    expect(store.record?.state).toBe('active');
    expect(await ensureBrowserSession(deps)).toEqual({ kind: 'unavailable' });
  }
);

test('a passkey tap can hand the identity to a new browser', async () => {
  const { deps, server } = await setup();
  const browser = await generateBrowserKey('Tern');
  server.state.session = { email: EMAIL, browser_id: null };
  const tapped = await attest(withPasskey(deps), {
    purpose: 'browser_approve',
    handOffTo: {
      kind: 'browser',
      id: browser.browserId,
      kemPublicKey: browser.kemPublicKey,
    },
    build: (identityId) => [
      {
        kind: 'browser_revocation',
        statement: {
          at: 1,
          browser_id: browser.browserId,
          owner_identity_id: identityId,
        },
      },
    ],
  });
  expect(tapped.bundle.credential).toBeDefined();
  expect(tapped.sealed).toBeString();
});
