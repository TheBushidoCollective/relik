/**
 * `/authorize-browser` (docs/plans/authorized-browsers 3.6 to 3.8): the page a
 * browser with no passkey shows its code on, the page a device with a passkey
 * approves it from, and the two stops of a machine-started authorization.
 *
 * The fragment is read and stripped before anything else happens. Nothing it
 * carries is a bearer secret, and nothing from it reaches the screen unless it
 * is first parsed here.
 */

import {
  browserFingerprint,
  browserIdOf,
  type BrowserApproveRequestJSON,
  type BrowserEnrollmentJSON,
  decodeBase64url,
  encodeBase64url,
  formatFingerprint,
  type IdentityStateJSON,
  openHandedIdentity,
  parseStatement,
  parseTypedFingerprint,
  statementBytes,
  verifyStatement,
} from '@relic/format/private';
import { DELIVERY_DISCLOSURE, plainLabel, readSession } from '../comments.ts';
import { qrSvg, encodeQr } from '../qr.ts';
import { announceVerified, signInCodeEntry } from '../sign-in-code.ts';
import { ensureUploadButton } from '../upload-button.ts';
import type { ViewerDeps } from '../viewer.ts';
import {
  BrowserStorageError,
  type BrowserKeyRecord,
  type BrowserSignedIn,
  browserHolder,
  browserKeyStoreOf,
  browserLabel,
  browserRecipient,
  defaultBrowserLabel,
  enrollBrowser,
  ensureBrowserSession,
  forgetBrowser,
  isAuthorizedBrowser,
  signInBrowser,
} from './browser-key.ts';
import {
  AUTHORIZE_BROWSER_PATH,
  authorizeReturn,
  clearAuthorizeReturn,
} from './browser-marker.ts';
import {
  fingerprintGroups,
  h,
  icon,
  privateApi,
  problemMessage,
  setChildren,
  waiting,
} from './fingerprint-input.ts';
import {
  loadIdentityState,
  nowMs,
  PrivateRequestError,
  readField,
  requestFailure,
} from './keys.ts';
import { privateKeysOf } from './ops.ts';

const WORDMARK = 'relik.link';
const POLL_MS = 2000;

/** Why the computer refused, as `#x=` names it. */
export const MACHINE_REFUSALS = {
  authority: [
    'This computer can\u2019t authorize browsers yet',
    'You haven\u2019t allowed it, or you turned it off. Open your dashboard on a device with your passkey, find this computer under Devices, and choose Let it authorize browsers.',
  ],
  expired: [
    'This took too long',
    'The computer waits two minutes for a browser. Ask the agent to start again, or use a QR code.',
  ],
  used: [
    'That address was already used',
    'Each address an agent gives works once. Ask it for a new one, or use a QR code.',
  ],
  browser: [
    'This browser didn\u2019t start the request',
    'The request began in a different browser, so the computer stopped. Ask the agent to start again and open the new address here.',
  ],
  fingerprint: [
    'The keys don\u2019t match',
    'The key Relik holds for this browser isn\u2019t the one this browser made, so the computer stopped. Ask the agent to start again. If it happens twice, stop and check your browsers.',
  ],
  account: [
    'This computer belongs to another account',
    'The key it was given isn\u2019t for the person who approved it. Approve it again from relic-mcp, or use a QR code.',
  ],
  revoked: [
    'This computer was revoked',
    'It was revoked under Devices, so it can\u2019t act for you. Approve it again from relic-mcp, or use a QR code.',
  ],
  network: [
    'The computer couldn\u2019t reach Relik',
    'Check its connection and ask the agent to start again, or use a QR code.',
  ],
  off: [
    'Relik isn\u2019t authorizing browsers right now',
    'Use a browser that has your passkey, or sign in here with email. Private reliks still need your key.',
  ],
  limit: [
    'You already have the most authorized browsers',
    'Remove one you no longer use from your dashboard on another device, then ask the agent to start again.',
  ],
  failed: [
    'The computer couldn\u2019t authorize this browser',
    'Ask the agent to start again, or use a QR code.',
  ],
} as const satisfies Record<string, readonly [string, string]>;

export type MachineRefusal = keyof typeof MACHINE_REFUSALS;

export type AuthorizeIntent =
  | { readonly kind: 'home' }
  | {
      readonly kind: 'approve';
      readonly enrollmentId: string;
      readonly fingerprint: string;
    }
  | {
      readonly kind: 'machine';
      readonly port: number;
      readonly state: string;
      readonly label: string | undefined;
    }
  | { readonly kind: 'done'; readonly enrollmentId: string }
  | { readonly kind: 'refused'; readonly code: MachineRefusal }
  | { readonly kind: 'invalid' };

const ENROLLMENT_ID = /^[0-9a-z]{26}$/;
const STATE = /^[A-Za-z0-9_-]{43}$/;
const PORT = /^[1-9][0-9]{0,4}$/;

/** A base64url UTF-8 label from a machine, made fit to show. */
function machineLabel(encoded: string): string | undefined {
  if (encoded.length > 512) return undefined;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(
      decodeBase64url(encoded)
    );
    return browserLabel(text) || undefined;
  } catch {
    return undefined;
  }
}

/** Reads the fragment of 3.6. Anything it does not name exactly is invalid. */
export function parseAuthorizeFragment(fragment: string): AuthorizeIntent {
  const body = fragment.startsWith('#') ? fragment.slice(1) : fragment;
  if (body === '') return { kind: 'home' };
  const name = body.slice(0, 2);
  const value = body.slice(2);
  const parts = value.split('.');
  if (name === 'a=') {
    const [enrollmentId = '', fingerprint = '', ...rest] = parts;
    if (
      rest.length === 0 &&
      ENROLLMENT_ID.test(enrollmentId) &&
      parseTypedFingerprint(fingerprint) === fingerprint
    ) {
      return { kind: 'approve', enrollmentId, fingerprint };
    }
  } else if (name === 'm=') {
    const [port = '', state = '', label, ...rest] = parts;
    if (
      rest.length === 0 &&
      PORT.test(port) &&
      Number(port) <= 65_535 &&
      STATE.test(state)
    ) {
      return {
        kind: 'machine',
        port: Number(port),
        state,
        label: label === undefined ? undefined : machineLabel(label),
      };
    }
  } else if (name === 'd=') {
    if (ENROLLMENT_ID.test(value)) {
      return { kind: 'done', enrollmentId: value };
    }
  } else if (name === 'x=') {
    return {
      kind: 'refused',
      code: Object.hasOwn(MACHINE_REFUSALS, value)
        ? (value as MachineRefusal)
        : 'failed',
    };
  }
  return { kind: 'invalid' };
}

/** The link the code carries: the request, and the key it must show. */
export async function approveLink(
  serviceOrigin: string,
  record: BrowserKeyRecord
): Promise<string> {
  return `${new URL(serviceOrigin).origin}${AUTHORIZE_BROWSER_PATH}#a=${record.enrollmentId}.${await browserFingerprint(record.browserId)}`;
}

/** Where the page hands the new request to the waiting machine. */
export async function machineApproveUrl(
  port: number,
  state: string,
  record: BrowserKeyRecord
): Promise<string> {
  return `http://127.0.0.1:${port}/approve?s=${state}&e=${record.enrollmentId}.${await browserFingerprint(record.browserId)}`;
}

/**
 * Checks that what the service handed this browser is really the owner's: the
 * bundle opens with this browser's key into the identity named, and that
 * identity signed a certificate for exactly these keys.
 */
async function verifyGrant(
  record: BrowserKeyRecord,
  state: IdentityStateJSON,
  identityId: string
): Promise<void> {
  const { identity, browser } = state;
  try {
    if (
      identity?.identity_id === identityId &&
      browser?.browser_id === record.browserId
    ) {
      const keys = await openHandedIdentity({
        holder: browserHolder(record),
        recipient: browserRecipient(record),
        sealed: browser.sealed_bundle,
        identityId,
      });
      const cert = parseStatement('browser_cert', browser.cert.statement);
      if (
        cert.browser_id === record.browserId &&
        cert.owner_identity_id === identityId &&
        cert.kem_public_key === encodeBase64url(record.kemPublicKey) &&
        cert.sig_public_key === encodeBase64url(record.sigPublicKey) &&
        (await verifyStatement(
          keys.sigPublicKey,
          statementBytes('browser_cert', cert),
          browser.cert.identity_signature
        ))
      ) {
        return;
      }
    }
  } catch {
    // A bundle that will not open and a certificate that will not parse are
    // the same answer.
  }
  throw new PrivateRequestError('browser_grant_invalid', 0);
}

export type EnrollmentProgress =
  | { readonly kind: 'waiting' }
  | { readonly kind: 'expired' }
  | { readonly kind: 'authorized'; readonly email: string };

/**
 * One look at a pending request. Once it is approved this signs in, verifies
 * what was handed over, and marks the browser active.
 */
export async function finishEnrollment(
  deps: ViewerDeps,
  record: BrowserKeyRecord
): Promise<EnrollmentProgress> {
  const response = await deps.fetch(
    `${deps.serviceOrigin}/api/browsers/enrollments/${record.enrollmentId}`
  );
  // A request that lapsed may have been approved while this page was closed,
  // which only signing in can tell.
  const lapsed = response.status === 404;
  if (!lapsed) {
    if (!response.ok) throw await requestFailure(response);
    const body = (await response.json()) as BrowserEnrollmentJSON;
    if (body.status === 'pending') return { kind: 'waiting' };
    if (body.browser_id !== record.browserId) {
      throw new PrivateRequestError('browser_grant_invalid', 0);
    }
  }
  let signedIn: BrowserSignedIn;
  try {
    signedIn = await signInBrowser(deps, record);
  } catch (error) {
    if (lapsed && readField(error, 'code') === 'browser_sign_in_failed') {
      return { kind: 'expired' };
    }
    throw error;
  }
  const { email, identityId } = signedIn;
  await verifyGrant(record, await loadIdentityState(deps), identityId);
  const { enrollmentId: _, expiresAt: __, ...keys } = record;
  await browserKeyStoreOf(deps).write({
    ...keys,
    state: 'active',
    identityId,
    email,
  });
  announceVerified();
  return { kind: 'authorized', email };
}

/** What the page needs from its host: navigation and the passage of time. */
export interface AuthorizeHost {
  navigate(url: string): void;
  /** Resolves after a poll interval, once the page is visible. */
  pause(): Promise<void>;
  userAgent: string;
}

function browserHost(): AuthorizeHost {
  return {
    navigate: (url) => location.assign(url),
    userAgent: navigator.userAgent,
    async pause() {
      const due = Promise.withResolvers<void>();
      setTimeout(due.resolve, POLL_MS);
      await due.promise;
      while (document.visibilityState === 'hidden') {
        const shown = Promise.withResolvers<void>();
        document.addEventListener('visibilitychange', () => shown.resolve(), {
          once: true,
        });
        await shown.promise;
      }
    },
  };
}

const UTC = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'UTC',
});

/** One page: a header, and a card that each state redraws. */
interface Page {
  readonly deps: ViewerDeps;
  readonly host: AuthorizeHost;
  readonly side: HTMLElement;
  readonly card: HTMLElement;
  /** Bumped by every redraw, so a stale poll stops. */
  generation: number;
}

interface Drawing {
  readonly title: string;
  readonly refused?: boolean;
  /** Shown under the title as "Signed in as". */
  readonly email?: string;
  /** The approver's side of the flow, not the new browser's. */
  readonly other?: boolean;
}

function draw(
  page: Page,
  drawing: Drawing,
  ...body: readonly (Node | string | false | undefined)[]
): number {
  page.generation += 1;
  setChildren(page.side, drawing.other ? 'ANOTHER BROWSER' : 'THIS BROWSER');
  page.card.className = drawing.refused ? 'card is-refusal' : 'card';
  const title = h('h1', { class: 'card-title', tabindex: '-1' }, drawing.title);
  setChildren(
    page.card,
    title,
    drawing.email !== undefined &&
      h(
        'p',
        { class: 'card-meta' },
        `Signed in as ${plainLabel(drawing.email)}`
      ),
    ...body
  );
  title.focus({ preventScroll: true });
  return page.generation;
}

const note = (text: string): HTMLElement =>
  h('p', { class: 'card-note' }, text);

const actions = (...children: readonly (Node | false)[]): HTMLElement =>
  h('div', { class: 'card-actions' }, ...children);

function button(
  label: string,
  action: () => void,
  primary = true
): HTMLButtonElement {
  return h(
    'button',
    {
      type: 'button',
      class: primary ? 'action primary' : 'action',
      onclick: action,
    },
    label
  );
}

function link(label: string, href: string, primary = true): HTMLAnchorElement {
  return h('a', { class: primary ? 'action primary' : 'action', href }, label);
}

function code(fingerprint: string): readonly HTMLElement[] {
  const groups = formatFingerprint(fingerprint).split(' ').slice(0, 2);
  return [
    h('p', { class: 'fp-caption' }, 'Code'),
    h(
      'p',
      { class: 'fingerprint ab-code', 'data-browser-code': true },
      ...fingerprintGroups(groups.join(' '))
    ),
  ];
}

/** Where a failure is shown, and what "Try again" does. */
interface Failed {
  /** A line on the screen already drawn, in place of a screen of its own. */
  readonly outcome?: HTMLElement;
  /** Set on the approver's side, where trying again reads the request again. */
  readonly review?: () => void;
}

function showStorage(page: Page): void {
  draw(
    page,
    { title: 'This browser can\u2019t keep a key', refused: true },
    h(
      'p',
      {},
      'Relik has to save a key here, and this browser won\u2019t let it. That is usually a private window, or saved data turned off for relik.link.'
    ),
    actions(
      button('Try again', () => void startCode(page)),
      link('Sign in with email', '/dashboard', false)
    ),
    note(
      'Nothing was authorized. Email signs you in, but private reliks still need your key.'
    )
  );
}

function showOff(page: Page): void {
  const [title, why] = MACHINE_REFUSALS.off;
  draw(
    page,
    { title, refused: true },
    h('p', {}, why),
    actions(link('Sign in with email', '/dashboard')),
    note(
      'You can still remove browsers you authorized earlier, from your dashboard.'
    )
  );
}

function showRemoved(page: Page): void {
  draw(
    page,
    { title: 'This browser was removed', refused: true },
    h(
      'p',
      {},
      'It can\u2019t open your private reliks or act as you any more. Its key is deleted from this browser.'
    ),
    actions(
      button('Authorize it again', () => void startCode(page)),
      link('Sign in with email', '/dashboard', false)
    ),
    note(
      'Didn\u2019t expect this? Open your dashboard on a device with your passkey and check the list of browsers.'
    )
  );
}

function showAuthorized(page: Page, email: string, how?: string): void {
  const back = authorizeReturn(page.deps.serviceOrigin);
  clearAuthorizeReturn();
  draw(
    page,
    { title: 'This browser is authorized', email },
    h(
      'p',
      {},
      how === undefined
        ? 'It opens your private reliks and acts as you, with no passkey or email code, until you remove it.'
        : `${how} It opens your private reliks and acts as you until you remove it.`
    ),
    back === undefined
      ? actions(link('Go to your dashboard', '/dashboard'))
      : actions(
          link('Open the relik', back),
          link('Go to your dashboard', '/dashboard', false)
        ),
    note(
      how === undefined
        ? 'Remove it any time under Browsers on your dashboard. If this browser clears its saved data, you\u2019ll need to authorize it again.'
        : 'Relik emailed you about it.'
    )
  );
}

function showOtherAccount(page: Page, signedIn: string, owner: string): void {
  const outcome = h('p', { class: 'dash-outcome', role: 'status' });
  const change = button(`Switch to ${plainLabel(owner)}`, () => {
    void (async () => {
      try {
        const record = await browserKeyStoreOf(page.deps).read();
        if (record === undefined) return void startCode(page);
        const { email } = await signInBrowser(page.deps, record);
        announceVerified();
        showAuthorized(page, email);
      } catch (error) {
        fail(page, error, { outcome });
      }
    })();
  });
  draw(
    page,
    { title: 'You are signed in as someone else', email: signedIn },
    h(
      'p',
      {},
      `This browser is authorized for ${plainLabel(owner)}. It acts as that address only after you switch back.`
    ),
    actions(change),
    outcome
  );
}

/** A problem on this page: a state of its own where it has one. */
function fail(page: Page, error: unknown, at: Failed = {}): void {
  if (error instanceof BrowserStorageError) {
    showStorage(page);
    return;
  }
  const failure = readField(error, 'code');
  if (failure === 'browser_auth_unavailable') {
    showOff(page);
    return;
  }
  if (failure === 'browser_revoked') {
    void forgetBrowser(page.deps).then(() => showRemoved(page));
    return;
  }
  // Keys that were handed something false are not kept.
  if (failure === 'browser_grant_invalid') void forgetBrowser(page.deps);
  const { outcome, review } = at;
  const message =
    failure === 'browser_grant_invalid'
      ? 'What Relik handed this browser did not check out, so it was not used.'
      : failure === 'browser_limit_reached'
        ? 'You already have the most authorized browsers. Remove one from your dashboard, then try again.'
        : failure === 'ceremony_cancelled'
          ? 'Nothing was authorized.'
          : error instanceof PrivateRequestError
            ? `Relik could not finish that (${error.code}).`
            : problemMessage(error);
  if (outcome !== undefined) {
    outcome.className = 'dash-outcome is-bad';
    setChildren(outcome, message);
    return;
  }
  draw(
    page,
    {
      title:
        review === undefined
          ? 'This browser couldn\u2019t be authorized'
          : 'Relik couldn\u2019t finish that',
      refused: true,
      other: review !== undefined,
    },
    h('p', {}, message),
    actions(button('Try again', review ?? (() => void startCode(page)))),
    note('Nothing was authorized.')
  );
}

function showExpired(page: Page): void {
  draw(
    page,
    { title: 'This code expired', refused: true },
    h(
      'p',
      {},
      'Codes last 15 minutes. Make a new one and scan it with a device that has your passkey.'
    ),
    actions(button('Make a new code', () => void startCode(page))),
    note('Nothing was authorized.')
  );
}

/** Polls a pending request until it settles or the page moves on. */
async function pollPending(
  page: Page,
  generation: number,
  record: BrowserKeyRecord,
  onTick: () => void,
  onAuthorized: (email: string) => void
): Promise<void> {
  while (page.generation === generation) {
    await page.host.pause();
    if (page.generation !== generation) return;
    onTick();
    let progress: EnrollmentProgress;
    try {
      progress = await finishEnrollment(page.deps, record);
    } catch (error) {
      // The network and the rate limit pass. Anything the service or the
      // checks refused does not.
      const status = readField(error, 'status');
      if (error instanceof TypeError || status === 429) continue;
      if (typeof status === 'number' && status >= 500) continue;
      return fail(page, error);
    }
    if (page.generation !== generation) return;
    if (progress.kind === 'authorized') return onAuthorized(progress.email);
    if (
      progress.kind === 'expired' ||
      Date.parse(record.expiresAt ?? '') <= nowMs(page.deps)
    ) {
      return showExpired(page);
    }
  }
}

/** The new browser's screen: the code to scan, and the wait for approval. */
async function showCode(page: Page, record: BrowserKeyRecord): Promise<void> {
  const url = await approveLink(page.deps.serviceOrigin, record);
  const expires = h('p', { class: 'card-fine', 'data-expires': true });
  const tick = (): void => {
    const left = Math.max(
      1,
      Math.ceil(
        (Date.parse(record.expiresAt ?? '') - nowMs(page.deps)) / 60_000
      )
    );
    setChildren(expires, `Expires in ${left} minute${left === 1 ? '' : 's'}.`);
  };
  tick();
  const copy = button(
    'Copy link',
    () => {
      void navigator.clipboard?.writeText(url).then(
        () => setChildren(copy, 'Link copied'),
        () => setChildren(copy, 'Copy it by hand')
      );
    },
    false
  );
  const generation = draw(
    page,
    { title: 'Authorize this browser' },
    h(
      'p',
      {},
      'Scan this with a phone or computer that has your passkey, then tap once there. This browser is then signed in as you until you remove it.'
    ),
    h(
      'div',
      { class: 'ab-scan' },
      h(
        'div',
        { class: 'ab-qr', 'data-qr-link': url },
        qrSvg(encodeQr(url), 'Code to scan with your other device')
      ),
      h(
        'div',
        { class: 'ab-side' },
        h(
          'div',
          {},
          ...code(await browserFingerprint(record.browserId)),
          h(
            'p',
            { class: 'card-fine' },
            'Your other device shows the same code. Check that they match.'
          )
        ),
        h(
          'div',
          { role: 'status' },
          h('p', { class: 'ab-wait' }, 'Waiting for you to approve it'),
          h('div', { class: 'decision-waiting' }),
          expires
        )
      )
    ),
    h(
      'div',
      { class: 'copy-row ab-link' },
      h(
        'p',
        { class: 'copy-label' },
        'Can\u2019t scan it? Open this link on that device'
      ),
      h('p', { class: 'copy-value', 'data-approve-link': true }, url),
      copy,
      h(
        'p',
        { class: 'copy-note' },
        'The link does nothing until you approve it with your passkey.'
      )
    ),
    h(
      'details',
      { class: 'disclosure' },
      h('summary', {}, 'What an authorized browser can do'),
      h(
        'blockquote',
        {},
        'It opens every private relik you can open, and it can share, change, delete, stamp and sign as you. You can remove it from your dashboard at any time. Files it already opened may stay on this computer.'
      )
    )
  );
  await pollPending(page, generation, record, tick, (email) =>
    showAuthorized(page, email)
  );
}

/** A code to scan: the one still pending, or a new request. */
async function startCode(page: Page): Promise<void> {
  try {
    // A working key is never replaced by a new request.
    if (await showStanding(page)) return;
    const record = await browserKeyStoreOf(page.deps).read();
    if (record?.state === 'pending' && record.enrollmentId !== undefined) {
      const progress = await finishEnrollment(page.deps, record);
      if (progress.kind === 'authorized') {
        return showAuthorized(page, progress.email);
      }
      if (
        progress.kind === 'waiting' &&
        Date.parse(record.expiresAt ?? '') > nowMs(page.deps)
      ) {
        return await showCode(page, record);
      }
    }
    await showCode(
      page,
      await enrollBrowser(page.deps, defaultBrowserLabel(page.host.userAgent))
    );
  } catch (error) {
    fail(page, error);
  }
}

/** An active browser that opens this page. True when it has been answered. */
async function showStanding(page: Page): Promise<boolean> {
  if (!isAuthorizedBrowser(page.deps)) return false;
  const session = await ensureBrowserSession(page.deps);
  if (session.kind === 'none') return false;
  if (session.kind === 'signed_in') showAuthorized(page, session.email);
  else if (session.kind === 'removed') showRemoved(page);
  else if (session.kind === 'unavailable') showOff(page);
  else {
    const record = await browserKeyStoreOf(page.deps).read();
    showOtherAccount(page, session.email, record?.email ?? '');
  }
  return true;
}

function steps(active: number): HTMLElement {
  return h(
    'ol',
    { class: 'rekey-steps' },
    ...[
      'Make a key in this browser',
      'Ask this computer to approve it',
      'Sign in as you',
    ].map((text, index) =>
      h(
        'li',
        {
          'data-step-state':
            index < active ? 'done' : index === active ? 'active' : false,
        },
        h('span', { class: 'tick' }, icon('check')),
        h('span', {}, text)
      )
    )
  );
}

function drawWorking(page: Page, step: number): number {
  return draw(
    page,
    { title: 'Authorizing this browser' },
    h(
      'p',
      {},
      'An agent on this computer asked Relik to sign this browser in as you. You don\u2019t need to do anything.'
    ),
    steps(step),
    note(
      'Didn\u2019t ask for this? Close this page, then check Browsers on your dashboard.'
    )
  );
}

/** Started by a machine: make a request and hand it to the listener. */
async function fromMachine(
  page: Page,
  intent: Extract<AuthorizeIntent, { kind: 'machine' }>
): Promise<void> {
  try {
    if (await showStanding(page)) return;
    drawWorking(page, 0);
    const record = await enrollBrowser(
      page.deps,
      intent.label ?? defaultBrowserLabel(page.host.userAgent)
    );
    drawWorking(page, 1);
    page.host.navigate(
      await machineApproveUrl(intent.port, intent.state, record)
    );
  } catch (error) {
    fail(page, error);
  }
}

/** The computer's label for the thank-you line, when it can be read. */
async function approvingComputer(
  deps: ViewerDeps,
  browserId: string
): Promise<string> {
  try {
    const [{ browsers }, { devices }] = await Promise.all([
      privateApi<{
        browsers: {
          browser_id: string;
          authorized_by: { device_id?: string };
        }[];
      }>(deps, 'GET', '/api/browsers'),
      privateApi<{ devices: { device_id: string; label: string }[] }>(
        deps,
        'GET',
        '/api/devices'
      ),
    ]);
    const by = browsers.find((b) => b.browser_id === browserId)?.authorized_by;
    const label = devices.find((d) => d.device_id === by?.device_id)?.label;
    if (label !== undefined) return `${plainLabel(label)} approved it.`;
  } catch {
    // The line is a courtesy; the authorization does not depend on it.
  }
  return 'Your computer approved it.';
}

/** Back from the machine: finish signing in. */
async function fromApproval(page: Page, enrollmentId: string): Promise<void> {
  try {
    const record = await browserKeyStoreOf(page.deps).read();
    if (record?.state !== 'pending' || record.enrollmentId !== enrollmentId) {
      if (await showStanding(page)) return;
      showRefusal(page, 'browser');
      return;
    }
    const done = async (email: string): Promise<void> =>
      showAuthorized(
        page,
        email,
        await approvingComputer(page.deps, record.browserId)
      );
    const generation = drawWorking(page, 2);
    const first = await finishEnrollment(page.deps, record);
    if (first.kind === 'authorized') return done(first.email);
    if (first.kind === 'expired') return showRefusal(page, 'expired');
    await pollPending(
      page,
      generation,
      record,
      () => {},
      (email) => {
        void done(email);
      }
    );
  } catch (error) {
    fail(page, error);
  }
}

function showRefusal(page: Page, refusal: MachineRefusal): void {
  const [title, why] = MACHINE_REFUSALS[refusal];
  draw(
    page,
    { title, refused: true },
    h('p', {}, why),
    actions(button('Use a QR code instead', () => void startCode(page))),
    note('Nothing was authorized.')
  );
}

type Approve = Extract<AuthorizeIntent, { kind: 'approve' }>;

const theirs = { other: true, refused: true } as const;

function seeBrowsers(): HTMLElement {
  return actions(link('See your browsers', '/dashboard#browsers'));
}

function showRequestUsed(page: Page): void {
  draw(
    page,
    { title: 'This request was already approved', ...theirs },
    h(
      'p',
      {},
      'Each code works once. If you approved it, there is nothing left to do. If you didn\u2019t, check your browsers and remove any you don\u2019t know.'
    ),
    seeBrowsers()
  );
}

function showRequestExpired(page: Page): void {
  draw(
    page,
    { title: 'This request expired', ...theirs },
    h(
      'p',
      {},
      'Codes last 15 minutes. Make a new one in the other browser and scan it again.'
    ),
    note('Nothing was authorized.')
  );
}

function showNotOn(page: Page): void {
  draw(
    page,
    { title: 'You can\u2019t authorize browsers yet', ...theirs },
    h(
      'p',
      {},
      'Relik hasn\u2019t turned this on for your address. The other browser can still sign in with email, but private reliks need your key.'
    ),
    note('Nothing was authorized.')
  );
}

/** The approver has no session: sign in without leaving the request. */
function showSignIn(page: Page, intent: Approve): void {
  const passkeyHost = h('div', {
    class: 'passkey-sign-in',
    'data-passkey-sign-in-host': true,
  });
  const email = h('input', {
    type: 'email',
    class: 'compose-input',
    autocomplete: 'username webauthn',
    placeholder: 'you@example.com',
    required: true,
  });
  const send = h(
    'button',
    { type: 'submit', class: 'action' },
    'Email me a code'
  );
  const outcome = h('div', { class: 'dashboard-auth-outcome' });
  const signedIn = (): void => {
    announceVerified();
    void review(page, intent);
  };
  const form = h(
    'form',
    {
      class: 'account-setup',
      onsubmit: (event: Event) => {
        event.preventDefault();
        const address = email.value.trim();
        if (address === '') return;
        send.disabled = true;
        void (async () => {
          try {
            const response = await page.deps.fetch(
              `${page.deps.serviceOrigin}/api/auth/request`,
              {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  email: address,
                  return_to: `${AUTHORIZE_BROWSER_PATH}#a=${intent.enrollmentId}.${intent.fingerprint}`,
                }),
              }
            );
            if (response.status !== 202) {
              setChildren(outcome, 'Request refused. Please try again.');
              return;
            }
            setChildren(
              outcome,
              h(
                'p',
                { class: 'thread-note' },
                `Check ${plainLabel(address)} for a code. Type it here, or open the link in the email.`
              ),
              signInCodeEntry({
                deps: page.deps,
                focus: true,
                onVerified: signedIn,
              })
            );
          } catch {
            setChildren(outcome, 'Network error. Please try again.');
          } finally {
            send.disabled = false;
          }
        })();
      },
    },
    h('label', { class: 'compose-field' }, 'Email address:', email),
    h('p', { class: 'compose-fine' }, DELIVERY_DISCLOSURE),
    send,
    passkeyHost,
    outcome
  );
  draw(
    page,
    { title: 'Sign in to check a request', other: true },
    h(
      'p',
      {},
      'A browser is asking to act as you. Sign in first. Then you see which one, and decide.'
    ),
    form
  );
  if (
    typeof PublicKeyCredential === 'function' &&
    globalThis.isSecureContext !== false
  ) {
    void import('../passkey-sign-in.ts').then(({ mountPasskeySignIn }) => {
      mountPasskeySignIn({
        host: passkeyHost,
        email,
        outcome,
        deps: page.deps,
        onSignedIn: signedIn,
      });
    });
  }
}

const GRANTS = [
  'Open every private relik you can open',
  'Share, change and delete your reliks',
  'Stamp and sign documents as you',
  'Authorize other browsers and approve devices',
];

function ago(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'just now';
  return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
}

/** The approver's question, once the keys are proved to match the link. */
async function review(page: Page, intent: Approve): Promise<void> {
  const session = await readSession(page.deps);
  if (session.kind !== 'verified') return showSignIn(page, intent);
  let enrollment: BrowserEnrollmentJSON;
  let state: IdentityStateJSON;
  try {
    const response = await page.deps.fetch(
      `${page.deps.serviceOrigin}/api/browsers/enrollments/${intent.enrollmentId}`
    );
    if (response.status === 404) return showRequestExpired(page);
    if (!response.ok) throw await requestFailure(response);
    enrollment = (await response.json()) as BrowserEnrollmentJSON;
    if (enrollment.status !== 'pending') return showRequestUsed(page);
    state = await loadIdentityState(page.deps);
  } catch (error) {
    return fail(page, error, {
      review: () => void review(page, intent),
    });
  }
  let browserId: string;
  let kemPublicKey: Uint8Array;
  try {
    kemPublicKey = decodeBase64url(enrollment.kem_public_key);
    browserId = await browserIdOf(
      kemPublicKey,
      decodeBase64url(enrollment.sig_public_key)
    );
  } catch {
    browserId = '';
    kemPublicKey = new Uint8Array();
  }
  if (
    browserId === '' ||
    (await browserFingerprint(browserId)) !== intent.fingerprint
  ) {
    draw(
      page,
      { title: 'Don\u2019t trust this request', ...theirs },
      h(
        'p',
        {},
        'The key Relik holds for this request isn\u2019t the one in the link you opened. Someone may have swapped it.'
      ),
      seeBrowsers(),
      note(
        'Nothing was authorized. Make a new code in the other browser and scan that one. If this happens again, stop and tell the people who run Relik.'
      )
    );
    return;
  }
  if (state.browser_auth === false) return showNotOn(page);
  const label = browserLabel(enrollment.label) || 'A browser';
  if (state.identity === null) {
    draw(
      page,
      {
        title: 'Set up your private-share key first',
        email: session.email,
        other: true,
      },
      h(
        'p',
        {},
        'Authorizing a browser hands it your private-share key, and this address has none yet. Set it up on your dashboard, then scan the code again.'
      ),
      actions(link('Go to your dashboard', '/dashboard'))
    );
    return;
  }
  const expiresAt = enrollment.expires_at;
  const own = isAuthorizedBrowser(page.deps);
  const outcome = h('p', {
    class: 'dash-outcome',
    role: 'status',
    'aria-live': 'polite',
  });
  const approve = h(
    'button',
    { type: 'button', class: 'action primary', 'data-approve-browser': true },
    own ? 'Authorize' : 'Authorize with passkey'
  );
  approve.addEventListener('click', () => {
    void (async () => {
      const restore = waiting(approve, own ? 'Working' : undefined);
      try {
        const tapped = await privateKeysOf(page.deps).attest(page.deps, {
          purpose: 'browser_approve',
          handOffTo: { kind: 'browser', id: browserId, kemPublicKey },
          build: (identityId) => [
            {
              kind: 'browser_cert',
              statement: {
                at: nowMs(page.deps),
                browser_fingerprint: intent.fingerprint,
                browser_id: browserId,
                kem_public_key: enrollment.kem_public_key,
                label: enrollment.label,
                owner_identity_id: identityId,
                sig_public_key: enrollment.sig_public_key,
              },
            },
          ],
        });
        if (tapped.sealed === undefined) {
          throw new PrivateRequestError('identity_bundle_missing', 0);
        }
        await privateApi(
          page.deps,
          'POST',
          `/api/browsers/enrollments/${intent.enrollmentId}/approve`,
          {
            sealed_bundle: tapped.sealed,
            attestation: tapped.bundle,
          } satisfies BrowserApproveRequestJSON
        );
        draw(
          page,
          {
            title: `${label} is authorized`,
            email: session.email,
            other: true,
          },
          h('p', {}, 'Go back to it. It signs in by itself.'),
          seeBrowsers(),
          note(
            'Relik emailed you about it. If this was a mistake, remove it under Browsers on your dashboard.'
          )
        );
      } catch (error) {
        restore();
        if (readField(error, 'code') === 'browser_auth_unavailable') {
          return showNotOn(page);
        }
        // Used or expired while this page sat open: reading it says which.
        if (readField(error, 'code') === 'browser_not_found') {
          return review(page, intent);
        }
        fail(page, error, { outcome });
      }
    })();
  });
  const refuse = button(
    'Don\u2019t authorize',
    () => {
      const left = Math.max(
        1,
        Math.ceil((Date.parse(expiresAt) - nowMs(page.deps)) / 60_000)
      );
      draw(
        page,
        { title: 'Nothing was authorized', email: session.email, other: true },
        h(
          'p',
          {},
          `You can close this page. The code stops working in ${left} minute${left === 1 ? '' : 's'}.`
        ),
        actions(button('Check it again', () => void review(page, intent)))
      );
    },
    false
  );
  draw(
    page,
    {
      title: 'Let this browser act as you?',
      email: session.email,
      other: true,
    },
    h(
      'dl',
      { class: 'facts' },
      h('dt', {}, 'BROWSER'),
      h('dd', {}, `Calls itself ${label}`),
      h('dt', {}, 'ASKED'),
      h(
        'dd',
        {},
        `${ago(nowMs(page.deps) - Date.parse(enrollment.created_at))}, ${UTC.format(new Date(enrollment.created_at))} UTC`
      )
    ),
    ...code(intent.fingerprint),
    h(
      'p',
      { class: 'fp-instruction' },
      'Approve only if that browser is in front of you and shows this code. If someone sent you this link, don\u2019t approve it.'
    ),
    h('p', { class: 'ab-can-lead' }, 'Until you remove it, it can'),
    h('ul', { class: 'ab-can' }, ...GRANTS.map((text) => h('li', {}, text))),
    actions(approve, refuse),
    note('Relik emails you whenever a browser is added.'),
    outcome
  );
}

async function approver(page: Page, intent: Approve): Promise<void> {
  // An authorized browser approves with its own key, so sign it in first. A
  // failure here leaves the ordinary sign-in on screen.
  await ensureBrowserSession(page.deps).catch(() => undefined);
  await review(page, intent);
}

/** Draws the page and runs the flow its fragment names. */
export async function mountAuthorizeBrowser(
  deps: ViewerDeps,
  host: AuthorizeHost = browserHost()
): Promise<void> {
  const intent = parseAuthorizeFragment(deps.takeFragment?.() ?? '');
  deps.stripFragment?.();
  // A second link pasted into this tab changes the fragment only, which loads
  // nothing by itself.
  window.addEventListener?.('hashchange', () => location.reload());

  const side = h('div', { class: 'accession' });
  const card = h('div', { class: 'card', 'aria-live': 'polite' });
  const bar = h(
    'header',
    { class: 'bar' },
    h('div', { class: 'mark' }, WORDMARK),
    h(
      'div',
      { class: 'identity' },
      h('div', { class: 'filename' }, 'Authorize a browser'),
      h('div', { class: 'identity-meta' }, side)
    )
  );
  ensureUploadButton(bar);
  document.body.replaceChildren(
    bar,
    h('main', { class: 'stage ab-stage' }, card)
  );
  const page: Page = { deps, host, side, card, generation: 0 };

  switch (intent.kind) {
    case 'approve':
      return approver(page, intent);
    case 'machine':
      return fromMachine(page, intent);
    case 'done':
      return fromApproval(page, intent.enrollmentId);
    case 'refused':
      return showRefusal(page, intent.code);
    case 'invalid': {
      draw(
        page,
        { title: 'This link isn\u2019t complete', refused: true },
        h(
          'p',
          {},
          'Open the whole link, or make a new code in the browser you want to authorize.'
        ),
        actions(button('Make a code here', () => void startCode(page))),
        note('Nothing was authorized.')
      );
      return;
    }
    default:
      // No fragment: what this browser already is, or a code to scan.
      return startCode(page);
  }
}
