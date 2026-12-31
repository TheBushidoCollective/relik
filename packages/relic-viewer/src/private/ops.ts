/**
 * The key operations the private surfaces call, as one seam. Production uses
 * the real modules. A test passes stand-ins on `ViewerDeps.privateKeys`, so
 * nothing replaces a module process-wide and test files cannot leak into one
 * another.
 */

import type { ViewerDeps } from '../viewer.ts';
import {
  assertWithBrowser,
  type BrowserAssertionRequest,
  currentBrowser,
  ensureBrowserSession,
  isAuthorizedBrowser,
} from './browser-key.ts';
import {
  attest,
  loadIdentityState,
  PrivateRequestError,
  unlock,
} from './keys.ts';
import { fetchAndDecryptVersion, fetchVersionKey } from './open.ts';

/**
 * Signs in this browser first if it has to, then signs. No confirmation: the
 * caller's own button is it.
 */
async function signBrowserAssertion(
  deps: ViewerDeps,
  request: BrowserAssertionRequest,
  signal?: AbortSignal
) {
  const session = await ensureBrowserSession(deps);
  if (session.kind === 'removed') {
    throw new PrivateRequestError('browser_revoked', 401);
  }
  const record = await currentBrowser(deps);
  if (session.kind !== 'signed_in' || record === undefined) {
    throw new PrivateRequestError('sign_in_required', 401);
  }
  signal?.throwIfAborted();
  return assertWithBrowser(deps, record, request);
}

/** What a page that signs on its own needs from an authorized browser. */
export interface BrowserKeyOps {
  readonly isAuthorized: typeof isAuthorizedBrowser;
  readonly ensureSession: typeof ensureBrowserSession;
  readonly signAssertion: typeof signBrowserAssertion;
}

const realBrowserKeys: BrowserKeyOps = {
  isAuthorized: isAuthorizedBrowser,
  ensureSession: ensureBrowserSession,
  signAssertion: signBrowserAssertion,
};

export interface PrivateKeyOps {
  readonly attest: typeof attest;
  readonly unlock: typeof unlock;
  readonly loadIdentityState: typeof loadIdentityState;
  readonly fetchVersionKey: typeof fetchVersionKey;
  readonly fetchAndDecryptVersion: typeof fetchAndDecryptVersion;
  readonly browser?: BrowserKeyOps;
}

export const realPrivateKeys: PrivateKeyOps = {
  attest,
  unlock,
  loadIdentityState,
  fetchVersionKey,
  fetchAndDecryptVersion,
};

/** The key operations for this page: the injected ones, or the real modules. */
export function privateKeysOf(deps: ViewerDeps): PrivateKeyOps {
  return deps.privateKeys ?? realPrivateKeys;
}

export function browserOpsOf(deps: ViewerDeps): BrowserKeyOps {
  return deps.privateKeys?.browser ?? realBrowserKeys;
}
