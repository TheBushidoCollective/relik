import { expect, test } from 'bun:test';
import {
  attestationChallenge,
  encodeBase64url,
  parseStatement,
  signStatement,
  statementBytes,
} from '@relic/format/private';
import {
  layoutCiphertextSha256,
  sealSigningLayout,
  verifySigningRequest,
  type SigningRequestJSON,
} from '@relic/format/signing';
import {
  buildCertificate,
  identityWire,
  RELIC_ID,
  VERSION,
} from '../../relic-format/test/support/signing-builder.ts';
import { virtualPasskey } from '../../relic-format/test/support/virtual-passkey.ts';
import { contentFromBytes } from '../src/content.ts';
import {
  signingApi,
  signingContent,
  verifyViewerSigningRequest,
} from '../src/signing/api.ts';
import { signingPagesFit } from '../src/signing/boxes.ts';
import {
  showPausedSigning,
  signingRefusalMessage,
} from '../src/signing/controller.ts';
import type { ViewerDeps } from '../src/viewer.ts';

test('signing transport sends the exact public and private wire bodies', async () => {
  const calls: { url: string; body: unknown }[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return Response.json({});
  };
  const deps = {
    serviceOrigin: 'https://relik.test',
    fetch,
  } as unknown as ViewerDeps;
  const publicApi = signingApi(deps, 'abc', 'proof');
  await publicApi.read();
  await publicApi.options('request');
  await publicApi.signature('request', { nonce: 'n' }, 'sealed');
  await publicApi.certificate('request');
  const privateApi = signingApi(deps, 'abc');
  await privateApi.read();
  await privateApi.request({ nonce: 'owner' }, 'layout');
  await privateApi.cancel({ nonce: 'cancel' });
  expect(calls).toEqual([
    {
      url: 'https://relik.test/api/relics/abc/signing/read',
      body: { share_proof: 'proof' },
    },
    {
      url: 'https://relik.test/api/relics/abc/signing/options',
      body: { share_proof: 'proof', request_id: 'request' },
    },
    {
      url: 'https://relik.test/api/relics/abc/signing/signatures',
      body: {
        share_proof: 'proof',
        request_id: 'request',
        attestation: { nonce: 'n' },
        mark_ciphertext: 'sealed',
      },
    },
    {
      url: 'https://relik.test/api/relics/abc/signing/certificate',
      body: { share_proof: 'proof', request_id: 'request' },
    },
    { url: 'https://relik.test/api/relics/abc/signing/read', body: {} },
    {
      url: 'https://relik.test/api/relics/abc/signing/requests',
      body: { attestation: { nonce: 'owner' }, layout_ciphertext: 'layout' },
    },
    {
      url: 'https://relik.test/api/relics/abc/signing/cancel',
      body: { attestation: { nonce: 'cancel' } },
    },
  ]);
});

test('a paused signing notice is limited to listed signers of trusted open requests', () => {
  expect(showPausedSigning(false, 'open', true, true)).toBe(true);
  expect(showPausedSigning(true, 'open', true, true)).toBe(false);
  expect(showPausedSigning(false, undefined, true, true)).toBe(false);
  expect(showPausedSigning(false, 'complete', true, true)).toBe(false);
  expect(showPausedSigning(false, 'open', false, true)).toBe(false);
  expect(showPausedSigning(false, 'open', true, false)).toBe(false);
});

test('changed documents and owner mismatches have distinct refusal messages', () => {
  expect(
    signingRefusalMessage('signing_digest_mismatch', 'owner@example.test')
  ).toContain("This file doesn't match");
  expect(
    signingRefusalMessage('signing_content_mismatch', 'owner@example.test')
  ).toContain("This file doesn't match");
  expect(
    signingRefusalMessage('signing_owner_mismatch', 'owner@example.test')
  ).toBe("This signing request isn't signed by this relik's owner.");
  expect(
    signingRefusalMessage('signing_request_invalid', 'owner@example.test')
  ).toBe("This signing request could not be verified. Don't sign it.");
});

test('a private request cannot substitute another owner', async () => {
  const request = {
    owner: { identity: { identity_id: 'attacker' } },
  } as SigningRequestJSON;
  await expect(
    verifyViewerSigningRequest({
      request,
      relicId: 'r',
      version: 1,
      digest: 'digest',
      content: contentFromBytes(new Uint8Array()),
      signingKey: new Uint8Array(32),
      access: 'private',
      origin: 'https://relik.test',
      pinnedOwnerIdentityId: 'owner',
      pdf: false,
    })
  ).rejects.toThrow('signing_owner_mismatch');
});

test('signing content uses the complete stored content', async () => {
  const content = contentFromBytes(new Uint8Array([1, 2, 3]));
  const chunks = [];
  for await (const chunk of signingContent(content)) chunks.push(...chunk);
  expect(chunks).toEqual([1, 2, 3]);
});

test('a valid signed request opens its layout and rejects changed content', async () => {
  const built = await buildCertificate({ access: 'public', signers: 1 });
  const payload = built.cert.request as SigningRequestJSON['request'];
  const statement = payload.statement;
  const request = {
    request_id: statement['request_id'],
    version: VERSION,
    request: payload,
    owner: built.cert.owner,
    signers: [{ index: 0, email: 'signer0@harbor.test', identity: null }],
  } as unknown as SigningRequestJSON;
  const input = {
    request,
    relicId: RELIC_ID,
    version: VERSION,
    digest: built.cert.ciphertext_sha256 as string,
    content: contentFromBytes(built.content),
    signingKey: built.signingKey,
    access: 'public' as const,
    origin: built.origin,
    pdf: true,
  };
  expect((await verifyViewerSigningRequest(input)).boxes).toHaveLength(1);
  for (const signers of [
    [{ index: 0, email: 'impostor@example.test', identity: null }],
    [
      {
        index: 0,
        email: 'signer0@harbor.test',
        identity: { identity_id: 'fake' },
      },
    ],
    [{ index: 1, email: 'signer0@harbor.test', identity: null }],
    [{ index: 0, email: 'signer0@harbor.test' }],
    [null],
    [],
  ]) {
    await expect(
      verifyViewerSigningRequest({
        ...input,
        request: { ...request, signers } as unknown as SigningRequestJSON,
      })
    ).rejects.toThrow('signing_request_invalid');
  }
  const folderInput = { ...input, folder: true };
  await expect(verifyViewerSigningRequest(folderInput)).rejects.toThrow(
    'signing_layout_ambiguous'
  );
  await expect(
    verifyViewerSigningRequest({ ...input, digest: '0'.repeat(64) })
  ).rejects.toThrow('signing_digest_mismatch');
  await expect(
    verifyViewerSigningRequest({
      ...input,
      content: contentFromBytes(new Uint8Array([1, 2, 3])),
    })
  ).rejects.toThrow('signing_content_mismatch');
});

test('private signer row identities match the owner-signed roster', async () => {
  const built = await buildCertificate({ access: 'private', signers: 1 });
  const payload = built.cert.request as SigningRequestJSON['request'];
  const statement = parseStatement('signing_request', payload.statement);
  const identity = identityWire(
    built.signerKeys[0]!,
    statement.signers[0]!.email
  );
  const row = { index: 0, email: statement.signers[0]!.email, identity };
  const request = {
    request_id: statement.request_id,
    version: VERSION,
    request: payload,
    owner: built.cert.owner,
    signers: [row],
  } as unknown as SigningRequestJSON;
  const input = {
    request,
    relicId: RELIC_ID,
    version: VERSION,
    digest: built.cert.ciphertext_sha256 as string,
    content: contentFromBytes(built.content),
    signingKey: built.signingKey,
    access: 'private' as const,
    origin: built.origin,
    pinnedOwnerIdentityId: built.owner.identityId,
    pdf: false,
  };
  expect(await verifyViewerSigningRequest(input)).toEqual({ v: 1, boxes: [] });
  for (const changed of [
    { ...identity, identity_id: '0'.repeat(64) },
    { ...identity, email: 'impostor@example.test' },
  ]) {
    await expect(
      verifyViewerSigningRequest({
        ...input,
        request: {
          ...request,
          signers: [{ ...row, identity: changed }],
        } as unknown as SigningRequestJSON,
      })
    ).rejects.toThrow('signing_request_invalid');
  }
  expect(
    await verifyViewerSigningRequest({
      ...input,
      request: {
        ...request,
        signers: [{ ...row, identity: null }],
      } as unknown as SigningRequestJSON,
    })
  ).toEqual({ v: 1, boxes: [] });
});

for (const example of [
  {
    name: 'DOCX',
    layout: {
      v: 2,
      member: null,
      boxes: [
        {
          signer: 0,
          page: 1,
          rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.05 },
          anchor: { block: 3, offset: 0.05, sha256: 'a'.repeat(64) },
        },
      ],
    },
    paged: 'docx',
    pdf: false,
  },
  {
    name: 'folder PDF',
    layout: {
      v: 2,
      member: 'contracts/lease.pdf',
      boxes: [
        {
          signer: 0,
          page: 1,
          rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.05 },
        },
      ],
    },
    paged: 'pdf',
    pdf: true,
  },
] as const) {
  test(`a valid v2 ${example.name} request receives the explicit upgrade refusal`, async () => {
    const built = await buildCertificate({ access: 'public', signers: 1 });
    const original = built.cert['request'] as SigningRequestJSON['request'];
    const owner = built.cert['owner'] as SigningRequestJSON['owner'];
    const ciphertext = await sealSigningLayout({
      signingKey: built.signingKey,
      relicId: RELIC_ID,
      version: VERSION,
      signerCount: 1,
      layout: example.layout,
      paged: example.paged,
      member: example.layout.member,
    });
    const statement = {
      ...parseStatement('signing_request', original.statement),
      layout_sha256: layoutCiphertextSha256(ciphertext),
    };
    const requestBytes = statementBytes('signing_request', statement);
    const ownerPasskey = await virtualPasskey();
    const nonce = crypto.getRandomValues(new Uint8Array(32));
    const payload: SigningRequestJSON['request'] = {
      ...original,
      statement: { ...statement },
      layout_ciphertext: ciphertext,
      signature: await signStatement(
        async (bytes) =>
          new Uint8Array(
            await crypto.subtle.sign(
              { name: 'ECDSA', hash: 'SHA-256' },
              built.owner.sig.privateKey,
              bytes.slice().buffer as ArrayBuffer
            )
          ),
        requestBytes
      ),
      attestation: {
        nonce: encodeBase64url(nonce),
        credential: await ownerPasskey.assert({
          challenge: encodeBase64url(
            await attestationChallenge(nonce, [requestBytes])
          ),
          origin: built.origin,
          rpId: built.rpId,
        }),
        credential_id: ownerPasskey.credentialId,
        public_key_jwk: ownerPasskey.publicKeyJwk,
        alg: -7,
        passkey_registered_at: null,
      },
    };
    const request = {
      request_id: statement.request_id,
      version: VERSION,
      request: payload,
      owner,
      signers: statement.signers.map((signer, index) => ({
        index,
        email: signer.email,
        identity: null,
      })),
    } as unknown as SigningRequestJSON;
    const digest = built.cert['ciphertext_sha256'] as string;
    const checks = await verifySigningRequest({
      request: payload,
      owner,
      expect: {
        access: 'public',
        relicId: RELIC_ID,
        version: VERSION,
        ciphertextSha256: digest,
        contentMac: statement.content_mac,
        origin: built.origin,
        rpId: built.rpId,
      },
    });
    expect(checks.filter((check) => !check.ok)).toEqual([]);
    await expect(
      verifyViewerSigningRequest({
        request,
        relicId: RELIC_ID,
        version: VERSION,
        digest,
        content: contentFromBytes(built.content),
        signingKey: built.signingKey,
        access: 'public',
        origin: built.origin,
        pdf: example.pdf,
      })
    ).rejects.toThrow('signing_layout_unsupported');
    expect(
      signingRefusalMessage('signing_layout_unsupported', 'owner@example.test')
    ).toBe(
      'This request was made with a newer version of Relik. Reload the page to view it.'
    );
  });
}

test('PDF signing refuses a box beyond the last page or unknown page count', () => {
  const box = { signer: 0, page: 7, rect: { x: 0.1, y: 0.1, w: 0.3, h: 0.1 } };
  expect(signingPagesFit([box], 7)).toBe(true);
  expect(signingPagesFit([box], 6)).toBe(false);
  expect(signingPagesFit([box], 0)).toBe(false);
});
