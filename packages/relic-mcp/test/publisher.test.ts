import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canonicalJson,
  decodeBase64url,
  formatFingerprint,
  identityFingerprint,
  parseStatement,
  statementBytes,
  verifyStatement,
} from '@relic/format/private';
import {
  confirmDevice,
  enrollDevice,
  loadDeviceEntry,
  sha256Hex,
  writeDeviceEntry,
} from '../src/device.ts';
import { type PublishDeps, publish, ServerRefusal } from '../src/publish.ts';
import { postAsPublisher, renewalNotice } from '../src/publisher.ts';
import { handleMessage } from '../src/server.ts';
import {
  DAY_MS,
  makeCert,
  makeDevice,
  makePerson,
  memoryFiles,
  ORIGIN,
  pinDevice,
  type TestDevice,
} from './private-fixtures.ts';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'relic-publisher-'));
  process.env['RELIC_DEVICE_KEYS'] = join(dir, 'device-keys.json');
  process.env['RELIC_PUBLISH_STATE'] = join(dir, 'publish-state.json');
});

afterEach(async () => {
  delete process.env['RELIC_DEVICE_KEYS'];
  delete process.env['RELIC_PUBLISH_STATE'];
  await rm(dir, { recursive: true, force: true });
});

interface Sent {
  readonly path: string;
  readonly body: Record<string, unknown>;
}

/** A service that records every POST and answers from a table by path. */
function service(
  answer: (path: string, body: Record<string, unknown>) => Response
): { deps: PublishDeps; sent: Sent[]; uploads: string[] } {
  const sent: Sent[] = [];
  const uploads: string[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<
      string,
      unknown
    >;
    sent.push({ path, body });
    return answer(path, body);
  }) as typeof globalThis.fetch;
  const deps: PublishDeps = {
    serviceOrigin: ORIGIN,
    relicOrigin: 'https://view.test',
    clientName: 'test',
    files: memoryFiles({ '/work/a.md': new TextEncoder().encode('# a\n') }),
    fetch,
    upload: async (url) => {
      uploads.push(url);
      return { ok: true, status: 200 };
    },
    identifySource: async (path) => ({
      identity: path,
      kind: 'realpath',
      path,
      description: path,
    }),
    renderCover: async () => ({
      status: 'skipped',
      reason: 'browser_disabled',
      detail: 'test',
    }),
  };
  return { deps, sent, uploads };
}

function problem(
  status: number,
  code: string,
  extra: Record<string, unknown> = {}
): Response {
  return Response.json(
    { code, detail: `refused: ${code}`, ...extra },
    { status, headers: { 'content-type': 'application/problem+json' } }
  );
}

const CHALLENGE = {
  challenge_nonce: 'nonce',
  size_limit_bytes: 1_000_000,
  size_basis: 'ciphertext',
};

/** A publish service whose grant is answered by `grant`. */
function grantService(grant: () => Response) {
  return service((path) => {
    if (path === '/api/challenge') return Response.json(CHALLENGE);
    if (path === '/api/grant') return grant();
    return Response.json({});
  });
}

async function pinned(): Promise<TestDevice> {
  const device = await makeDevice('laptop');
  await pinDevice(ORIGIN, await makePerson('o@example.com'), device);
  return device;
}

/** The service's answer to an enrollment, naming the device that signed it. */
function enrollmentAnswer(
  body: Record<string, unknown>,
  enrollmentId: string,
  approveUrl: string
): Response {
  const { proof } = body as {
    proof: { statement: { device_id: string } };
  };
  return Response.json({
    device_id: proof.statement.device_id,
    enrollment_id: enrollmentId,
    approve_url: approveUrl,
    expires_at: new Date(Date.now() + DAY_MS).toISOString(),
  });
}

/** Whether `body.device_auth` verifies, the way the service checks it. */
async function verifies(
  device: TestDevice,
  path: string,
  body: Record<string, unknown>
): Promise<boolean> {
  const { device_auth, ...unsigned } = body;
  const auth = device_auth as {
    device_id: string;
    nonce: string;
    at: number;
    signature: string;
  };
  const statement = parseStatement('device_request', {
    at: auth.at,
    body_sha256: sha256Hex(canonicalJson(unsigned)),
    device_id: auth.device_id,
    method: 'POST',
    nonce: auth.nonce,
    path,
  });
  return verifyStatement(
    decodeBase64url(device.sig),
    statementBytes('device_request', statement),
    auth.signature
  );
}

async function refusal(promise: Promise<unknown>): Promise<ServerRefusal> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(ServerRefusal);
  return error as ServerRefusal;
}

describe('signing a publish', () => {
  test('a title and an omitted member still verify on the service side', async () => {
    const device = await pinned();
    const { deps, sent } = service(() => Response.json({}));
    await postAsPublisher(deps, '/api/relics/abc/republish', {
      title: 'Q3 \u201cboard\u201d \u2028 pack',
      ttl_days: undefined,
      publish_token: 't',
    });
    expect(await verifies(device, sent[0]!.path, sent[0]!.body)).toBe(true);
  });

  test('each grant retry carries a signature for its own relik id', async () => {
    const device = await pinned();
    let grants = 0;
    const { deps, sent } = grantService(() => {
      grants++;
      return grants === 1
        ? problem(409, 'relic_id_collision')
        : problem(401, 'publish_identity_required');
    });
    await refusal(publish({ path: '/work/a.md' }, deps));
    const signed = sent.filter((s) => s.path === '/api/grant');
    expect(signed).toHaveLength(2);
    expect(signed[0]!.body['relic_id']).not.toBe(signed[1]!.body['relic_id']);
    for (const request of signed) {
      expect(await verifies(device, request.path, request.body)).toBe(true);
    }
  });

  test('a device that cannot sign sends unsigned, and a refusal names why', async () => {
    await pinned();
    const entry = (await loadDeviceEntry(ORIGIN))!;
    await writeDeviceEntry(ORIGIN, {
      ...entry,
      backend: 'secure-enclave',
      sig_private: { se_blob: 'blob' },
    });
    const { deps, sent, uploads } = grantService(() =>
      problem(401, 'publish_identity_required')
    );
    const error = await refusal(publish({ path: '/work/a.md' }, deps));
    const grant = sent.find((s) => s.path === '/api/grant')!;
    expect(grant.body['device_auth']).toBeUndefined();
    expect(error.problem['next_step']).toContain('could not sign');
    expect(uploads).toEqual([]);
  });
});

describe('refusal steps', () => {
  async function stepFor(code: string, extra: Record<string, unknown> = {}) {
    const { deps } = service(() => problem(401, code, extra));
    const error = await refusal(postAsPublisher(deps, '/api/grant', {}));
    return String(error.problem['next_step']);
  }

  test('an unenrolled machine is told to enroll, and nothing is uploaded', async () => {
    const { deps, sent, uploads } = grantService(() =>
      problem(401, 'publish_identity_required')
    );
    const response = await handleMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'relic_publish', arguments: { path: '/work/a.md' } },
      },
      deps
    );
    const result = response?.result as {
      isError: boolean;
      content: { text: string }[];
    };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('Call relic_enroll_device');
    expect(sent.map((s) => s.path)).toEqual(['/api/challenge', '/api/grant']);
    expect(uploads).toEqual([]);
  });

  test('a pending approval is named with its link, and an expired one is not', async () => {
    const approveUrl = 'https://app.test/dashboard?approve-device=e1';
    const { deps } = service((path, body) =>
      path === '/api/devices/enrollments'
        ? enrollmentAnswer(body, 'e1', approveUrl)
        : Response.json({})
    );
    await enrollDevice({}, deps);
    expect(await stepFor('publish_identity_required')).toContain(approveUrl);

    const entry = (await loadDeviceEntry(ORIGIN))!;
    await writeDeviceEntry(ORIGIN, {
      ...entry,
      enrollment: {
        ...entry.enrollment!,
        expires_at: new Date(Date.now() - 1000).toISOString(),
      },
    });
    const expired = await stepFor('publish_identity_required');
    expect(expired).toContain('expired');
    expect(expired).not.toContain(approveUrl);
  });

  test('a dead device is told to replace, and a skewed clock is not', async () => {
    await pinned();
    for (const [code, extra] of [
      ['device_revoked', { device_check: 'expired' }],
      ['device_revoked', {}],
      ['device_revoked', { device_check: 'owner_replaced' }],
      ['device_not_found', {}],
      ['invalid_device', { device_check: 'signature' }],
    ] as const) {
      expect(await stepFor(code, extra)).toContain('replace: true');
    }
    const stale = await stepFor('invalid_device', { device_check: 'stale' });
    expect(stale).toContain('5 minutes');
    expect(stale).not.toContain('replace: true');
  });
});

describe('renewal', () => {
  test('the old device keeps signing until the replacement is confirmed', async () => {
    const old = await pinned();
    const { deps, sent } = service((path, body) => {
      if (path === '/api/devices/enrollments') {
        return enrollmentAnswer(body, 'e2', 'https://app.test/approve/e2');
      }
      return Response.json({ status: 'pending' });
    });

    await expect(enrollDevice({}, deps)).rejects.toMatchObject({
      code: 'device_already_enrolled',
    });
    const enrolled = await enrollDevice({ replace: true }, deps);
    expect(enrolled.replaces_device_id).toBe(old.deviceId);
    expect(enrolled.device_id).not.toBe(old.deviceId);

    await postAsPublisher(deps, '/api/grant', { relic_id: 'x' });
    expect(await verifies(old, '/api/grant', sent.at(-1)!.body)).toBe(true);

    // Not approved yet: confirming changes nothing.
    await expect(
      confirmDevice({ owner_fingerprint: 'AAAA' }, deps)
    ).rejects.toMatchObject({ code: 'device_enrollment_pending' });
    const entry = (await loadDeviceEntry(ORIGIN))!;
    expect(entry.device_id).toBe(old.deviceId);
    expect(entry.owner).toBeDefined();
    expect(entry.renewal?.device_id).toBe(enrolled.device_id);
  });

  test('confirming swaps the replacement in and keeps what was seen of the owner', async () => {
    const owner = await makePerson('o@example.com');
    const old = await makeDevice('laptop');
    const entry = await pinDevice(ORIGIN, owner, old);
    const seen = { designation: { at: 5, removed: false } };
    await writeDeviceEntry(ORIGIN, { ...entry, owner_seen: seen });
    let approval: Record<string, unknown> = {};
    const { deps, sent } = service((path, body) => {
      if (path === '/api/devices/enrollments') {
        return enrollmentAnswer(body, 'e2', 'https://app.test/approve/e2');
      }
      return Response.json(approval);
    });
    await enrollDevice({ replace: true }, deps);
    const next = (await loadDeviceEntry(ORIGIN))!.renewal!;
    const notAfter = Date.now() + 365 * DAY_MS;
    const device = {
      deviceId: next.device_id,
      kem: next.kem_public_key,
      sig: next.sig_public_key,
      label: next.label,
    };
    approval = {
      status: 'approved',
      device: {
        device_id: next.device_id,
        owner_identity_id: owner.identityId,
        kem_public_key: next.kem_public_key,
        sig_public_key: next.sig_public_key,
        not_after: notAfter,
        cert: await makeCert({ owner, device, notAfter }),
      },
      owner: {
        email: owner.email,
        identity: {
          identity_id: owner.identityId,
          email: owner.email,
          kem_public_key: owner.kem,
          sig_public_key: owner.sig,
        },
      },
    };
    await confirmDevice(
      {
        owner_fingerprint: formatFingerprint(
          await identityFingerprint(owner.identityId, owner.email)
        ),
      },
      deps
    );

    const swapped = (await loadDeviceEntry(ORIGIN))!;
    expect(swapped.device_id).toBe(next.device_id);
    expect(swapped.renewal).toBeUndefined();
    expect(swapped.enrollment).toBeUndefined();
    expect(swapped.owner_seen).toEqual(seen);
    await postAsPublisher(deps, '/api/grant', { relic_id: 'x' });
    const auth = sent.at(-1)!.body['device_auth'];
    expect(auth).toMatchObject({ device_id: next.device_id });
  });

  test.each([
    ['revoked', { revoked_at: new Date().toISOString() }, 365 * DAY_MS],
    ['expired', { revoked_at: null }, -DAY_MS],
  ])(
    'an approved replacement that is %s leaves the working device',
    async (_state, status, lifetime) => {
      const owner = await makePerson('o@example.com');
      const old = await makeDevice('laptop');
      await pinDevice(ORIGIN, owner, old);
      let approval: Record<string, unknown> = {};
      const { deps, sent } = service((path, body) => {
        if (path === '/api/devices/enrollments') {
          return enrollmentAnswer(body, 'e2', 'https://app.test/approve/e2');
        }
        return Response.json(approval);
      });
      await enrollDevice({ replace: true }, deps);
      const before = (await loadDeviceEntry(ORIGIN))!;
      const next = before.renewal!;
      const notAfter = Date.now() + lifetime;
      const device = {
        deviceId: next.device_id,
        kem: next.kem_public_key,
        sig: next.sig_public_key,
        label: next.label,
      };
      approval = {
        status: 'approved',
        device: {
          device_id: next.device_id,
          owner_identity_id: owner.identityId,
          kem_public_key: next.kem_public_key,
          sig_public_key: next.sig_public_key,
          not_after: notAfter,
          cert: await makeCert({ owner, device, notAfter }),
          ...status,
        },
        owner: {
          email: owner.email,
          identity: {
            identity_id: owner.identityId,
            email: owner.email,
            kem_public_key: owner.kem,
            sig_public_key: owner.sig,
          },
        },
      };
      await expect(
        confirmDevice(
          {
            owner_fingerprint: formatFingerprint(
              await identityFingerprint(owner.identityId, owner.email)
            ),
          },
          deps
        )
      ).rejects.toMatchObject({ code: 'device_not_eligible' });
      expect(await loadDeviceEntry(ORIGIN)).toEqual(before);
      await postAsPublisher(deps, '/api/grant', { relic_id: 'x' });
      expect(await verifies(old, '/api/grant', sent.at(-1)!.body)).toBe(true);
    }
  );

  test('the notice appears within 30 days of expiry and not before', async () => {
    await pinned();
    const { deps } = service(() => Response.json({}));
    expect(await renewalNotice(deps)).toBe('');

    const entry = (await loadDeviceEntry(ORIGIN))!;
    const notAfter = Date.now() + 10 * DAY_MS;
    await writeDeviceEntry(ORIGIN, {
      ...entry,
      cert: {
        ...entry.cert!,
        statement: { ...entry.cert!.statement, not_after: notAfter },
      },
    });
    const notice = await renewalNotice(deps);
    expect(notice).toContain(new Date(notAfter).toISOString().slice(0, 10));
    expect(notice).toContain('replace: true');
  });
});
