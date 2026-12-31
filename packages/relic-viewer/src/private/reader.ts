/**
 * The private-relic reader: the states a reader moves through before a relic
 * opens, and the open itself. This is a lazy chunk. The shell never imports
 * it, and it carries the private-share copy the shell must not carry.
 *
 * Every state is one `data-for` stage inside `#relic-private`, with the copy
 * and markup from the approved mock. A decision that needs a passkey is one
 * tap, and nothing about the relic reaches a URL, a request body or storage
 * except the public identity, the signatures and the wraps the service holds.
 */

import {
  entryOfFragment,
  isLinkFragment,
  linkUrl,
  MalformedContainerError,
  parseLinkFragment,
  RelicFormatError,
  UnsupportedEnvelopeVersionError,
} from '@relic/format';
import { openContentStore } from '../content.ts';
import { openFolderRelic, openRequestedEntry } from '../folder-relic.ts';
import {
  readSession,
  requestMagicLink,
  type SessionState,
} from '../comments.ts';
import { keylessLink } from '../copy-link.ts';
import {
  icon,
  passkeyFree,
  PrivateApiError,
  privateApi,
} from './fingerprint-input.ts';
import { announceRemoved } from './browser-key.ts';
import { authorizeBrowserOffer } from './browser-marker.ts';
import { readOwnSession } from './own-session.ts';
import { renderPrivateDashboard } from './dashboard-private.ts';
import { openAccessPanel } from './owner-panel.ts';
import {
  describeVersions,
  formatUtcDay,
  versionsPhrase,
} from './access-log.ts';
import {
  claimInvitation,
  inviteVersionKey,
  openInvitation,
  openInvitedVersion,
  type VerifiedInvitation,
} from './invite.ts';
import { listInvites } from './invite-wire.ts';
import { parseInviteFragment } from '@relic/format/private';
import { parseShareFragment } from './direct-share.ts';
import { mountPasskeySignIn } from '../passkey-sign-in.ts';
import {
  normalizeSignInCode,
  SIGN_IN_CODE_FAILED,
  SIGN_IN_CODE_REJECTED,
  signInCodeRateLimitedCopy,
  submitSignInCode,
} from '../sign-in-code.ts';
import {
  deadFromProblem,
  type DeadView,
  type HistoricalVersionState,
  type ReadyView,
  routeContent,
  type ViewerDeps,
} from '../viewer.ts';
import {
  formatFingerprint,
  type IdentityStateJSON,
  LinkBundleError,
  LinkVerificationError,
  type PrivateAccessJSON,
  identityFingerprint,
  parseStatement,
} from '@relic/format/private';
import {
  type LinkSession,
  openSharedLink,
  parseLinkInput,
  type SharedLink,
  startLinkSession,
} from './link-session.ts';
import { forgetLink, recallLink, rememberLink } from './link-vault.ts';
import { signStatement, statementBytes } from '@relic/format/private';
import { type AccessView, loadAccess, requestAccess } from './request.ts';
import {
  makeReplacementPasskey,
  retryIdentityAfterReplacement,
  setUpIdentity,
  type SetupOutcome,
} from './identity.ts';
import {
  fetchAndDecryptVersion,
  InvalidKeyResponseError,
  type OpenedVersion,
  OwnerChangedError,
  pinnedOwnerFor,
  type PinnedOwner,
  RecipientMissingError,
  SealMismatchError,
  TransferError,
  VersionUnavailableError,
  verifyVersionKey,
} from './open.ts';
import {
  NoIdentityError,
  PrfUnavailableError,
  PrivateRequestError,
  nowMs,
  postJson,
  takeResumeKek,
  type UnlockedIdentity,
} from './keys.ts';
import { privateKeysOf } from './ops.ts';
import { openUploadPanel } from './edit-panel.ts';
import {
  forgetRemembered,
  rememberIdentity,
  resumeIdentity,
} from './resume-store.ts';

export interface PrivateReaderMount {
  readonly relicId: string;
  readonly usercontentOrigin: string;
  readonly deps: ViewerDeps;
  readonly renderReady: (
    view: ReadyView,
    relicId: string,
    usercontentOrigin: string,
    deps: ViewerDeps,
    afterRender: (page: HTMLElement, view: ReadyView) => void
  ) => void;
  readonly renderDead: (
    dead: DeadView,
    relicId: string,
    usercontentOrigin: string,
    deps: ViewerDeps,
    cachedPrefix: undefined,
    onRetry: () => void
  ) => void;
}

type ReaderStage =
  | 'signin'
  | 'resuming'
  | 'setup'
  | 'setup-refused'
  | 'replace-offer'
  | 'request'
  | 'requested'
  | 'requested-locked'
  | 'declined'
  | 'unlock'
  | 'grant'
  | 'revoked'
  | 'denied'
  | 'owner-changed'
  | 'seal-mismatch'
  | 'invite-signin'
  | 'invite-key-missing'
  | 'invite-wrong-address'
  | 'invite-claimed'
  | 'invite-expired'
  | 'invite-withdrawn'
  | 'invite-used'
  | 'invite-damaged'
  | 'link-opening'
  | 'link-dead';

/** An open sharing link: the session that carries its proof, and what it verified. */
interface LinkContext {
  readonly secret: Uint8Array;
  readonly session: LinkSession;
  readonly shared: SharedLink;
}

/** The keyless page's way in for someone who holds a link or its 12 words. */
const LINK_ENTRY_HTML = `<details class="disclosure link-entry">
      <summary>I have a link or 12 words</summary>
      <form class="signin-form" data-link-entry>
        <label class="compose-field"><span>Link or key phrase</span><input class="compose-input" type="text" autocomplete="off" spellcheck="false" placeholder="The 12 words, or the whole link" required></label>
        <button type="submit" class="btn">Open</button>
        <p class="card-note" role="status" data-link-entry-note hidden></p>
      </form>
    </details>`;

/** The invitation an invitee reads: its verified key serves the ready view. */
interface InviteContext {
  readonly invitation: VerifiedInvitation;
  readonly currentVersion: number;
}

/** Static copy and markup from the approved mock, one stage per state. */
const STAGES_HTML = `
<div class="stage" data-for="signin">
  <div class="card">
    <h1 class="card-title" tabindex="-1">This relik is private</h1>
    <p class="card-meta">Its link carries no key.</p>
    <div class="card-body">
      <p>Only people the owner lets in can open it. Enter your email address to ask the owner for access.</p>
    </div>
    <div class="signin" id="signin-form">
      <form class="signin-form" id="signin-email-form">
        <label class="compose-field"><span>Email address</span><input class="compose-input" type="email" id="signin-email" autocomplete="email" placeholder="you@example.com" required></label>
        <button type="submit" class="action primary" id="signin-submit">Request access</button>
        <p class="card-fine" id="signin-fine">Relik emails you a code to confirm the address. Then the owner is asked.</p>
      </form>
      <form class="signin-form" id="signin-code-form" hidden>
        <label class="compose-field"><span>Code from the email</span><input class="compose-input code-input" inputmode="numeric" autocomplete="one-time-code" id="signin-code" maxlength="6"></label>
        <button type="submit" class="action primary">Continue</button>
      </form>
      <p class="card-note" id="signin-note" hidden></p>
      <div class="passkey-sign-in" id="signin-passkey-host"></div>
    </div>
    <p class="card-note"><button type="button" class="btn" data-read-only hidden>Just read it</button></p>
    <details class="disclosure">
      <summary>What Relik records about private reliks</summary>
      <blockquote>Relik records who asked for access and who granted it, their email addresses and public keys, and an access log the owner can read. Your identity key is stored encrypted. This browser can remember an unlock while your account has access. <a href="/policy" target="_blank" rel="noopener">Read the full statement.</a></blockquote>
    </details>
    ${LINK_ENTRY_HTML}
  </div>
</div>
<div class="stage" data-for="link-opening" hidden>
  <div class="card">
    <h1 class="card-title" tabindex="-1">Opening this relik</h1>
    <p>Checking your link.</p>
  </div>
</div>
<div class="stage" data-for="link-dead" hidden>
  <div class="card is-refusal">
    <h1 class="card-title" tabindex="-1" data-link-dead-title></h1>
    <p class="card-body" data-link-dead-why></p>
    <div class="signin">
      <form class="signin-form" id="link-dead-form">
        <label class="compose-field"><span>Email address</span><input class="compose-input" type="email" id="link-dead-email" autocomplete="email" placeholder="you@example.com" required></label>
        <button type="submit" class="action primary">Request access</button>
        <p class="card-fine">Relik emails you a code to confirm the address. Then you set up a passkey and the owner is asked.</p>
      </form>
    </div>
    <p class="card-note">Already added by email? <button type="button" class="btn is-small" id="link-dead-passkey">Open with your passkey</button></p>
    <div class="ab-below" data-authorize-offer></div>
  </div>
</div>
<div class="stage" data-for="resuming" hidden>
  <div class="card">
    <h1 class="card-title" tabindex="-1">Checking your access</h1>
    <p data-resuming-note>Opening your remembered unlock in this browser.</p>
  </div>
</div>


<div class="stage" data-for="grant" hidden>
  <div class="card">
    <h1 class="card-title" tabindex="-1">Review access request</h1>
    <p class="card-meta" data-signed-in></p>
    <div id="grant-focus"></div>
  </div>
</div>

<div class="stage" data-for="invite-key-missing" hidden>
  <div class="card is-refusal">
    <h1 class="card-title" tabindex="-1">This invitation link is incomplete</h1>
    <p class="card-body">This invitation link is incomplete. Open the link from the email again.</p>
  </div>
</div>

<div class="stage" data-for="invite-wrong-address" hidden>
  <div class="card is-refusal">
    <h1 class="card-title" tabindex="-1">This invitation doesn't open here</h1>
    <p class="card-meta" data-signed-in></p>
    <p class="card-body">This invitation doesn't open for <span data-invite-address></span>. Sign in with the address it was sent to.</p>
    <div class="card-actions"><button type="button" class="action primary" data-action="invite-signin-again">Sign in with another address</button></div>
  </div>
</div>

<div class="stage" data-for="invite-claimed" hidden>
  <div class="card">
    <h1 class="card-title" tabindex="-1">You kept access</h1>
    <p class="card-meta" data-signed-in></p>
    <p class="fp-caption" id="fp-claimed-caption">Your fingerprint</p>
    <p class="fingerprint" data-fingerprint="invitee" aria-labelledby="fp-claimed-caption"></p>
    <p class="fp-instruction">You'll keep access to <span data-invite-versions-noun>versions</span> <span data-invite-versions></span>. When <span data-invite-owner></span> confirms, you'll also get later versions.</p>
    <div class="card-actions"><button type="button" class="action primary" data-action="invite-open">Open the relik</button></div>
  </div>
</div>

<div class="stage" data-for="invite-expired" hidden>
  <div class="card is-refusal">
    <h1 class="card-title" tabindex="-1">This invitation expired</h1>
    <p class="card-meta" data-signed-in></p>
    <p class="card-body">This invitation expired on <span data-invite-date></span>. Ask <span data-invite-owner></span> to send a new one.</p>
    <div class="card-actions" data-invite-keyed hidden><button type="button" class="action primary" data-action="invite-request">Request access</button></div>
    <p class="card-note" data-invite-keyed hidden>Shown because this address already has a private-share key.</p>
  </div>
</div>

<div class="stage" data-for="invite-withdrawn" hidden>
  <div class="card is-refusal">
    <h1 class="card-title" tabindex="-1">This invitation was withdrawn</h1>
    <p class="card-body"><span data-invite-owner="start"></span> withdrew this invitation.</p>
  </div>
</div>

<div class="stage" data-for="invite-used" hidden>
  <div class="card is-refusal">
    <h1 class="card-title" tabindex="-1">This invitation was already used</h1>
    <p class="card-body">Ask <span data-invite-owner></span> to share with you again if you need access.</p>
  </div>
</div>

<div class="stage" data-for="invite-damaged" hidden>
  <div class="card is-refusal">
    <h1 class="card-title" tabindex="-1">This invitation link doesn't open</h1>
    <p class="card-body">Ask <span data-invite-owner></span> to send it again.</p>
  </div>
</div>

<div class="stage" data-for="setup" hidden>
  <div class="card">
    <h1 class="card-title" tabindex="-1">Set up your private-share key</h1>
    <p class="card-meta" data-signed-in></p>
    <div class="card-body">
      <p>Private reliks are encrypted to each reader's own key. Yours is made in this browser and stored encrypted so that only your passkey, and any browser you later authorize, can open it. Relik never sees it.</p>
      <p>Setting it up takes one tap.</p>
    </div>
    <div class="card-actions">
      <button type="button" class="action primary" data-action="private-setup">Set up with passkey</button>
      <button type="button" class="btn" data-read-only hidden>Just read it</button>
    </div>
    ${LINK_ENTRY_HTML}
  </div>
</div>

<div class="stage" data-for="setup-refused" hidden>
  <div class="card is-refusal">
    <h1 class="card-title" tabindex="-1">This passkey can't hold a key</h1>
    <p class="card-meta" data-signed-in></p>
    <p class="load-bearing">Your passkey provider can't hold a private-share key. Private reliks need a provider or security key that supports the WebAuthn PRF extension.</p>
    <p class="card-note">Nothing was registered. Link and public reliks still open as before.</p>
  </div>
</div>

<div class="stage" data-for="replace-offer" hidden>
  <div class="card is-quiet">
    <h1 class="card-title" tabindex="-1">Make a replacement passkey</h1>
    <p class="card-meta" data-signed-in></p>
    <p class="load-bearing">This passkey was made before private shares existed and can't hold your key. Make a replacement passkey on this device?</p>
    <div class="card-actions">
      <button type="button" class="action primary" data-action="private-replace-passkey">Make a replacement passkey</button>
      <button type="button" class="btn" id="replace-not-now">Not now</button>
    </div>
    <p class="card-note">Your passkey provider asks before it saves the new one. Nothing is registered with Relik until it can hold your key.</p>
  </div>
</div>

<div class="stage" data-for="request" hidden>
  <div class="card">
    <h1 class="card-title" tabindex="-1">Ask the owner for access</h1>
    <p class="card-meta" data-signed-in></p>
    <div class="card-body">
      <p>Relik emails the owner your address and your fingerprint, with a link to let you in.</p>
      <p>You'll see the same fingerprint on the next screen. Nobody needs to call you.</p>
    </div>
    <div class="card-actions">
      <button type="button" class="action primary" data-action="private-request">Request access</button>
    </div>
    <p class="card-note" data-request-how>Asking signs the request with your passkey: one tap.</p>
    <div class="ab-below" data-authorize-offer></div>
    ${LINK_ENTRY_HTML}
  </div>
</div>

<div class="stage" data-for="requested" hidden>
  <div class="card">
    <h1 class="card-title" tabindex="-1">Request sent</h1>
    <p class="card-meta" data-signed-in></p>
    <p class="fp-caption" id="fp-mine-caption">Your fingerprint</p>
    <p class="fingerprint" data-fingerprint="mine" aria-labelledby="fp-mine-caption"></p>
    <p class="fp-instruction">The owner sees your email and this fingerprint in the email Relik sends them, and can grant you access from there. You don't need to call anyone.</p>
    <p class="card-note" data-request-note></p>
  </div>
</div>

<div class="stage" data-for="requested-locked" hidden>
  <div class="card">
    <h1 class="card-title" tabindex="-1">Request sent</h1>
    <p class="card-meta" data-signed-in></p>
    <div class="card-body">
      <p data-locked-note>Your fingerprint shows here once your passkey unlocks it in this browser. The owner sees it in the email Relik sends them.</p>
    </div>
    <div class="card-actions">
      <button type="button" class="action primary" data-action="private-unlock-requested">Unlock with passkey</button>
    </div>
    <div class="ab-below" data-authorize-offer></div>
  </div>
</div>

<div class="stage" data-for="declined" hidden>
  <div class="card is-refusal">
    <h1 class="card-title" tabindex="-1">The owner declined your request</h1>
    <p class="card-meta" data-signed-in></p>
    <p>Relik won't open this relik for you. If you think that's a mistake, contact the person who shared it.</p>
  </div>
</div>

<div class="stage" data-for="unlock" hidden>
  <div class="card">
    <h1 class="card-title" tabindex="-1">You have access</h1>
    <p class="card-meta" data-signed-in data-expiry></p>
    <p data-unlock-note>Your passkey unlocks your key in this browser. The relik is decrypted here; the key never leaves.</p>
    <p data-remember-note>This browser can remember the unlock while you're signed in and still have access. Clearing site data removes it. Actions like granting access still need your passkey.</p>
    <div class="card-actions">
      <button type="button" class="action primary" data-action="private-unlock">Unlock with passkey</button>
    </div>
    <div class="ab-below" data-authorize-offer></div>
  </div>
</div>

<div class="stage" data-for="revoked" hidden>
  <div class="card is-refusal">
    <h1 class="card-title" tabindex="-1">Your access was removed</h1>
    <p class="card-meta" data-signed-in></p>
    <p>The owner removed your access to this relik. Relik no longer serves it to you, and the keys it held for you are deleted.</p>
  </div>
</div>

<div class="stage" data-for="denied" hidden>
  <div class="card is-refusal">
    <h1 class="card-title" tabindex="-1">You don't have access to this relik</h1>
    <p class="card-meta" data-signed-in></p>
    <p>Relik won't serve this relik to this address. If the owner shared it with a different one, sign in with that address instead.</p>
    <div class="card-actions">
      <button type="button" class="btn" id="denied-switch">Sign in with another address</button>
    </div>
  </div>
</div>

<div class="stage" data-for="owner-changed" hidden>
  <div class="card is-refusal">
    <h1 class="card-title" tabindex="-1">Relik won't open this relik</h1>
    <p class="card-meta" data-signed-in></p>
    <p class="load-bearing">The owner's key for this relik isn't the one you saw when you first opened it. Relik won't open it. Contact the person who shared it.</p>
    <div class="dash-grid">
      <div>
        <p class="fp-caption" data-first-seen-caption></p>
        <p class="fingerprint is-small" data-fingerprint="first-seen"></p>
      </div>
      <div>
        <p class="fp-caption">Reported now</p>
        <p class="fingerprint is-small is-foreign" data-fingerprint="reported"></p>
      </div>
    </div>
  </div>
</div>

<div class="stage" data-for="seal-mismatch" hidden>
  <div class="card is-refusal">
    <h1 class="card-title" tabindex="-1">Relik won't show this version</h1>
    <p class="card-meta" data-version-meta></p>
    <p class="load-bearing">This version doesn't match the owner's signature. Relik won't show it.</p>
    <p class="card-note">Nothing from it was displayed. Tell the person who shared it, so they can check what was published.</p>
  </div>
</div>`;

const COPY_SIGNED_IN = 'Signed in as';
const COPY_GENERIC_FAILURE = 'Something went wrong reaching the service.';

/** What the reader sees when the browser refuses a passkey step, by the code the ceremony raised. */
const CEREMONY_COPY: Readonly<Record<string, string>> = {
  passkey_exists:
    'This device already has a passkey for Relik. Use it, or choose a different one.',
  passkey_security: 'Your browser blocked the passkey step on this page.',
  passkey_failed:
    'Your browser could not finish the passkey step. Try again, or use another browser or a security key.',
};
const COPY_REQUEST_SENT = 'When the owner lets you in, Relik emails';
const COPY_REQUEST_SENT_TAIL = 'Open that link and confirm with your passkey.';
const COPY_SEAL_DETAIL =
  "This version doesn't match the owner's signature. Relik won't show it.";

/** The element a stage or the host must contain, or the reader fails loudly. */
function required<T extends Element>(scope: ParentNode, selector: string): T {
  const found = scope.querySelector<T>(selector);
  if (found === null) throw new Error(`missing ${selector}`);
  return found;
}

/** A fingerprint's display groups become spans of text, never markup. */
function setFingerprint(target: Element, display: string): void {
  const groups = display.split(' ').map((group) => {
    const span = document.createElement('span');
    span.textContent = group;
    return span;
  });
  target.replaceChildren(
    ...groups.flatMap((span, index) => (index === 0 ? [span] : [' ', span]))
  );
}

function dayLabel(ms: number): string {
  return new Date(ms).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

function expiryLabel(iso: string): string {
  return dayLabel(Date.parse(iso));
}

/** The button shows a wait, then restores what it said. */
function waiting(button: HTMLButtonElement): () => void {
  const original = [...button.childNodes];
  button.disabled = true;
  button.setAttribute('data-waiting', '');
  button.textContent = 'Waiting for your passkey';
  return () => {
    button.disabled = false;
    button.removeAttribute('data-waiting');
    button.replaceChildren(...original);
  };
}

function isUnauthenticated(error: unknown): boolean {
  return error instanceof PrivateRequestError && error.status === 401;
}

/** Throws when a key is needed without an unlocked identity. */
function requireIdentity(
  identity: UnlockedIdentity | undefined
): UnlockedIdentity {
  if (identity === undefined) throw new NoIdentityError('identity_required');
  return identity;
}

/** Why a link is dead, when the failure says it is. */
function linkCode(error: unknown): string | undefined {
  if (
    error instanceof PrivateRequestError ||
    error instanceof VersionUnavailableError
  ) {
    return error.code === 'link_revoked' ||
      error.code === 'link_expired' ||
      error.code === 'link_not_found'
      ? error.code
      : undefined;
  }
  if (error instanceof LinkVerificationError) {
    if (error.check === 'revoked') return 'link_revoked';
    if (error.check === 'expired') return 'link_expired';
  }
  return undefined;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** What a version switch says when the version would not open. */
function unavailableVersion(error: unknown): HistoricalVersionState {
  const code = linkCode(error);
  if (code !== undefined) {
    return {
      kind: 'unavailable',
      code,
      detail:
        code === 'link_expired'
          ? 'This link expired.'
          : 'This link no longer opens this relik.',
    };
  }
  if (error instanceof SealMismatchError) {
    return {
      kind: 'unavailable',
      code: 'seal_mismatch',
      detail: COPY_SEAL_DETAIL,
    };
  }
  if (error instanceof UnsupportedEnvelopeVersionError) {
    return {
      kind: 'unavailable',
      code: 'unsupported_format',
      detail: 'Reload this page to get the current viewer.',
    };
  }
  if (error instanceof MalformedContainerError) {
    return {
      kind: 'unavailable',
      code: 'malformed_container',
      detail:
        'Its file list is damaged or names a file in a way Relik does not accept.',
    };
  }
  if (error instanceof VersionUnavailableError) {
    const dead = deadFromProblem(error.code);
    return { kind: 'unavailable', code: dead.code, detail: dead.detail };
  }
  return {
    kind: 'unavailable',
    code: 'version_unavailable',
    detail: COPY_GENERIC_FAILURE,
  };
}

class PrivateReader {
  private readonly host: HTMLElement;
  private email: string | undefined;
  private identityState: IdentityStateJSON | undefined;
  private access: AccessView | undefined;
  private identity: UnlockedIdentity | undefined;
  private readonly keyPromises = new Map<number, Promise<Uint8Array>>();
  private pendingVersion = 0;
  private panelHost: HTMLElement | undefined;
  private requestCount: HTMLElement | undefined;
  private detached = false;
  private keepPending = false;
  private keepButton: HTMLButtonElement | undefined;
  private sharePrefill: readonly string[] = [];
  private inviteRef:
    | { readonly inviteId: string; readonly d: Uint8Array | undefined }
    | undefined;
  private invitation: VerifiedInvitation | undefined;
  private verifiedAt: number | undefined;
  /**
   * A link to open by: from the address bar, the paste box, or this browser's
   * memory. Held until the link proves dead or the reader chooses their own
   * access instead.
   */
  private linkRef:
    | {
        /** Undefined for a fragment that is not a link at all. */
        readonly secret: Uint8Array | undefined;
        readonly pasted?: boolean;
      }
    | undefined;
  private readonly linkKeys = new Map<number, Promise<Uint8Array>>();
  /** The file a link named. It left the address bar with the secret. */
  private linkEntry: string | undefined;
  /** Upload was asked for before the reader had signed in or set up a key. */
  private pendingUpload = false;
  /** An authorized browser signed itself in: nothing here asks for a tap. */
  private own = false;
  /** The owner's panel the address names, opened over the relik once shown. */
  private openPanelOnReady = false;

  constructor(private mount: PrivateReaderMount) {
    this.host = document.createElement('section');
    this.host.id = 'relic-private';
    this.host.setAttribute('aria-label', 'Private relik');
    this.host.innerHTML = STAGES_HTML;
  }

  async start(): Promise<void> {
    const url = new URL(this.mount.deps.locationHref);
    const inviteId = url.searchParams.get('invite');
    if (inviteId !== null) {
      // The invite key is read once out of the fragment, then the fragment is gone.
      this.inviteRef = { inviteId, d: parseInviteFragment(url.hash.slice(1)) };
      this.mount.deps.stripFragment?.();
    } else if (
      url.searchParams.get('access') === 'share' &&
      url.hash.startsWith('#to=')
    ) {
      this.sharePrefill = parseShareFragment(url.hash);
      this.mount.deps.stripFragment?.();
    } else if (isLinkFragment(url.hash)) {
      this.takeLinkFragment(url);
    }
    const reauthorizeBfcache =
      document.getElementById('relic-root')?.dataset[
        'privateBfcacheReauthorization'
      ] === 'true';
    document.body.replaceChildren(this.host);
    this.wire();
    if (reauthorizeBfcache && typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => {
        document.documentElement.style.visibility = 'hidden';
      });
      window.addEventListener('pageshow', (event) => {
        if (!event.persisted) return;
        if (this.inviteRef === undefined && this.linkRef === undefined) {
          window.location.reload();
          return;
        }
        // The invitation or link secret is only in this page's memory. Keep the
        // restored document hidden until the service has checked it again.
        this.show('resuming');
        void this.route()
          .catch((error: unknown) => this.failure(error))
          .finally(() => {
            document.documentElement.style.visibility = '';
          });
      });
    }
    if (inviteId === null && this.linkRef === undefined) {
      await this.recallRememberedLink(url);
    }
    await this.route();
  }

  /**
   * The link secret is read once out of the address bar, then it is gone:
   * from the bar, and from the address this page passes on.
   */
  private takeLinkFragment(url: URL): void {
    let secret: Uint8Array | undefined;
    try {
      ({ secret, entry: this.linkEntry } = parseLinkFragment(url.hash));
    } catch (error) {
      if (!(error instanceof RelicFormatError)) throw error;
    }
    this.linkRef = { secret };
    this.mount.deps.stripFragment?.();
    this.mount = {
      ...this.mount,
      deps: { ...this.mount.deps, locationHref: keylessLink(url.href) },
    };
  }

  /**
   * A reload of the keyless address opens by the link this browser used last,
   * unless the signed-in reader has access of their own.
   */
  private async recallRememberedLink(url: URL): Promise<void> {
    if (url.searchParams.has('access')) return;
    if (url.hash !== '' && !url.hash.startsWith('#/')) return;
    const remembered = recallLink(this.mount.relicId);
    if (remembered === undefined) return;
    try {
      const session = await this.readSession();
      if (session.kind === 'verified') {
        const state = await privateKeysOf(this.mount.deps).loadIdentityState(
          this.mount.deps
        );
        if (state.identity !== null) {
          const { role } = await loadAccess(
            this.mount.deps,
            this.mount.relicId
          );
          if (
            role === 'owner' ||
            role === 'grantee' ||
            role === 'invited' ||
            role === 'recovery'
          ) {
            return;
          }
        }
      }
    } catch {
      // Not knowing their own standing leaves the link, which the service checks.
    }
    this.linkRef = { secret: remembered.secret };
  }

  /** Once claimed, the ordinary keyless link is the recoverable history entry. */
  private finishInvitation(): void {
    this.inviteRef = undefined;
    this.invitation = undefined;
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.delete('invite');
      url.hash = '';
      window.history.replaceState(window.history.state, '', url.toString());
    }
  }

  /** Forget only the identity established for this session. */
  private forgetCurrent(): void {
    const identityId = this.identityState?.identity?.identity_id;
    if (identityId !== undefined) {
      void forgetRemembered(this.mount.relicId, identityId).catch(() => {});
    }
  }

  private stage(stage: ReaderStage): HTMLElement {
    return required<HTMLElement>(this.host, `[data-for="${stage}"]`);
  }

  private async readSession(): Promise<SessionState> {
    const { session, own } = await readOwnSession(this.mount.deps);
    this.own = own;
    return session;
  }

  /** Words for the stages of an authorized browser, which has no passkey. */
  private sayWithoutPasskey(): void {
    const say = (selector: string, text: string): void => {
      const element = this.host.querySelector<HTMLElement>(selector);
      if (element) element.textContent = text;
    };
    say('[data-resuming-note]', 'Opening it with this browser\u2019s key.');
    say('#link-dead-passkey', 'Open it now');
    say('[data-request-how]', 'This browser\u2019s key signs the request.');
    say(
      '[data-locked-note]',
      'Your fingerprint shows here once this browser\u2019s key opens it. The owner sees it in the email Relik sends them.'
    );
    say('[data-action="private-unlock-requested"]', 'Show my fingerprint');
    say(
      '[data-unlock-note]',
      'This browser\u2019s key opens the relik here. It is decrypted in this browser; the key never leaves.'
    );
    say('[data-remember-note]', '');
    say('[data-action="private-unlock"]', 'Open this relik');
  }

  /** "Authorize this browser", on a stage that asks for a passkey. */
  private offerAuthorizing(stage: ReaderStage): void {
    const slot = this.stage(stage).querySelector<HTMLElement>(
      '[data-authorize-offer]'
    );
    if (!slot) return;
    const useful =
      !passkeyFree(this.mount.deps) &&
      // Signed out, the service has not said whether it has the feature.
      (stage === 'link-dead' || this.identityState?.browser_auth === true);
    slot.replaceChildren(...(useful ? [authorizeBrowserOffer()] : []));
  }

  private show(stage: ReaderStage): void {
    // The ready view replaced the page, so a stage shown after it puts the host back.
    if (this.detached) {
      this.detached = false;
      document.body.replaceChildren(this.host);
    }
    for (const note of this.host.querySelectorAll('.ceremony-note')) {
      note.remove();
    }
    this.host.setAttribute('data-private-state', stage);
    if (this.own) this.sayWithoutPasskey();
    this.offerAuthorizing(stage);
    for (const element of this.host.querySelectorAll<HTMLElement>(
      ':scope > [data-for]'
    )) {
      element.hidden = element.dataset['for'] !== stage;
    }
    for (const element of this.host.querySelectorAll('[data-signed-in]')) {
      element.textContent =
        this.email === undefined ? '' : `${COPY_SIGNED_IN} ${this.email}`;
    }
    this.stage(stage).querySelector<HTMLElement>('[tabindex="-1"]')?.focus({
      preventScroll: true,
    });
  }

  private wire(): void {
    const action = (name: string, run: () => Promise<void>): void => {
      const button = required<HTMLButtonElement>(
        this.host,
        `[data-action="${name}"]`
      );
      button.addEventListener('click', () => {
        const done = waiting(button);
        void run().finally(done);
      });
    };
    action('private-setup', () => this.setup());
    action('private-replace-passkey', () => this.replacePasskey());
    action('private-request', () => this.request());
    action('private-unlock', () => this.unlockAndOpen());
    action('private-unlock-requested', () => this.unlockRequested());
    action('invite-open', () => this.route());
    action('invite-request', () => this.request());
    action('invite-signin-again', async () => {
      this.email = undefined;
      this.mountSignIn();
      this.showInviteSignIn();
    });

    required<HTMLButtonElement>(this.host, '#replace-not-now').addEventListener(
      'click',
      () => this.show('setup-refused')
    );
    required<HTMLButtonElement>(this.host, '#denied-switch').addEventListener(
      'click',
      () => this.show('signin')
    );
    for (const button of this.host.querySelectorAll('[data-read-only]')) {
      button.addEventListener('click', () => {
        this.pendingUpload = false;
        void this.route();
      });
    }
    for (const form of this.host.querySelectorAll<HTMLFormElement>(
      '[data-link-entry]'
    )) {
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        void this.openTypedLink(form);
      });
    }
    required<HTMLFormElement>(this.host, '#link-dead-form').addEventListener(
      'submit',
      (event) => {
        event.preventDefault();
        const address = required<HTMLInputElement>(
          this.host,
          '#link-dead-email'
        );
        void this.requestFromDeadLink(address.value);
      }
    );
    required<HTMLButtonElement>(
      this.host,
      '#link-dead-passkey'
    ).addEventListener('click', () => void this.route());

    required<HTMLFormElement>(this.host, '#signin-email-form').addEventListener(
      'submit',
      (event) => {
        event.preventDefault();
        const address = required<HTMLInputElement>(this.host, '#signin-email');
        void this.emailCode(address.value);
      }
    );
    required<HTMLFormElement>(this.host, '#signin-code-form').addEventListener(
      'submit',
      (event) => {
        event.preventDefault();
        const code = required<HTMLInputElement>(this.host, '#signin-code');
        void this.signInWithCode(code.value);
      }
    );
  }

  private signInNote(text: string): void {
    const note = required<HTMLElement>(this.host, '#signin-note');
    note.textContent = text;
    note.hidden = text === '';
  }

  private async emailCode(address: string): Promise<void> {
    const result = await requestMagicLink(
      this.mount.relicId,
      address,
      this.mount.deps
    );
    if (result.kind === 'refused') {
      this.signInNote(result.refusal.detail);
      return;
    }
    required<HTMLFormElement>(this.host, '#signin-code-form').hidden = false;
    required<HTMLInputElement>(this.host, '#signin-code').focus();
  }

  private async signInWithCode(raw: string): Promise<void> {
    const result = await submitSignInCode(
      normalizeSignInCode(raw),
      this.mount.deps
    );
    if (result.kind === 'verified') {
      this.signInNote('');
      this.verifiedAt = nowMs(this.mount.deps);
      await this.route();
    } else if (result.kind === 'rate_limited') {
      this.signInNote(signInCodeRateLimitedCopy(result.retryAfterSeconds));
    } else if (result.kind === 'rejected') {
      this.signInNote(SIGN_IN_CODE_REJECTED);
    } else {
      this.signInNote(SIGN_IN_CODE_FAILED);
    }
  }

  /** Decides which stage the reader is in, from the session and the service. */
  async route(ignoreOwnerDestination = false): Promise<void> {
    if (this.inviteRef !== undefined) {
      await this.routeInvite();
      return;
    }
    if (this.linkRef !== undefined) {
      await this.openByLink();
      return;
    }
    const session = await this.readSession();
    if (session.kind !== 'verified') {
      this.email = undefined;
      this.mountSignIn();
      this.signInCopy(false);
      this.show('signin');
      return;
    }
    this.email = session.email;
    this.identityState = undefined;
    try {
      this.identityState = await privateKeysOf(
        this.mount.deps
      ).loadIdentityState(this.mount.deps);
      if (this.identityState.identity === null) {
        this.show('setup');
        return;
      }
      this.access = await loadAccess(this.mount.deps, this.mount.relicId);
    } catch (error) {
      if (isUnauthenticated(error)) {
        this.mountSignIn();
        this.show('signin');
        return;
      }
      if (
        error instanceof PrivateRequestError &&
        (error.code === 'private_access_denied' ||
          error.code === 'relic_removed' ||
          error.code === 'relic_not_found' ||
          error.code === 'relic_expired')
      ) {
        this.forgetCurrent();
      }
      this.failure(error);
      return;
    }
    const access = this.access;
    if (
      access.role === 'revoked' ||
      access.role === 'declined' ||
      access.role === 'none'
    ) {
      this.forgetCurrent();
      this.routeAccess(access);
      return;
    }
    const asked = new URL(this.mount.deps.locationHref).searchParams;
    const destination = asked.get('access');
    if (access.role === 'requested') {
      if (!this.own) {
        this.routeAccess(access);
        return;
      }
      this.show('resuming');
      await this.unlockRequested();
      return;
    }
    if (
      !ignoreOwnerDestination &&
      access.role === 'owner' &&
      (destination === 'requests' ||
        destination === 'share' ||
        destination === 'invites')
    ) {
      // The request mail's card is the one thing to do there, and needs no key.
      if (!this.own || (destination === 'requests' && asked.has('grant'))) {
        this.routeAccess(access);
        return;
      }
      this.openPanelOnReady = true;
    }
    if (this.own && Math.max(0, ...access.readableVersions) > 0) {
      // No tap and nothing to remember: the browser's own key opens it.
      this.show('resuming');
      await this.unlockAndOpen();
      return;
    }
    await this.resumeAuthorized(() =>
      this.routeAccess(access, !ignoreOwnerDestination)
    );
  }

  private async resumeAuthorized(
    onMissing: () => void,
    allowRefresh = true
  ): Promise<void> {
    const access = this.access;
    const state = this.identityState;
    const version =
      access === undefined ? 0 : Math.max(0, ...access.readableVersions);
    if (state === undefined || version === 0) {
      onMissing();
      return;
    }
    this.show('resuming');
    try {
      const identity = await resumeIdentity(
        this.mount.deps,
        this.mount.relicId,
        version,
        state
      );
      if (identity === undefined) {
        onMissing();
        return;
      }
      this.identity = identity;
      await this.openSealed(identity);
    } catch (error) {
      if (isUnauthenticated(error)) {
        this.failure(error);
        return;
      }
      const code =
        error instanceof PrivateRequestError ||
        error instanceof VersionUnavailableError
          ? error.code
          : undefined;
      if (
        allowRefresh &&
        (code === 'version_deleted' || code === 'private_access_denied')
      ) {
        try {
          const refreshed = await loadAccess(
            this.mount.deps,
            this.mount.relicId
          );
          this.access = refreshed;
          if (
            refreshed.role === 'revoked' ||
            refreshed.role === 'declined' ||
            refreshed.role === 'none'
          ) {
            this.forgetCurrent();
            this.routeAccess(refreshed);
            return;
          }
          const next = Math.max(0, ...refreshed.readableVersions);
          if (next > 0 && next !== version) {
            await this.resumeAuthorized(
              () => this.routeAccess(refreshed),
              false
            );
            return;
          }
          if (next === 0 && code === 'version_deleted') {
            this.showDead({
              headline: 'This version is no longer available',
              detail: 'Ask the owner to share another version.',
              action: 'none',
              code: 'version_deleted',
            });
            return;
          }
        } catch (refreshError) {
          this.failure(refreshError);
          return;
        }
      }
      if (
        code === 'relic_removed' ||
        code === 'relic_not_found' ||
        code === 'relic_expired'
      ) {
        this.forgetCurrent();
      }
      this.failure(error);
    }
  }

  private routeAccess(access: AccessView, prepareOwner = true): void {
    switch (access.role) {
      case 'revoked':
        this.show('revoked');
        return;
      case 'declined':
        this.show('declined');
        return;
      case 'requested':
        this.show('requested-locked');
        return;
      case 'none':
        this.show('request');
        return;
      case 'owner':
      case 'grantee':
      case 'invited':
      case 'recovery':
        this.show('unlock');
        if (prepareOwner) this.prepareOwner();
        required<HTMLElement>(
          this.stage('unlock'),
          '[data-expiry]'
        ).textContent = `${COPY_SIGNED_IN} ${this.email ?? ''}${
          access.expiresAt === null
            ? ''
            : ` · expires ${expiryLabel(access.expiresAt)}`
        }`;
        return;
    }
  }

  /** A link, or its 12 words, typed into the keyless page. */
  private async openTypedLink(form: HTMLFormElement): Promise<void> {
    const input = required<HTMLInputElement>(form, 'input');
    const note = required<HTMLElement>(form, '[data-link-entry-note]');
    const typed = await parseLinkInput(input.value, this.mount.relicId);
    if (typed.kind !== 'link') {
      note.textContent =
        typed.kind === 'other_relic'
          ? 'That link is for another relik.'
          : 'That is not a link or 12 words for this relik.';
      note.hidden = false;
      return;
    }
    note.hidden = true;
    // The secret stays in this page's memory, not in a form field.
    input.value = '';
    this.linkEntry = typed.entry;
    this.linkRef = { secret: typed.secret, pasted: true };
    await this.route();
  }

  /** Open the relik as the link allows, with no identity and no passkey. */
  private async openByLink(): Promise<void> {
    const ref = this.linkRef;
    if (ref === undefined) return;
    const { relicId } = this.mount;
    const remembered = recallLink(relicId);
    if (ref.secret === undefined) {
      this.linkRef = undefined;
      await this.showDeadLink('link_not_found', null);
      return;
    }
    this.show('link-opening');
    this.linkKeys.clear();
    try {
      const session = await startLinkSession(
        this.mount.deps,
        relicId,
        ref.secret
      );
      const shared = await openSharedLink(session, relicId);
      rememberLink(relicId, {
        secret: ref.secret,
        linkExpiresAt: shared.linkExpiresAt,
      });
      const link: LinkContext = { secret: ref.secret, session, shared };
      const target = Math.max(
        0,
        ...shared.readableVersions.filter(
          (version) => version <= shared.currentVersion
        )
      );
      if (target === 0) {
        this.showDead(deadFromProblem('relic_not_yet_published'));
        return;
      }
      this.pendingVersion = target;
      const opened = await fetchAndDecryptVersion(
        session.deps,
        relicId,
        target,
        undefined,
        shared.opener
      );
      this.mountReady(
        await this.readyView(opened, target, undefined, undefined, link),
        (page) => this.decorateLink(page, link),
        session.deps
      );
      if (this.pendingUpload) await this.startUpload(link, false);
    } catch (error) {
      const code = linkCode(error);
      if (code !== undefined) {
        forgetLink(relicId);
        this.linkRef = undefined;
        if (code === 'link_not_found' && ref.pasted === true) {
          await this.route();
          this.noteCurrent(
            'That link or phrase does not open this relik. Check it and try again.'
          );
          return;
        }
        await this.showDeadLink(
          code,
          // The date is the remembered link's only when it is this link.
          remembered !== undefined && sameBytes(remembered.secret, ref.secret)
            ? remembered.linkExpiresAt
            : null
        );
        return;
      }
      if (
        error instanceof LinkVerificationError ||
        error instanceof LinkBundleError ||
        error instanceof InvalidKeyResponseError
      ) {
        // Nothing the service says about this link can be trusted.
        this.failure(new SealMismatchError('link'));
        return;
      }
      this.failure(error);
    }
  }

  /** The strip of a view a link opened: what the link lets its holder do. */
  private decorateLink(page: HTMLElement, link: LinkContext): void {
    const { level, edits } = link.shared;
    const editable = level === 'edit' && edits;
    const strip = document.createElement('div');
    strip.className = 'private-strip';
    strip.id = 'ready-strip';
    const who = document.createElement('span');
    const label = document.createElement('strong');
    label.textContent = 'Private.';
    who.append(
      label,
      ` You opened this with a link that lets you ${
        level === 'view' ? 'view' : editable ? 'edit' : 'comment'
      }.`
    );
    if (editable && this.identity === undefined) {
      const needs = document.createElement('span');
      needs.setAttribute('data-edit-needs', '');
      needs.textContent =
        ' To upload a new version, confirm your email address and set up a passkey.';
      who.append(needs);
    }
    strip.append(who);
    const bar = page.querySelector<HTMLElement>('.bar');
    if (bar === null) page.prepend(strip);
    else bar.after(strip);
    if (editable) this.attachUploadControl(page, link);
  }

  /** "Upload new version" on the relik's taskbar. */
  private attachUploadControl(
    page: HTMLElement,
    link: LinkContext | undefined
  ): void {
    const bar = page.querySelector<HTMLElement>('.bar');
    if (bar === null) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'action action-new-version';
    button.setAttribute('data-band-extra', '');
    button.setAttribute('data-action', 'upload-version');
    button.title = 'Upload new version';
    const label = document.createElement('span');
    label.textContent = 'Upload new version';
    button.append(icon('version'), label);
    button.addEventListener('click', () => {
      void this.startUpload(link, true);
    });
    bar.append(button);
  }

  /**
   * Upload new version: sign in, set up or unlock a key, join the link when
   * editing by one, then the panel. `tapped` is false when the page resumes a
   * request on its own, where a passkey prompt would have no gesture behind it.
   */
  private async startUpload(
    link: LinkContext | undefined,
    tapped: boolean
  ): Promise<void> {
    this.pendingUpload = false;
    const deps = link?.session.deps ?? this.mount.deps;
    const { relicId } = this.mount;
    const base = link?.shared.currentVersion ?? this.access?.currentVersion;
    if (base === undefined) return;
    try {
      let identity = this.identity;
      if (identity === undefined) {
        const session = await this.readSession();
        if (session.kind !== 'verified') {
          this.pendingUpload = true;
          this.email = undefined;
          this.mountSignIn();
          this.signInCopy(false, true);
          this.show('signin');
          return;
        }
        this.email = session.email;
        const keys = privateKeysOf(this.mount.deps);
        const state = await keys.loadIdentityState(this.mount.deps);
        if (state.identity === null) {
          this.pendingUpload = true;
          this.setupToUpload();
          this.show('setup');
          return;
        }
        this.identityState = state;
        // A passkey prompt needs a gesture behind it; a browser key does not.
        if (!tapped && !this.own) return;
        identity = await keys.unlock(this.mount.deps, state);
        this.identity = identity;
      }
      const ownerId =
        link?.shared.opener.ownerId ??
        (this.access?.role === 'owner'
          ? identity.identityId
          : pinnedOwnerFor(relicId)?.identityId);
      if (ownerId === undefined) return;
      if (link !== undefined && identity.identityId !== ownerId) {
        await this.joinLink(link, identity);
      }
      // Signed in with a key now, so the notice stops asking for both.
      document.querySelector('[data-edit-needs]')?.remove();
      const host = this.attachPanelHost();
      openUploadPanel(host, {
        relicId,
        deps,
        identity,
        ownerId,
        baseVersion: base,
        onClose: (published) => {
          // The Access control renders into the same host.
          this.attachPanelHost();
          if (published) void this.readPublished(link, identity);
        },
      });
    } catch (error) {
      if (link !== undefined && linkCode(error) !== undefined) {
        await this.route();
        return;
      }
      this.failure(error);
    }
  }

  /** The setup card, worded for someone setting up a passkey to edit. */
  private setupToUpload(): void {
    const stage = this.stage('setup');
    required<HTMLElement>(stage, '.card-title').textContent =
      'Set up a passkey to edit';
    required<HTMLElement>(stage, '.card-body p').textContent =
      'Your passkey protects a key made in this browser. It signs each version you upload, so everyone who opens it can check it came from you. Relik never sees the key.';
    required<HTMLElement>(stage, '.link-entry').hidden = true;
    required<HTMLElement>(stage, '[data-read-only]').hidden = false;
  }

  /** Both the link's key and the identity sign the join. */
  private async joinLink(
    link: LinkContext,
    identity: UnlockedIdentity
  ): Promise<void> {
    const { relicId } = this.mount;
    const statement = parseStatement('link_join', {
      at: nowMs(this.mount.deps),
      identity_id: identity.identityId,
      link_id: link.session.linkId,
      relic_id: relicId,
    });
    const bytes = statementBytes('link_join', statement);
    await postJson(
      link.session.deps,
      `/api/relics/${encodeURIComponent(relicId)}/links/${encodeURIComponent(link.session.linkId)}/join`,
      {
        statement: { ...statement },
        link_signature: await signStatement(
          (data) => link.shared.sign(data),
          bytes
        ),
        identity_signature: await signStatement(
          (data) => identity.sign(data),
          bytes
        ),
      }
    );
  }

  /** Reopen at the version just published. */
  private async readPublished(
    link: LinkContext | undefined,
    identity: UnlockedIdentity
  ): Promise<void> {
    try {
      if (link !== undefined) {
        await this.openByLink();
        return;
      }
      this.access = await loadAccess(this.mount.deps, this.mount.relicId);
      await this.openSealed(identity);
    } catch (error) {
      this.failure(error);
    }
  }

  /** The card for a link that no longer opens the relik, with a way to ask. */
  private async showDeadLink(
    code: string,
    linkExpiresAt: number | null
  ): Promise<void> {
    const stage = this.stage('link-dead');
    const title = required<HTMLElement>(stage, '[data-link-dead-title]');
    const why = required<HTMLElement>(stage, '[data-link-dead-why]');
    const ask = 'You can ask the owner to let you in.';
    if (code === 'link_revoked') {
      title.textContent = 'This link was turned off';
      why.textContent = `The owner turned it off, so it no longer opens this relik. ${ask}`;
    } else if (code === 'link_expired') {
      title.textContent = 'This link expired';
      why.textContent = `${
        linkExpiresAt === null
          ? 'It has stopped working'
          : `It stopped working on ${formatUtcDay(new Date(linkExpiresAt).toISOString())}`
      }. ${ask}`;
    } else {
      title.textContent = 'This link does not open';
      why.textContent = `It may be mistyped or incomplete. Ask whoever sent it to send it again. ${ask}`;
    }
    const session = await this.readSession();
    this.email = session.kind === 'verified' ? session.email : undefined;
    if (this.email !== undefined) {
      required<HTMLInputElement>(stage, '#link-dead-email').value = this.email;
    }
    this.show('link-dead');
  }

  /** A dead link's "Request access": the email code, then the usual request. */
  private async requestFromDeadLink(address: string): Promise<void> {
    if (
      this.email !== undefined &&
      address.trim().toLowerCase() === this.email.toLowerCase()
    ) {
      await this.route();
      return;
    }
    this.mountSignIn();
    this.signInCopy(false);
    required<HTMLInputElement>(this.host, '#signin-email').value = address;
    this.show('signin');
    await this.emailCode(address);
  }

  /** The invitee's path: sign in to the invited address, read it, then keep access. */
  private async routeInvite(): Promise<void> {
    const ref = this.inviteRef;
    if (ref === undefined) return;
    if (ref.d === undefined) {
      this.show('invite-key-missing');
      return;
    }
    const session = await this.readSession();
    if (session.kind !== 'verified') {
      this.email = undefined;
      this.mountSignIn();
      this.showInviteSignIn();
      return;
    }
    this.email = session.email;
    try {
      const invitation = await openInvitation(
        this.mount.deps,
        this.mount.relicId,
        ref.inviteId,
        ref.d
      );
      this.invitation = invitation;
      const { open } = invitation;
      if (open.status === 'expired') {
        await this.inviteExpired(open.owner.email, open.expires_at);
      } else if (open.status === 'revoked') {
        this.inviteStage('invite-withdrawn', open.owner.email);
      } else if (open.status === 'claimed') {
        const state = await privateKeysOf(this.mount.deps).loadIdentityState(
          this.mount.deps
        );
        if (
          state.identity !== null &&
          state.identity.identity_id === open.claimed_by_identity_id
        ) {
          this.finishInvitation();
          await this.route();
          return;
        }
        this.inviteStage('invite-used', open.owner.email);
      } else {
        await this.showInviteReady(invitation);
      }
    } catch (error) {
      this.inviteFailure(error);
    }
  }

  /** Maps a failed invitation read onto the stage the invitee can act on. A wrong address and a bogus id get the same answer. */
  private inviteFailure(error: unknown): void {
    if (error instanceof PrivateApiError) {
      if (error.status === 401) {
        this.mountSignIn();
        this.showInviteSignIn();
        return;
      }
      if (error.status === 404) {
        this.inviteStage('invite-wrong-address', '');
        return;
      }
      if (error.code === 'invite_expired') {
        void this.inviteExpired('');
        return;
      }
      if (error.code === 'invite_revoked') {
        this.inviteStage('invite-withdrawn', '');
        return;
      }
      if (error.code === 'invite_claimed') {
        this.inviteStage('invite-used', '');
        return;
      }
    }
    this.inviteStage('invite-damaged', '');
  }

  /**
   * The expired card. Request access is offered only to an address that
   * already has a private-share key (plan 3.8): without one there is nothing
   * to sign the request with.
   */
  private async inviteExpired(owner: string, date?: string): Promise<void> {
    let keyed = false;
    try {
      const state = await privateKeysOf(this.mount.deps).loadIdentityState(
        this.mount.deps
      );
      keyed = state.identity !== null;
    } catch {
      // Unknown is treated as no key: the card then offers nothing it can't do.
    }
    const stage = this.stage('invite-expired');
    for (const element of stage.querySelectorAll<HTMLElement>(
      '[data-invite-keyed]'
    )) {
      element.hidden = !keyed;
    }
    this.inviteStage('invite-expired', owner, date);
  }

  /** Sets the owner, date and version copy on an invitee stage, then shows it. */
  private inviteStage(
    stage: ReaderStage,
    owner: string,
    date?: string,
    versions?: readonly number[]
  ): void {
    for (const element of this.host.querySelectorAll('[data-invite-owner]')) {
      // An owner Relik could not name opens one card's sentence and sits inside the rest.
      element.textContent =
        owner !== ''
          ? owner
          : element.getAttribute('data-invite-owner') === 'start'
            ? 'The owner'
            : 'the owner';
    }
    for (const element of this.host.querySelectorAll('[data-invite-date]')) {
      element.textContent = date === undefined ? '' : formatUtcDay(date);
    }
    // The hook holds the bare list; the noun beside it agrees with its length.
    for (const element of this.host.querySelectorAll(
      '[data-invite-versions]'
    )) {
      element.textContent =
        versions === undefined ? '' : describeVersions(versions);
    }
    for (const element of this.host.querySelectorAll(
      '[data-invite-versions-noun]'
    )) {
      element.textContent = versions?.length === 1 ? 'version' : 'versions';
    }
    for (const element of this.host.querySelectorAll('[data-invite-address]')) {
      element.textContent = this.email ?? '';
    }
    this.show(stage);
  }

  /** The sign-in stage with the invitation's copy, for an invitee who is not signed in. */
  private showInviteSignIn(): void {
    this.signInCopy(true);
    this.show('signin');
    this.host.setAttribute('data-private-state', 'invite-signin');
  }

  private signInCopy(invite: boolean, upload = false): void {
    const stage = this.stage('signin');
    const title = stage.querySelector<HTMLElement>('.card-title');
    const meta = stage.querySelector<HTMLElement>('.card-meta');
    const body = stage.querySelector<HTMLElement>('.card-body p');
    const submit = stage.querySelector<HTMLElement>('#signin-submit');
    const fine = stage.querySelector<HTMLElement>('#signin-fine');
    if (title) {
      title.textContent = invite
        ? "You're invited to a private relik"
        : upload
          ? 'Confirm your email to upload'
          : 'This relik is private';
    }
    // An invitee or an editor asks the owner for nothing here: the code only
    // proves the address.
    if (meta) meta.hidden = invite || upload;
    if (body) {
      body.textContent = invite
        ? 'This invitation opens only for the address it was sent to. Sign in with that address. Relik emails it a code.'
        : upload
          ? 'The owner sees your address with each version you upload. Relik emails you a code.'
          : 'Only people the owner lets in can open it. Enter your email address to ask the owner for access.';
    }
    // An invitation is its own way in, and an editor already holds one.
    const linkEntry = stage.querySelector<HTMLElement>('.link-entry');
    if (linkEntry) linkEntry.hidden = invite || upload;
    const readOnly = stage.querySelector<HTMLElement>('[data-read-only]');
    if (readOnly) readOnly.hidden = !upload;
    if (submit) {
      submit.textContent =
        invite || upload ? 'Email me a code' : 'Request access';
    }
    if (fine) {
      fine.textContent = invite
        ? 'Use the code. If you use the link in that email instead, open this invitation again afterwards.'
        : upload
          ? 'Use the code, so this page stays open and the link keeps working here.'
          : 'Relik emails you a code to confirm the address. Then the owner is asked.';
    }
  }

  /** Opens the newest listed version and shows it with the invitation banner. */
  private async showInviteReady(invitation: VerifiedInvitation): Promise<void> {
    const { open } = invitation;
    const sealed = open.sealed_version;
    const listed = open.versions.filter(
      (version) => sealed === null || version <= sealed
    );
    const target = Math.max(0, ...listed);
    if (target === 0) {
      this.inviteStage('invite-damaged', open.owner.email);
      return;
    }
    const opened = await openInvitedVersion(
      this.mount.deps,
      invitation,
      target
    );
    const invite: InviteContext = {
      invitation,
      currentVersion: sealed ?? target,
    };
    const newer = sealed !== null && sealed > target ? sealed : undefined;
    this.mountReady(
      await this.readyView(opened, target, undefined, invite),
      (page) => this.decorateInvite(page, invitation, listed, newer)
    );
  }

  /** The invitation banner above the file, with Keep access (mock `invite-ready`). */
  private decorateInvite(
    page: HTMLElement,
    invitation: VerifiedInvitation,
    listed: readonly number[],
    newer: number | undefined
  ): void {
    const { open } = invitation;
    const owner = open.owner.email;
    const banner = document.createElement('section');
    banner.className = 'invite-banner';
    banner.setAttribute('data-invite-banner', '');
    const text = document.createElement('p');
    text.textContent = `${owner} invited you. You can open ${versionsPhrase(listed)} until ${formatUtcDay(open.expires_at)}.`;
    const keep = document.createElement('button');
    keep.type = 'button';
    keep.className = 'action primary';
    keep.setAttribute('data-action', 'invite-keep');
    keep.textContent = 'Keep access';
    this.keepButton = keep;
    keep.disabled = this.keepPending;
    keep.addEventListener('click', () => {
      void this.keepAccess(keep, invitation);
    });
    banner.append(text, keep);
    if (newer !== undefined) {
      // A later version is reached through Keep access and the owner's confirm, not a new request.
      const note = document.createElement('p');
      note.className = 'note';
      note.textContent = `Version ${newer} is newer than this invitation. Keep access, and once ${owner} confirms you, you'll get it too.`;
      banner.append(note);
    }
    const bar = page.querySelector<HTMLElement>('.bar');
    if (bar === null) page.prepend(banner);
    else bar.after(banner);
  }

  /**
   * Keep access: a fresh sign-in if the last one is older than 900 seconds, a
   * passkey set up or unlocked, the invitation's keys moved to this identity,
   * then the claim. Nothing is shown as kept until the claim is accepted.
   */
  private async keepAccess(
    button: HTMLButtonElement,
    invitation: VerifiedInvitation
  ): Promise<void> {
    if (this.keepPending) return;
    const email = this.email;
    if (email === undefined) {
      this.showInviteSignIn();
      return;
    }
    if (
      this.verifiedAt === undefined ||
      nowMs(this.mount.deps) - this.verifiedAt > 900_000
    ) {
      this.mountSignIn();
      this.showInviteSignIn();
      this.signInNote(
        'Your sign-in is older than 15 minutes. Sign in again to keep access. Relik emails a new code.'
      );
      return;
    }
    this.keepPending = true;
    const restore = waiting(button);
    try {
      const state = await privateKeysOf(this.mount.deps).loadIdentityState(
        this.mount.deps
      );
      let identity: UnlockedIdentity;
      if (state.identity === null) {
        let outcome: SetupOutcome;
        try {
          outcome = await setUpIdentity(this.mount.deps, email);
        } catch (error) {
          if (
            !(error instanceof PrivateRequestError) ||
            error.code !== 'passkey_required'
          )
            throw error;
          await makeReplacementPasskey(this.mount.deps);
          outcome = await retryIdentityAfterReplacement(this.mount.deps, email);
        }
        if (outcome.kind === 'replace-offer') {
          await makeReplacementPasskey(this.mount.deps);
          outcome = await retryIdentityAfterReplacement(this.mount.deps, email);
        }
        if (outcome.kind !== 'ready') {
          this.show('setup-refused');
          return;
        }
        identity = outcome.identity;
      } else {
        identity = await privateKeysOf(this.mount.deps).unlock(
          this.mount.deps,
          state
        );
      }
      this.identity = identity;
      await claimInvitation(this.mount.deps, invitation, identity);
      const { open } = invitation;
      const sealed = open.sealed_version;
      const listed = open.versions.filter(
        (version) => sealed === null || version <= sealed
      );
      this.finishInvitation();
      // The invitee reads this to the owner, who checks it before Confirm.
      const plate = this.stage('invite-claimed').querySelector(
        '[data-fingerprint="invitee"]'
      );
      if (plate !== null) {
        setFingerprint(
          plate,
          formatFingerprint(
            await identityFingerprint(identity.identityId, email)
          )
        );
      }
      this.inviteStage('invite-claimed', open.owner.email, undefined, listed);
    } catch (error) {
      if (error instanceof PrivateApiError && error.code === 'invite_claimed') {
        this.inviteStage('invite-used', invitation.open.owner.email);
        return;
      }
      this.failure(error);
    } finally {
      this.keepPending = false;
      if (this.keepButton !== undefined) this.keepButton.disabled = false;
      restore();
    }
  }

  /** The invitee's view of one listed version, opened with the verified invitation key. */
  private async inviteOpenVersion(
    version: number,
    invite: InviteContext
  ): Promise<HistoricalVersionState> {
    if (!invite.invitation.open.versions.includes(version)) {
      return {
        kind: 'unavailable',
        code: 'version_unavailable',
        detail: COPY_GENERIC_FAILURE,
      };
    }
    try {
      const opened = await openInvitedVersion(
        this.mount.deps,
        invite.invitation,
        version
      );
      return {
        kind: 'ready',
        view: await this.readyView(opened, version, undefined, invite),
      };
    } catch (error) {
      if (error instanceof SealMismatchError) {
        return {
          kind: 'unavailable',
          code: 'seal_mismatch',
          detail: COPY_SEAL_DETAIL,
        };
      }
      return {
        kind: 'unavailable',
        code: 'version_unavailable',
        detail: COPY_GENERIC_FAILURE,
      };
    }
  }

  private mountSignIn(): void {
    mountPasskeySignIn({
      host: required<HTMLElement>(this.host, '#signin-passkey-host'),
      email: required<HTMLInputElement>(this.host, '#signin-email'),
      outcome: required<HTMLElement>(this.host, '#signin-note'),
      deps: this.mount.deps,
      onSignedIn: () => {
        this.verifiedAt = nowMs(this.mount.deps);
        void this.route();
      },
    });
  }

  /** Shows the fingerprint the reader reads to the owner, computed locally. */
  private showRequested(identityId: string): void {
    const address = this.email ?? '';
    void identityFingerprint(identityId, address).then((display) => {
      setFingerprint(
        required<HTMLElement>(
          this.stage('requested'),
          '[data-fingerprint="mine"]'
        ),
        formatFingerprint(display)
      );
      required<HTMLElement>(
        this.stage('requested'),
        '[data-request-note]'
      ).textContent =
        `${COPY_REQUEST_SENT} ${address}. ${COPY_REQUEST_SENT_TAIL}`;
      this.show('requested');
    });
  }

  private async setup(): Promise<void> {
    if (this.email === undefined) {
      this.show('signin');
      return;
    }
    try {
      const outcome = await setUpIdentity(this.mount.deps, this.email);
      if (outcome.kind === 'ready') {
        this.identity = outcome.identity;
        await this.route();
      } else if (outcome.kind === 'replace-offer') {
        this.show('replace-offer');
      } else {
        this.show('setup-refused');
      }
    } catch (error) {
      if (
        error instanceof PrivateRequestError &&
        error.code === 'passkey_required'
      ) {
        // Signed in by email, with no passkey on this address yet. The key
        // is held by a passkey, so make one, then set up.
        await this.replacePasskey();
        return;
      }
      this.failure(error);
    }
  }

  private async replacePasskey(): Promise<void> {
    if (this.email === undefined) {
      this.show('signin');
      return;
    }
    try {
      await makeReplacementPasskey(this.mount.deps);
      const outcome = await retryIdentityAfterReplacement(
        this.mount.deps,
        this.email
      );
      if (outcome.kind === 'ready') {
        this.identity = outcome.identity;
        await this.route();
      } else {
        this.show('setup-refused');
      }
    } catch (error) {
      this.failure(error);
    }
  }

  private async request(): Promise<void> {
    try {
      const identity = await requestAccess(this.mount.deps, this.mount.relicId);
      this.identity = identity;
      this.showRequested(identity.identityId);
    } catch (error) {
      this.failure(error);
    }
  }

  /** The requested stage shows its fingerprint only once this page has unlocked the key. */
  private async unlockRequested(): Promise<void> {
    if (this.identityState === undefined) {
      this.show('signin');
      return;
    }
    try {
      const identity = await privateKeysOf(this.mount.deps).unlock(
        this.mount.deps,
        this.identityState
      );
      this.identity = identity;
      this.showRequested(identity.identityId);
    } catch (error) {
      this.failure(error);
    }
  }

  private async unlockAndOpen(): Promise<void> {
    if (this.identityState === undefined) {
      this.show('signin');
      return;
    }
    let identity: UnlockedIdentity | undefined;
    try {
      identity = await privateKeysOf(this.mount.deps).unlock(
        this.mount.deps,
        this.identityState,
        undefined,
        true
      );
      this.identity = identity;
      await this.openSealed(identity);
    } catch (error) {
      this.failure(error);
    } finally {
      if (identity !== undefined) takeResumeKek(identity);
    }
  }

  private async openSealed(identity: UnlockedIdentity): Promise<void> {
    const access = this.access;
    const target =
      access === undefined ? 0 : Math.max(0, ...access.readableVersions);
    if (target <= 0) {
      this.showDead(deadFromProblem('relic_not_yet_published'));
      return;
    }
    this.pendingVersion = target;
    const opened = await privateKeysOf(this.mount.deps).fetchAndDecryptVersion(
      this.mount.deps,
      this.mount.relicId,
      target,
      identity
    );
    const view = await this.readyView(opened, target, identity);
    void this.recordOpened(opened, target, identity);
    // Wait for a successful first save before showing the document. Storage
    // is optional, so a failed or stalled save must still leave it readable.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        rememberIdentity(
          this.mount.deps,
          this.mount.relicId,
          target,
          identity
        ).catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 5000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    this.mountReady(view);
  }

  /**
   * The file a deep link names, as `#/docs/a.md`. Only a fragment that opens
   * with `/` counts: a share or invitation fragment is something else.
   */
  private requestedEntry(): string | undefined {
    if (this.linkEntry !== undefined) return this.linkEntry;
    const hash = new URL(this.mount.deps.locationHref).hash;
    return hash.startsWith('#/') ? entryOfFragment(hash) : undefined;
  }

  /** Builds the view the shell renders, with keys resolved per version. */
  private async readyView(
    opened: OpenedVersion,
    version: number,
    identity: UnlockedIdentity | undefined,
    invite?: InviteContext,
    link?: LinkContext
  ): Promise<ReadyView> {
    // A link view stands on the link alone, whatever this page learned before.
    const access = link === undefined ? this.access : undefined;
    const shared = {
      access: 'private' as const,
      shareUrl: keylessLink(this.mount.deps.locationHref),
      version,
      currentVersion:
        invite?.currentVersion ??
        link?.shared.currentVersion ??
        access?.currentVersion ??
        version,
      versionDigest: opened.digest,
      settings:
        invite !== undefined
          ? undefined
          : (link?.shared.settings ?? access?.settings),
      manage: invite === undefined && access?.role === 'owner',
      canUpload:
        link === undefined
          ? invite === undefined &&
            access?.edits === true &&
            (access.role === 'owner' || access.level === 'edit')
          : link.shared.edits && link.shared.level === 'edit',
      viewOnly: invite !== undefined,
      belowComment:
        link === undefined
          ? invite === undefined && access?.level === 'view'
          : link.shared.level === 'view',
      ...(link === undefined
        ? {}
        : {
            sharingLink: {
              url: linkUrl(
                new URL(this.mount.deps.locationHref).origin,
                this.mount.relicId,
                link.secret
              ),
            },
          }),
      ...(identity === undefined ? {} : { signingIdentity: identity }),
      keyFor: (wanted: number): Promise<Uint8Array> =>
        link !== undefined
          ? this.linkKeyFor(wanted, link)
          : invite !== undefined
            ? inviteVersionKey(this.mount.deps, invite.invitation, wanted)
            : this.keyFor(wanted, requireIdentity(identity)),
      openVersion: (wanted: number): Promise<HistoricalVersionState> =>
        link !== undefined
          ? this.openLinkVersion(wanted, link)
          : invite !== undefined
            ? this.inviteOpenVersion(wanted, invite)
            : this.openVersion(wanted, requireIdentity(identity)),
    };
    if ('folderContent' in opened) {
      const folder = await openFolderRelic(
        opened.envelope,
        opened.folderContent
      );
      const base: ReadyView = {
        ...shared,
        filename: opened.envelope.name,
        declaredMimetype: '',
        content: opened.folderContent,
        document: undefined,
        route: 'download',
        downgradeNotice: undefined,
        folder,
      };
      return openRequestedEntry(base, this.requestedEntry());
    }
    const entry = opened.envelope.entries[0];
    if (entry === undefined) throw new InvalidKeyResponseError('envelope');
    const sink = (await openContentStore()).createSink(opened.content.length);
    sink.write(opened.content);
    const content = await sink.finish();
    const route = await routeContent(entry.filename, entry.mimetype, content);
    return {
      ...shared,
      filename: entry.filename,
      declaredMimetype: entry.mimetype,
      content,
      document: route.document,
      route: route.route,
      documentKind: route.documentKind,
      modelFormat: route.modelFormat,
      downgradeNotice: route.notice,
    };
  }

  /** One version's key, fetched once per page and never written anywhere. */
  private keyFor(
    version: number,
    identity: UnlockedIdentity
  ): Promise<Uint8Array> {
    const cached = this.keyPromises.get(version);
    if (cached !== undefined) return cached;
    const pending = privateKeysOf(this.mount.deps)
      .fetchVersionKey(this.mount.deps, this.mount.relicId, version, identity)
      .then((fetched) => fetched.key);
    this.keyPromises.set(version, pending);
    pending.catch(() => this.keyPromises.delete(version));
    return pending;
  }

  /** One version's key through the link, fetched once per page. */
  private linkKeyFor(version: number, link: LinkContext): Promise<Uint8Array> {
    const cached = this.linkKeys.get(version);
    if (cached !== undefined) return cached;
    const pending = verifyVersionKey(
      link.session.deps,
      this.mount.relicId,
      version,
      undefined,
      link.shared.opener
    ).then((verified) => verified.key);
    this.linkKeys.set(version, pending);
    pending.catch(() => this.linkKeys.delete(version));
    return pending;
  }

  private async openLinkVersion(
    version: number,
    link: LinkContext
  ): Promise<HistoricalVersionState> {
    try {
      const opened = await fetchAndDecryptVersion(
        link.session.deps,
        this.mount.relicId,
        version,
        undefined,
        link.shared.opener
      );
      return {
        kind: 'ready',
        view: await this.readyView(opened, version, undefined, undefined, link),
      };
    } catch (error) {
      return unavailableVersion(error);
    }
  }

  private async openVersion(
    version: number,
    identity: UnlockedIdentity
  ): Promise<HistoricalVersionState> {
    try {
      const opened = await privateKeysOf(
        this.mount.deps
      ).fetchAndDecryptVersion(
        this.mount.deps,
        this.mount.relicId,
        version,
        identity
      );
      void this.recordOpened(opened, version, identity);
      return {
        kind: 'ready',
        view: await this.readyView(opened, version, identity),
      };
    } catch (error) {
      return unavailableVersion(error);
    }
  }

  /** A receipt is only signed after the seal, key and ciphertext have verified. */
  private async recordOpened(
    opened: OpenedVersion,
    version: number,
    identity: UnlockedIdentity
  ): Promise<void> {
    try {
      const statement = {
        at: nowMs(this.mount.deps),
        ciphertext_sha256: opened.digest,
        key_commitment: opened.keyCommitment,
        reader_identity_id: identity.identityId,
        relic_id: this.mount.relicId,
        version,
      };
      const identity_signature = await signStatement(
        (bytes) => identity.sign(bytes),
        statementBytes('open_receipt', statement)
      );
      await postJson(
        this.mount.deps,
        `/api/relics/${encodeURIComponent(this.mount.relicId)}/receipts/opened`,
        { statement, identity_signature }
      );
    } catch {
      // Recording a receipt must not prevent the reader opening the document.
    }
  }

  private mountReady(
    view: ReadyView,
    decorate: (page: HTMLElement, view: ReadyView) => void = (page, shown) =>
      this.decorateReady(page, shown),
    deps: ViewerDeps = this.mount.deps
  ): void {
    this.host.remove();
    this.detached = true;
    this.mount.renderReady(
      view,
      this.mount.relicId,
      this.mount.usercontentOrigin,
      deps,
      decorate
    );
  }

  /**
   * The private chrome of a ready view: the strip under the taskbar, and for
   * the owner the Access control on it. The viewer calls this after every
   * render of the view, so a version switch or a comparison keeps both.
   */
  private decorateReady(page: HTMLElement, view: ReadyView): void {
    const bar = page.querySelector<HTMLElement>('.bar');
    const strip = this.strip(pinnedOwnerFor(this.mount.relicId));
    if (bar === null) {
      page.prepend(strip);
    } else {
      bar.after(strip);
    }
    // Attaches the panel host before it first waits.
    void this.attachOwnerControls(page, view);
    if (this.openPanelOnReady) {
      this.openPanelOnReady = false;
      void this.openOwnerPanel(view);
    }
    if (
      this.access?.edits === true &&
      (this.access.role === 'owner' || this.access.level === 'edit')
    ) {
      this.attachUploadControl(page, undefined);
    }
  }

  /** The strip under the taskbar: who shared it, and the owner's fingerprint. */
  private strip(pinned: PinnedOwner | undefined): HTMLElement {
    const strip = document.createElement('div');
    strip.className = 'private-strip';
    strip.id = 'ready-strip';

    const who = document.createElement('span');
    who.id = 'strip-who';
    const label = document.createElement('strong');
    label.textContent = 'Private.';
    const expiresAt = this.access?.expiresAt;
    const expires =
      expiresAt === null || expiresAt === undefined
        ? ''
        : ` Expires ${expiryLabel(expiresAt)}.`;
    who.append(label, ` Shared by ${pinned?.email ?? ''}.${expires}`);

    const fingerprint = document.createElement('span');
    fingerprint.className = 'strip-fp';
    const caption = document.createElement('span');
    caption.id = 'fp-owner-caption';
    caption.textContent = 'Owner fingerprint';
    const display = document.createElement('span');
    display.className = 'fingerprint is-small';
    display.setAttribute('data-fingerprint', 'owner');
    display.setAttribute('aria-labelledby', 'fp-owner-caption');
    fingerprint.append(caption, display);

    const note = document.createElement('p');
    note.className = 'strip-note';
    note.id = 'strip-note';
    if (pinned !== undefined) {
      note.textContent = `First seen in this browser on ${dayLabel(pinned.firstSeen)}. Ask the owner to read theirs to you; it should match.`;
      void identityFingerprint(pinned.identityId, pinned.email).then(
        (value) => {
          setFingerprint(display, formatFingerprint(value));
        }
      );
    }
    strip.append(who, fingerprint, note);
    return strip;
  }

  /** The owner's panel host, placed under the page root and replaced on each render. */
  private attachPanelHost(): HTMLElement {
    this.panelHost?.remove();
    const host = document.createElement('div');
    host.id = 'access-panel-host';
    document.body.append(host);
    this.panelHost = host;
    return host;
  }

  /**
   * The owner's unlock stage keeps the panel host ready, and the request mail's
   * `?access=requests` opens the access panel straight from there.
   */
  private prepareOwner(): void {
    if (this.access?.role !== 'owner') return;
    this.attachPanelHost();
    const wanted = new URL(this.mount.deps.locationHref).searchParams.get(
      'access'
    );
    if (wanted === 'requests') {
      const requester = new URL(this.mount.deps.locationHref).searchParams.get(
        'grant'
      );
      if (requester === null) void this.openOwnerPanel();
      else void this.openGrantCard(requester);
    } else if (wanted === 'share' || wanted === 'invites')
      void this.openOwnerPanel();
  }

  /** The owner's Access control on the relic's taskbar, with the pending count. */
  private async attachOwnerControls(
    page: HTMLElement,
    view: ReadyView
  ): Promise<void> {
    if (this.access?.role !== 'owner') return;
    const bar = page.querySelector<HTMLElement>('.bar');
    if (bar === null) return;
    this.attachPanelHost();
    const count = document.createElement('span');
    count.className = 'action-count';
    count.id = 'request-count';
    this.requestCount = count;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'action';
    // The band is rebuilt as counts land; this marks the control to carry across.
    button.setAttribute('data-band-extra', '');
    button.setAttribute('data-action', 'open-access-panel');
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-controls', 'access-panel');
    const label = document.createElement('span');
    label.textContent = 'Access';
    // The glyph keeps the control visible when narrow widths drop its label.
    button.append(icon('users'), label, count);
    button.addEventListener('click', () => {
      void this.openOwnerPanel(view);
    });
    bar.append(button);
    await this.refreshRequestCount();
  }

  /** Sets the pending count the Access control shows, hidden when none wait. */
  private async refreshRequestCount(): Promise<void> {
    const count = this.requestCount;
    if (count === undefined) return;
    try {
      const listed = await privateApi<{
        readonly requests: readonly { readonly status: string }[];
      }>(
        this.mount.deps,
        'GET',
        `/api/relics/${encodeURIComponent(this.mount.relicId)}/requests`
      );
      const accepted = await listInvites(
        this.mount.deps,
        this.mount.relicId
      ).then(
        (invites) =>
          invites.filter((invite) => invite.status === 'claimed').length,
        () => 0
      );
      // The Access button counts pending requests and accepted invitations awaiting Confirm.
      const pending =
        listed.requests.filter((request) => request.status === 'pending')
          .length + accepted;
      count.textContent = String(pending);
      count.hidden = pending === 0;
      count.setAttribute(
        'aria-label',
        `${pending} ${pending === 1 ? 'request' : 'requests'} waiting`
      );
    } catch {
      count.hidden = true;
    }
  }

  /** Opens the access panel, loaded fresh from the service. A failed load leaves the page as it was. */
  private async openOwnerPanel(view?: ReadyView): Promise<void> {
    const { deps, relicId } = this.mount;
    try {
      const access = await privateApi<PrivateAccessJSON>(
        deps,
        'GET',
        `/api/relics/${encodeURIComponent(relicId)}/access`
      );
      if (this.panelHost === undefined) return;
      const focus = new URL(deps.locationHref).searchParams.get('grant');
      openAccessPanel(this.panelHost, {
        relicId,
        access,
        deps,
        view,
        prefill: this.sharePrefill,
        ...(focus === null ? {} : { focusRequester: focus }),
        onChanged: () => {
          void this.refreshRequestCount();
        },
        onDone: () => {
          if (!this.detached) void this.route(true);
        },
      });
    } catch {
      return;
    }
  }

  /**
   * The request mail's link: one card for the requester, in place of the
   * relik's unlock card, so there is a single thing to do. Going on to the
   * relik is a link under it, and the primary action once nothing is waiting.
   */
  private async openGrantCard(requester: string): Promise<void> {
    const { deps, relicId } = this.mount;
    try {
      const access = await privateApi<PrivateAccessJSON>(
        deps,
        'GET',
        `/api/relics/${encodeURIComponent(relicId)}/access`
      );
      this.show('grant');
      openAccessPanel(required<HTMLElement>(this.host, '#grant-focus'), {
        relicId,
        access,
        deps,
        focusRequester: requester,
        mode: 'focused',
        onChanged: () => {
          void this.refreshRequestCount();
        },
        onDone: () => {
          void this.route(true);
        },
      });
    } catch {
      // The unlock card stays: a failed load must not strand the owner.
      return;
    }
  }

  /** Maps a failed step onto the stage the reader can act on. */
  private failure(error: unknown): void {
    if (error instanceof OwnerChangedError) {
      void this.showOwnerChanged(error.pinned, error.reported);
      return;
    }
    if (error instanceof SealMismatchError) {
      required<HTMLElement>(
        this.stage('seal-mismatch'),
        '[data-version-meta]'
      ).textContent = [
        ...(this.pendingVersion === 0
          ? []
          : [`Version ${this.pendingVersion}`]),
        ...(this.email === undefined
          ? []
          : [`${COPY_SIGNED_IN} ${this.email}`]),
      ].join(' · ');
      this.show('seal-mismatch');
      return;
    }
    if (error instanceof RecipientMissingError) {
      this.show('denied');
      return;
    }
    if (error instanceof PrfUnavailableError) {
      this.show('setup-refused');
      return;
    }
    if (error instanceof NoIdentityError) {
      this.show('setup');
      return;
    }
    if (
      error instanceof VersionUnavailableError &&
      error.code === 'sign_in_required'
    ) {
      this.email = undefined;
      this.mountSignIn();
      this.signInCopy(false);
      this.show('signin');
      return;
    }
    if (error instanceof PrivateRequestError) {
      if (error.code === 'ceremony_cancelled') return;
      const ceremony = CEREMONY_COPY[error.code];
      if (ceremony !== undefined) {
        this.noteCurrent(
          error.detail === undefined
            ? ceremony
            : `${ceremony} (${error.detail})`
        );
        return;
      }
      if (error.code === 'passkey_fresh_link_required') {
        // A first passkey needs a recent email sign-in.
        this.show('signin');
        const note = required<HTMLElement>(this.host, '#signin-note');
        note.textContent =
          'To add a passkey, sign in again with a new code from your email.';
        note.hidden = false;
        return;
      }
      if (error.code === 'browser_revoked') {
        this.own = false;
        announceRemoved();
      }
      if (error.status === 401) {
        this.email = undefined;
        this.mountSignIn();
        this.signInCopy(false);
        this.show('signin');
        return;
      }
      if (
        error.code === 'relic_expired' ||
        error.code === 'relic_removed' ||
        error.code === 'relic_not_found' ||
        error.code === 'relic_not_yet_published'
      ) {
        this.showDead(deadFromProblem(error.code));
        return;
      }
      if (error.code === 'private_access_denied') {
        this.show('denied');
        return;
      }
    }
    if (error instanceof MalformedContainerError) {
      const newer = error instanceof UnsupportedEnvelopeVersionError;
      this.showDead(
        newer
          ? {
              headline: 'This relik uses a newer format',
              detail: 'Reload this page to get the current viewer.',
              action: 'none',
              code: 'unsupported_format',
            }
          : {
              headline: 'This relik could not be read',
              detail:
                'Its file list is damaged or names a file in a way Relik does not accept.',
              action: 'none',
              code: 'malformed_container',
            }
      );
      return;
    }
    const dead =
      error instanceof VersionUnavailableError
        ? deadFromProblem(error.code)
        : error instanceof TransferError
          ? deadFromProblem('service_unreachable')
          : {
              headline: 'This relik could not be opened',
              detail: COPY_GENERIC_FAILURE,
              action: 'retry' as const,
              code: 'service_unreachable',
            };
    this.showDead(dead);
  }

  /**
   * The dead card replaces the reader's stages. Left visible they sit above
   * it, because the shell removes only its own `main.stage`. Try again brings
   * the stages back and routes afresh.
   */
  private showDead(
    dead: Parameters<PrivateReaderMount['renderDead']>[0]
  ): void {
    this.host.hidden = true;
    this.mount.renderDead(
      dead,
      this.mount.relicId,
      this.mount.usercontentOrigin,
      this.mount.deps,
      undefined,
      () => {
        for (const card of document.body.querySelectorAll('main.stage-dead')) {
          card.remove();
        }
        this.host.hidden = false;
        void this.route();
      }
    );
  }

  /** Says something on the stage the reader is looking at, without leaving it. */
  private noteCurrent(text: string): void {
    const state = this.host.getAttribute('data-private-state');
    const card =
      state === null
        ? null
        : this.stage(state as ReaderStage).querySelector<HTMLElement>('.card');
    if (card === null) return;
    let note = card.querySelector<HTMLElement>('.ceremony-note');
    if (note === null) {
      note = document.createElement('p');
      note.className = 'card-note ceremony-note';
      note.setAttribute('role', 'status');
      card.append(note);
    }
    note.textContent = text;
  }

  private async showOwnerChanged(
    pinned: PinnedOwner,
    reported: { readonly identityId: string; readonly email: string }
  ): Promise<void> {
    required<HTMLElement>(
      this.stage('owner-changed'),
      '[data-first-seen-caption]'
    ).textContent = `First seen, ${dayLabel(pinned.firstSeen)}`;
    const first = await identityFingerprint(pinned.identityId, pinned.email);
    const now = await identityFingerprint(reported.identityId, reported.email);
    setFingerprint(
      required<HTMLElement>(
        this.stage('owner-changed'),
        '[data-fingerprint="first-seen"]'
      ),
      formatFingerprint(first)
    );
    setFingerprint(
      required<HTMLElement>(
        this.stage('owner-changed'),
        '[data-fingerprint="reported"]'
      ),
      formatFingerprint(now)
    );
    this.show('owner-changed');
  }
}

/** Mounts the reader into the page root. Called only for a private relic. */
export async function mountPrivateReader(
  mount: PrivateReaderMount
): Promise<void> {
  await new PrivateReader(mount).start();
}

/**
 * Mounts the private-share sections under the dashboard. A visitor who is not
 * signed in gets nothing here, and no key or identity request is made. A
 * signed-in visitor gets the sections, with the device approval for
 * `?approve-device=` when the link carries one.
 */
export async function mountPrivateDashboard(deps: ViewerDeps): Promise<void> {
  const session = await readSession(deps);
  if (session.kind !== 'verified') return;
  const host = document.createElement('section');
  host.id = 'private-dashboard';
  // Inside the dashboard's own column, so it shares that column's width and
  // scroll. Appended to the body instead, it became a second flex child that
  // squeezed the stage to a sliver with a scrollbar of its own.
  (document.body.querySelector('.dashboard-container') ?? document.body).append(
    host
  );
  const approve = new URL(deps.locationHref).searchParams.get('approve-device');
  // Someone who arrived to approve a device sees that first.
  if (approve !== null)
    document.body.querySelector('.dashboard-title')?.after(host);
  renderPrivateDashboard(host, {
    deps,
    email: session.email,
    ...(approve === null ? {} : { approveDeviceEnrollmentId: approve }),
  });
}
