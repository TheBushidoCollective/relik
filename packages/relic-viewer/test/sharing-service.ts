/**
 * A stubbed service and passkey for the sharing publish flow. It uses only web
 * APIs, so the same stand-in serves Bun tests and the browser cases.
 */

import {
  deriveKek,
  encodeBase64url,
  encryptIdentityBundle,
  generateIdentityKeys,
  kemKeyIdOf,
} from '@relic/format/private';

export interface SharingServiceOptions {
  readonly origin: string;
  /** What the identity answer says about sharing links. */
  readonly links?: boolean;
  /** `RELIC_LINK_PUBLISH` as the identity answer reports it. */
  readonly linkPublish?: 'allowed' | 'refused';
  /** The passkey returns no PRF output. */
  readonly noPrf?: boolean;
  /** Start signed out; a passkey sign-in starts the session. */
  readonly anonymous?: boolean;
  /** The link route refuses. */
  readonly linkFails?: boolean;
  /** How many passkeys already open the identity. */
  readonly passkeys?: number;
}

export interface ServiceCall {
  readonly method: string;
  readonly path: string;
  /** The request body as sent, so a test can scan it for secrets. */
  readonly raw: string;
  readonly body: Record<string, unknown>;
}

const EMAIL = 'owner@example.com';

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export async function sharingService(options: SharingServiceOptions) {
  const keys = await generateIdentityKeys();
  const rawId = crypto.getRandomValues(new Uint8Array(32));
  const prf = crypto.getRandomValues(new Uint8Array(32));
  const bundle = await encryptIdentityBundle(
    await deriveKek(prf, rawId),
    keys,
    rawId
  );
  const credentialId = encodeBase64url(rawId);
  const created = new Date().toISOString();
  const party = {
    email: EMAIL,
    identity: {
      identity_id: keys.identityId,
      email: EMAIL,
      kem_public_key: encodeBase64url(keys.kemPublicKey),
      sig_public_key: encodeBase64url(keys.sigPublicKey),
      created_at: created,
      retired_at: null,
    },
  };
  const bytes = (text: string) => new TextEncoder().encode(text).buffer;
  const assertion = {
    id: credentialId,
    rawId: rawId.slice().buffer,
    type: 'public-key',
    response: {
      clientDataJSON: bytes('{"type":"webauthn.get"}'),
      authenticatorData: bytes('auth'),
      signature: bytes('sig'),
      userHandle: null,
    },
    getClientExtensionResults: () =>
      options.noPrf === true
        ? {}
        : { prf: { results: { first: prf.slice().buffer } } },
  } as unknown as Credential;

  let assertions = 0;
  const credentials = {
    get: async () => {
      assertions += 1;
      return assertion;
    },
    create: async () => null,
  };

  const calls: ServiceCall[] = [];
  let signedIn = options.anonymous !== true;
  let expiresAt: string | null = null;
  let stored:
    | { seal: Record<string, unknown>; wraps: Record<string, unknown>[] }
    | undefined;
  const ownerKeyId = hex(await kemKeyIdOf(keys.kemPublicKey));

  async function handle(
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> {
    const url = new URL(
      input instanceof Request ? input.url : String(input),
      options.origin
    );
    const path = url.pathname;
    const raw = typeof init?.body === 'string' ? init.body : '';
    const body = raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>);
    calls.push({ method: init?.method ?? 'GET', path, raw, body });

    if (path === '/api/auth/session')
      return json({ email: signedIn ? EMAIL : null });
    if (path === '/api/auth/passkeys/sign-in/options')
      return json({
        public_key: {
          challenge: encodeBase64url(new Uint8Array(32)),
          rpId: url.hostname,
          allowCredentials: [],
        },
      });
    if (path === '/api/auth/passkeys/sign-in') {
      signedIn = true;
      return json({ email: EMAIL });
    }
    if (path === '/api/identity') {
      if (!signedIn) return json({ code: 'session_required' }, 401);
      const count = options.passkeys ?? 1;
      return json({
        identity: {
          ...party.identity,
          credentials: Array.from({ length: count }, (_, at) => ({
            credential_id: at === 0 ? credentialId : `other-${at}`,
            encrypted_bundle: bundle,
            bound_at: created,
          })),
          recovery: null,
          access_log_retention_days: 2190,
          recipients_epoch: 0,
        },
        passkeys: [{ credential_id: credentialId, bound: true }],
        ...(options.links === undefined
          ? {}
          : {
              sharing: {
                links: options.links,
                link_publish: options.linkPublish ?? 'allowed',
              },
            }),
      });
    }
    if (path === '/api/challenge')
      return json({
        challenge_nonce: 'challenge',
        size_limit_bytes: 100_000_000,
        private_shares: {
          browser_owner_publish: true,
          default_ttl_days: 30,
          max_ttl_days: 365,
        },
      });
    if (path === '/api/attest/nonce')
      return json({
        nonce: encodeBase64url(crypto.getRandomValues(new Uint8Array(32))),
        public_key: {
          rpId: url.hostname,
          allowCredentials: [{ type: 'public-key', id: credentialId }],
        },
      });
    if (path === '/api/grant') {
      const never = body['lifetime'] === 'never';
      const days = Number(body['ttl_days'] ?? 30);
      expiresAt = never
        ? null
        : new Date(Date.now() + days * 86_400_000).toISOString();
      return json({
        relic_id: body['relic_id'],
        access: 'private',
        upload_url: `${options.origin}/storage/${String(body['relic_id'])}`,
        upload_method: 'PUT',
        upload_headers: {
          'content-length': String(body['declared_ciphertext_bytes']),
          ...(expiresAt === null ? {} : { 'x-goog-custom-time': expiresAt }),
        },
        upload_expires_at: new Date(Date.now() + 60_000).toISOString(),
        relic_expires_at: expiresAt,
      });
    }
    const relic = /^\/api\/relics\/([^/]+)\/(.+)$/.exec(path);
    if (relic === null) return json({ code: 'unexpected_route' }, 404);
    const [, relicId, rest] = relic;
    if (rest === 'recipients')
      return json({
        access_epoch: 0,
        owner_epoch: 0,
        current_version: 1,
        sealed_version: null,
        owner: party,
        devices: [],
        grants: [],
        recovery: null,
        recovery_statement: null,
        recipient_key_ids: [ownerKeyId],
      });
    if (rest === 'complete') {
      stored = {
        seal: body['seal'] as Record<string, unknown>,
        wraps: body['wraps'] as Record<string, unknown>[],
      };
      const statement = stored.seal['statement'] as Record<string, unknown>;
      return json({
        relic_id: relicId,
        access: 'private',
        version: 1,
        sealed_version: 1,
        version_digest: statement['ciphertext_sha256'],
        relic_expires_at: expiresAt,
      });
    }
    if (rest === 'versions/1/key') {
      if (stored === undefined)
        return json({ code: 'relic_not_yet_published' }, 409);
      return json({
        relic_id: relicId,
        version: 1,
        owner: party,
        signer: { kind: 'identity' },
        wrap: stored.wraps[0],
        seal: stored.seal,
      });
    }
    if (rest === 'links') {
      if (options.linkFails === true)
        return json({ code: 'sharing_unavailable' }, 403);
      const statement = body['statement'] as Record<string, unknown>;
      return json({ link: { link_id: statement['link_id'] } }, 201);
    }
    if (rest === 'cover') {
      const data = Uint8Array.from(atob(String(body['data'])), (c) =>
        c.charCodeAt(0)
      );
      return json({
        relic_id: relicId,
        version: 1,
        kind: body['kind'],
        type: body['type'],
        bytes: data.length,
        sha256: hex(
          new Uint8Array(await crypto.subtle.digest('SHA-256', data))
        ),
      });
    }
    return json({ code: 'unexpected_route' }, 404);
  }

  return {
    email: EMAIL,
    identity: keys,
    credentials,
    calls,
    fetch: Object.assign(handle, { preconnect: () => {} }),
    get assertions() {
      return assertions;
    },
  };
}
