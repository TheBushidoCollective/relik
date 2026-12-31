import { expect, test } from 'bun:test';
import {
  encodeKey,
  encryptRelic,
  keyToMnemonic,
  openRelic,
  parseFragment,
  parseLinkFragment,
} from '@relic/format';
import {
  decryptLinkBundle,
  deriveLinkSecrets,
  encodeBase64url,
  linkVerifierOf,
  openOwnerTitle,
  type OwnerSealJSON,
  unwrapVersionKey,
  verifyLinkGrant,
} from '@relic/format/private';
import { PrfUnavailableError } from '../src/private/keys.ts';
import {
  createPrivatePublisher,
  type PrivatePublisherOptions,
} from '../src/private/publish.ts';
import type { ViewerDeps } from '../src/viewer.ts';
import {
  sharingService,
  type SharingServiceOptions,
} from './sharing-service.ts';

const ORIGIN = 'https://relik.test';
const CONTENT = new TextEncoder().encode('a private letter');

async function publisher(
  service: Partial<SharingServiceOptions>,
  options: Partial<PrivatePublisherOptions>
) {
  const world = await sharingService({ origin: ORIGIN, ...service });
  const deps: ViewerDeps = {
    serviceOrigin: ORIGIN,
    locationHref: `${ORIGIN}/publish`,
    fetch: world.fetch,
    credentials: world.credentials,
    keyVault: { remember() {}, recall: () => undefined, forget() {} },
  };
  const uploads: Uint8Array[] = [];
  const made = createPrivatePublisher({
    deps,
    owner: { identityId: world.identity.identityId, email: world.email },
    source: {
      plaintextLength: CONTENT.length,
      rendererClass: 'code',
      encrypt: (key) =>
        encryptRelic({
          content: CONTENT,
          filename: 'letter.txt',
          mimetype: 'text/plain',
          key,
        }),
    },
    upload: async (_url, body) => {
      uploads.push(body as Uint8Array);
      return 200;
    },
    ...options,
  });
  return { world, publisher: made, uploads };
}

const sharing = {
  preview: null,
  ownerTitle: 'Studio lease',
} as const;

test('one tap publishes a comment link that opens signed out, and its secret stays in the URL', async () => {
  const {
    world,
    publisher: made,
    uploads,
  } = await publisher({}, { sharing: { ...sharing, link: 'comment' } });
  const result = await made.publish();
  expect(world.assertions).toBe(1);
  expect(new URL(result.url).hash).toBe('');
  expect(result.relicExpiresAt).toBeNull();
  if (result.link?.url == null) throw new Error('no link was made');

  // Everything below uses only what the URL holds and what was posted: no
  // session and no passkey.
  const opened = new URL(result.link.url);
  expect(opened.pathname).toBe(`/${result.relicId}`);
  expect(() => parseFragment(opened.hash)).toThrow();
  const { secret } = parseLinkFragment(opened.hash);
  expect(result.link.words).toEqual(keyToMnemonic(secret));

  const posted = world.calls.find((call) => call.path.endsWith('/links'))!.body;
  const { linkId, linkAuth, linkKek } = await deriveLinkSecrets(
    secret,
    result.relicId
  );
  expect(posted['link_verifier']).toBe(linkVerifierOf(linkAuth));
  const keys = await decryptLinkBundle({
    kek: linkKek,
    bundle: posted['encrypted_bundle'] as string,
    relicId: result.relicId,
    linkId,
    ownerIdentityId: world.identity.identityId,
  });
  const grant = await verifyLinkGrant({
    grant: {
      statement: posted['statement'] as Record<string, unknown>,
      signature: posted['signature'] as string,
      signer: { kind: 'identity' },
    },
    linkKeys: keys,
    owner: {
      identityId: world.identity.identityId,
      kemPublicKey: world.identity.kemPublicKey,
      sigPublicKey: world.identity.sigPublicKey,
    },
    relicId: result.relicId,
    linkId,
    now: Date.now(),
  });
  expect(grant.level).toBe('comment');
  const [wrap] = posted['wraps'] as { enc: string; ct: string }[];
  const versionKey = await unwrapVersionKey({
    recipient: keys.recipient,
    relicId: result.relicId,
    version: 1,
    enc: wrap!.enc,
    ct: wrap!.ct,
  });
  const file = await openRelic(uploads[0]!, versionKey);
  expect(new TextDecoder().decode(file.content)).toBe('a private letter');

  const sent = world.calls.map((call) => call.path + call.raw).join('\n');
  for (const forbidden of [
    encodeKey(secret),
    encodeBase64url(secret),
    encodeBase64url(linkAuth),
    result.link.words.join(' '),
    encodeKey(versionKey),
    encodeBase64url(versionKey),
  ]) {
    expect(sent).not.toContain(forbidden);
  }
});

test('Only me makes no link, never expires, and seals the title to the owner', async () => {
  const { world, publisher: made } = await publisher({}, { sharing });
  const result = await made.publish();
  expect(new URL(result.url).hash).toBe('');
  expect(result.link).toBeUndefined();
  expect(world.calls.some((call) => call.path.endsWith('/links'))).toBe(false);
  const grant = world.calls.find((call) => call.path === '/api/grant')!;
  expect(grant.body['lifetime']).toBe('never');
  expect(grant.body['ttl_days']).toBeUndefined();
  expect(grant.body['link_preview']).toBeNull();
  expect(grant.raw).not.toContain('Studio lease');
  const title = await openOwnerTitle({
    recipient: {
      publicKey: world.identity.kemPublicKey,
      async dh(peer) {
        const peerKey = await crypto.subtle.importKey(
          'raw',
          new Uint8Array(peer),
          { name: 'ECDH', namedCurve: 'P-256' },
          false,
          []
        );
        return new Uint8Array(
          await crypto.subtle.deriveBits(
            { name: 'ECDH', public: peerKey },
            world.identity.kem.privateKey,
            256
          )
        );
      },
    },
    relicId: result.relicId,
    ownerTitle: grant.body['owner_title'] as OwnerSealJSON,
  });
  expect(title).toBe('Studio lease');
});

test('a chosen lifetime and preview title go in the grant', async () => {
  const { world, publisher: made } = await publisher(
    {},
    {
      ttlDays: 7,
      sharing: { preview: { title: 'Lease' }, ownerTitle: 'Lease' },
    }
  );
  const result = await made.publish();
  const grant = world.calls.find((call) => call.path === '/api/grant')!.body;
  expect(grant['ttl_days']).toBe(7);
  expect(grant['lifetime']).toBeUndefined();
  expect(grant['link_preview']).toEqual({ title: 'Lease' });
  expect(grant['title']).toBeUndefined();
  expect(result.relicExpiresAt).not.toBeNull();
});

test('a link the service refuses leaves the relik published without one', async () => {
  const { publisher: made } = await publisher(
    { linkFails: true },
    { sharing: { ...sharing, link: 'view' } }
  );
  const result = await made.publish();
  expect(result.link).toEqual({ level: 'view', url: null });
  expect(new URL(result.url).hash).toBe('');
});

test('a passkey without PRF is refused before anything is sent', async () => {
  const {
    world,
    publisher: made,
    uploads,
  } = await publisher({ noPrf: true }, { sharing });
  await expect(made.publish()).rejects.toThrow(PrfUnavailableError);
  expect(world.calls.some((call) => call.path === '/api/grant')).toBe(false);
  expect(uploads).toHaveLength(0);
});

test('without sharing the grant carries none of the new fields', async () => {
  const { world, publisher: made } = await publisher({}, {});
  await made.publish();
  const grant = world.calls.find((call) => call.path === '/api/grant')!.body;
  for (const field of ['lifetime', 'link_preview', 'owner_title']) {
    expect(grant).not.toHaveProperty(field);
  }
});
