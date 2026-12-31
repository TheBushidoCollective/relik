import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  browserFingerprint,
  browserIdOf,
  canonicalJson,
  deviceIdOf,
  encodeBase64url,
  encryptIdentityBundle,
  generateIdentityKeys,
  handOffIdentity,
  type IdentityKeys,
  openHandedIdentity,
  parseStatement,
  type SignedStatementBody,
  statementBytes,
  verifyStatement,
} from '@relic/format/private';
import { writeDeviceEntry } from '../src/device.ts';
import { nodeFiles } from '../src/files.ts';
import type { PublishDeps } from '../src/publish.ts';
import { handleMessage } from '../src/server.ts';
import { fetchUpload } from './upload-fixture.ts';

const SERVICE = 'https://relic.example';
const ENROLLMENT = '0123456789abcdefghjkmnpqrs';

interface Approve {
  readonly path: string;
  readonly body: Record<string, unknown>;
}

interface Fixture {
  readonly owner: IdentityKeys;
  readonly device: IdentityKeys;
  readonly browser: IdentityKeys;
  readonly deviceId: string;
  readonly browserId: string;
  readonly fingerprint: string;
}

let scratch: string;
let fixture: Fixture;
let authority: boolean;
let requests: string[];
let approvals: Approve[];
let deps: PublishDeps;
const priorEnv = {
  keys: process.env['RELIC_DEVICE_KEYS'],
  state: process.env['RELIC_PUBLISH_STATE'],
};

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'relic-browser-auth-'));
  process.env['RELIC_DEVICE_KEYS'] = join(scratch, 'device-keys.json');
  process.env['RELIC_PUBLISH_STATE'] = join(scratch, 'publish-state.json');
  authority = true;
  requests = [];
  approvals = [];

  const owner = await generateIdentityKeys();
  const device = await generateIdentityKeys();
  const browser = await generateIdentityKeys();
  const deviceId = await deviceIdOf(device.kemPublicKey, device.sigPublicKey);
  const browserId = await browserIdOf(
    browser.kemPublicKey,
    browser.sigPublicKey
  );
  fixture = {
    owner,
    device,
    browser,
    deviceId,
    browserId,
    fingerprint: await browserFingerprint(browserId),
  };

  // The owner's identity sealed to the machine, as the grant leaves it.
  const kek = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  const rawCredentialId = crypto.getRandomValues(new Uint8Array(16));
  const sealedToDevice = await handOffIdentity({
    source: {
      kind: 'passkey',
      kek,
      bundle: await encryptIdentityBundle(kek, owner, rawCredentialId),
      rawCredentialId,
    },
    identityId: owner.identityId,
    to: { kind: 'device', id: deviceId, kemPublicKey: device.kemPublicKey },
  });

  await writeDeviceEntry(SERVICE, {
    device_id: deviceId,
    backend: 'file',
    label: 'test machine',
    created_at: new Date().toISOString(),
    kem_public_key: encodeBase64url(device.kemPublicKey),
    sig_public_key: encodeBase64url(device.sigPublicKey),
    kem_private: {
      jwk: await crypto.subtle.exportKey('jwk', device.kem.privateKey),
    },
    sig_private: {
      jwk: await crypto.subtle.exportKey('jwk', device.sig.privateKey),
    },
    owner: {
      identity_id: owner.identityId,
      email: 'owner@example.com',
      kem_public_key: encodeBase64url(owner.kemPublicKey),
      sig_public_key: encodeBase64url(owner.sigPublicKey),
      pinned_at: new Date().toISOString(),
    },
  });

  const fakeFetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const url = new URL(String(input));
    requests.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    const body =
      init?.body === undefined
        ? {}
        : (JSON.parse(String(init.body)) as Record<string, unknown>);
    if (url.pathname === `/api/devices/${deviceId}/context`) {
      await assertDeviceSigned(url.pathname, body);
      return Response.json({
        owner: {
          email: 'owner@example.com',
          identity: {
            identity_id: owner.identityId,
            email: 'owner@example.com',
            kem_public_key: encodeBase64url(owner.kemPublicKey),
            sig_public_key: encodeBase64url(owner.sigPublicKey),
          },
        },
        devices: [],
        recovery: null,
        recovery_statement: null,
        owner_epoch: 1,
        browser_authority: authority,
      });
    }
    if (url.pathname === `/api/browsers/enrollments/${ENROLLMENT}`) {
      return Response.json({
        status: 'pending',
        kem_public_key: encodeBase64url(browser.kemPublicKey),
        sig_public_key: encodeBase64url(browser.sigPublicKey),
        label: 'Tern',
      });
    }
    if (url.pathname === `/api/devices/${deviceId}/browser-authority/open`) {
      await assertDeviceSigned(url.pathname, body);
      return Response.json({
        identity_id: owner.identityId,
        sealed_bundle: sealedToDevice,
      });
    }
    if (url.pathname === `/api/browsers/enrollments/${ENROLLMENT}/approve`) {
      approvals.push({ path: url.pathname, body });
      return Response.json({});
    }
    return Response.json({ code: 'not_found' }, { status: 404 });
  };

  deps = {
    serviceOrigin: SERVICE,
    relicOrigin: SERVICE,
    files: nodeFiles,
    fetch: fakeFetch as typeof globalThis.fetch,
    upload: fetchUpload,
    clientName: 'relic-mcp/browser-auth-test',
    renderCover: async () => ({
      status: 'skipped',
      reason: 'browser_disabled',
      detail: 'test fake renderer',
    }),
  };
});

afterEach(async () => {
  restoreEnv('RELIC_DEVICE_KEYS', priorEnv.keys);
  restoreEnv('RELIC_PUBLISH_STATE', priorEnv.state);
  await rm(scratch, { recursive: true, force: true });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** Check a device-signed POST the way the service does. */
async function assertDeviceSigned(
  path: string,
  body: Record<string, unknown>
): Promise<void> {
  const { device_auth, ...rest } = body;
  const auth = device_auth as {
    device_id: string;
    nonce: string;
    at: number;
    signature: string;
  };
  const statement = {
    at: auth.at,
    body_sha256: createHash('sha256').update(canonicalJson(rest)).digest('hex'),
    device_id: fixture.deviceId,
    method: 'POST',
    nonce: auth.nonce,
    path,
  };
  const valid = await verifyStatement(
    fixture.device.sigPublicKey,
    statementBytes('device_request', statement),
    auth.signature
  );
  if (!valid || auth.device_id !== fixture.deviceId) {
    throw new Error(`bad device signature on ${path}`);
  }
}

async function callTool(args: Record<string, unknown>): Promise<{
  result?: {
    isError?: boolean;
    content: { text: string }[];
    structuredContent: Record<string, unknown>;
  };
  error?: { code: number };
}> {
  const response = await handleMessage(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'relic_authorize_browser', arguments: args },
    },
    deps
  );
  return response as never;
}

async function startFlow(label?: string): Promise<URL> {
  const response = await callTool(label === undefined ? {} : { label });
  expect(response.result?.isError).toBe(false);
  // The address and when it lapses, and nothing of the flow's secrets.
  expect(Object.keys(response.result?.structuredContent ?? {})).toEqual([
    'open_url',
    'expires_at',
  ]);
  return new URL(String(response.result?.structuredContent['open_url']));
}

interface Reply {
  readonly status: number;
  readonly headers: Map<string, string>;
}

/** One request with exactly these headers, which `fetch` will not promise. */
function send(
  target: URL,
  headers: Record<string, string> = {},
  method = 'GET'
): Promise<Reply> {
  const all: Record<string, string> = {
    Host: target.host,
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Dest': 'document',
    ...headers,
    Connection: 'close',
  };
  const head = Object.entries(all)
    .filter(([, value]) => value !== '')
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join('');
  return new Promise((resolve, reject) => {
    let raw = '';
    const socket = connect(Number(target.port), '127.0.0.1', () => {
      socket.write(
        `${method} ${target.pathname}${target.search} HTTP/1.1\r\n${head}\r\n`
      );
    });
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      raw += chunk;
    });
    socket.on('error', reject);
    socket.on('end', () => {
      const [status = '', ...lines] = (raw.split('\r\n\r\n')[0] ?? '').split(
        '\r\n'
      );
      resolve({
        status: Number(status.split(' ')[1]),
        headers: new Map(
          lines.map((line) => {
            const at = line.indexOf(':');
            return [line.slice(0, at).toLowerCase(), line.slice(at + 1).trim()];
          })
        ),
      });
    });
  });
}

/** Open the address as the browser does, and keep what it would carry back. */
async function open(
  openUrl: URL
): Promise<{ cookie: string; approve: (e?: string, s?: string) => URL }> {
  const reply = await send(openUrl);
  expect(reply.status).toBe(302);
  const setCookie = reply.headers.get('set-cookie') ?? '';
  expect(setCookie).toContain('HttpOnly');
  expect(setCookie).toContain('SameSite=Lax');
  const location = new URL(reply.headers.get('location') ?? '');
  expect(location.origin + location.pathname).toBe(
    `${SERVICE}/authorize-browser`
  );
  const [port, state = ''] = location.hash.slice('#m='.length).split('.');
  expect(port).toBe(openUrl.port);
  expect(state).toHaveLength(43);
  return {
    cookie: setCookie.split(';')[0] ?? '',
    approve: (e = `${ENROLLMENT}.${fixture.fingerprint}`, s = state): URL =>
      new URL(`/approve?s=${s}&e=${e}`, openUrl),
  };
}

const fragmentOf = (reply: Reply): string =>
  new URL(reply.headers.get('location') ?? '').hash;

describe('relic_authorize_browser', () => {
  test('refuses a machine without browser authority', async () => {
    authority = false;
    const response = await callTool({});
    expect(response.result?.isError).toBe(true);
    const grantUrl = `${SERVICE}/dashboard?browser-authority=${fixture.deviceId}`;
    expect(response.result?.structuredContent).toEqual({
      code: 'browser_authority_required',
      grant_url: grantUrl,
    });
  });

  test('takes a label and nothing that could name another browser', async () => {
    for (const args of [
      { enrollment_id: ENROLLMENT },
      { url: `${SERVICE}/authorize-browser#a=x` },
      { label: 7 },
    ]) {
      const response = await callTool(args);
      expect(response.error?.code).toBe(-32602);
    }
    expect(requests).toEqual([]);
  });

  test('answers only an exact browser navigation, once', async () => {
    const openUrl = await startFlow('Tern');
    const refused = [
      await send(openUrl, { 'Sec-Fetch-Mode': '' }),
      await send(openUrl, { 'Sec-Fetch-Dest': '' }),
      await send(openUrl, { 'Sec-Fetch-Mode': 'cors' }),
      await send(openUrl, { 'Sec-Fetch-Dest': 'iframe' }),
      await send(openUrl, { Host: `localhost:${openUrl.port}` }),
      await send(openUrl, {}, 'POST'),
      await send(new URL('/approve', openUrl), { 'Sec-Fetch-Mode': '' }),
      await send(new URL('/not-the-address', openUrl)),
    ];
    for (const reply of refused) {
      expect(reply.status).toBe(403);
      expect(reply.headers.has('set-cookie')).toBe(false);
    }
    // None of those spent the address.
    const first = await send(openUrl);
    expect(first.status).toBe(302);
    expect(fragmentOf(first)).toEndWith(
      `.${Buffer.from('Tern').toString('base64url')}`
    );
    const second = await send(openUrl);
    expect(second.status).toBe(403);
    expect(second.headers.has('set-cookie')).toBe(false);
  });

  test('approves the browser that came back, with a signed certificate, once', async () => {
    const openUrl = await startFlow();
    const flow = await open(openUrl);

    // Another browser, a guessed state and a script: all refused, none spend it.
    for (const reply of [
      await send(flow.approve()),
      await send(flow.approve(), { Cookie: `${flow.cookie}x` }),
      await send(flow.approve(undefined, 'A'.repeat(43)), {
        Cookie: flow.cookie,
      }),
    ]) {
      expect(fragmentOf(reply)).toBe('#x=browser');
    }
    const script = await send(flow.approve(), {
      Cookie: flow.cookie,
      'Sec-Fetch-Mode': 'no-cors',
    });
    expect(script.status).toBe(403);
    expect(approvals).toEqual([]);

    const done = await send(flow.approve(), { Cookie: flow.cookie });
    expect(fragmentOf(done)).toBe(`#d=${ENROLLMENT}`);

    await expect(
      send(flow.approve(), { Cookie: flow.cookie })
    ).rejects.toThrow();
    expect(approvals).toHaveLength(1);

    const [approval] = approvals;
    if (approval === undefined) throw new Error('no approve request');
    await assertDeviceSigned(approval.path, approval.body);
    expect(Object.keys(approval.body).sort()).toEqual([
      'cert',
      'device_auth',
      'device_id',
      'sealed_bundle',
    ]);
    const cert = approval.body['cert'] as SignedStatementBody;
    const statement = parseStatement('browser_cert', cert.statement);
    expect(statement).toMatchObject({
      browser_id: fixture.browserId,
      browser_fingerprint: fixture.fingerprint,
      kem_public_key: encodeBase64url(fixture.browser.kemPublicKey),
      sig_public_key: encodeBase64url(fixture.browser.sigPublicKey),
      label: 'Tern',
      owner_identity_id: fixture.owner.identityId,
    });
    expect(
      await verifyStatement(
        fixture.owner.sigPublicKey,
        statementBytes('browser_cert', statement),
        cert.identity_signature
      )
    ).toBe(true);

    // The browser, and only its key, opens the owner's identity from the seal.
    const opened = await openHandedIdentity({
      holder: {
        kind: 'browser',
        id: fixture.browserId,
        kemPublicKey: fixture.browser.kemPublicKey,
      },
      recipient: {
        publicKey: fixture.browser.kemPublicKey,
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
              fixture.browser.kem.privateKey,
              256
            )
          ),
      },
      sealed: String(approval.body['sealed_bundle']),
      identityId: fixture.owner.identityId,
    });
    expect(opened.identityId).toBe(fixture.owner.identityId);
  });

  test('refuses keys that are not the ones the browser named', async () => {
    const openUrl = await startFlow();
    const flow = await open(openUrl);
    const other = await browserFingerprint('0'.repeat(64));
    const reply = await send(flow.approve(`${ENROLLMENT}.${other}`), {
      Cookie: flow.cookie,
    });
    expect(fragmentOf(reply)).toBe('#x=fingerprint');
    expect(approvals).toEqual([]);
    expect(requests.some((line) => line.includes('browser-authority'))).toBe(
      false
    );
  });

  test('a new call cancels the address before it', async () => {
    const first = await startFlow();
    const second = await startFlow();
    await expect(send(first)).rejects.toThrow();
    expect((await send(second)).status).toBe(302);
  });
});
