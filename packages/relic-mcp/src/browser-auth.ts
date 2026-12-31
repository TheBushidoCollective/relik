/**
 * Authorizing a browser on this machine to act as the owner, for a browser that
 * cannot use a passkey (`docs/plans/authorized-browsers` 3.8).
 *
 * `relic_authorize_browser` hands out one loopback address. The browser that
 * opens it goes to the service, makes its own keys, and comes back with the
 * enrollment it made. This process then seals the owner's identity to that
 * browser, signs its certificate and approves it, using the authority the owner
 * granted this machine, with a passkey tap or from a browser they authorized.
 *
 * The tool takes no link, code, browser or enrollment, so no tool input can
 * point the approval at another browser. The address it returns is the
 * capability: whatever on this machine can open it, a program that can run
 * commands included, can finish the flow with its own enrollment. That is
 * accepted, since such a program can already use the machine key.
 *
 * The opened identity stays in memory. It is never written to disk, logged or
 * returned.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import {
  browserFingerprint,
  browserIdOf,
  decodeBase64url,
  encodeBase64url,
  fingerprintsEqual,
  handOffIdentity,
  type Holder,
  IdentityBundleError,
  openHandedIdentity,
  signStatement,
  type StatementMap,
  statementBytes,
} from '@relic/format/private';
import {
  expectRecord,
  expectString,
  fetchDeviceContext,
  signDeviceRequest,
  validateLabel,
} from './device.ts';
import { reportMcpError } from './error-report.ts';
import { deviceSession } from './private.ts';
import {
  getJson,
  postJson,
  PublishError,
  type PublishDeps,
  ServerRefusal,
} from './publish.ts';

/** How long one loopback address lasts. */
export const BROWSER_FLOW_TTL_MS = 120_000;

/** The refusals the service's `/authorize-browser` page knows how to explain. */
export type BrowserRefusalCode =
  /** The owner has not allowed this machine to authorize browsers. */
  | 'authority'
  | 'expired'
  | 'used'
  /** Another browser than the one that opened the address. */
  | 'browser'
  | 'fingerprint'
  /** The sealed identity is not the pinned owner's. */
  | 'account'
  /** This machine's approval was revoked or ran out. */
  | 'revoked'
  | 'network'
  | 'off'
  | 'limit'
  | 'failed';

export interface BrowserAuthorization {
  readonly open_url: string;
  readonly expires_at: string;
}

/** An enrollment id, a dot, and the fingerprint of the keys it enrolled. */
const ENROLLMENT_REF = /^([0-9a-z]{26})\.([0-9a-z]{32})$/;

/** The headers that differ between one redirect and another. */
interface Redirect {
  readonly location: string;
  readonly 'set-cookie'?: string;
}

// One flow at a time: a new call cancels the one before it.
let cancelCurrent: (() => void) | undefined;

/**
 * Start a flow and answer with the address the browser to authorize opens.
 * Refuses, before anything listens, a machine the owner has not allowed to
 * authorize browsers.
 */
export async function authorizeBrowser(
  options: { readonly label?: string | undefined },
  deps: PublishDeps
): Promise<BrowserAuthorization> {
  const { label } = options;
  if (label !== undefined) validateLabel(label, 'browser');
  cancelCurrent?.();

  const { entry, signer, pin } = await deviceSession(deps);
  const context = await fetchDeviceContext(deps, entry, signer, pin);
  if (!context.browserAuthority) {
    throw new PublishError(
      'browser_authority_required',
      'the owner has not allowed this machine to authorize browsers. They allow it once at grant_url, with a passkey tap or from a browser they authorized; then call this again.',
      {
        grant_url: `${deps.relicOrigin}/dashboard?browser-authority=${entry.device_id}`,
      }
    );
  }
  return listen(label, deps);
}

/** Serve the two loopback addresses of one flow, until it is used or expires. */
async function listen(
  label: string | undefined,
  deps: PublishDeps
): Promise<BrowserAuthorization> {
  const openPath = `/${secret()}`;
  const cookie = secret();
  const state = secret();
  let port = 0;
  let opened = false;
  let approved = false;
  let cancelled = false;
  // Connections that have sent no request. A browser opens spare ones, and
  // `server.close()` leaves them open with no time limit.
  const silent = new Set<Socket>();

  const server = createServer((request, response) => {
    silent.delete(request.socket);
    // Only a connection carrying a request holds the process open.
    request.socket.ref();
    const headers = {
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      connection: 'close',
    };
    answer(request).then(
      (reply) => {
        if (reply === undefined) {
          response.writeHead(403, {
            ...headers,
            'content-type': 'text/plain; charset=utf-8',
          });
          response.end('refused\n');
          return;
        }
        response.writeHead(302, { ...headers, ...reply });
        response.end();
      },
      () => {
        // No detail: what failed may be key material.
        response.writeHead(500, headers);
        response.end();
      }
    );
  });

  /** Send the browser back to the service's page. No fragment is a secret. */
  function back(fragment: string): Redirect {
    return { location: `${deps.relicOrigin}/authorize-browser#${fragment}` };
  }

  /** Where one request is sent, or undefined to refuse it. */
  async function answer(
    request: IncomingMessage
  ): Promise<Redirect | undefined> {
    // A top-level navigation to this exact address. This stops a web page's
    // script and a rebound host name. It does not stop a program on this
    // machine, which can send any header.
    if (
      request.method !== 'GET' ||
      request.headers.host !== `127.0.0.1:${port}` ||
      request.headers['sec-fetch-mode'] !== 'navigate' ||
      request.headers['sec-fetch-dest'] !== 'document'
    ) {
      return undefined;
    }
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
    // Cookies are not scoped by port, so the port is part of the name.
    const cookieName = `relik_browser_${port}`;

    if (!opened && same(url.pathname, openPath)) {
      opened = true;
      const suffix =
        label === undefined
          ? ''
          : `.${encodeBase64url(new TextEncoder().encode(label))}`;
      return {
        ...back(`m=${port}.${state}${suffix}`),
        'set-cookie': `${cookieName}=${cookie}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${BROWSER_FLOW_TTL_MS / 1000}`,
      };
    }

    if (url.pathname !== '/approve') return undefined;
    // Refused without spending the flow, so the browser that opened the
    // address can still finish it.
    if (
      !opened ||
      !same(cookieValue(request, cookieName), cookie) ||
      !same(url.searchParams.get('s') ?? '', state)
    ) {
      return back('x=browser');
    }
    if (approved) return back('x=used');
    approved = true;

    // The address is spent: stop listening, and let this answer finish.
    shut();
    const ref = ENROLLMENT_REF.exec(url.searchParams.get('e') ?? '');
    const [, enrollmentId, fingerprint] = ref ?? [];
    if (enrollmentId === undefined || fingerprint === undefined) {
      return back('x=failed');
    }
    try {
      const refused = await approveBrowser(
        deps,
        enrollmentId,
        fingerprint,
        () => cancelled
      );
      return back(refused === undefined ? `d=${enrollmentId}` : `x=${refused}`);
    } catch (error) {
      if (
        !(error instanceof IdentityBundleError) &&
        !(error instanceof PublishError) &&
        !(error instanceof ServerRefusal)
      ) {
        // The class and code locations only, as for any unexpected tool error.
        void reportMcpError(error, 'relic_authorize_browser', {
          serviceOrigin: deps.serviceOrigin,
          fetch: deps.fetch,
        });
      }
      return back(`x=${refusalCode(error)}`);
    }
  }

  server.on('connection', (socket) => {
    socket.unref();
    silent.add(socket);
    socket.once('close', () => silent.delete(socket));
  });

  /** Stop listening and drop the silent connections; answers still finish. */
  function shut(): void {
    server.close();
    for (const socket of silent) socket.destroy();
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('the loopback listener has no port');
  }
  port = address.port;

  const expiry = setTimeout(shut, BROWSER_FLOW_TTL_MS);
  // Neither holds the process open once its transport has closed.
  expiry.unref();
  server.unref();
  server.once('close', () => clearTimeout(expiry));
  cancelCurrent?.();
  cancelCurrent = () => {
    cancelled = true;
    shut();
  };

  return {
    open_url: `http://127.0.0.1:${port}${openPath}`,
    expires_at: new Date(Date.now() + BROWSER_FLOW_TTL_MS).toISOString(),
  };
}

/**
 * Approve the enrollment the browser came back with. The fingerprint came
 * through that browser and the keys come from the service, so a service that
 * swapped the keys is refused before anything is sealed to them. Answers why
 * it refused, or undefined once the browser is approved.
 */
async function approveBrowser(
  deps: PublishDeps,
  enrollmentId: string,
  fingerprint: string,
  cancelled: () => boolean
): Promise<BrowserRefusalCode | undefined> {
  const { entry, signer, pin } = await deviceSession(deps);
  const enrollmentUrl = `${deps.serviceOrigin}/api/browsers/enrollments/${enrollmentId}`;
  const enrollment = expectRecord(
    await getJson(deps, enrollmentUrl),
    'browser enrollment'
  );
  if (enrollment['status'] === 'approved') return 'used';
  const kem = expectString(enrollment['kem_public_key'], 'browser KEM key');
  const sig = expectString(enrollment['sig_public_key'], 'browser signing key');
  const label = expectString(enrollment['label'], 'browser label');
  const kemBytes = decodeBase64url(kem);
  const browserId = await browserIdOf(kemBytes, decodeBase64url(sig));
  const expected = await browserFingerprint(browserId);
  if (!fingerprintsEqual(expected, fingerprint)) return 'fingerprint';

  const openPath = `/api/devices/${entry.device_id}/browser-authority/open`;
  const authority = expectRecord(
    await postJson(deps, `${deps.serviceOrigin}${openPath}`, {
      device_auth: await signDeviceRequest(signer, openPath, {}),
    }),
    'browser authority'
  );
  const sealed = expectString(authority['sealed_bundle'], 'sealed identity');
  const device: Holder = {
    kind: 'device',
    id: entry.device_id,
    kemPublicKey: decodeBase64url(entry.kem_public_key),
  };
  if (authority['identity_id'] !== pin.identity_id) return 'account';
  // Both calls refuse keys that are not the pinned owner's.
  const owner = await openHandedIdentity({
    holder: device,
    recipient: signer.recipient,
    sealed,
    identityId: pin.identity_id,
  });
  const sealedBundle = await handOffIdentity({
    source: {
      kind: 'holder',
      holder: device,
      recipient: signer.recipient,
      sealed,
    },
    identityId: pin.identity_id,
    to: { kind: 'browser', id: browserId, kemPublicKey: kemBytes },
  });

  const statement: StatementMap['browser_cert'] = {
    at: Date.now(),
    browser_fingerprint: expected,
    browser_id: browserId,
    kem_public_key: kem,
    label,
    owner_identity_id: pin.identity_id,
    sig_public_key: sig,
  };
  const cert = {
    statement: { ...statement },
    identity_signature: await signStatement(
      async (bytes) =>
        new Uint8Array(
          await crypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' },
            owner.sig.privateKey,
            new Uint8Array(bytes)
          )
        ),
      statementBytes('browser_cert', statement)
    ),
  };

  const approvePath = `/api/browsers/enrollments/${enrollmentId}/approve`;
  const body = {
    sealed_bundle: sealedBundle,
    cert,
    device_id: entry.device_id,
  };
  const deviceAuth = await signDeviceRequest(signer, approvePath, body);
  if (cancelled()) return 'expired';
  await postJson(deps, `${deps.serviceOrigin}${approvePath}`, {
    ...body,
    device_auth: deviceAuth,
  });
  return undefined;
}

function refusalCode(error: unknown): BrowserRefusalCode {
  if (error instanceof IdentityBundleError) return 'account';
  if (error instanceof PublishError) {
    if (error.code === 'service_unreachable') return 'network';
    return error.code === 'device_not_enrolled' ? 'authority' : 'failed';
  }
  if (!(error instanceof ServerRefusal)) return 'failed';
  if (error.code === 'browser_auth_unavailable') return 'off';
  if (error.code === 'browser_limit_reached') return 'limit';
  if (error.code === 'browser_authority_required') return 'authority';
  if (error.code === 'device_revoked' || error.code === 'device_not_found') {
    return 'revoked';
  }
  if (error.status === 404 || error.status === 410) return 'expired';
  return error.status === 409 ? 'used' : 'failed';
}

function secret(): string {
  return randomBytes(32).toString('base64url');
}

function same(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function cookieValue(request: IncomingMessage, name: string): string {
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at !== -1 && part.slice(0, at).trim() === name) {
      return part.slice(at + 1).trim();
    }
  }
  return '';
}
