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
  signatureEvidence,
  type SigningCertificate,
  type SigningLayout,
  verifySigningRequest,
  type SigningRequestJSON,
} from '@relic/format/signing';
import {
  buildCertificate,
  identityWire,
  RELIC_ID,
  VERSION,
  type Built,
} from '../../relic-format/test/support/signing-builder.ts';
import {
  toBuffer,
  virtualPasskey,
} from '../../relic-format/test/support/virtual-passkey.ts';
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
  verifyViewerSignatures,
} from '../src/signing/controller.ts';
import type { ViewerDeps } from '../src/viewer.ts';

function requestFromCertificate(built: Built): SigningRequestJSON {
  const cert = built.cert as unknown as SigningCertificate;
  const statement = parseStatement('signing_request', cert.request.statement);
  return {
    request_id: statement.request_id,
    version: cert.version,
    status: 'complete',
    created_at: '',
    completed_at: cert.completed_at,
    cancelled_at: null,
    request: cert.request,
    owner: cert.owner,
    signers: statement.signers.map((signer, index) => {
      const record = cert.signatures[index]!;
      return {
        index,
        email: signer.email,
        identity: record.signer_identity,
        status: 'signed',
        served_at: null,
        opened_at: null,
        signature: {
          statement: record.statement,
          identity_signature: record.identity_signature,
          mark_ciphertext: record.mark_ciphertext,
          ...signatureEvidence(record),
          recorded_at: record.recorded_at,
          opened_receipt: record.receipts?.opened ?? null,
        },
      };
    }),
    cancellation: null,
  };
}

function requestInput(built: Built, request = requestFromCertificate(built)) {
  const cert = built.cert as unknown as SigningCertificate;
  return {
    request,
    relicId: RELIC_ID,
    version: VERSION,
    digest: cert.ciphertext_sha256,
    content: contentFromBytes(built.content),
    signingKey: built.signingKey,
    access: cert.access,
    origin: built.origin,
    pinnedOwnerIdentityId: built.owner.identityId,
    paged: 'pdf' as 'pdf' | 'docx' | null,
    member: null as string | null,
    members: null as readonly string[] | null,
  };
}

async function withLayout(
  built: Built,
  layout: SigningLayout,
  paged: 'pdf' | 'docx' | null,
  member: string | null
): Promise<SigningRequestJSON> {
  const request = requestFromCertificate(built);
  const ciphertext = await sealSigningLayout({
    signingKey: built.signingKey,
    relicId: RELIC_ID,
    version: VERSION,
    signerCount: request.signers.length,
    layout,
    paged,
    member,
  });
  const statement = {
    ...parseStatement('signing_request', request.request.statement),
    layout_sha256: layoutCiphertextSha256(ciphertext),
  };
  const bytes = statementBytes('signing_request', statement);
  const signature = await signStatement(
    async (data) =>
      new Uint8Array(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          built.owner.sig.privateKey,
          toBuffer(data)
        )
      ),
    bytes
  );
  const passkey = await virtualPasskey();
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const credential = await passkey.assert({
    challenge: encodeBase64url(await attestationChallenge(nonce, [bytes])),
    origin: built.origin,
    rpId: built.rpId,
  });
  return {
    ...request,
    request: {
      ...request.request,
      statement,
      signature,
      layout_ciphertext: ciphertext,
      attestation: {
        nonce: encodeBase64url(nonce),
        credential,
        credential_id: passkey.credentialId,
        public_key_jwk: passkey.publicKeyJwk,
        alg: -7,
        passkey_registered_at: null,
      },
    },
  };
}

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
      paged: null,
      member: null,
      members: null,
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
  const input = requestInput(built);
  expect((await verifyViewerSigningRequest(input)).layout.boxes).toHaveLength(
    1
  );
  const request = input.request;
  const email = request.signers[0]!.email;
  for (const signers of [
    [{ index: 0, email: 'impostor@example.test', identity: null }],
    [{ index: 0, email, identity: { identity_id: 'fake' } }],
    [{ index: 1, email, identity: null }],
    [{ index: 0, email }],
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
  await expect(
    verifyViewerSigningRequest({
      ...input,
      member: 'contracts/lease.pdf',
      members: ['contracts/lease.pdf'],
    })
  ).rejects.toThrow('signing_layout_ambiguous');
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
    paged: null,
    member: null,
    members: null,
  };
  expect((await verifyViewerSigningRequest(input)).layout).toEqual({
    v: 1,
    boxes: [],
  });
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
    (
      await verifyViewerSigningRequest({
        ...input,
        request: {
          ...request,
          signers: [{ ...row, identity: null }],
        } as unknown as SigningRequestJSON,
      })
    ).layout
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
  },
] as const) {
  test(`a valid v2 ${example.name} request is verified for its document`, async () => {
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
    const verified = await verifyViewerSigningRequest({
      request,
      relicId: RELIC_ID,
      version: VERSION,
      digest,
      content: contentFromBytes(built.content),
      signingKey: built.signingKey,
      access: 'public',
      origin: built.origin,
      paged: example.paged,
      member: example.layout.member,
      members: example.layout.member === null ? null : [example.layout.member],
    });
    expect(verified.layout).toEqual(example.layout);
    expect(verified.placement).toBe('here');
  });
}

test('PDF signing refuses a box beyond the last page or unknown page count', () => {
  const box = { signer: 0, page: 7, rect: { x: 0.1, y: 0.1, w: 0.3, h: 0.1 } };
  expect(signingPagesFit([box], 7)).toBe(true);
  expect(signingPagesFit([box], 6)).toBe(false);
  expect(signingPagesFit([box], 0)).toBe(false);
});

test('request signer rows must match the owner-signed roster', async () => {
  for (const access of ['public', 'private'] as const) {
    const built = await buildCertificate({ access, signers: 2 });
    const request = requestFromCertificate(built);
    await expect(
      verifyViewerSigningRequest(requestInput(built, request))
    ).resolves.toBeDefined();
    const badIdentity =
      access === 'private'
        ? request.signers[1]!.identity!
        : (built.cert as unknown as SigningCertificate).owner.identity;
    const badRows: SigningRequestJSON['signers'][] = [
      [
        { ...request.signers[0]!, email: request.signers[1]!.email },
        { ...request.signers[1]!, email: request.signers[0]!.email },
      ],
      [request.signers[0]!, { ...request.signers[1]!, index: 0 }],
      [request.signers[0]!],
      [...request.signers, request.signers[1]!],
      [{ ...request.signers[0]!, identity: badIdentity }, request.signers[1]!],
    ];
    for (const signers of badRows) {
      await expect(
        verifyViewerSigningRequest(requestInput(built, { ...request, signers }))
      ).rejects.toThrow('signing_request_invalid');
    }
  }
});

test('layout placement is bound to the displayed member and document class', async () => {
  const built = await buildCertificate({ access: 'public', signers: 1 });
  const base = requestInput(built);
  const box = { signer: 0, page: 1, rect: { x: 0.1, y: 0.1, w: 0.3, h: 0.1 } };
  const anchor = { block: 0, offset: 0, sha256: 'a'.repeat(64) };
  const empty = await withLayout(built, { v: 1, boxes: [] }, null, null);
  expect(
    (await verifyViewerSigningRequest({ ...base, request: empty, paged: null }))
      .placement
  ).toBe('none');
  expect(
    (
      await verifyViewerSigningRequest({
        ...base,
        request: empty,
        member: 'a.pdf',
        members: ['a.pdf'],
      })
    ).placement
  ).toBe('none');

  const legacy = await withLayout(built, { v: 1, boxes: [box] }, 'pdf', null);
  expect(
    (await verifyViewerSigningRequest({ ...base, request: legacy })).placement
  ).toBe('here');
  for (const paged of ['docx', null] as const)
    await expect(
      verifyViewerSigningRequest({ ...base, request: legacy, paged })
    ).rejects.toThrow('signing_layout_invalid');
  await expect(
    verifyViewerSigningRequest({
      ...base,
      request: legacy,
      paged: null,
      member: 'a.pdf',
      members: ['a.pdf'],
    })
  ).rejects.toThrow('signing_layout_ambiguous');

  const docx = await withLayout(
    built,
    { v: 2, member: null, boxes: [{ ...box, anchor }] },
    'docx',
    null
  );
  expect(
    (
      await verifyViewerSigningRequest({
        ...base,
        request: docx,
        paged: 'docx',
      })
    ).placement
  ).toBe('here');
  await expect(
    verifyViewerSigningRequest({ ...base, request: docx, paged: 'pdf' })
  ).rejects.toThrow('signing_layout_invalid');
  await expect(
    verifyViewerSigningRequest({
      ...base,
      request: docx,
      member: 'a.docx',
      members: ['a.docx'],
    })
  ).rejects.toThrow('signing_layout_invalid');

  const folder = await withLayout(
    built,
    { v: 2, member: 'a.pdf', boxes: [box] },
    'pdf',
    'a.pdf'
  );
  const folderView = {
    ...base,
    request: folder,
    member: 'a.pdf',
    members: ['a.pdf', 'b.docx'],
  };
  expect((await verifyViewerSigningRequest(folderView)).placement).toBe('here');
  expect(
    (
      await verifyViewerSigningRequest({
        ...folderView,
        member: 'b.docx',
        paged: 'docx',
      })
    ).placement
  ).toBe('elsewhere');
  await expect(
    verifyViewerSigningRequest({ ...folderView, paged: 'docx' })
  ).rejects.toThrow('signing_layout_invalid');
  await expect(
    verifyViewerSigningRequest({ ...folderView, member: null, members: null })
  ).rejects.toThrow('signing_layout_invalid');
  await expect(
    verifyViewerSigningRequest({ ...folderView, members: ['b.docx'] })
  ).rejects.toThrow('signing_layout_invalid');

  const folderDocx = await withLayout(
    built,
    { v: 2, member: 'b.docx', boxes: [{ ...box, anchor }] },
    'docx',
    'b.docx'
  );
  const docxView = {
    ...folderView,
    request: folderDocx,
    member: 'b.docx',
    paged: 'docx' as const,
  };
  expect((await verifyViewerSigningRequest(docxView)).placement).toBe('here');
  expect(
    (
      await verifyViewerSigningRequest({
        ...docxView,
        member: 'a.pdf',
        paged: 'pdf',
      })
    ).placement
  ).toBe('elsewhere');
  await expect(
    verifyViewerSigningRequest({ ...docxView, paged: 'pdf' })
  ).rejects.toThrow('signing_layout_invalid');
});

test('signature attribution uses its verified statement, not its response row or server clock', async () => {
  for (const access of ['public', 'private'] as const) {
    const built = await buildCertificate({ access, signers: 2 });
    const request = requestFromCertificate(built);
    await verifyViewerSigningRequest(requestInput(built, request));
    const valid = await verifyViewerSignatures({
      request,
      signingKey: built.signingKey,
      relicId: RELIC_ID,
      origin: built.origin,
    });
    expect([...valid.verified]).toEqual([0, 1]);
    for (const row of request.signers) {
      const statement = parseStatement('signature', row.signature!.statement);
      const mark = valid.appearances.get(row.index);
      expect(mark?.state).toBe('signed');
      if (mark?.state === 'signed')
        expect(mark.caption).toBe(
          `${statement.signer_email} · ${new Date(statement.at).toISOString().slice(0, 16).replace('T', ' ')} UTC`
        );
    }

    const swapped = {
      ...request,
      signers: [
        request.signers[0]!,
        { ...request.signers[1]!, signature: request.signers[0]!.signature },
      ],
    };
    const result = await verifyViewerSignatures({
      request: swapped,
      signingKey: built.signingKey,
      relicId: RELIC_ID,
      origin: built.origin,
    });
    expect([...result.verified]).toEqual([0]);
    expect(result.appearances.get(1)).toEqual({ state: 'unverified' });
    expect(result.signedAt.has(1)).toBe(false);
    const missing = await verifyViewerSignatures({
      request: {
        ...request,
        signers: [
          request.signers[0]!,
          { ...request.signers[1]!, signature: null },
        ],
      },
      signingKey: built.signingKey,
      relicId: RELIC_ID,
      origin: built.origin,
    });
    expect(missing.appearances.get(1)).toEqual({ state: 'unverified' });
    expect(missing.signedAt.has(1)).toBe(false);
  }
});
