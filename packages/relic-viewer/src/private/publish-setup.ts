import { normalizeEmail } from '@relic/format';
import type { IdentityStateJSON } from '@relic/format/private';
import type { ViewerDeps } from '../viewer.ts';
import { mountIdentitySetup, mountSignIn } from './account-setup.ts';
import { passkeyFree } from './fingerprint-input.ts';
import { readOwnSession } from './own-session.ts';
import {
  loadIdentityState,
  loadReviewedIdentity,
  postJson,
  PrivateRequestError,
  readField,
  type ReviewedPrivateOwner,
} from './keys.ts';

/** An owner whose every new relik is private. */
export interface PrivateOnly {
  /** Whether this owner may also make a view or comment link with it. */
  readonly links: boolean;
}

/**
 * Publishing is private only for an owner offered sharing links, and for
 * everyone once old publishing is closed: the two flags are independent.
 * Undefined keeps the public choice, as a service that predates both does.
 */
export function privateOnly(state: IdentityStateJSON): PrivateOnly | undefined {
  const sharing = readField(state, 'sharing');
  const links = readField(sharing, 'links') === true;
  return links || readField(sharing, 'link_publish') === 'refused'
    ? { links }
    : undefined;
}

/** Why a passkey without PRF cannot publish, once every relik is private. */
export const PRF_REFUSAL =
  'This passkey can\u2019t hold a key. Every relik you publish is private to your passkey, so publishing needs a provider or security key that supports the WebAuthn PRF extension. This one doesn\u2019t. Nothing was uploaded.';

export type PrivateSetupOutcome =
  | {
      readonly kind: 'ready';
      readonly defaultTtlDays: number;
      readonly maxTtlDays: number;
      readonly owner: ReviewedPrivateOwner;
      /** Present when every new relik of this owner is private. */
      readonly sharing?: PrivateOnly;
    }
  | {
      readonly kind: 'blocked';
      readonly message: string;
      readonly retryable?: boolean;
      /** This browser has no passkey support, so offer to authorize it. */
      readonly offerBrowser?: boolean;
    };

/** Mount sign-in and key setup inside the existing review form. */
export async function mountPrivatePublishSetup(
  host: HTMLElement,
  deps: ViewerDeps,
  signal: AbortSignal,
  /** The review is already private only, so there is no public choice to name. */
  sharing = false
): Promise<PrivateSetupOutcome> {
  if (signal.aborted)
    return { kind: 'blocked', message: 'Private setup was cancelled.' };
  const insecure =
    (deps.secureContext !== undefined && !deps.secureContext()) ||
    (typeof window !== 'undefined' && !window.isSecureContext);
  const noPasskeys =
    !passkeyFree(deps) &&
    deps.credentials === undefined &&
    (typeof navigator === 'undefined' || navigator.credentials === undefined);
  if (insecure || noPasskeys) {
    return {
      kind: 'blocked',
      message: 'Private publishing requires a secure browser and a passkey.',
      ...(insecure ? {} : { offerBrowser: true }),
    };
  }
  let capability: { defaultTtlDays: number; maxTtlDays: number };
  try {
    const reply = await postJson(deps, '/api/challenge', {}, signal);
    if (
      typeof reply !== 'object' ||
      reply === null ||
      !('private_shares' in reply) ||
      typeof reply.private_shares !== 'object' ||
      reply.private_shares === null
    ) {
      throw new Error('missing capability');
    }
    const declared = reply.private_shares as Record<string, unknown>;
    const defaultTtlDays = declared['default_ttl_days'];
    const maxTtlDays = declared['max_ttl_days'];
    if (
      declared['browser_owner_publish'] !== true ||
      typeof defaultTtlDays !== 'number' ||
      typeof maxTtlDays !== 'number' ||
      !Number.isSafeInteger(defaultTtlDays) ||
      !Number.isSafeInteger(maxTtlDays) ||
      defaultTtlDays < 1 ||
      maxTtlDays < defaultTtlDays
    ) {
      throw new Error('missing capability');
    }
    capability = { defaultTtlDays, maxTtlDays };
  } catch {
    return {
      kind: 'blocked',
      message:
        'Private publishing is unavailable on this service. Nothing was uploaded.',
    };
  }

  const { promise, resolve } = Promise.withResolvers<PrivateSetupOutcome>();
  let settled = false;
  const finish = (value: PrivateSetupOutcome): void => {
    if (settled) return;
    settled = true;
    signal.removeEventListener('abort', cancel);
    host.replaceChildren();
    resolve(value);
  };
  const cancel = (): void =>
    finish({ kind: 'blocked', message: 'Private setup was cancelled.' });
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) {
    cancel();
    return promise;
  }

  const ready = async (owner: ReviewedPrivateOwner): Promise<void> => {
    const offered = privateOnly(
      await loadReviewedIdentity(deps, owner, signal)
    );
    if (!settled)
      finish({
        kind: 'ready',
        ...capability,
        owner,
        ...(offered === undefined ? {} : { sharing: offered }),
      });
  };

  const failed = sharing
    ? 'Private setup could not finish. Try again.'
    : 'Private setup could not finish. Try again or choose public publishing.';

  const setup = (email: string, hasPasskey: boolean): void => {
    if (settled) return;
    mountIdentitySetup(host, {
      deps,
      signal,
      email,
      hasPasskey,
      copy: {
        intro:
          'Set up a private key with your passkey. The file and its key stay in this browser.',
        passkeyRequired: 'A passkey is required to set up private publishing.',
        failed,
        refused: sharing
          ? PRF_REFUSAL
          : 'That passkey cannot protect a private key. Nothing was uploaded.',
      },
      onReady: ready,
    });
  };

  const afterSignIn = async (): Promise<void> => {
    try {
      const { session } = await readOwnSession(deps);
      if (settled) return;
      if (session.kind === 'unknown') {
        finish({
          kind: 'blocked',
          message: 'Could not check your sign-in. Nothing was uploaded.',
        });
        return;
      }
      if (session.kind === 'anonymous') {
        signIn();
        return;
      }
      const state = await loadIdentityState(deps, signal);
      if (settled) return;
      if (state.identity !== null) {
        if (
          !state.identity.identity_id ||
          typeof state.identity.email !== 'string' ||
          !state.identity.email ||
          normalizeEmail(state.identity.email) !== normalizeEmail(session.email)
        ) {
          finish({
            kind: 'blocked',
            message:
              'Your signed-in account changed. Start private setup again.',
            retryable: true,
          });
          return;
        }
        if (
          !state.identity.credentials.some((credential) =>
            state.passkeys.some(
              (passkey) =>
                passkey.bound &&
                passkey.credential_id === credential.credential_id
            )
          )
        ) {
          finish({
            kind: 'blocked',
            message:
              'Your private identity has no bound passkey. Nothing was uploaded.',
          });
        } else {
          await ready({
            identityId: state.identity.identity_id,
            email: state.identity.email,
          });
        }
        return;
      }
      setup(session.email, state.passkeys.length > 0);
    } catch (error) {
      if (!settled)
        finish({
          kind: 'blocked',
          message:
            error instanceof PrivateRequestError &&
            error.code === 'passkey_required'
              ? 'A passkey is required to set up private publishing.'
              : failed,
          retryable: true,
        });
    }
  };

  const signIn = (): void =>
    mountSignIn(host, {
      deps,
      signal,
      intro:
        'Sign in to own this private relik. Use your passkey or enter an email code here to keep your selected file.',
      returnTo: '/publish',
      onSignedIn: afterSignIn,
    });

  void afterSignIn();
  return promise;
}
