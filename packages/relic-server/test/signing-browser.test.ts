/**
 * Document signing from an authorized browser: the request and the signature
 * are approved by the browser's key, the service requires the browser's own
 * consent, and the certificate it issues verifies offline as v2.
 */

import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { deriveShareProof, generateKey, shareVerifierFor } from '@relic/format';
import {
  attestationChallenge,
  browserFingerprint,
  browserIdOf,
  decodeBase64url,
  encodeBase64url,
  generateIdentityKeys,
  type IdentityKeys,
  kemKeyIdOf,
  signStatement,
  type SignatureStatement,
  type SigningRequestStatement,
  statementBytes,
} from '@relic/format/private';
import {
  layoutCiphertextSha256,
  markCiphertextSha256,
  SIGN_CONSENT_BROWSER_ID,
  SIGN_CONSENT_BROWSER_TEXT,
  SIGN_CONSENT_ID,
  signingRequestSha256,
  SIGNING_CERTIFICATE_BROWSER_FORMAT,
  verifySigningCertificate,
} from '@relic/format/signing';
import { createApp } from '../src/app.ts';
import { sha256Hex } from '../src/gcs.ts';
import { MemoryStorage } from '../src/storage.ts';
import { MemoryStore } from '../src/store.ts';
import {
  attestation,
  grant,
  identity,
  NOW,
  relic,
  RELIC_ID,
  seal,
  wrap,
} from './private-fixtures.ts';

const origin = 'https://relic.example';
const root = `/api/relics/${RELIC_ID}`;
const b64 = encodeBase64url;

const signWith = (keys: IdentityKeys) => async (bytes: Uint8Array) =>
  new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      keys.sig.privateKey,
      bytes as BufferSource
    )
  );

interface Person {
  readonly email: string;
  readonly keys: IdentityKeys;
  readonly kemKeyId: string;
  readonly browser: IdentityKeys;
  readonly browserId: string;
  readonly cookie: string;
}

async function fixture(access: 'public' | 'private') {
  const store = new MemoryStore();
  const storage = new MemoryStorage();
  const app = createApp({
    store,
    storage,
    config: { authorizedBrowsers: 'all' },
    mailer: { async send() {}, async sendMail() {} },
    now: () => NOW,
  });
  storage.put(RELIC_ID, new TextEncoder().encode('signed ciphertext'));
  const digest = (await storage.digest(RELIC_ID)) as string;
  const proof = await deriveShareProof(generateKey());

  /** An identity with one authorized browser, signed in with that browser. */
  async function person(email: string): Promise<Person> {
    const keys = await generateIdentityKeys();
    const kemKeyId = Buffer.from(await kemKeyIdOf(keys.kemPublicKey)).toString(
      'hex'
    );
    await store.createIdentity(
      identity({
        identityId: keys.identityId,
        email,
        address: email,
        kemPublicKey: b64(keys.kemPublicKey),
        sigPublicKey: b64(keys.sigPublicKey),
        kemKeyId,
        credentials: [
          {
            credentialId: `passkey-${email}`,
            encryptedBundle: '',
            boundAt: NOW,
            attestation: attestation(),
          },
        ],
      })
    );
    return authorize(email, keys, kemKeyId);
  }

  /** One more authorized browser for an identity, signed in. */
  async function authorize(
    email: string,
    keys: IdentityKeys,
    kemKeyId: string
  ): Promise<Person> {
    const browser = await generateIdentityKeys();
    const browserId = await browserIdOf(
      browser.kemPublicKey,
      browser.sigPublicKey
    );
    const cert = {
      at: NOW,
      browser_fingerprint: await browserFingerprint(browserId),
      browser_id: browserId,
      kem_public_key: b64(browser.kemPublicKey),
      label: 'Tern',
      owner_identity_id: keys.identityId,
      sig_public_key: b64(browser.sigPublicKey),
    };
    await store.putBrowser({
      browserId,
      ownerIdentityId: keys.identityId,
      kemPublicKey: cert.kem_public_key,
      sigPublicKey: cert.sig_public_key,
      label: cert.label,
      authorizedAt: NOW,
      authorizedBy: { kind: 'passkey', credentialId: `passkey-${email}` },
      cert: {
        statement: { ...cert },
        identity_signature: await signStatement(
          signWith(keys),
          statementBytes('browser_cert', cert)
        ),
      },
    });
    const token = b64(randomBytes(32));
    await store.putSession({
      tokenHash: await sha256Hex(token),
      email,
      createdAt: NOW,
      expiresAt: NOW + 86_400_000,
      via: 'browser',
      browserId,
    });
    return {
      email,
      keys,
      kemKeyId,
      browser,
      browserId,
      cookie: `relic_session=${token}`,
    };
  }

  const owner = await person('owner@example.com');
  const signer = await person('first@example.com');
  await store.putRelic(
    relic({
      ownerIdentityId: owner.keys.identityId,
      publishedAt: NOW,
      shareVerifier: await shareVerifierFor(proof),
      versionDigests: { '1': digest },
      ...(access === 'private'
        ? { access, sealedVersion: 1, expiresAt: NOW + 86_400_000 }
        : {}),
    })
  );
  if (access === 'private') {
    await store.putSeal({
      ...seal(1),
      signerId: owner.keys.identityId,
      statement: { ciphertext_sha256: digest, key_commitment: 'c'.repeat(64) },
    });
    await store.putGrant({
      ...grant(signer.keys.identityId),
      ownerIdentityId: owner.keys.identityId,
    });
    await store.putWrap(wrap(signer.kemKeyId, 1));
  }

  async function post(path: string, body: unknown, cookie: string) {
    const response = await app.fetch(
      new Request(`${origin}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(body),
      })
    );
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    };
  }

  /** What the browser sends where a passkey assertion would be. */
  async function approve(
    who: Person,
    purpose: 'sign' | 'signing_request',
    nonce: string,
    kind: 'signature' | 'signing_request',
    statement: SignatureStatement | SigningRequestStatement,
    signIdentity: boolean
  ) {
    const bytes = statementBytes(kind, statement as never);
    const assertion = {
      at: NOW,
      browser_id: who.browserId,
      challenge: b64(
        await attestationChallenge(decodeBase64url(nonce), [bytes])
      ),
      identity_id: who.keys.identityId,
      origin,
      purpose,
    };
    return {
      nonce,
      statements: [
        {
          kind,
          statement,
          identity_signature: signIdentity
            ? await signStatement(signWith(who.keys), bytes)
            : '',
        },
      ],
      browser: {
        browser_id: who.browserId,
        statement: assertion,
        signature: await signStatement(
          signWith(who.browser),
          statementBytes('browser_assertion', assertion)
        ),
      },
    };
  }

  const shared =
    access === 'public' ? { share_proof: b64(proof) } : ({} as const);
  async function request() {
    const issued = await post(
      '/api/attest/nonce',
      { purpose: 'signing_request', relic_id: RELIC_ID },
      owner.cookie
    );
    expect(issued.body['public_key']).toBeNull();
    const layout = b64(randomBytes(64));
    const statement: SigningRequestStatement = {
      at: NOW,
      ciphertext_sha256: digest,
      consent: SIGN_CONSENT_ID,
      content_mac: 'f'.repeat(64),
      layout_sha256: layoutCiphertextSha256(layout),
      order: 'parallel',
      owner_identity_id: owner.keys.identityId,
      relic_id: RELIC_ID,
      request_id: b64(randomBytes(16)),
      require_opened: false,
      signer_id: owner.keys.identityId,
      signers: [
        {
          email: signer.email,
          identity_id: access === 'private' ? signer.keys.identityId : null,
        },
      ],
      version: 1,
    };
    const created = await post(
      `${root}/signing/requests`,
      {
        attestation: await approve(
          owner,
          'signing_request',
          issued.body['nonce'] as string,
          'signing_request',
          statement,
          true
        ),
        layout_ciphertext: layout,
      },
      owner.cookie
    );
    expect(created.status).toBe(201);
    return statement;
  }

  async function sign(
    signing: SigningRequestStatement,
    consent: SignatureStatement['consent'],
    by: Person = signer
  ) {
    const options = await post(
      `${root}/signing/options`,
      { request_id: signing.request_id, ...shared },
      by.cookie
    );
    expect(options.body['public_key']).toBeNull();
    expect(options.body['consent']).toEqual({
      id: SIGN_CONSENT_BROWSER_ID,
      text: SIGN_CONSENT_BROWSER_TEXT,
    });
    const mark = b64(randomBytes(64));
    const statement: SignatureStatement = {
      at: NOW,
      ciphertext_sha256: digest,
      consent,
      content_mac: signing.content_mac,
      mark_sha256: markCiphertextSha256(mark),
      opened_receipt_sha256: null,
      relic_id: RELIC_ID,
      request_id: signing.request_id,
      request_sha256: signingRequestSha256(signing),
      signer_email: by.email,
      signer_identity_id: access === 'private' ? by.keys.identityId : null,
      signer_index: 0,
      version: 1,
    };
    const body = {
      request_id: signing.request_id,
      ...shared,
      mark_ciphertext: mark,
      attestation: await approve(
        by,
        'sign',
        options.body['nonce'] as string,
        'signature',
        statement,
        access === 'private'
      ),
    };
    return post(`${root}/signing/signatures`, body, by.cookie);
  }

  return { store, owner, signer, shared, post, authorize, request, sign };
}

for (const access of ['public', 'private'] as const) {
  test(`a ${access} document signed in authorized browsers yields a v2 certificate that verifies`, async () => {
    const f = await fixture(access);
    const signing = await f.request();
    expect((await f.sign(signing, SIGN_CONSENT_BROWSER_ID)).status).toBe(201);
    const certificate = await f.post(
      `${root}/signing/certificate`,
      { request_id: signing.request_id, ...f.shared },
      f.signer.cookie
    );
    expect(certificate.status).toBe(200);
    expect(certificate.body['format']).toBe(SIGNING_CERTIFICATE_BROWSER_FORMAT);
    const report = await verifySigningCertificate(certificate.body, {
      expectedOrigin: origin,
      trustedOwnerIdentityId: f.owner.keys.identityId,
    });
    expect(report.checks.filter((check) => !check.ok)).toEqual([]);
    // A link relik pins no signer identity for the verifier to check.
    expect(report.internal_consistency).toBe(true);
    expect(report.valid).toBe(access === 'private');
    expect(report.request_evidence).toBe('authorized_browser');
    expect(report.signers[0]).toMatchObject({
      evidence: 'authorized_browser',
      browser_id: f.signer.browserId,
      credential_id: null,
    });
  });
}

test('a signature saved but never admitted does not block signing again from another browser', async () => {
  const f = await fixture('private');
  const signing = await f.request();
  const admit = f.store.updateSigningRequest.bind(f.store);
  f.store.updateSigningRequest = async () => {
    throw new Error('storage unavailable');
  };
  // The 500 page is not JSON, so the helper rejects.
  await expect(f.sign(signing, SIGN_CONSENT_BROWSER_ID)).rejects.toThrow();
  f.store.updateSigningRequest = admit;
  expect(
    await f.store.listSignatures(RELIC_ID, signing.request_id)
  ).toHaveLength(1);
  await f.store.updateBrowser(f.signer.browserId, (row) => ({
    ...row,
    revokedAt: NOW,
  }));

  const again = await f.authorize(
    f.signer.email,
    f.signer.keys,
    f.signer.kemKeyId
  );
  expect((await f.sign(signing, SIGN_CONSENT_BROWSER_ID, again)).status).toBe(
    201
  );
  const saved = await f.store.listSignatures(RELIC_ID, signing.request_id);
  expect(
    saved.map((row) => row.attestation.browser?.assertion.browser_id)
  ).toEqual([again.browserId]);
});

test('an authorized browser cannot sign under the passkey sentence', async () => {
  const f = await fixture('public');
  const signing = await f.request();
  const refused = await f.sign(signing, SIGN_CONSENT_ID);
  expect(refused.body['code']).toBe('invalid_signature');
});
