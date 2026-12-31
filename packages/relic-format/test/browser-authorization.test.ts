/**
 * Authorized browsers (`docs/plans/authorized-browsers` 3.2): browser ids, the
 * five statements, and the identity handoff to a browser or machine key.
 */

import { describe, expect, test } from 'bun:test';
import {
  browserFingerprint,
  browserIdOf,
  decodeBase64url,
  deviceIdOf,
  encodeBase64url,
  encryptIdentityBundle,
  generateIdentityKeys,
  handOffIdentity,
  type Holder,
  type HpkeRecipient,
  IdentityBundleError,
  type IdentityKeys,
  identityIdOf,
  openHandedIdentity,
  parseStatement,
  signStatement,
  statementBytes,
  verifyStatement,
} from '../src/private.ts';

// The RFC 9180 A.3.1 fixed points, as in private.test.ts (public values).
const KEM_PUB = new Uint8Array(
  Buffer.from(
    '04fe8c19ce0905191ebc298a9245792531f26f0cece2460639e8bc39cb7f706a826a779b4cf969b8a0e539c7f62fb3d30ad6aa8f80e30f1d128aafd68a2ce72ea0',
    'hex'
  )
);
const SIG_PUB = new Uint8Array(
  Buffer.from(
    '04a92719c6195d5085104f469a8b9814d5838ff72b60501e2c4466e5e67b325ac98536d7b61a1af4b78e5b7f951c0900be863c403ce65c9bfcb9382657222d18c4',
    'hex'
  )
);

// Computed by an independent Python implementation.
const BROWSER_ID =
  'ff0ba8056c16db027775b23a21659d2053e9c818e315f0e2f10e33fd0faa2a11';
const BROWSER_FINGERPRINT = '7vv4sv2kemtffmhjh6s3cea08cjqsxnn';

const CRED = new Uint8Array(16).fill(7);

async function ecdhHolder(
  kind: Holder['kind']
): Promise<{ holder: Holder; recipient: HpkeRecipient }> {
  const keys = await generateIdentityKeys();
  const idOf = kind === 'browser' ? browserIdOf : deviceIdOf;
  return {
    holder: {
      kind,
      id: await idOf(keys.kemPublicKey, keys.sigPublicKey),
      kemPublicKey: keys.kemPublicKey,
    },
    recipient: {
      publicKey: keys.kemPublicKey,
      async dh(peer) {
        const key = await crypto.subtle.importKey(
          'raw',
          peer.slice().buffer as ArrayBuffer,
          { name: 'ECDH', namedCurve: 'P-256' },
          false,
          []
        );
        return new Uint8Array(
          await crypto.subtle.deriveBits(
            { name: 'ECDH', public: key },
            keys.kem.privateKey,
            256
          )
        );
      },
    },
  };
}

async function passkeySource() {
  const identity = await generateIdentityKeys();
  const kek = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  return {
    identity,
    source: {
      kind: 'passkey' as const,
      kek,
      bundle: await encryptIdentityBundle(kek, identity, CRED),
      rawCredentialId: CRED,
    },
  };
}

/** The opened keys really are the identity's: they sign what its public key verifies. */
async function expectSameIdentity(
  opened: IdentityKeys,
  identity: IdentityKeys
): Promise<void> {
  expect(opened.identityId).toBe(identity.identityId);
  expect(await identityIdOf(opened.kemPublicKey, opened.sigPublicKey)).toBe(
    identity.identityId
  );
  expect(opened.kem.privateKey.extractable).toBe(false);
  expect(opened.sig.privateKey.extractable).toBe(false);
  const bytes = new TextEncoder().encode('signed by the opened key');
  const signature = await signStatement(
    async (data) =>
      new Uint8Array(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          opened.sig.privateKey,
          data.slice().buffer as ArrayBuffer
        )
      ),
    bytes
  );
  expect(await verifyStatement(identity.sigPublicKey, bytes, signature)).toBe(
    true
  );
}

describe('browser ids', () => {
  test('match the independently computed values', async () => {
    expect(await browserIdOf(KEM_PUB, SIG_PUB)).toBe(BROWSER_ID);
    expect(await browserFingerprint(BROWSER_ID)).toBe(BROWSER_FINGERPRINT);
  });

  test('are not the device or identity id of the same keys', async () => {
    const id = await browserIdOf(KEM_PUB, SIG_PUB);
    expect(id).not.toBe(await deviceIdOf(KEM_PUB, SIG_PUB));
    expect(id).not.toBe(await identityIdOf(KEM_PUB, SIG_PUB));
  });
});

describe('browser statements', () => {
  const assertion = {
    at: 1767225600031,
    browser_id: BROWSER_ID,
    challenge: encodeBase64url(new Uint8Array(32)),
    identity_id: BROWSER_ID,
    origin: 'https://relik.link',
    purpose: 'sign_in',
  };

  test('an assertion takes every attest purpose, decide and sign_in', () => {
    for (const purpose of [
      'grant',
      'sign',
      'browser_approve',
      'browser_revoke',
      'device_authority',
      'decide',
      'sign_in',
    ]) {
      expect(
        parseStatement('browser_assertion', { ...assertion, purpose }).purpose
      ).toBe(purpose as never);
    }
    expect(() =>
      parseStatement('browser_assertion', { ...assertion, purpose: 'publish' })
    ).toThrow('purpose');
  });

  test('an assertion names a bare origin and a 32-byte challenge', () => {
    parseStatement('browser_assertion', {
      ...assertion,
      origin: 'http://127.0.0.1:8787',
    });
    for (const origin of [
      'https://relik.link/',
      'https://relik.link/x',
      'relik.link',
      'null',
    ]) {
      expect(() =>
        parseStatement('browser_assertion', { ...assertion, origin })
      ).toThrow('origin');
    }
    expect(() =>
      parseStatement('browser_assertion', {
        ...assertion,
        challenge: encodeBase64url(new Uint8Array(16)),
      })
    ).toThrow('challenge');
  });

  test('device authority takes a boolean, not a truthy value', () => {
    expect(() =>
      parseStatement('device_authority', {
        at: 1,
        authorize_browsers: 'true',
        device_id: BROWSER_ID,
        owner_identity_id: BROWSER_ID,
      })
    ).toThrow('authorize_browsers');
  });

  test('a signature over one kind does not verify as another', async () => {
    const statement = {
      at: 1,
      browser_id: BROWSER_ID,
      owner_identity_id: BROWSER_ID,
    };
    const identity = await generateIdentityKeys();
    const signature = await signStatement(
      async (data) =>
        new Uint8Array(
          await crypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' },
            identity.sig.privateKey,
            data.slice().buffer as ArrayBuffer
          )
        ),
      statementBytes('browser_revocation', statement)
    );
    expect(
      await verifyStatement(
        identity.sigPublicKey,
        statementBytes('device_revocation', {
          at: 1,
          device_id: BROWSER_ID,
          owner_identity_id: BROWSER_ID,
        }),
        signature
      )
    ).toBe(false);
  });
});

describe('identity handoff', () => {
  test('passkey to browser opens to the same identity', async () => {
    const { identity, source } = await passkeySource();
    const browser = await ecdhHolder('browser');
    const sealed = await handOffIdentity({
      source,
      identityId: identity.identityId,
      to: browser.holder,
    });
    await expectSameIdentity(
      await openHandedIdentity({
        ...browser,
        sealed,
        identityId: identity.identityId,
      }),
      identity
    );
  });

  test('passkey to device to browser opens to the same identity', async () => {
    const { identity, source } = await passkeySource();
    const device = await ecdhHolder('device');
    const browser = await ecdhHolder('browser');
    const toDevice = await handOffIdentity({
      source,
      identityId: identity.identityId,
      to: device.holder,
    });
    const toBrowser = await handOffIdentity({
      source: { kind: 'holder', ...device, sealed: toDevice },
      identityId: identity.identityId,
      to: browser.holder,
    });
    await expectSameIdentity(
      await openHandedIdentity({
        ...browser,
        sealed: toBrowser,
        identityId: identity.identityId,
      }),
      identity
    );
  });

  test('refuses a wrong holder, kind or identity, and a changed seal', async () => {
    const { identity, source } = await passkeySource();
    const other = await generateIdentityKeys();
    const browser = await ecdhHolder('browser');
    const stranger = await ecdhHolder('browser');
    const sealed = await handOffIdentity({
      source,
      identityId: identity.identityId,
      to: browser.holder,
    });
    const good = { ...browser, sealed, identityId: identity.identityId };
    const changed = decodeBase64url(sealed);
    changed[changed.length - 1] = (changed[changed.length - 1] as number) ^ 1;

    for (const bad of [
      // Another holder's keys.
      { ...good, ...stranger },
      // The right key under another holder id.
      { ...good, holder: { ...browser.holder, id: stranger.holder.id } },
      // The right key and id, claimed as a machine.
      { ...good, holder: { ...browser.holder, kind: 'device' as const } },
      { ...good, identityId: other.identityId },
      { ...good, sealed: encodeBase64url(changed) },
      { ...good, sealed: sealed.slice(0, 40) },
    ]) {
      await expect(openHandedIdentity(bad)).rejects.toBeInstanceOf(
        IdentityBundleError
      );
    }
  });

  test('will not hand off keys that are not the named identity', async () => {
    const { identity, source } = await passkeySource();
    const other = await generateIdentityKeys();
    const device = await ecdhHolder('device');
    const browser = await ecdhHolder('browser');

    await expect(
      handOffIdentity({
        source,
        identityId: other.identityId,
        to: browser.holder,
      })
    ).rejects.toBeInstanceOf(IdentityBundleError);

    const toDevice = await handOffIdentity({
      source,
      identityId: identity.identityId,
      to: device.holder,
    });
    await expect(
      handOffIdentity({
        source: { kind: 'holder', ...device, sealed: toDevice },
        identityId: other.identityId,
        to: browser.holder,
      })
    ).rejects.toBeInstanceOf(IdentityBundleError);
  });
});
