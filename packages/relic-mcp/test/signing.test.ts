import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeKey, encryptRelic } from '@relic/format';
import {
  attestationChallenge,
  decodeBase64url,
  encodeBase64url,
  identityFingerprint,
  parseStatement,
  signStatement,
  statementBytes,
} from '@relic/format/private';
import {
  contentMac,
  deriveSigningKey,
  layoutCiphertextSha256,
  parseSigningCertificate,
  sealSigningLayout,
  signingRequestSha256,
  verifySigningCertificate,
  type SigningLayout,
} from '@relic/format/signing';
import {
  buildCertificate,
  RELIC_ID,
  VERSION,
} from '../../relic-format/test/support/signing-builder.ts';
import { virtualPasskey } from '../../relic-format/test/support/virtual-passkey.ts';
import {
  makeDevice,
  makePerson,
  partyJson,
  pinDevice,
  signer,
} from './private-fixtures.ts';
import { nodeFiles } from '../src/files.ts';
import type { PublishDeps } from '../src/publish.ts';
import { handleMessage } from '../src/server.ts';
import { readSigning } from '../src/signing.ts';
import { savePrivatePublishState, savePublishState } from '../src/state.ts';
import { fetchUpload } from './upload-fixture.ts';

const id = '0123456789abcdefghjkmnpqrs';
let dir: string;
let deps: PublishDeps;
let sent: unknown;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'relik-signing-'));
  process.env['RELIC_PUBLISH_STATE'] = join(dir, 'state.json');
  process.env['RELIC_DEVICE_KEYS'] = join(dir, 'device.json');
  await savePublishState(id, {
    key: 'AAAAAAAAAAAAAAAAAAAAAA',
    publish_token: 'secret-token',
    version: 1,
  });
  deps = {
    serviceOrigin: 'https://svc.test',
    relicOrigin: 'https://svc.test',
    files: nodeFiles,
    clientName: 'test',
    upload: fetchUpload,
    renderCover: async () => ({
      status: 'skipped',
      reason: 'browser_disabled',
      detail: 'not used',
    }),
    fetch: (async (url, init) => {
      expect(String(url)).toBe(
        `https://svc.test/api/relics/${id}/signing/read`
      );
      sent = JSON.parse(String(init?.body));
      return Response.json({
        relic_id: id,
        current_version: 1,
        locked_versions: [],
        me: null,
        requests: [],
        secret: 'hidden',
      });
    }) as typeof fetch,
  };
});
afterEach(async () => {
  delete process.env['RELIC_PUBLISH_STATE'];
  delete process.env['RELIC_DEVICE_KEYS'];
  await rm(dir, { recursive: true, force: true });
});

test('reads signing state with token without returning secrets', async () => {
  const result = await readSigning({ relicId: id }, deps);
  expect(sent).toEqual({ publish_token: 'secret-token' });
  expect(result).toEqual({
    relic_id: id,
    current_version: 1,
    locked_versions: [],
    requests: [],
  });
});

test('rejects unknown request ids', async () => {
  await expect(
    readSigning({ relicId: id, requestId: 'not-found' }, deps)
  ).rejects.toMatchObject({ code: 'signing_request_not_found' });
});

test('cannot save a certificate without a completed request', async () => {
  await expect(
    readSigning(
      { relicId: id, saveCertificateTo: join(dir, 'certificate.json') },
      deps
    )
  ).rejects.toMatchObject({ code: 'certificate_not_ready' });
});

test('signing refusal carries actionable guidance without exposing the token', async () => {
  deps = {
    ...deps,
    fetch: (async () =>
      Response.json(
        { code: 'signing_closed', detail: 'paused' },
        { status: 409 }
      )) as unknown as typeof fetch,
  };
  const result = await handleMessage(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'relic_read_signing', arguments: { relic_id: id } },
    },
    deps
  );
  expect(JSON.stringify(result)).toContain('Signing is paused');
  expect(JSON.stringify(result)).not.toContain('secret-token');
});

test('creates a public request for the encrypted version and returns unsent invitation drafts', async () => {
  const owner = await makePerson('owner@example.com');
  const device = await makeDevice('test');
  await pinDevice('https://svc.test', owner, device);
  const content = new TextEncoder().encode('Signing content');
  const key = new Uint8Array(16);
  const ciphertext = await encryptRelic({
    content,
    filename: 'file.txt',
    mimetype: 'text/plain',
    key,
  });
  const bodies: string[] = [];
  deps = {
    ...deps,
    fetch: (async (url: RequestInfo | URL, init?: RequestInit) => {
      const path = String(url);
      if (init?.body) bodies.push(String(init.body));
      if (path.endsWith('/owner'))
        return Response.json({ code: 'owner_exists' }, { status: 409 });
      if (path.endsWith('/mint'))
        return Response.json({
          url: 'https://storage.test/object',
          object_length: ciphertext.length,
          version: 1,
          current_version: 1,
        });
      if (path === 'https://storage.test/object')
        return new Response(ciphertext.slice().buffer as ArrayBuffer);
      if (path.endsWith('/signing/requests')) {
        const body = JSON.parse(String(init?.body));
        expect(body.request.statement.content_mac).toBe(
          await contentMac(await deriveSigningKey(key), content)
        );
        expect(body.request.signer_kind).toBe('device');
        return Response.json(
          { request_id: body.request.statement.request_id, status: 'open' },
          { status: 201 }
        );
      }
      throw new Error(`unexpected route ${path}`);
    }) as typeof fetch,
  };
  const res = await handleMessage(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'relic_request_signatures',
        arguments: { relic_id: id, signers: [{ email: 'signer@example.com' }] },
      },
    },
    deps
  );
  const result = res?.result as {
    structuredContent: { invitations: { text: string }[] };
  };
  expect(result.structuredContent.invitations[0]?.text).toContain('#');
  expect(bodies.join('\n')).not.toContain('AAAAAAAAAAAAAAAAAAAAAA');
});

test('private requests pin the verified recipient identity and never return a fragment', async () => {
  const owner = await makePerson('owner@example.com');
  const recipient = await makePerson('signer@example.com');
  const device = await makeDevice('test');
  await pinDevice('https://svc.test', owner, device);
  const privateId = 'tvwxyz0123456789abcdefghjk';
  const key = new Uint8Array(16);
  await savePrivatePublishState(privateId, {
    access: 'private',
    service_origin: 'https://svc.test',
    publish_token: 'private-token',
    version: 1,
    version_keys: { '1': 'AAAAAAAAAAAAAAAAAAAAAA' },
    owner_identity_id: owner.identityId,
    device_id: device.deviceId,
  });
  const content = new TextEncoder().encode('private content');
  const ciphertext = await encryptRelic({
    content,
    filename: 'private.txt',
    mimetype: 'text/plain',
    key,
  });
  const statement = {
    at: Date.now(),
    fingerprint_typed: await identityFingerprint(
      recipient.identityId,
      recipient.email
    ),
    grantee_email: recipient.email,
    grantee_identity_id: recipient.identityId,
    owner_identity_id: owner.identityId,
    relic_id: privateId,
    versions: [1],
  };
  const grant = {
    statement,
    identity_signature: await signStatement(
      signer(owner.keys.sig.privateKey),
      statementBytes('grant', statement)
    ),
    granted_at: new Date().toISOString(),
    revoked_at: null,
    revocation: null,
    grantee: partyJson(recipient),
  };
  const bodies: string[] = [];
  deps = {
    ...deps,
    fetch: (async (url: RequestInfo | URL, init?: RequestInit) => {
      const path = String(url);
      if (init?.body) bodies.push(String(init.body));
      if (path.endsWith('/mint'))
        return Response.json({
          url: 'https://storage.test/private',
          object_length: ciphertext.length,
          version: 1,
          current_version: 1,
        });
      if (path === 'https://storage.test/private')
        return new Response(ciphertext.slice().buffer as ArrayBuffer);
      if (path.endsWith('/recipients'))
        return Response.json({ grants: [grant] });
      if (path.endsWith('/signing/requests')) {
        const body = JSON.parse(String(init?.body));
        expect(body.request.statement.signers[0].identity_id).toBe(
          recipient.identityId
        );
        expect(body.request.statement.signers[1].identity_id).toBe(
          owner.identityId
        );
        return Response.json(
          { request_id: body.request.statement.request_id, status: 'open' },
          { status: 201 }
        );
      }
      throw new Error(`unexpected route ${path}`);
    }) as typeof fetch,
  };
  const res = await handleMessage(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'relic_request_signatures',
        arguments: {
          relic_id: privateId,
          signers: [{ email: recipient.email }, { email: owner.email }],
          require_opened: true,
        },
      },
    },
    deps
  );
  expect(JSON.stringify(res)).toContain('Relik emailed each signer');
  expect(JSON.stringify(res)).not.toContain('#');
  expect(bodies.join('\n')).not.toContain('AAAAAAAAAAAAAAAAAAAAAA');
});

test('cancel signs the cancellation with the enrolled device and keeps the token private', async () => {
  const owner = await makePerson('owner@example.com');
  const device = await makeDevice('test');
  await pinDevice('https://svc.test', owner, device);
  deps = {
    ...deps,
    fetch: (async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe(
        `https://svc.test/api/relics/${id}/signing/cancel`
      );
      const body = JSON.parse(String(init?.body));
      expect(body.publish_token).toBe('secret-token');
      expect(body.cancel.signer_kind).toBe('device');
      expect(body.cancel.statement.owner_identity_id).toBe(owner.identityId);
      expect(body.cancel.statement.signer_id).toBe(device.deviceId);
      expect(body.cancel.signature).toBeString();
      return Response.json({
        request_id: body.cancel.statement.request_id,
        status: 'cancelled',
      });
    }) as typeof fetch,
  };
  const result = await handleMessage(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'relic_cancel_signing',
        arguments: { relic_id: id, request_id: 'request-1' },
      },
    },
    deps
  );
  expect(JSON.stringify(result)).toContain('cancelled');
  expect(JSON.stringify(result)).not.toContain('secret-token');
});

test('reads decrypted marks and writes a private certificate copy exclusively', async () => {
  const fixture = new URL(
    '../../relic-format/test/fixtures/signing/public-sequential.json',
    import.meta.url
  );
  const cert = parseSigningCertificate(
    JSON.parse(await readFile(fixture, 'utf8'))
  );
  const requestId = parseStatement(
    'signing_request',
    cert.request.statement
  ).request_id;
  const relicId = cert.relic_id as string;
  await savePublishState(relicId, {
    key: encodeKey(Uint8Array.from({ length: 16 }, (_, i) => i + 1)),
    publish_token: 'certificate-token',
    version: cert.version,
  });
  const signers = cert.signatures.map((entry) => ({
    index: entry.signer_index,
    email: entry.statement.signer_email,
    status: 'signed',
    served_at: null,
    opened_at: null,
    signature: {
      statement: entry.statement,
      identity_signature: entry.identity_signature,
      mark_ciphertext: entry.mark_ciphertext,
      webauthn: entry.webauthn,
      recorded_at: entry.recorded_at,
      opened_receipt: null,
    },
  }));
  deps = {
    ...deps,
    fetch: (async (url: RequestInfo | URL) => {
      if (String(url).endsWith('/signing/read'))
        return Response.json({
          relic_id: relicId,
          current_version: cert.version,
          locked_versions: [cert.version],
          me: null,
          requests: [
            {
              request_id: cert.request.statement.request_id,
              version: cert.version,
              status: 'complete',
              request: cert.request,
              signers,
            },
          ],
        });
      if (String(url).endsWith('/signing/certificate'))
        return Response.json(cert);
      throw new Error('unexpected route');
    }) as typeof fetch,
  };
  const destination = join(dir, 'certificate.json');
  const result = await readSigning(
    {
      relicId,
      requestId,
      saveCertificateTo: destination,
    },
    deps
  );
  expect(result.requests[0]?.signers.map((entry) => entry.name)).toEqual([
    'Signer 0',
    'Signer 1',
  ]);
  const saved = JSON.parse(await readFile(destination, 'utf8'));
  expect(saved.signing_key).toBeString();
  expect((await stat(destination)).mode & 0o777).toBe(0o600);
  expect(JSON.stringify(result)).not.toContain(saved.signing_key);
  await expect(
    readSigning(
      {
        relicId,
        requestId,
        saveCertificateTo: destination,
      },
      deps
    )
  ).rejects.toThrow();
});

async function signedLayoutCertificate(
  layout: SigningLayout,
  paged: 'pdf' | 'docx',
  member: string | null,
  requestByte: number
) {
  const built = await buildCertificate({ access: 'public', signers: 1 });
  const cert = structuredClone(built.cert);
  const request = cert['request'] as Record<string, unknown>;
  const signature = (cert['signatures'] as Record<string, unknown>[])[0]!;
  const ciphertext = await sealSigningLayout({
    signingKey: built.signingKey,
    relicId: RELIC_ID,
    version: VERSION,
    signerCount: 1,
    layout,
    paged,
    member,
  });
  const statement = {
    ...parseStatement('signing_request', request['statement']),
    request_id: encodeBase64url(new Uint8Array(16).fill(requestByte)),
    layout_sha256: layoutCiphertextSha256(ciphertext),
  };
  const requestBytes = statementBytes('signing_request', statement);
  const ownerPasskey = await virtualPasskey();
  const ownerNonce = crypto.getRandomValues(new Uint8Array(32));
  request['statement'] = { ...statement };
  request['layout_ciphertext'] = ciphertext;
  request['signature'] = await signStatement(
    signer(built.owner.sig.privateKey),
    requestBytes
  );
  request['attestation'] = {
    nonce: encodeBase64url(ownerNonce),
    credential: await ownerPasskey.assert({
      challenge: encodeBase64url(
        await attestationChallenge(ownerNonce, [requestBytes])
      ),
      origin: built.origin,
      rpId: built.rpId,
    }),
    credential_id: ownerPasskey.credentialId,
    public_key_jwk: ownerPasskey.publicKeyJwk,
    alg: -7,
    passkey_registered_at: null,
  };

  const signatureStatement = {
    ...parseStatement('signature', signature['statement']),
    request_id: statement.request_id,
    request_sha256: signingRequestSha256(statement),
  };
  const signerNonce = crypto.getRandomValues(new Uint8Array(32));
  const signerPasskey = built.passkeys[0]!;
  signature['statement'] = { ...signatureStatement };
  signature['webauthn'] = {
    ...(signature['webauthn'] as Record<string, unknown>),
    nonce: encodeBase64url(signerNonce),
    credential: await signerPasskey.assert({
      challenge: encodeBase64url(
        await attestationChallenge(signerNonce, [
          statementBytes('signature', signatureStatement),
        ])
      ),
      origin: built.origin,
      rpId: built.rpId,
    }),
  };

  return {
    certificate: parseSigningCertificate(cert),
    content: built.content,
    layout,
    origin: built.origin,
    ownerIdentityId: built.owner.identityId,
    signingKey: built.signingKey,
  };
}

test('reads mixed v1 and v2 requests and saves a verifiable v2 certificate', async () => {
  const box = {
    signer: 0,
    page: 1,
    rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.05 },
  };
  const fixtures = await Promise.all([
    signedLayoutCertificate({ v: 1, boxes: [box] }, 'pdf', null, 1),
    signedLayoutCertificate(
      {
        v: 2,
        member: null,
        boxes: [
          {
            ...box,
            anchor: { block: 3, offset: 0.05, sha256: 'a'.repeat(64) },
          },
        ],
      },
      'docx',
      null,
      2
    ),
    signedLayoutCertificate(
      { v: 2, member: 'contracts/lease.pdf', boxes: [box] },
      'pdf',
      'contracts/lease.pdf',
      3
    ),
  ]);
  await savePublishState(RELIC_ID, {
    key: encodeKey(Uint8Array.from({ length: 16 }, (_, i) => i + 1)),
    publish_token: 'certificate-token',
    version: VERSION,
  });
  const requests = fixtures.map(({ certificate }) => ({
    request_id: certificate.request.statement['request_id'],
    version: certificate.version,
    status: 'complete',
    request: certificate.request,
    owner: certificate.owner,
    signers: certificate.signatures.map((entry) => ({
      index: entry.signer_index,
      email: entry.statement['signer_email'],
      identity: entry.signer_identity,
      status: 'signed',
      served_at: null,
      opened_at: null,
      signature: {
        statement: entry.statement,
        identity_signature: entry.identity_signature,
        mark_ciphertext: entry.mark_ciphertext,
        webauthn: entry.webauthn,
        recorded_at: entry.recorded_at,
        opened_receipt: null,
      },
    })),
  }));
  const docx = fixtures[1]!;
  deps = {
    ...deps,
    fetch: (async (url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith('/signing/read')) {
        expect(body).toEqual({ publish_token: 'certificate-token' });
        return Response.json({
          relic_id: RELIC_ID,
          current_version: VERSION,
          locked_versions: [VERSION],
          me: null,
          requests,
        });
      }
      if (String(url).endsWith('/signing/certificate')) {
        expect(body).toEqual({
          publish_token: 'certificate-token',
          request_id: docx.certificate.request.statement['request_id'],
        });
        return Response.json(docx.certificate);
      }
      throw new Error(`unexpected route ${String(url)}`);
    }) as typeof fetch,
  };

  const state = await readSigning({ relicId: RELIC_ID }, deps);
  expect(state.requests.map((request) => request.layout)).toEqual(
    fixtures.map((fixture) => fixture.layout)
  );
  expect(state.requests.map((request) => request.signers[0]?.name)).toEqual([
    'Signer 0',
    'Signer 0',
    'Signer 0',
  ]);

  const destination = join(dir, 'v2-certificate.json');
  const result = await readSigning(
    {
      relicId: RELIC_ID,
      requestId: docx.certificate.request.statement['request_id'] as string,
      saveCertificateTo: destination,
    },
    deps
  );
  const saved = JSON.parse(await readFile(destination, 'utf8'));
  expect(saved.signing_key).toBe(encodeBase64url(docx.signingKey));
  expect((await stat(destination)).mode & 0o777).toBe(0o600);
  expect(JSON.stringify(result)).not.toContain(saved.signing_key);
  const report = await verifySigningCertificate(saved, {
    signingKey: decodeBase64url(saved.signing_key),
    content: docx.content,
    expectedOrigin: docx.origin,
    trustedOwnerIdentityId: docx.ownerIdentityId,
  });
  expect(report.internal_consistency).toBe(true);
  expect(report.valid).toBe(true);
  expect(report.content).toBe('match');
  expect(report.checks.filter((check) => !check.ok)).toEqual([]);
  expect(report.checks.find((check) => check.id === 'appearance')?.ok).toBe(
    true
  );
  expect(report.signers[0]?.name).toBe('Signer 0');
});
