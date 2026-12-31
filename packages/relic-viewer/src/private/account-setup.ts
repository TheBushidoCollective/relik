/**
 * Signing in and setting up a private-share key, as controls any page can
 * mount: the publish review, private publish setup, the dashboard and device
 * approval. Nothing here reads, names or sends a file.
 */

import type { RequestOptionsJSON } from '@relic/format';
import type { IdentityStateJSON } from '@relic/format/private';
import {
  authenticationResponseToJSON,
  parseRequestOptions,
  requestOptionsFromJSON,
} from '../passkey-common.ts';
import { normalizeSignInCode, submitSignInCode } from '../sign-in-code.ts';
import type { ViewerDeps } from '../viewer.ts';
import { authorizeBrowserOffer } from './browser-marker.ts';
import { passkeyFree } from './fingerprint-input.ts';
import {
  bindPasskey,
  makeReplacementPasskey,
  retryIdentityAfterReplacement,
  setUpIdentity,
} from './identity.ts';
import {
  credentialsOf,
  loadIdentityState,
  PrfUnavailableError,
  PrivateRequestError,
  postJson,
  type ReviewedPrivateOwner,
  readField,
  unlock,
} from './keys.ts';
import { recoverySection } from './recovery.ts';

export interface SignInOptions {
  readonly deps: ViewerDeps;
  /** Aborted when the page relinquishes the controls. */
  readonly signal: AbortSignal;
  /** The sentence above the controls. */
  readonly intro: string;
  /** The same-origin path the emailed link lands on. */
  readonly returnTo: string;
  readonly onSignedIn: () => void | Promise<void>;
}

export interface IdentitySetupOptions {
  readonly deps: ViewerDeps;
  readonly signal: AbortSignal;
  /** The signed-in address the key is set up for. */
  readonly email: string;
  readonly hasPasskey: boolean;
  readonly copy: {
    readonly intro: string;
    readonly passkeyRequired: string;
    readonly failed: string;
    readonly refused: string;
  };
  readonly onReady: (owner: ReviewedPrivateOwner) => void | Promise<void>;
}

function button(label: string): HTMLButtonElement {
  const control = document.createElement('button');
  control.type = 'button';
  control.className = 'action';
  control.textContent = label;
  return control;
}

function paragraph(value: string): HTMLParagraphElement {
  const node = document.createElement('p');
  node.className = 'account-note';
  node.textContent = value;
  return node;
}

function field(text: string): [HTMLLabelElement, HTMLInputElement] {
  const label = document.createElement('label');
  label.className = 'compose-field';
  label.textContent = text;
  const input = document.createElement('input');
  input.className = 'compose-input';
  label.appendChild(input);
  return [label, input];
}

function mount(host: HTMLElement, ...nodes: Node[]): void {
  const wrapper = document.createElement('div');
  wrapper.className = 'account-setup';
  wrapper.append(...nodes);
  host.replaceChildren(wrapper);
}

export interface SecondWayOptions {
  readonly deps: ViewerDeps;
  /** Aborted when the page relinquishes the controls. */
  readonly signal: AbortSignal;
}

/**
 * When one passkey is the only way into the owner's private reliks, offer a
 * second passkey or a recovery holder. It can be skipped, and it draws nothing
 * when there is already a second way or the answer cannot be read.
 */
export async function mountSecondWayPrompt(
  host: HTMLElement,
  options: SecondWayOptions
): Promise<void> {
  const { deps, signal } = options;
  let state: IdentityStateJSON;
  try {
    state = await loadIdentityState(deps, signal);
  } catch {
    return;
  }
  const identity = state.identity;
  if (
    signal.aborted ||
    identity === null ||
    identity.credentials.length > 1 ||
    identity.recovery
  )
    return;

  const heading = (value: string): HTMLElement => {
    const node = document.createElement('p');
    node.className = 'account-note';
    const strong = document.createElement('strong');
    strong.textContent = value;
    node.append(strong);
    return node;
  };
  const done = (title: string, detail: string): void => {
    const status = paragraph(detail);
    status.setAttribute('role', 'status');
    mount(host, heading(title), status);
  };

  const offer = (): void => {
    const start = button('Set up a second way in');
    start.addEventListener('click', choose);
    mount(
      host,
      heading('One passkey opens this relik'),
      paragraph(
        'If you lose it, nobody can open what you published, and Relik can\u2019t reset it.'
      ),
      start
    );
  };

  const choose = (): void => {
    const add = button('Add a passkey');
    const holder = button('Choose a recovery holder');
    const skip = button('Skip for now');
    const status = paragraph('');
    status.setAttribute('role', 'status');
    add.addEventListener('click', () => {
      add.disabled = holder.disabled = true;
      status.textContent = 'Waiting for your passkey.';
      void (async () => {
        try {
          await bindPasskey(deps, await unlock(deps, state, signal), signal);
          if (!signal.aborted)
            done(
              'Two passkeys open your reliks',
              'Either one opens and shares every private relik you own. Keep them in different places.'
            );
        } catch (error) {
          if (signal.aborted) return;
          status.textContent =
            error instanceof PrfUnavailableError
              ? 'That passkey cannot protect a private key, so it was not added to your key.'
              : 'No second passkey was added. Try again, or choose a recovery holder.';
          add.disabled = holder.disabled = false;
        }
      })();
    });
    holder.addEventListener('click', () => {
      mount(
        host,
        recoverySection({
          deps,
          state,
          onChanged: (message) => done('Recovery holder set', message),
        }),
        skip
      );
    });
    skip.addEventListener('click', () => host.replaceChildren());
    mount(
      host,
      heading('Set up a second way in'),
      paragraph(
        'Add another passkey from a different provider or a security key, or name someone you trust. A recovery holder can read every private relik you own, now and later.'
      ),
      add,
      holder,
      skip,
      paragraph('You can do this later from your dashboard.'),
      status
    );
  };

  offer();
}

/** Passkey sign-in first, then an emailed code, without leaving the page. */
export function mountSignIn(host: HTMLElement, options: SignInOptions): void {
  const { deps, signal } = options;
  const [label, address] = field('Email address');
  address.type = 'email';
  address.autocomplete = 'email';
  const send = button('Email me a code');
  const passkey = button('Sign in with passkey');
  passkey.disabled = true;
  const [codeLabel, code] = field('Code from the email');
  codeLabel.hidden = true;
  code.type = 'text';
  code.inputMode = 'numeric';
  code.autocomplete = 'one-time-code';
  const verify = button('Sign in');
  verify.hidden = true;
  const status = paragraph('');
  status.setAttribute('role', 'status');
  mount(
    host,
    paragraph(options.intro),
    passkey,
    ...(passkeyFree(deps) ? [] : [authorizeBrowserOffer()]),
    label,
    send,
    codeLabel,
    verify,
    status
  );

  let signInOptions: RequestOptionsJSON | undefined;
  const armPasskey = (): void => {
    passkey.disabled = true;
    void postJson(deps, '/api/auth/passkeys/sign-in/options', {}, signal)
      .then((reply) => {
        if (signal.aborted) return;
        signInOptions = parseRequestOptions(readField(reply, 'public_key'));
        passkey.disabled = signInOptions === undefined;
      })
      .catch(() => {
        if (!signal.aborted) passkey.disabled = true;
      });
  };
  passkey.addEventListener('click', () => {
    if (signInOptions === undefined || passkey.disabled) return;
    passkey.disabled = true;
    status.textContent = 'Waiting for your passkey.';
    let request: Promise<Credential | null>;
    try {
      request = credentialsOf(deps).get({
        publicKey: requestOptionsFromJSON(signInOptions),
        signal,
      });
    } catch {
      status.textContent =
        'Passkey sign-in could not start. Try again or use an email code.';
      armPasskey();
      return;
    }
    void (async () => {
      try {
        const credential = await request;
        if (credential === null) throw new Error('passkey cancelled');
        await postJson(
          deps,
          '/api/auth/passkeys/sign-in',
          { credential: authenticationResponseToJSON(credential) },
          signal
        );
        if (!signal.aborted) await options.onSignedIn();
      } catch {
        if (!signal.aborted) {
          status.textContent =
            'Passkey sign-in did not finish. Try again or use an email code.';
          armPasskey();
        }
      }
    })();
  });
  armPasskey();
  send.addEventListener('click', () => {
    if (!address.validity.valid || address.value.trim() === '') {
      status.textContent = 'Enter your email address.';
      return;
    }
    send.disabled = true;
    void (async () => {
      try {
        const response = await deps.fetch(
          `${deps.serviceOrigin}/api/auth/request`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              email: address.value.trim(),
              return_to: options.returnTo,
            }),
            signal,
          }
        );
        if (signal.aborted) return;
        if (response.status !== 202) throw new Error('sign-in request refused');
        status.textContent = 'Check your email for the code.';
        codeLabel.hidden = false;
        verify.hidden = false;
        code.focus();
      } catch {
        if (!signal.aborted)
          status.textContent = 'Could not request a sign-in code. Try again.';
      } finally {
        send.disabled = false;
      }
    })();
  });
  address.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!send.disabled) send.click();
    }
  });
  const submit = (): void => {
    if (verify.disabled) return;
    const normalized = normalizeSignInCode(code.value);
    if (normalized.length !== 6) {
      status.textContent = 'Enter the six-digit code.';
      return;
    }
    verify.disabled = true;
    void (async () => {
      try {
        const outcome = await submitSignInCode(normalized, deps);
        if (signal.aborted) return;
        if (outcome.kind === 'verified') await options.onSignedIn();
        else if (outcome.kind === 'rate_limited')
          status.textContent = 'Too many attempts. Try again later.';
        else if (outcome.kind === 'rejected')
          status.textContent =
            'That code did not work. Check the newest email.';
        else status.textContent = 'Could not check the code. Try again.';
      } finally {
        verify.disabled = false;
      }
    })();
  };
  verify.addEventListener('click', submit);
  code.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      submit();
    }
  });
}

/**
 * Creates the private-share key with a passkey, adding a passkey first when
 * there is none, and offering a compatible one when the chosen one cannot
 * protect a key.
 */
export function mountIdentitySetup(
  host: HTMLElement,
  options: IdentitySetupOptions
): void {
  const { deps, signal, email, hasPasskey, copy } = options;
  const step = (
    help: string,
    label: string,
    run: (status: HTMLElement) => Promise<void>
  ): void => {
    const status = paragraph('');
    status.setAttribute('role', 'status');
    const control = button(label);
    mount(host, paragraph(help), control, status);
    control.addEventListener('click', () => {
      control.disabled = true;
      status.textContent = 'Waiting for your passkey.';
      void (async () => {
        try {
          await run(status);
        } catch (error) {
          if (!signal.aborted)
            status.textContent =
              error instanceof PrivateRequestError &&
              error.code === 'passkey_required'
                ? copy.passkeyRequired
                : copy.failed;
        } finally {
          control.disabled = false;
        }
      })();
    });
  };

  // Only the public owner fields leave: the outcome also carries unlocked keys.
  const ready = async (identity: ReviewedPrivateOwner): Promise<void> => {
    await options.onReady({
      identityId: identity.identityId,
      email: identity.email,
    });
  };

  const replacement = (): void =>
    step(
      'This passkey cannot protect a private key. Add a compatible passkey to continue.',
      'Add a compatible passkey',
      async (status) => {
        await makeReplacementPasskey(deps, signal);
        const outcome = await retryIdentityAfterReplacement(
          deps,
          email,
          signal
        );
        if (signal.aborted) return;
        if (outcome.kind === 'ready') await ready(outcome.identity);
        else status.textContent = copy.refused;
      }
    );

  step(
    copy.intro,
    hasPasskey ? 'Set up private key' : 'Add a passkey and set up private key',
    async (status) => {
      if (!hasPasskey) await makeReplacementPasskey(deps, signal);
      const outcome = await setUpIdentity(deps, email, signal);
      if (signal.aborted) return;
      if (outcome.kind === 'ready') await ready(outcome.identity);
      else if (outcome.kind === 'replace-offer') replacement();
      else
        status.textContent =
          'This passkey cannot protect a private key. Add a compatible passkey.';
    }
  );
}
