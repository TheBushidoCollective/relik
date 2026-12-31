import { describe, expect, test } from 'bun:test';
import {
  generateIdentityKeys,
  parseStatement,
  statementBytes,
} from '../src/private.ts';
import {
  type CertificateCheckId,
  SIGN_CONSENT_BROWSER_ID,
  SIGN_CONSENT_BROWSER_TEXT,
  SIGN_CONSENT_ID,
  SIGNING_CERTIFICATE_BROWSER_FORMAT,
  SIGNING_CERTIFICATE_FORMAT,
  type SigningCertificate,
  verifySigningCertificate,
} from '../src/signing.ts';
import {
  browserProof,
  type Built,
  buildCertificate,
  clone,
  ORIGIN,
} from './support/signing-builder.ts';

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };
type Cert = Mutable<SigningCertificate>;

const verify = (built: Built, cert: unknown = built.cert) =>
  verifySigningCertificate(cert, {
    signingKey: built.signingKey,
    content: built.content,
    expectedOrigin: ORIGIN,
    trustedOwnerIdentityId: built.owner.identityId,
  });

const failed = async (built: Built, cert: unknown) => {
  const report = await verify(built, cert);
  expect(report.valid).toBe(false);
  return report.checks
    .filter((check) => !check.ok)
    .map((check) => check.id as CertificateCheckId);
};

describe('a certificate with authorized-browser approvals', () => {
  test('the browser sentence is the one Jason approved', () => {
    expect(SIGN_CONSENT_BROWSER_TEXT).toBe(
      'I agree to sign this document electronically. My approval in this authorized browser is my signature on this exact version.'
    );
  });

  for (const access of ['public', 'private'] as const) {
    test(`a ${access} browser signature verifies offline and is named as one`, async () => {
      const built = await buildCertificate({
        access,
        signers: 2,
        order: 'sequential',
        browserSigners: [1],
      });
      const report = await verify(built);
      expect(built.cert['format']).toBe(SIGNING_CERTIFICATE_BROWSER_FORMAT);
      expect(report.checks.filter((check) => !check.ok)).toEqual([]);
      // Only a private request pins the identity that certified the browser.
      expect(report.internal_consistency).toBe(true);
      expect(report.valid).toBe(access === 'private');
      expect(report.request_evidence).toBe('passkey');
      expect(report.signers.map((signer) => signer.evidence)).toEqual([
        'passkey',
        'authorized_browser',
      ]);
      expect(report.signers[1]?.credential_id).toBeNull();
      expect(report.signers[1]?.browser_id).toBeString();
      expect(
        report.checks.find(
          (check) =>
            check.signer_index === 1 && check.id === 'signature_webauthn'
        )
      ).toBeUndefined();
      expect(
        report.checks.find((check) => check.id === 'signature_browser')?.ok
      ).toBe(true);
    });
  }

  test('anyone can put their own browser under a link relik address, so it never verifies', async () => {
    const built = await buildCertificate({
      access: 'public',
      signers: 1,
      browserSigners: [0],
    });
    const cert = clone(built.cert) as unknown as Cert;
    const record = cert.signatures[0]!;
    const statement = parseStatement('signature', record.statement);
    // The genuine owner request stays; the identity and its email are new.
    record.browser = (await browserProof({
      identity: await generateIdentityKeys(),
      email: statement.signer_email,
      purpose: 'sign',
      statements: [statementBytes('signature', statement)],
      origin: ORIGIN,
    })) as never;

    const report = await verify(built, cert);

    expect(report.internal_consistency).toBe(true);
    expect(report.trust.signers).toEqual([
      { index: 0, status: 'unchecked', method: 'trust_on_first_use' },
    ]);
    expect(report.valid).toBe(false);
  });

  test('a request approved in a browser makes the certificate v2 by itself', async () => {
    const built = await buildCertificate({
      access: 'private',
      signers: 1,
      browserRequest: true,
    });
    const report = await verify(built);
    expect(built.cert['format']).toBe(SIGNING_CERTIFICATE_BROWSER_FORMAT);
    expect(report.valid).toBe(true);
    expect(report.request_evidence).toBe('authorized_browser');
    expect(report.signers[0]?.evidence).toBe('passkey');
  });

  test('a passkey certificate stays v1 and its report names no browser', async () => {
    const built = await buildCertificate({ access: 'private', signers: 1 });
    const report = await verify(built);
    expect(built.cert['format']).toBe(SIGNING_CERTIFICATE_FORMAT);
    expect(report.valid).toBe(true);
    expect(report).not.toHaveProperty('request_evidence');
    expect(report.signers[0]).not.toHaveProperty('evidence');
  });

  test('neither format can be relabelled as the other', async () => {
    const browser = await buildCertificate({
      access: 'public',
      signers: 1,
      browserSigners: [0],
    });
    const passkey = await buildCertificate({ access: 'public', signers: 1 });
    expect(
      await failed(browser, {
        ...browser.cert,
        format: SIGNING_CERTIFICATE_FORMAT,
      })
    ).toEqual(['format']);
    expect(
      await failed(passkey, {
        ...passkey.cert,
        format: SIGNING_CERTIFICATE_BROWSER_FORMAT,
      })
    ).toEqual(['format']);
  });

  test('a record cannot carry both approvals', async () => {
    const built = await buildCertificate({
      access: 'public',
      signers: 2,
      browserSigners: [1],
    });
    const cert = clone(built.cert) as unknown as Cert;
    cert.signatures[1]!.webauthn = cert.signatures[0]!.webauthn as never;
    expect(await failed(built, cert)).toEqual(['format']);
  });

  test('each approval requires its own consent', async () => {
    const built = await buildCertificate({
      access: 'public',
      signers: 1,
      browserSigners: [0],
    });
    const cert = clone(built.cert) as unknown as Cert;
    cert.signatures[0]!.statement['consent'] = SIGN_CONSENT_ID;
    expect(await failed(built, cert)).toContain('consent');

    const passkey = await buildCertificate({ access: 'public', signers: 1 });
    const other = clone(passkey.cert) as unknown as Cert;
    other.signatures[0]!.statement['consent'] = SIGN_CONSENT_BROWSER_ID;
    expect(await failed(passkey, other)).toContain('consent');
  });

  test('a browser another identity certified cannot sign for the signer', async () => {
    const built = await buildCertificate({
      access: 'private',
      signers: 1,
      browserSigners: [0],
    });
    const cert = clone(built.cert) as unknown as Cert;
    const record = cert.signatures[0]!;
    const statement = parseStatement('signature', record.statement);
    record.browser = (await browserProof({
      identity: await generateIdentityKeys(),
      email: statement.signer_email,
      purpose: 'sign',
      statements: [statementBytes('signature', statement)],
      origin: ORIGIN,
    })) as never;
    expect(await failed(built, cert)).toEqual(['signature_browser']);
  });

  test('a browser approval covers only its own purpose, origin and statement', async () => {
    const built = await buildCertificate({
      access: 'public',
      signers: 1,
      browserSigners: [0],
    });
    const record = (built.cert as unknown as SigningCertificate).signatures[0]!;
    const statement = parseStatement('signature', record.statement);
    const bytes = statementBytes('signature', statement);
    const identity = await generateIdentityKeys();
    for (const wrong of [
      { purpose: 'signing_request' as const },
      { origin: 'https://evil.example' },
      { statements: [statementBytes('signature', { ...statement, at: 1 })] },
    ]) {
      const cert = clone(built.cert) as unknown as Cert;
      cert.signatures[0]!.browser = (await browserProof({
        identity,
        email: statement.signer_email,
        purpose: 'sign',
        statements: [bytes],
        origin: ORIGIN,
        ...wrong,
      })) as never;
      expect(await failed(built, cert)).toEqual(['signature_browser']);
    }
  });

  test('a swapped browser key or certificate is refused', async () => {
    const built = await buildCertificate({
      access: 'public',
      signers: 1,
      browserRequest: true,
      browserSigners: [0],
    });
    const cert = clone(built.cert) as unknown as Cert;
    cert.request.browser!.sig_public_key =
      cert.signatures[0]!.browser!.sig_public_key;
    cert.signatures[0]!.browser!.cert.identity_signature =
      cert.request.browser!.cert.identity_signature;
    expect(await failed(built, cert)).toEqual([
      'request_attestation',
      'signature_browser',
    ]);
  });
});
