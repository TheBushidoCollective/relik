/**
 * The private-share part of the dashboard (section 4.15, mock
 * `[data-private-dashboard]`): device approval, the identity card and its
 * passkeys, devices, recovery, the owned and shared lists with coverage
 * repair, the access log, and the disclosure.
 */

import {
  formatFingerprint,
  type IdentityStateJSON,
  identityFingerprint,
  openOwnerTitle,
  type OwnerSealJSON,
} from '@relic/format/private';
import type { ViewerDeps } from '../viewer.ts';
import {
  accessLogSection,
  formatUtcDay,
  versionsPhrase,
} from './access-log.ts';
import { mountIdentitySetup } from './account-setup.ts';
import { browsersSection, readOwnerAccess } from './browsers.ts';
import {
  authoritySection,
  type DeviceNotice,
  deviceApprovalSection,
  devicesSection,
  type LinkHolder,
} from './devices.ts';
import {
  h,
  passkeyLabel,
  PrivateApiError,
  privateApi,
  problemMessage,
  setChildren,
  waiting,
  fingerprintGroups,
} from './fingerprint-input.ts';
import { bindPasskey } from './identity.ts';
import { plural, sharingOf, unlockOwner } from './links-section.ts';
import { browserOpsOf, privateKeysOf } from './ops.ts';
import { recoverySection, repairCoverage } from './recovery.ts';
import { rememberIdentity, resumeIdentity } from './resume-store.ts';

export interface PrivateDashboardContext {
  readonly deps: ViewerDeps;
  /** The signed-in address, which a new private-share key is set up for. */
  readonly email: string;
  /** The device enrollment named by `/dashboard?approve-device=<enrollmentId>`. */
  readonly approveDeviceEnrollmentId?: string;
}

const DISCLOSURE_BODY =
  'Relik records who asked for access and who granted it, their email addresses and public keys, and an access log the owner can read. Your key is stored only encrypted: under your passkey, and to each browser or device you authorize. ';

interface OwnedRelic extends LinkHolder {
  readonly relic_id: string;
  /** `public` is a link relik on the wire. */
  readonly access?: 'public' | 'private' | 'public_copy';
  /** A private relik's title, sealed to the owner. */
  readonly owner_title?: OwnerSealJSON | null;
  /** Live grantees, when the listing counts them. */
  readonly people?: number;
  /** For a public copy: what it was made from. */
  readonly origin_relic_id?: string;
  readonly origin_version?: number;
  readonly title?: string | null;
  readonly current_version: number;
  readonly sealed_version: number | null;
  /** Null for a relik with no lifetime. */
  readonly expires_at: string | null;
  readonly pending_requests: number;
  readonly coverage_gaps?: readonly number[];
}

interface SharedRelic {
  readonly relic_id: string;
  readonly readable_versions: readonly number[];
  readonly expires_at: string | null;
  readonly owner: { readonly email: string };
}

/** Render the private-share dashboard into `host`. Every action re-renders it from the service. */
export function renderPrivateDashboard(
  host: HTMLElement,
  ctx: PrivateDashboardContext
): void {
  setChildren(
    host,
    h(
      'p',
      { class: 'dashboard-section-note' },
      'Loading your private-share key\u2026'
    )
  );
  const view: View = {
    grantDeviceId:
      new URL(ctx.deps.locationHref).searchParams.get('browser-authority') ??
      undefined,
  };
  // Someone who arrived to let a machine authorize browsers sees that first.
  if (view.grantDeviceId !== undefined) {
    document.body.querySelector('.dashboard-title')?.after(host);
  }
  void render(host, ctx, view);
}

/** What one visit to the dashboard carries across its re-renders. */
interface View {
  /** The device `?browser-authority=` names, until it is answered. */
  grantDeviceId: string | undefined;
}

/** The outcome of an action, and the list it happened in. */
interface Notice extends DeviceNotice {
  readonly list: 'browsers' | 'devices';
}

async function render(
  host: HTMLElement,
  ctx: PrivateDashboardContext,
  view: View,
  notice?: Notice
): Promise<void> {
  try {
    const state = await privateKeysOf(ctx.deps).loadIdentityState(ctx.deps);
    const again = (): void => {
      void render(host, ctx, view);
    };
    const changed =
      (list: Notice['list']) =>
      (text: string, bad = false): void => {
        void render(host, ctx, view, { list, text, bad });
      };
    const noticeFor = (list: Notice['list']): { notice?: DeviceNotice } =>
      notice?.list === list ? { notice } : {};
    const access = state.identity
      ? readOwnerAccess(ctx.deps, state)
      : undefined;
    const sections: HTMLElement[] = [];
    if (view.grantDeviceId !== undefined) {
      const panel = authoritySection(
        {
          deps: ctx.deps,
          state,
          ...(access === undefined ? {} : { access }),
          onChanged: changed('devices'),
        },
        view.grantDeviceId,
        () => {
          view.grantDeviceId = undefined;
          panel.remove();
          const url = new URL(window.location.href);
          url.searchParams.delete('browser-authority');
          window.history.replaceState(window.history.state, '', url);
        }
      );
      sections.push(panel);
    }
    if (ctx.approveDeviceEnrollmentId) {
      // Once approved, the section holds the owner fingerprint relic-mcp
      // still needs, so a re-render keeps it instead of asking the service,
      // which would only answer "already approved".
      const approved = host
        .querySelector('[data-fingerprint="owner-for-device"]')
        ?.closest<HTMLElement>('[data-device-approval]');
      sections.push(
        approved ??
          deviceApprovalSection(ctx.approveDeviceEnrollmentId, {
            deps: ctx.deps,
            state,
            onChanged: again,
          })
      );
    }
    if (access === undefined) {
      sections.push(await setupSection(ctx, state, again));
    } else {
      sections.push(identitySection(ctx, state, again));
      const listing = loadListing(ctx);
      // A service that predates authorized browsers says nothing about them.
      if (state.browser_auth !== undefined) {
        sections.push(
          browsersSection({
            deps: ctx.deps,
            state,
            access,
            ...noticeFor('browsers'),
            onChanged: changed('browsers'),
          })
        );
      }
      sections.push(
        devicesSection({
          deps: ctx.deps,
          state,
          access,
          relics: listing.then(
            (answer) => answer.owned,
            () => []
          ),
          ...noticeFor('devices'),
          onChanged: changed('devices'),
        })
      );
      sections.push(
        recoverySection({ deps: ctx.deps, state, onChanged: again })
      );
      sections.push(...(await relicSections(ctx, state, await listing, again)));
      sections.push(
        accessLogSection({ deps: ctx.deps, state, onChanged: again })
      );
      sections.push(disclosure());
    }
    setChildren(
      host,
      h('div', { 'data-private-dashboard': true }, ...sections)
    );
  } catch (error) {
    setChildren(
      host,
      h('p', { class: 'dashboard-section-note' }, problemMessage(error))
    );
  }
}

/** For a signed-in address with no key: everything needed to make one here. */
async function setupSection(
  ctx: PrivateDashboardContext,
  state: IdentityStateJSON,
  again: () => void
): Promise<HTMLElement> {
  // Reliks published by email code wait for a key. A service that does not
  // report them leaves the line out.
  const waiting = await privateApi<{ waiting?: unknown }>(
    ctx.deps,
    'GET',
    '/api/identity/relics'
  )
    .then((reply) => reply.waiting)
    .catch(() => undefined);
  const host = h('div', {});
  mountIdentitySetup(host, {
    deps: ctx.deps,
    signal: new AbortController().signal,
    email: ctx.email,
    hasPasskey: state.passkeys.length > 0,
    copy: {
      intro: 'Your passkey creates and protects the key in this browser.',
      passkeyRequired: 'A passkey is required to set up your key.',
      failed: 'Setup could not finish. Try again.',
      refused: 'That passkey cannot protect a private key.',
    },
    onReady: again,
  });
  return h(
    'section',
    { class: 'dashboard-section', 'aria-labelledby': 'identity-title' },
    h(
      'h2',
      { class: 'dashboard-section-title', id: 'identity-title' },
      'Private-share key'
    ),
    h(
      'p',
      { class: 'dashboard-section-note' },
      ctx.approveDeviceEnrollmentId
        ? 'Set up your private-share key to approve this device.'
        : 'You have no private-share key yet. Set one up to manage the reliks you publish and to open private reliks.'
    ),
    typeof waiting === 'number' && waiting > 0
      ? h(
          'p',
          { class: 'dashboard-section-note' },
          waiting === 1
            ? 'One relik you published is waiting for this key.'
            : `${waiting} reliks you published are waiting for this key.`
        )
      : null,
    host
  );
}

function disclosure(): HTMLElement {
  return h(
    'details',
    { class: 'disclosure' },
    h('summary', {}, 'What Relik records about private reliks'),
    h(
      'blockquote',
      {},
      DISCLOSURE_BODY,
      h(
        'a',
        { href: '/policy', target: '_blank', rel: 'noopener' },
        'Read the full statement.'
      )
    )
  );
}

function identitySection(
  ctx: PrivateDashboardContext,
  state: IdentityStateJSON,
  again: () => void
): HTMLElement {
  const identity = state.identity;
  if (!identity) throw new Error('identity section needs a private-share key');
  // An authorized browser opens the key without a tap, and cannot add a
  // passkey: the service takes that only from a passkey.
  const passkeyless = browserOpsOf(ctx.deps).isAuthorized(ctx.deps);
  const fingerprint = h('p', {
    class: 'fingerprint',
    'data-fingerprint': 'identity',
    'aria-labelledby': 'fp-identity-caption',
  });
  const outcome = h('p', {
    class: 'dash-outcome',
    id: 'bind-outcome',
    role: 'status',
    'aria-live': 'polite',
  });
  const reveal = h(
    'button',
    { type: 'button', class: 'btn', 'data-reveal-fingerprint': 'identity' },
    passkeyless ? 'Show it' : 'Unlock with passkey to show it'
  );
  reveal.addEventListener('click', () => {
    void revealFingerprint(ctx.deps, state, reveal, fingerprint, outcome);
  });
  const passkeys = h(
    'ul',
    { class: 'row-list', id: 'passkeys' },
    ...state.passkeys.map((passkey) => {
      const tail = passkey.credential_id.slice(-6);
      const button = h(
        'button',
        {
          type: 'button',
          class: 'btn is-small',
          'aria-label': `Bind passkey ending ${tail}`,
        },
        'Bind'
      );
      button.addEventListener('click', () => {
        void bind(ctx, state, button, outcome, again);
      });
      return h(
        'li',
        {},
        h(
          'span',
          { class: 'row-main' },
          h('strong', {}, `Passkey ending ${tail}`),
          h(
            'span',
            { class: 'row-meta' },
            passkey.bound
              ? 'Holds your key.'
              : 'Signs you in, but doesn\u2019t hold your key yet.'
          )
        ),
        passkey.bound
          ? h('span', { class: 'row-kind' }, 'Bound')
          : passkeyless
            ? null
            : button
      );
    })
  );
  return h(
    'section',
    { class: 'dashboard-section', 'aria-labelledby': 'identity-title' },
    h(
      'h2',
      { class: 'dashboard-section-title', id: 'identity-title' },
      'Private-share key'
    ),
    h(
      'p',
      { class: 'dashboard-session-info' },
      `Signed in as ${identity.email}`
    ),
    h(
      'p',
      { class: 'fp-caption', id: 'fp-identity-caption' },
      'Your fingerprint'
    ),
    reveal,
    fingerprint,
    h(
      'p',
      { class: 'dashboard-section-note', style: 'margin-top:0.75rem' },
      'People you share with and agents you approve compare this with what their screen shows. Read it to them; don\u2019t send it by email or chat.'
    ),
    h('h3', { class: 'dash-sub' }, 'Passkeys'),
    passkeys,
    passkeyless
      ? h(
          'p',
          { class: 'dash-outcome' },
          'To add a passkey, use a browser that already has one of yours.'
        )
      : null,
    outcome
  );
}

/**
 * Unlocks the key in this page, then shows the fingerprint computed from that
 * unlocked identity. The service's identity ID is never shown unverified.
 */
async function revealFingerprint(
  deps: ViewerDeps,
  state: IdentityStateJSON,
  button: HTMLButtonElement,
  fingerprint: HTMLElement,
  outcome: HTMLElement
): Promise<void> {
  let restore = waiting(button, 'Opening');
  try {
    let identity = await resumeIdentity(deps, state).catch(() => undefined);
    if (identity === undefined) {
      restore();
      restore = waiting(
        button,
        browserOpsOf(deps).isAuthorized(deps) ? 'Working' : 'First tap'
      );
      identity = await privateKeysOf(deps).unlock(deps, state, undefined, true);
      void rememberIdentity(deps, identity).catch(() => {});
    }
    const value = await identityFingerprint(
      identity.identityId,
      identity.email
    );
    restore();
    setChildren(fingerprint, ...fingerprintGroups(formatFingerprint(value)));
    button.hidden = true;
  } catch (error) {
    restore();
    outcome.className = 'dash-outcome is-bad';
    setChildren(outcome, problemMessage(error));
  }
}

async function bind(
  ctx: PrivateDashboardContext,
  state: IdentityStateJSON,
  button: HTMLButtonElement,
  outcome: HTMLElement,
  again: () => void
): Promise<void> {
  const restore = waiting(button, 'First tap');
  try {
    const identity = await privateKeysOf(ctx.deps).unlock(ctx.deps, state);
    restore();
    const bound = await bindPasskey(ctx.deps, identity);
    outcome.className = 'dash-outcome is-ok';
    setChildren(
      outcome,
      `Passkey ending ${bound.credentialId.slice(-6)} now holds your key.`
    );
    again();
  } catch (error) {
    restore();
    outcome.className = 'dash-outcome is-bad';
    setChildren(outcome, problemMessage(error));
  }
}

interface Listing {
  readonly owned: OwnedRelic[];
  readonly shared_with_me: SharedRelic[];
  readonly coverageUnavailable?: boolean;
}

/**
 * The owner's reliks. Coverage is the slow part: if the service cannot finish
 * it, the lists still load and the repair prompt is simply absent.
 */
function loadListing(ctx: PrivateDashboardContext): Promise<Listing> {
  return privateApi<Listing>(
    ctx.deps,
    'GET',
    '/api/identity/relics?coverage=1'
  ).catch(async (error: unknown) => {
    if (error instanceof PrivateApiError && error.status >= 500) {
      const answer = await privateApi<Listing>(
        ctx.deps,
        'GET',
        '/api/identity/relics'
      );
      return { ...answer, coverageUnavailable: true };
    }
    throw error;
  });
}

async function relicSections(
  ctx: PrivateDashboardContext,
  state: IdentityStateJSON,
  answer: Listing,
  again: () => void
): Promise<HTMLElement[]> {
  const badges = sharingOf(state)?.links === true;
  const titles = new Map<string, HTMLElement>();
  const gaps = answer.owned.filter(
    (relic) => (relic.coverage_gaps ?? []).length > 0
  );
  const missing = gaps.reduce(
    (total, relic) => total + (relic.coverage_gaps ?? []).length,
    0
  );
  const holder = state.identity?.recovery ?? null;
  const repairOutcome = h('p', {
    class: 'dash-outcome',
    id: 'coverage-repair-outcome',
    role: 'status',
    'aria-live': 'polite',
  });
  const repair = h(
    'button',
    { type: 'button', class: 'btn is-small', 'data-action': 'repair-coverage' },
    'Repair'
  );
  if (holder) {
    repair.addEventListener('click', () => {
      const restore = waiting(repair, 'Repairing');
      void repairCoverage(ctx.deps, state, holder)
        .then((result) => {
          restore();
          repairOutcome.className = 'dash-outcome is-ok';
          setChildren(
            repairOutcome,
            `Repaired ${result.stored} wrap${result.stored === 1 ? '' : 's'} for ${holder.email}.${result.refused.length === 0 ? '' : ` Skipped ${result.refused.length} relik${result.refused.length === 1 ? '' : 's'} whose versions belong to another owner.`}`
          );
          again();
        })
        .catch((error: unknown) => {
          restore();
          repairOutcome.className = 'dash-outcome is-bad';
          setChildren(repairOutcome, problemMessage(error));
        });
    });
  }
  const holderName = holder?.email ?? 'your recovery key holder';
  const gapText =
    missing === 1
      ? `1 version of 1 relik can\u2019t be read by ${holderName} yet.`
      : `${missing} versions of ${gaps.length} relik${gaps.length === 1 ? '' : 's'} can\u2019t be read by ${holderName} yet.`;
  const copiesOf = new Map<string, number>();
  for (const { origin_relic_id: origin } of answer.owned) {
    if (origin !== undefined) {
      copiesOf.set(origin, (copiesOf.get(origin) ?? 0) + 1);
    }
  }
  return [
    h(
      'section',
      { class: 'dashboard-section', 'aria-labelledby': 'owned-title' },
      h(
        'h2',
        { class: 'dashboard-section-title', id: 'owned-title' },
        'Reliks you own'
      ),
      h(
        'p',
        { class: 'dashboard-section-note' },
        'Owned reliks are listed by catalog number. Open one to see what it is. A public copy or a link relik has its settings in its own Settings.'
      ),
      answer.coverageUnavailable
        ? h(
            'p',
            { class: 'dashboard-section-note', role: 'status' },
            "Couldn't check recovery coverage. Try again later."
          )
        : null,
      gaps.length > 0 && holder
        ? h(
            'div',
            { class: 'gap-banner', id: 'coverage-gap' },
            h('span', { id: 'coverage-text' }, gapText),
            repair
          )
        : null,
      repairOutcome,
      showNames(ctx, answer.owned, titles),
      h(
        'ul',
        { class: 'row-list', id: 'owned' },
        ...answer.owned.map((relic) =>
          ownedRow(relic, copiesOf.get(relic.relic_id) ?? 0, badges, titles)
        )
      )
    ),
    h(
      'section',
      { class: 'dashboard-section', 'aria-labelledby': 'shared-title' },
      h(
        'h2',
        { class: 'dashboard-section-title', id: 'shared-title' },
        'Private reliks shared with you'
      ),
      h(
        'ul',
        { class: 'row-list', id: 'shared' },
        ...answer.shared_with_me.map((relic) => sharedRow(relic))
      )
    ),
  ];
}

/**
 * Private titles are sealed to the owner, so the list shows catalog numbers
 * until one tap opens them.
 */
function showNames(
  ctx: PrivateDashboardContext,
  owned: readonly OwnedRelic[],
  titles: ReadonlyMap<string, HTMLElement>
): HTMLElement | null {
  const sealed = owned.flatMap((relic) =>
    relic.owner_title
      ? [{ relicId: relic.relic_id, ownerTitle: relic.owner_title }]
      : []
  );
  if (sealed.length === 0) return null;
  const outcome = h('p', {
    class: 'dash-outcome',
    role: 'status',
    'aria-live': 'polite',
  });
  const button = h(
    'button',
    { type: 'button', class: 'btn is-small', 'data-action': 'show-titles' },
    passkeyLabel(ctx.deps, 'Show titles')
  );
  const wrapper = h('div', { class: 'show-titles' });
  button.addEventListener('click', () => {
    const restore = waiting(button);
    void unlockOwner(ctx.deps)
      .then(async (identity) => {
        const recipient = {
          publicKey: identity.kemPublicKey,
          dh: (peer: Uint8Array) => identity.dh(peer),
        };
        await Promise.all(
          sealed.map(async ({ relicId, ownerTitle }) => {
            // A title sealed under an earlier key stays unshown.
            const title = await openOwnerTitle({
              recipient,
              relicId,
              ownerTitle,
            }).catch(() => undefined);
            const slot = titles.get(relicId);
            if (title !== undefined && slot !== undefined) {
              setChildren(slot, title);
              slot.hidden = false;
            }
          })
        );
        wrapper.hidden = true;
      })
      .catch((error: unknown) => {
        restore();
        outcome.className = 'dash-outcome is-bad';
        setChildren(outcome, problemMessage(error));
      });
  });
  wrapper.append(button, outcome);
  return wrapper;
}

/** Who can open a private relik, when the listing counts it. */
function accessBadge(relic: OwnedRelic): string | undefined {
  if (relic.people === undefined || relic.links === undefined) {
    return undefined;
  }
  const parts = [
    relic.people === 0 ? '' : plural(relic.people, 'person', 'people'),
    relic.links === 0 ? '' : plural(relic.links, 'link'),
  ].filter((part) => part !== '');
  return parts.length === 0 ? 'Only you' : parts.join(', ');
}

function ownedRow(
  relic: OwnedRelic,
  copies: number,
  badges: boolean,
  titles: Map<string, HTMLElement>
): HTMLElement {
  const kind =
    relic.access === 'public_copy'
      ? 'Public'
      : relic.access === 'public'
        ? 'Link'
        : 'Private';
  const copyCount =
    copies > 0
      ? ` \u00b7 ${copies} public ${copies === 1 ? 'copy' : 'copies'}`
      : '';
  const waiting =
    relic.pending_requests > 0
      ? ` \u00b7 ${relic.pending_requests} waiting`
      : '';
  let meta = `v${relic.current_version}${copyCount}${waiting}`;
  if (kind === 'Public' && relic.origin_relic_id !== undefined) {
    const of = `copy of v${relic.origin_version} of ${relic.origin_relic_id}`;
    meta = relic.title ? `${relic.title} \u00b7 ${of}` : `C${of.slice(1)}`;
  }
  let badge = kind === 'Public' ? 'row-kind is-patina' : 'row-kind';
  let label = kind;
  if (badges && kind === 'Link') {
    badge = 'row-kind is-plain';
    label = 'Old-style link';
  } else if (badges && kind === 'Private') {
    const access = accessBadge(relic);
    if (access !== undefined) {
      badge = `row-kind is-plain${access === 'Only you' ? '' : ' is-patina'}`;
      label = access;
    }
  }
  const title = relic.owner_title
    ? h('strong', { 'data-owner-title': true, hidden: true })
    : null;
  if (title !== null) titles.set(relic.relic_id, title);
  return h(
    'li',
    { 'data-owned': relic.relic_id },
    h(
      'span',
      { class: 'row-main' },
      title,
      h(
        'a',
        {
          class: 'is-mono',
          href: `/${relic.relic_id}`,
          style: 'font-size:0.82rem;word-break:break-all',
        },
        relic.relic_id
      ),
      h(
        'span',
        { class: 'row-meta' },
        `${meta} \u00b7 ${expiryText(relic.expires_at)}`
      )
    ),
    h('span', { class: badge }, label)
  );
}

function sharedRow(relic: SharedRelic): HTMLElement {
  return h(
    'li',
    {},
    h(
      'span',
      { class: 'row-main' },
      h(
        'a',
        {
          class: 'is-mono',
          href: `/${relic.relic_id}`,
          style: 'font-size:0.82rem;word-break:break-all',
        },
        relic.relic_id
      ),
      h(
        'span',
        { class: 'row-meta' },
        `From ${relic.owner.email} \u00b7 ${versionsPhrase(relic.readable_versions)} \u00b7 ${expiryText(relic.expires_at)}`
      )
    )
  );
}

/** "expires 11 Nov 2026", or "never expires" for a relik with no lifetime. */
function expiryText(expiresAt: string | null): string {
  return expiresAt === null
    ? 'never expires'
    : `expires ${formatUtcDay(expiresAt)}`;
}
