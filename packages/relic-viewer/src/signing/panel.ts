import {
  type CreationOptionsJSON,
  normalizeEmail,
  type RequestOptionsJSON,
} from '@relic/format';
import {
  attestationChallenge,
  decodeBase64url,
  encodeBase64url,
  parseStatement,
  SIGN_CONSENT_BROWSER_ID,
  SIGN_CONSENT_ID,
  signStatement,
  statementBytes,
} from '@relic/format/private';
import {
  markCiphertextSha256,
  sealSignatureMark,
  SIGN_CONSENT_BROWSER_TEXT,
  SIGN_CONSENT_TEXT,
  signingRequestSha256,
  type SigningLayout,
  type SigningRequestJSON,
} from '@relic/format/signing';
import {
  authenticationResponseToJSON,
  ceremonySignal,
  creationOptionsFromJSON,
  parseCreationOptions,
  parseRequestOptions,
  registrationResponseToJSON,
  requestOptionsFromJSON,
} from '../passkey-common.ts';
import { visibleText } from '../data-table.ts';
import {
  postJson,
  PrivateRequestError,
  type UnlockedIdentity,
} from '../private/keys.ts';
import { browserOpsOf } from '../private/ops.ts';
import type { ViewerDeps } from '../viewer.ts';
import {
  signingApi,
  type SigningOptions,
  type SigningPlacement,
} from './api.ts';
import { createMarkPad } from './mark-pad.ts';

interface Prepared {
  readonly expiresAt: number;
  /** Set for a passkey, absent in an authorized browser, which signs `challenge` itself. */
  readonly publicKey?: PublicKeyCredentialRequestOptions;
  readonly challenge: string;
  readonly nonce: string;
  readonly statement: Record<string, unknown>;
  readonly identitySignature: string;
  readonly mark: string;
}

const REMOVED_BROWSER =
  'This browser was removed. Its approval no longer signs.';

/** Open only after verifyViewerSigningRequest has accepted the request and file. */
export function openSignerPanel(input: {
  readonly deps: ViewerDeps;
  readonly relicId: string;
  readonly request: SigningRequestJSON;
  readonly signerIndex: number;
  readonly layout?: SigningLayout;
  readonly placement?: SigningPlacement;
  readonly folder?: { readonly name: string; readonly count: number };
  readonly position?: {
    readonly pages: readonly number[];
    readonly valid: () => boolean;
  };
  readonly signedCount?: number;
  readonly signingKey: Uint8Array;
  readonly shareProof?: string;
  readonly identity?: UnlockedIdentity;
  readonly onSigned: () => void;
}): HTMLElement {
  const request = parseStatement(
    'signing_request',
    input.request.request.statement
  );
  if (request.signers[input.signerIndex] === undefined)
    throw new Error('not_a_signer');
  const signer = request.signers[input.signerIndex]!;
  const api = signingApi(input.deps, input.relicId, input.shareProof);
  const browserOps = browserOpsOf(input.deps);
  /** The browser's identity, set once this browser is what approves. */
  let browserIdentity: string | undefined;
  const panel = document.createElement('aside');
  panel.className = 'access-panel signing-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Sign');
  const head = document.createElement('div');
  head.className = 'panel-head';
  const title = document.createElement('h2');
  title.className = 'panel-title';
  title.textContent = 'Sign';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'panel-close';
  close.setAttribute('aria-label', 'Close signing');
  close.textContent = '×';
  close.addEventListener('click', () => panel.remove());
  head.append(title, close);
  const body = document.createElement('div');
  body.className = 'panel-body';
  const person = document.createElement('section');
  person.className = 'panel-section';
  const who = document.createElement('h3');
  who.textContent = `You ${signer.email}`;
  const label = document.createElement('label');
  label.className = 'field-label';
  label.textContent = 'Your name';
  const name = document.createElement('input');
  name.className = 'input';
  name.maxLength = 128;
  name.autocomplete = 'name';
  label.appendChild(name);
  const markLabel = document.createElement('p');
  markLabel.className = 'field-label';
  markLabel.textContent = 'Mark';
  const tabs = document.createElement('div');
  tabs.className = 'seg';
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', 'Mark');
  const typed = document.createElement('button');
  typed.type = 'button';
  typed.textContent = 'Type';
  const drawn = document.createElement('button');
  drawn.type = 'button';
  drawn.textContent = 'Draw';
  tabs.append(typed, drawn);
  const preview = document.createElement('div');
  preview.className = 'typed-mark';
  const pad = createMarkPad(changed, () => {
    prepared = undefined;
    sign.disabled = true;
    generation++;
    window.clearTimeout(timer);
  });
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'link-button';
  clear.textContent = 'Clear';
  clear.addEventListener('click', pad.clear);
  person.append(who, label, markLabel, tabs, preview, pad.element, clear);
  const consentSection = document.createElement('section');
  consentSection.className = 'panel-section';
  const consentTitle = document.createElement('h3');
  consentTitle.textContent = 'Consent';
  const consentLabel = document.createElement('label');
  consentLabel.className = 'consent';
  const consent = document.createElement('input');
  consent.type = 'checkbox';
  const consentText = document.createElement('span');
  const consentLead = document.createElement('strong');
  consentLead.textContent = input.folder
    ? 'I agree to sign this entire folder electronically.'
    : 'I agree to sign this document electronically.';
  const detail = document.createElement('span');
  detail.className = 'consent-detail';
  const scope = input.folder
    ? `the complete folder "${visibleText(input.folder.name)}", including all ${input.folder.count} ${input.folder.count === 1 ? 'file' : 'files'}`
    : 'this file';
  detail.textContent = `Your passkey approval is your signature on version ${request.version} of ${scope}. It shows that a device holding your passkey for ${signer.email}, signed in to that address, approved that exact version at the time shown. Relik doesn't check who you are, and it doesn't say whether an electronic signature is legally binding where you are.`;
  /** The approved browser sentence replaces the passkey one, word for word. */
  function showBrowserConsent(): void {
    const split = SIGN_CONSENT_BROWSER_TEXT.indexOf('. ') + 1;
    consentLead.textContent = SIGN_CONSENT_BROWSER_TEXT.slice(0, split);
    detail.textContent = `${SIGN_CONSENT_BROWSER_TEXT.slice(split + 1)} This is version ${request.version} of ${scope}. It shows that a browser authorized for ${signer.email}, signed in to that address, approved that exact version at the time shown. Relik doesn't check who you are, and it doesn't say whether an electronic signature is legally binding where you are.`;
  }
  consentText.append(consentLead, document.createElement('br'), detail);
  consentLabel.append(consent, consentText);
  consentSection.append(consentTitle, consentLabel);
  const row = document.createElement('div');
  row.className = 'sign-row';
  const sign = document.createElement('button');
  sign.type = 'button';
  sign.className = 'btn primary';
  sign.textContent = 'Sign';
  const passkey = document.createElement('button');
  passkey.type = 'button';
  passkey.className = 'btn';
  passkey.hidden = true;
  passkey.textContent = 'Create passkey';
  sign.disabled = true;
  const status = document.createElement('span');
  status.className = 'passkey-note';
  status.setAttribute('role', 'status');
  status.textContent = 'Tick the box above to sign.';
  row.append(sign, passkey, status);
  const summary = document.createElement('p');
  summary.className = 'signing-summary';
  const boxes =
    input.layout?.boxes.filter((box) => box.signer === input.signerIndex) ?? [];
  const pages = [
    ...new Set(input.position?.pages ?? boxes.map((box) => box.page)),
  ].join(', ');
  const location =
    input.placement === 'elsewhere' && input.layout?.v === 2
      ? `Boxes in ${input.layout.member}`
      : input.placement === 'none'
        ? 'Signature block after the document'
        : boxes.length
          ? `${boxes.length} ${boxes.length === 1 ? 'box' : 'boxes'}, pages ${pages}`
          : 'Signature block after the document';
  summary.textContent = `${location} · ${input.signedCount ?? 0} of ${request.signers.length} signed`;
  body.append(person, consentSection, row, summary);
  panel.append(head, body);
  let mode: 'typed' | 'drawn' = 'typed';
  let prepared: Prepared | undefined;
  let bootstrap:
    | { mode: 'create'; options: CreationOptionsJSON }
    | { mode: 'assert'; options: RequestOptionsJSON }
    | undefined;
  let generation = 0;
  let timer: number | undefined;
  let cached:
    | { readonly options: SigningOptions; readonly expiresAt: number }
    | undefined;
  let pendingOptions:
    | Promise<{ readonly options: SigningOptions; readonly expiresAt: number }>
    | undefined;
  function updateMode(): void {
    typed.setAttribute('aria-pressed', String(mode === 'typed'));
    drawn.setAttribute('aria-pressed', String(mode === 'drawn'));
    preview.hidden = mode !== 'typed';
    pad.element.hidden = mode !== 'drawn';
    clear.hidden = mode !== 'drawn';
  }
  let positionInvalidated = false;
  function positionValid(): boolean {
    if (!input.position) return true;
    if (!positionInvalidated && input.position.valid()) return true;
    positionInvalidated = true;
    prepared = undefined;
    sign.disabled = true;
    status.textContent =
      'Signature positions changed or could not be confirmed. Close this panel and reopen it after the document is ready.';
    return false;
  }
  function changed(): void {
    preview.textContent = name.value;
    prepared = undefined;
    sign.disabled = true;
    const current = ++generation;
    window.clearTimeout(timer);
    if (!positionValid()) return;
    if (name.value.trim() === '') {
      status.textContent = 'Type your name to sign.';
      return;
    }
    // Which sentence is being agreed to is not known until the browser is.
    if (consent.disabled) return;
    if (!consent.checked) {
      status.textContent = 'Tick the box above to sign.';
      return;
    }
    if (mode === 'drawn' && pad.strokes().length === 0) {
      status.textContent = 'Draw your mark to sign.';
      return;
    }
    status.textContent = 'Preparing your signature.';
    window.clearTimeout(timer);
    const settled = Promise.withResolvers<void>();
    timer = window.setTimeout(settled.resolve, 400);
    void settled.promise
      .then(() => {
        if (current !== generation) throw new Error('superseded');
        if (!positionValid())
          throw new Error(status.textContent ?? 'Signature positions changed.');
        return prepare();
      })
      .then((value) => {
        if (current !== generation || !positionValid()) return;
        prepared = value;
        sign.disabled = false;
        status.textContent =
          browserIdentity === undefined
            ? 'Your passkey confirms it.'
            : 'Press Sign to approve in this browser.';
      })
      .catch((error: unknown) => {
        if (current !== generation) return;
        if (
          error instanceof PrivateRequestError &&
          error.code === 'passkey_required' &&
          signer.identity_id === null
        ) {
          status.textContent = 'Create a passkey to sign.';
          void postJson(input.deps, '/api/auth/passkeys/options', {})
            .then(setBootstrap)
            .catch((cause: unknown) => {
              status.textContent =
                cause instanceof Error
                  ? cause.message
                  : 'Could not prepare a passkey.';
            });
          return;
        }
        status.textContent =
          error instanceof PrivateRequestError &&
          error.code === 'signing_rate_limited'
            ? 'Too many signing attempts. Wait and try again.'
            : error instanceof Error
              ? error.message
              : 'Could not prepare the signature.';
      });
  }
  const now = (): number => (input.deps.now ? input.deps.now() : Date.now());
  /**
   * One nonce serves every edit to the name or mark. Asking for a new one on
   * each keystroke or drawn point spent the whole signing budget before the
   * signer finished typing.
   */
  async function obtainOptions(): Promise<{
    readonly options: SigningOptions;
    readonly expiresAt: number;
  }> {
    if (cached !== undefined && cached.expiresAt - 30_000 > now())
      return cached;
    if (pendingOptions !== undefined) return pendingOptions;
    pendingOptions = fetchOptions();
    try {
      return await pendingOptions;
    } finally {
      pendingOptions = undefined;
    }
  }
  async function fetchOptions(): Promise<{
    readonly options: SigningOptions;
    readonly expiresAt: number;
  }> {
    const options = await api.options(request.request_id);
    const expiresAt = Math.min(Date.parse(options.expires_at), now() + 240_000);
    if (!Number.isFinite(expiresAt) || expiresAt <= now()) {
      throw new Error('The signing request expired. Try again.');
    }
    const byBrowser = browserIdentity !== undefined;
    const expectedPasskey =
      !byBrowser &&
      options.public_key !== null &&
      options.public_key.rpId === new URL(input.deps.serviceOrigin).hostname &&
      options.public_key.userVerification === 'required';
    if (
      options.request_id !== request.request_id ||
      options.version !== request.version ||
      options.version_digest !== request.ciphertext_sha256 ||
      options.content_mac !== request.content_mac ||
      options.request_sha256 !== signingRequestSha256(request) ||
      options.signer_index !== input.signerIndex ||
      options.signer_identity_id !== signer.identity_id ||
      options.consent.id !==
        (byBrowser ? SIGN_CONSENT_BROWSER_ID : SIGN_CONSENT_ID) ||
      options.consent.text !==
        (byBrowser ? SIGN_CONSENT_BROWSER_TEXT : SIGN_CONSENT_TEXT) ||
      !(byBrowser ? options.public_key === null : expectedPasskey) ||
      (request.require_opened
        ? options.opened_receipt_sha256 === null
        : options.opened_receipt_sha256 !== null)
    ) {
      throw new Error('The signing request changed. Reload this relik.');
    }
    if (
      (signer.identity_id !== null &&
        (input.identity?.identityId !== signer.identity_id ||
          (byBrowser && browserIdentity !== signer.identity_id))) ||
      (signer.identity_id === null && input.identity !== undefined)
    )
      throw new Error('The signing identity changed.');
    cached = { options, expiresAt };
    return cached;
  }
  async function prepare(): Promise<Prepared> {
    const { options, expiresAt } = await obtainOptions();
    const mark = await sealSignatureMark({
      signingKey: input.signingKey,
      relicId: input.relicId,
      version: request.version,
      mark: {
        v: 1,
        name: name.value.trim(),
        strokes: mode === 'typed' ? null : pad.strokes(),
      },
    });
    const statement = {
      at: input.deps.now ? input.deps.now() : Date.now(),
      ciphertext_sha256: request.ciphertext_sha256,
      consent:
        browserIdentity === undefined
          ? SIGN_CONSENT_ID
          : SIGN_CONSENT_BROWSER_ID,
      content_mac: request.content_mac,
      mark_sha256: markCiphertextSha256(mark),
      opened_receipt_sha256: options.opened_receipt_sha256,
      relic_id: input.relicId,
      request_id: request.request_id,
      request_sha256: options.request_sha256,
      signer_email: signer.email,
      signer_identity_id: signer.identity_id,
      signer_index: input.signerIndex,
      version: request.version,
    };
    const bytes = statementBytes(
      'signature',
      parseStatement('signature', statement)
    );
    const identitySignature =
      input.identity === undefined
        ? ''
        : await signStatement(
            (message) => input.identity!.sign(message),
            bytes
          );
    const challenge = encodeBase64url(
      await attestationChallenge(decodeBase64url(options.nonce), [bytes])
    );
    return {
      expiresAt,
      ...(options.public_key === null
        ? {}
        : {
            publicKey: requestOptionsFromJSON({
              ...options.public_key,
              challenge,
            }),
          }),
      challenge,
      nonce: options.nonce,
      statement,
      identitySignature,
      mark,
    };
  }
  function setBootstrap(value: unknown): void {
    if (typeof value !== 'object' || value === null)
      throw new Error('Invalid passkey options.');
    const mode = Reflect.get(value, 'mode');
    const wire = Reflect.get(value, 'public_key');
    if (mode === 'create') {
      const options = parseCreationOptions(wire);
      if (
        !options ||
        options.rp.id !== new URL(input.deps.serviceOrigin).hostname
      )
        throw new Error('Invalid passkey options.');
      bootstrap = { mode, options };
      passkey.textContent = 'Create passkey';
    } else if (mode === 'assert') {
      const options = parseRequestOptions(wire);
      if (
        !options ||
        options.rpId !== new URL(input.deps.serviceOrigin).hostname
      )
        throw new Error('Invalid passkey options.');
      bootstrap = { mode, options };
      passkey.textContent = 'Use an existing passkey';
    } else throw new Error('Invalid passkey options.');
    passkey.hidden = false;
    passkey.disabled = false;
  }
  passkey.addEventListener('click', () => {
    if (!positionValid()) return;
    const current = bootstrap;
    if (!current) return;
    const credentials = input.deps.credentials ?? navigator.credentials;
    let pending: Promise<Credential | null>;
    try {
      pending =
        current.mode === 'create'
          ? credentials.create({
              publicKey: creationOptionsFromJSON(current.options),
              signal: ceremonySignal(),
            })
          : credentials.get({
              publicKey: requestOptionsFromJSON(current.options),
              signal: ceremonySignal(),
            });
    } catch (error) {
      pending = Promise.reject(error);
    }
    passkey.disabled = true;
    void pending
      .then(async (credential) => {
        if (!credential) throw new Error('Passkey cancelled.');
        if (current.mode === 'assert') {
          const options = await postJson(
            input.deps,
            '/api/auth/passkeys/options',
            { credential: authenticationResponseToJSON(credential) }
          );
          setBootstrap(options);
        } else {
          await postJson(input.deps, '/api/auth/passkeys', {
            credential: registrationResponseToJSON(credential),
          });
          passkey.hidden = true;
          bootstrap = undefined;
          changed();
        }
      })
      .catch((error: unknown) => {
        status.textContent =
          error instanceof Error
            ? error.message
            : 'Could not create a passkey.';
        passkey.disabled = false;
      });
  });
  name.addEventListener('input', changed);
  consent.addEventListener('change', changed);
  typed.addEventListener('click', () => {
    mode = 'typed';
    updateMode();
    changed();
  });
  drawn.addEventListener('click', () => {
    mode = 'drawn';
    updateMode();
    changed();
  });
  sign.addEventListener('click', () => {
    if (!positionValid()) return;
    const current = prepared;
    if (
      !current ||
      (input.deps.now ? input.deps.now() : Date.now()) >= current.expiresAt
    ) {
      changed();
      return;
    }
    let approval: Promise<
      { readonly credential: unknown } | { readonly browser: unknown }
    >;
    if (browserIdentity !== undefined) {
      // This button is the confirmation; the browser's key needs no other.
      approval = browserOps
        .signAssertion(input.deps, {
          purpose: 'sign',
          challenge: current.challenge,
          identityId: browserIdentity,
        })
        .then((browser) => ({ browser }));
    } else {
      const credentials = input.deps.credentials ?? navigator.credentials;
      let pending: Promise<Credential | null>;
      try {
        pending = credentials.get({
          publicKey: current.publicKey!,
          signal: ceremonySignal(),
        });
      } catch (error) {
        pending = Promise.reject(error);
      }
      approval = pending.then((credential) => {
        if (credential === null) throw new Error('Passkey cancelled.');
        return { credential: authenticationResponseToJSON(credential) };
      });
    }
    sign.disabled = true;
    status.textContent =
      browserIdentity === undefined ? 'Waiting for passkey' : 'Signing.';
    void approval
      .then(async (evidence) => {
        if (!positionValid()) throw new Error('Signature positions changed.');
        await api.signature(
          request.request_id,
          {
            nonce: current.nonce,
            statements: [
              {
                kind: 'signature',
                statement: current.statement,
                identity_signature: current.identitySignature,
              },
            ],
            ...evidence,
          },
          current.mark
        );
        status.textContent = 'You signed.';
        input.onSigned();
      })
      .catch((error: unknown) => {
        status.textContent =
          error instanceof PrivateRequestError &&
          error.code === 'browser_revoked'
            ? REMOVED_BROWSER
            : error instanceof Error
              ? error.message
              : 'Could not sign.';
        cached = undefined;
        prepared = undefined;
        changed();
      });
  });
  updateMode();
  if (browserOps.isAuthorized(input.deps)) {
    consent.disabled = true;
    status.textContent = 'Checking this browser.';
    void browserOps
      .ensureSession(input.deps)
      .then((session) => {
        // Another address, or no session: this signature takes the passkey.
        if (
          session.kind === 'signed_in' &&
          normalizeEmail(session.email) === signer.email
        ) {
          browserIdentity = session.identityId;
          showBrowserConsent();
        }
        consent.disabled = false;
        changed();
        if (session.kind === 'removed') status.textContent = REMOVED_BROWSER;
      })
      .catch(() => {
        status.textContent =
          'Could not check this browser. Close this panel and try again.';
      });
  }
  document.body.appendChild(panel);
  name.focus();
  return panel;
}
