/**
 * Authorized browsers on the dashboard (docs/plans/authorized-browsers, mock
 * states 4a to 4g), and what the Devices section shares with them: both lists,
 * the dialog that names everything a removal takes, and the passkey-less
 * wording of an authorized browser.
 *
 * What a removal takes is the service's answer (`removal_cascade`), never
 * derived here. The removal signs one `device_revocation` for every machine it
 * names, in the same tap.
 */

import {
  type BrowserAuthorizerJSON,
  type BrowserListJSON,
  type BrowserListRowJSON,
  browserFingerprint,
  type DeviceListRowJSON,
  formatFingerprint,
  type IdentityStateJSON,
  type RemovalCascadeJSON,
} from '@relic/format/private';
import type { ViewerDeps } from '../viewer.ts';
import { formatUtcDay } from './access-log.ts';
import { browserLabel, currentBrowser, forgetBrowser } from './browser-key.ts';
import {
  type Child,
  h,
  PrivateApiError,
  privateApi,
  problemMessage,
  setChildren,
  waiting,
} from './fingerprint-input.ts';
import { nowMs, type StatementDraft } from './keys.ts';
import { browserOpsOf, privateKeysOf } from './ops.ts';

/** The owner's browsers and machines, read once for the sections that name both. */
export interface OwnerAccess {
  readonly browsers: Promise<readonly BrowserListRowJSON[]>;
  readonly devices: Promise<readonly DeviceListRowJSON[]>;
}

export function readOwnerAccess(
  deps: ViewerDeps,
  state: IdentityStateJSON
): OwnerAccess {
  const devices = privateApi<{ devices: DeviceListRowJSON[] }>(
    deps,
    'GET',
    '/api/devices'
  ).then((answer) => answer.devices);
  // A service that predates authorized browsers has none to list.
  const browsers =
    state.browser_auth === undefined
      ? Promise.resolve([])
      : privateApi<BrowserListJSON>(deps, 'GET', '/api/browsers').then(
          (answer) => answer.browsers
        );
  // Each section reports its own failure.
  devices.catch(() => {});
  browsers.catch(() => {});
  return { browsers, devices };
}

/** A button label: an authorized browser is asked for no passkey. */
export function signedLabel(deps: ViewerDeps, label: string): string {
  return browserOpsOf(deps).isAuthorized(deps)
    ? label
    : `${label} with passkey`;
}

/** The browser this page is running in, if it is an authorized one. */
export function thisBrowserId(deps: ViewerDeps): Promise<string | undefined> {
  return currentBrowser(deps).then(
    (record) => record?.browserId,
    () => undefined
  );
}

export function nameOfBrowser(browser: { readonly label: string }): string {
  return browserLabel(browser.label) || 'A browser';
}

/** "A", "A and B", "A, B and C". */
export function listed(names: readonly string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** What allowed a browser, as the end of "Authorized 31 Dec 2026 ...". */
function allowedBy(
  by: BrowserAuthorizerJSON,
  browsers: readonly BrowserListRowJSON[],
  devices: readonly DeviceListRowJSON[]
): string {
  switch (by.kind) {
    case 'passkey':
      return 'with your passkey';
    case 'browser': {
      const from = browsers.find((row) => row.browser_id === by.browser_id);
      return `from ${from ? nameOfBrowser(from) : 'another browser'}`;
    }
    case 'device': {
      const from = devices.find((row) => row.device_id === by.device_id);
      return `by ${from?.label ?? 'a computer'}`;
    }
  }
}

/** One thing a removal takes, as the dialog names it. */
export interface Named {
  readonly name: string;
  readonly about: string;
}

/** Everything else that goes with a removed browser or a revoked machine. */
export interface Goes {
  /** Browsers removed with it. */
  readonly removed: readonly Named[];
  /** Machines revoked with it, each needing its signature. */
  readonly revoked: readonly Named[];
  /** Machines that stay but lose the authority to authorize browsers. */
  readonly stops: readonly Named[];
}

export function goesWith(
  from: {
    readonly browserId?: string;
    readonly deviceId?: string;
    readonly cascade: RemovalCascadeJSON | undefined;
  },
  browsers: readonly BrowserListRowJSON[],
  devices: readonly DeviceListRowJSON[]
): Goes {
  const { browser_ids: browserIds = [], device_ids: deviceIds = [] } =
    from.cascade ?? {};
  const gone = new Set(browserIds);
  if (from.browserId !== undefined) gone.add(from.browserId);
  return {
    removed: browserIds.map((id) => {
      const row = browsers.find((browser) => browser.browser_id === id);
      return row === undefined
        ? { name: 'A browser', about: 'Browser' }
        : {
            name: nameOfBrowser(row),
            about: `Browser, authorized ${formatUtcDay(row.authorized_at)} ${allowedBy(row.authorized_by, browsers, devices)}`,
          };
    }),
    revoked: deviceIds.map((id) => {
      const row = devices.find((device) => device.device_id === id);
      return {
        name: row?.label ?? 'A computer',
        about: `${row === undefined ? 'Device.' : `Device, approved ${formatUtcDay(row.certified_at)}.`} It can\u2019t publish or open your reliks any more.`,
      };
    }),
    stops: devices
      .filter(
        (device) =>
          device.revoked_at === null &&
          device.device_id !== from.deviceId &&
          !deviceIds.includes(device.device_id) &&
          typeof device.authority_granted_by_browser === 'string' &&
          gone.has(device.authority_granted_by_browser)
      )
      .map((device) => ({
        name: device.label,
        about: 'Device. It still publishes and reads your private reliks.',
      })),
  };
}

export function goesList(
  lead: string,
  items: readonly Named[]
): readonly HTMLElement[] {
  if (items.length === 0) return [];
  return [
    h('p', { class: 'ab-goes-lead' }, lead),
    h(
      'ul',
      { class: 'ab-goes' },
      ...items.map((item) =>
        h('li', {}, h('strong', {}, item.name), h('span', {}, item.about))
      )
    ),
  ];
}

export function goesLists(goes: Goes): readonly HTMLElement[] {
  return [
    ...goesList('Also removed with it', goes.removed),
    ...goesList('Also revoked with it', goes.revoked),
    ...goesList('Stops authorizing browsers', goes.stops),
  ];
}

/** The statements a removal signs for the machines it revokes along the way. */
export function deviceRevocations(
  deviceIds: readonly string[],
  at: number,
  identityId: string
): StatementDraft[] {
  return deviceIds.map((deviceId) => ({
    kind: 'device_revocation',
    statement: { at, device_id: deviceId, owner_identity_id: identityId },
  }));
}

/**
 * The service's list of machines moved on after this page read it. It can say
 * so before anything is removed, or after the first thing is.
 */
export const CASCADE_CHANGED =
  'What goes with it has changed, so the removal is not finished. Check the list and try again.';

export function cascadeChanged(error: unknown): boolean {
  return (
    error instanceof PrivateApiError &&
    error.code === 'device_revocations_required'
  );
}

/** Asks before something that takes things away. `confirm` carries the tap. */
export function askSheet(
  dialog: HTMLDialogElement,
  sheet: {
    readonly title: string;
    readonly body: readonly Child[];
    readonly button: string;
    readonly action: string;
  },
  confirmed: () => void
): void {
  const confirm = h(
    'button',
    { type: 'button', class: 'action danger', 'data-action': sheet.action },
    sheet.button
  );
  const cancel = h(
    'button',
    { type: 'button', class: 'btn', 'data-cancel': true },
    'Cancel'
  );
  cancel.addEventListener('click', () => dialog.close());
  confirm.addEventListener('click', () => {
    dialog.close();
    confirmed();
  });
  setChildren(
    dialog,
    h(
      'div',
      { class: 'sheet-body' },
      h('h2', { id: `${dialog.id}-title` }, sheet.title),
      ...sheet.body,
      h('div', { class: 'sheet-actions' }, confirm, cancel)
    )
  );
  dialog.showModal();
}

/**
 * The dashboard of a browser that just removed itself (mock 1e). Its session
 * is refused from here on, so nothing else on the page can stay.
 */
export function showRemovedHere(from: Element, also?: string): void {
  const host = from.closest('.dashboard-container') ?? document.body;
  const heading = h(
    'h2',
    { class: 'dashboard-section-title', tabindex: '-1' },
    'This browser was removed'
  );
  setChildren(
    host as HTMLElement,
    h(
      'section',
      {
        class: 'dashboard-section is-attention',
        'data-browser-removed-card': true,
      },
      heading,
      h(
        'p',
        { class: 'dashboard-section-note' },
        'It can\u2019t open your private reliks or act as you any more. Its key is deleted from this browser.'
      ),
      also === undefined
        ? null
        : h('p', { class: 'dashboard-section-note' }, also),
      h(
        'div',
        { class: 'card-actions' },
        h(
          'a',
          { class: 'action primary', href: '/authorize-browser' },
          'Authorize it again'
        ),
        h('a', { class: 'action', href: '/dashboard' }, 'Sign in with email')
      ),
      h(
        'p',
        { class: 'dashboard-section-note' },
        'Didn\u2019t expect this? Open your dashboard on a device with your passkey and check the list of browsers.'
      )
    )
  );
  heading.focus();
}

export interface BrowsersContext {
  readonly deps: ViewerDeps;
  readonly state: IdentityStateJSON;
  readonly access: OwnerAccess;
  /** The outcome of the last action, carried across the page's re-render. */
  readonly notice?:
    | { readonly text: string; readonly bad: boolean }
    | undefined;
  onChanged(message: string, bad?: boolean): void;
}

/** The browser list with removal, for the dashboard. */
export function browsersSection(ctx: BrowsersContext): HTMLElement {
  const list = h('ul', { class: 'row-list', id: 'browser-list' });
  const outcome = h('p', {
    class: 'dash-outcome',
    id: 'browser-outcome',
    role: 'status',
    'aria-live': 'polite',
  });
  const dialog = h('dialog', {
    class: 'sheet',
    id: 'browser-dialog',
    'aria-labelledby': 'browser-dialog-title',
  });
  if (ctx.notice?.text) {
    outcome.className = `dash-outcome ${ctx.notice.bad ? 'is-bad' : 'is-ok'}`;
    setChildren(outcome, ctx.notice.text);
  }
  const section = h(
    'section',
    {
      class: 'dashboard-section',
      id: 'browsers',
      'aria-labelledby': 'browsers-title',
      // Where the feature is off, the list shows only if there is something to
      // remove: removal always works.
      hidden: ctx.state.browser_auth !== true,
    },
    h(
      'h2',
      { class: 'dashboard-section-title', id: 'browsers-title' },
      'Browsers'
    ),
    h(
      'p',
      { class: 'dashboard-section-note' },
      'Browsers that act as you without a passkey. Each one can open, share, change, delete, stamp and sign until you remove it.'
    ),
    list,
    outcome,
    dialog
  );
  void loadBrowsers(ctx, section, list, outcome, dialog);
  return section;
}

async function loadBrowsers(
  ctx: BrowsersContext,
  section: HTMLElement,
  list: HTMLElement,
  outcome: HTMLElement,
  dialog: HTMLDialogElement
): Promise<void> {
  try {
    const browsers = await ctx.access.browsers;
    // Naming machines is all this needs them for.
    const devices = await ctx.access.devices.catch(() => []);
    if (browsers.length === 0) {
      const page = `${new URL(ctx.deps.serviceOrigin).host}/authorize-browser`;
      list.replaceWith(
        h(
          'p',
          { class: 'panel-empty' },
          'No browsers yet. To add one, open ',
          h('a', { href: '/authorize-browser' }, page),
          ' in it.'
        )
      );
    } else {
      section.hidden = false;
      const current = await thisBrowserId(ctx.deps);
      const ordered = [...browsers].sort(
        (a, b) =>
          Number(a.revoked_at !== null) - Number(b.revoked_at !== null) ||
          (b.revoked_at ?? b.authorized_at).localeCompare(
            a.revoked_at ?? a.authorized_at
          )
      );
      setChildren(
        list,
        ...(await Promise.all(
          ordered.map((row) =>
            browserRow(ctx, row, {
              browsers,
              devices,
              current,
              outcome,
              dialog,
            })
          )
        ))
      );
    }
    // The page a new browser sends its owner to names this section, which was
    // not there when the browser looked for it.
    if (ctx.notice?.text) outcome.scrollIntoView?.({ block: 'nearest' });
    else if (new URL(ctx.deps.locationHref).hash === '#browsers') {
      section.scrollIntoView?.();
    }
  } catch (error) {
    section.hidden = false;
    outcome.className = 'dash-outcome is-bad';
    setChildren(outcome, problemMessage(error));
  }
}

interface RowContext {
  readonly browsers: readonly BrowserListRowJSON[];
  readonly devices: readonly DeviceListRowJSON[];
  readonly current: string | undefined;
  readonly outcome: HTMLElement;
  readonly dialog: HTMLDialogElement;
}

function lastSignIn(deps: ViewerDeps, at: string | null): string {
  if (at === null) return 'Not signed in yet.';
  const day = formatUtcDay(at);
  return `Last signed in ${day === formatUtcDay(nowMs(deps)) ? 'today' : day}.`;
}

async function browserRow(
  ctx: BrowsersContext,
  row: BrowserListRowJSON,
  page: RowContext
): Promise<HTMLElement> {
  const label = nameOfBrowser(row);
  if (row.revoked_at !== null) {
    const parent = page.browsers.find(
      (browser) => browser.browser_id === row.revoked_with
    );
    // A removal that stopped partway still lists what is left under it.
    const { browser_ids, device_ids } = row.removal_cascade;
    let finish: HTMLButtonElement | null = null;
    if (browser_ids.length + device_ids.length > 0) {
      const retry = h(
        'button',
        {
          type: 'button',
          class: 'btn is-small is-danger',
          'data-action': 'finish-removal',
          'aria-label': `Finish removing ${label}`,
        },
        'Finish removing'
      );
      retry.addEventListener('click', () => {
        askRemove(ctx, row, page, retry);
      });
      finish = retry;
    }
    return h(
      'li',
      { 'data-browser': row.browser_id },
      h(
        'span',
        { class: 'row-main' },
        h('strong', {}, label),
        h(
          'span',
          { class: 'row-meta' },
          `Removed ${formatUtcDay(row.revoked_at)}${parent ? `, with ${nameOfBrowser(parent)}` : ''}.${finish ? ' Its removal did not finish.' : ''}`
        )
      ),
      h(
        'span',
        { class: 'row-end' },
        finish,
        h('span', { class: 'row-kind' }, 'Removed')
      )
    );
  }
  // The same eight characters the browser showed while it asked.
  const code = formatFingerprint(await browserFingerprint(row.browser_id))
    .split(' ')
    .slice(0, 2)
    .join(' ');
  const mine = row.browser_id === page.current;
  const button = h(
    'button',
    {
      type: 'button',
      class: 'btn is-small is-danger',
      'data-action': 'remove-browser',
      'aria-label': `Remove ${label}`,
    },
    'Remove'
  );
  button.addEventListener('click', () => {
    askRemove(ctx, row, page, button);
  });
  return h(
    'li',
    { 'data-browser': row.browser_id },
    h(
      'span',
      { class: 'row-main' },
      h('strong', {}, label),
      h(
        'span',
        { class: 'row-meta' },
        `Authorized ${formatUtcDay(row.authorized_at)} ${allowedBy(row.authorized_by, page.browsers, page.devices)}. `,
        mine
          ? h('span', { class: 'is-here' }, 'You are using it now.')
          : lastSignIn(ctx.deps, row.last_sign_in_at)
      ),
      h('span', { class: 'row-meta is-mono' }, code)
    ),
    button
  );
}

function askRemove(
  ctx: BrowsersContext,
  row: BrowserListRowJSON,
  page: RowContext,
  button: HTMLButtonElement
): void {
  const label = nameOfBrowser(row);
  const mine = row.browser_id === page.current;
  // Removing what let this browser in removes this browser too.
  const takesThis =
    mine ||
    (page.current !== undefined &&
      row.removal_cascade.browser_ids.includes(page.current));
  const goes = goesWith(
    { browserId: row.browser_id, cascade: row.removal_cascade },
    page.browsers,
    page.devices
  );
  const by = row.authorized_by;
  // A machine that keeps its authority can put this browser straight back.
  const lets = page.devices.filter(
    (device) =>
      device.authorizes_browsers === true &&
      device.revoked_at === null &&
      !row.removal_cascade.device_ids.includes(device.device_id) &&
      !goes.stops.some((stopped) => stopped.name === device.label)
  );
  const approver =
    by.kind === 'device'
      ? lets.find((device) => device.device_id === by.device_id)
      : undefined;
  const others = goes.removed.length + goes.revoked.length;
  const unfinished = row.revoked_at !== null;
  let confirmLabel = 'Remove';
  if (unfinished) confirmLabel = 'Finish removing';
  else if (mine) confirmLabel = 'Remove this browser';
  else if (others === 1 && goes.removed.length === 1) {
    confirmLabel = 'Remove both browsers';
  } else if (others > 0) confirmLabel = `Remove all ${others + 1}`;
  const several = goes.removed.length > 0 || goes.revoked.length > 0;
  askSheet(
    page.dialog,
    {
      title: unfinished
        ? `Finish removing ${label}?`
        : mine
          ? 'Remove this browser?'
          : `Remove ${label}?`,
      body: [
        h(
          'p',
          { class: 'sheet-warning' },
          mine
            ? 'You are using it now. It signs out, and its key is deleted.'
            : takesThis
              ? 'The browser you are using goes with it: it signs out, and its key is deleted.'
              : 'Its next request is refused. After that it can\u2019t open your private reliks or act as you.'
        ),
        ...goesLists(goes),
        approver === undefined
          ? null
          : h(
              'p',
              { class: 'sheet-fine' },
              `${approver.label} approved it and can approve it again. To prevent that, choose Stop authorizing under Devices.`
            ),
        mine
          ? h(
              'p',
              { class: 'sheet-fine' },
              `To use it again, authorize it from a device with your passkey${lets.length > 0 ? `, or from ${listed(lets.map((device) => device.label))}` : ''}.`
            )
          : null,
        h(
          'p',
          { class: 'sheet-fine' },
          several
            ? 'Files they already opened may still be on those computers.'
            : 'Files it already opened may still be on that computer.'
        ),
      ],
      button: signedLabel(ctx.deps, confirmLabel),
      action: 'confirm-browser',
    },
    () => {
      void removeBrowser(ctx, row, goes, takesThis, button, page.outcome);
    }
  );
}

function removedLine(label: string, goes: Goes): string {
  const removed = [label, ...goes.removed.map((item) => item.name)];
  // Two browsers often share a name, and "A and A" reads as a mistake.
  const named =
    new Set(removed).size < removed.length
      ? `${removed.length} browsers`
      : listed(removed);
  const parts = [
    `Removed ${named}. ${removed.length > 1 ? 'Their next requests are' : 'Its next request is'} refused.`,
  ];
  if (goes.revoked.length > 0) {
    parts.push(`Revoked ${listed(goes.revoked.map((item) => item.name))}.`);
  }
  if (goes.stops.length > 0) {
    parts.push(
      `${listed(goes.stops.map((item) => item.name))} can no longer authorize browsers.`
    );
  }
  return parts.join(' ');
}

async function removeBrowser(
  ctx: BrowsersContext,
  row: BrowserListRowJSON,
  goes: Goes,
  takesThis: boolean,
  button: HTMLButtonElement,
  outcome: HTMLElement
): Promise<void> {
  const restore = waiting(button, 'Waiting');
  const at = nowMs(ctx.deps);
  try {
    const tapped = await privateKeysOf(ctx.deps).attest(ctx.deps, {
      purpose: 'browser_revoke',
      // The dialog was the confirmation.
      confirmed: true,
      build: (identityId) => [
        {
          kind: 'browser_revocation',
          statement: {
            at,
            browser_id: row.browser_id,
            owner_identity_id: identityId,
          },
        },
        ...deviceRevocations(row.removal_cascade.device_ids, at, identityId),
      ],
    });
    await privateApi(
      ctx.deps,
      'POST',
      `/api/browsers/${row.browser_id}/revoke`,
      { attestation: tapped.bundle }
    );
    if (takesThis) {
      await forgetBrowser(ctx.deps).catch(() => {});
      showRemovedHere(button);
      return;
    }
    ctx.onChanged(removedLine(nameOfBrowser(row), goes));
  } catch (error) {
    restore();
    if (cascadeChanged(error)) {
      ctx.onChanged(CASCADE_CHANGED, true);
      return;
    }
    outcome.className = 'dash-outcome is-bad';
    setChildren(outcome, problemMessage(error));
  }
}
