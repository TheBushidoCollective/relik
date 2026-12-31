/**
 * Devices (section 4.7 and 4.12, mock `#devices` and `#device-approval`). An
 * agent such as relic-mcp publishes private relics with a certified device
 * key. Approval is two typed comparisons: the owner types the device
 * fingerprint relic-mcp shows before tapping, then types the owner fingerprint
 * this page shows into `relic_confirm_device`. Both are the full 160-bit form.
 */

import {
  type BrowserListRowJSON,
  type DeviceListRowJSON,
  decodeBase64url,
  deviceFingerprint,
  deviceIdOf,
  formatFingerprint,
  type IdentityStateJSON,
  identityFingerprint,
  type LinkJSON,
} from '@relic/format/private';
import type { ViewerDeps } from '../viewer.ts';
import { formatUtcDay, formatUtcMinute } from './access-log.ts';
import {
  askSheet,
  CASCADE_CHANGED,
  cascadeChanged,
  deviceRevocations,
  type Goes,
  goesList,
  goesLists,
  goesWith,
  listed,
  nameOfBrowser,
  type OwnerAccess,
  readOwnerAccess,
  showRemovedHere,
  signedLabel,
  thisBrowserId,
} from './browsers.ts';
import { forgetBrowser } from './browser-key.ts';
import {
  h,
  privateApi,
  problemMessage,
  setChildren,
  typedFingerprint,
  waiting,
  fingerprintGroups,
} from './fingerprint-input.ts';
import { nowMs, type StatementDraft, type UnlockedIdentity } from './keys.ts';
import {
  CAN_LABEL,
  listLinks,
  plural,
  sharingOf,
  shortLinkId,
  turnOffLink,
  unlockOwner,
} from './links-section.ts';
import { SealMismatchError, verifyDeviceCert } from './open.ts';
import { privateKeysOf } from './ops.ts';

/** A device certificate lasts a year (config `deviceCertMaxDays`). */
const DEVICE_CERT_MS = 365 * 24 * 60 * 60 * 1000;

/** An owned relik that may hold links a machine made. */
export interface LinkHolder {
  readonly relic_id: string;
  readonly access?: string;
  /** Live links, when the listing counts them. */
  readonly links?: number;
  /** Devices that signed live links, when the listing names them. */
  readonly link_devices?: readonly string[];
}

export interface DevicesContext {
  readonly deps: ViewerDeps;
  readonly state: IdentityStateJSON;
  /** The owner's reliks, for the links each machine made. */
  readonly relics?: Promise<readonly LinkHolder[]>;
  /** Browsers and machines the page already asked for. Read here otherwise. */
  readonly access?: OwnerAccess;
  /** The outcome of the last action, carried across the page's re-render. */
  readonly notice?: DeviceNotice;
  /** Called after a device is revoked or approved. */
  onChanged(message: string, bad?: boolean): void;
}

export interface DeviceNotice {
  readonly text: string;
  readonly bad: boolean;
}

/** A live link a machine made. */
interface MadeLink {
  readonly relicId: string;
  readonly json: LinkJSON;
}

/** The live links each device signed. `partial` when some relik's links could not be read. */
interface MadeLinks {
  readonly byDevice: ReadonlyMap<string, readonly MadeLink[]>;
  readonly partial: boolean;
}

/** Whether the listing leaves room for a live link this device, or any, signed. */
function mayHoldLinks(relic: LinkHolder, deviceId?: string): boolean {
  if (relic.access !== 'private') return false;
  if (relic.link_devices === undefined) return relic.links !== 0;
  return deviceId === undefined
    ? relic.link_devices.length > 0
    : relic.link_devices.includes(deviceId);
}

/** The live links machines signed on these reliks, read from the service now. */
async function readMadeLinks(
  deps: ViewerDeps,
  relics: readonly LinkHolder[]
): Promise<MadeLinks> {
  const byDevice = new Map<string, MadeLink[]>();
  let partial = false;
  const now = Date.now();
  await Promise.all(
    relics.map(async ({ relic_id: relicId }) => {
      const links = await listLinks(deps, relicId).catch(() => {
        partial = true;
        return [];
      });
      for (const json of links) {
        const { signer, statement } = json.link;
        const expires = statement['expires_at'];
        if (
          signer.kind !== 'device' ||
          json.revoked_at !== null ||
          (typeof expires === 'number' && expires <= now)
        ) {
          continue;
        }
        const id = signer.device.device_id;
        byDevice.set(id, [...(byDevice.get(id) ?? []), { relicId, json }]);
      }
    })
  );
  return { byDevice, partial };
}

/** What turning a device's links off did. `unread`: some could not be looked for. */
interface Swept {
  readonly off: number;
  readonly failed: number;
  readonly unread: boolean;
}

/**
 * Turn off every link one device signed, as the service holds them now. Run
 * only after the device is retired: the service then lets it make no more, so
 * a link committed after the dashboard was drawn, or while the passkey sheet
 * was open, is found here. Running it again finishes what failed.
 */
async function turnOffDeviceLinks(
  deps: ViewerDeps,
  identity: UnlockedIdentity,
  deviceId: string
): Promise<Swept> {
  let found: MadeLinks;
  try {
    const { owned } = await privateApi<{ owned: LinkHolder[] }>(
      deps,
      'GET',
      '/api/identity/relics'
    );
    found = await readMadeLinks(
      deps,
      owned.filter((relic) => mayHoldLinks(relic, deviceId))
    );
  } catch {
    return { off: 0, failed: 0, unread: true };
  }
  const links = found.byDevice.get(deviceId) ?? [];
  let failed = 0;
  for (const { relicId, json } of links) {
    try {
      await turnOffLink(deps, identity, relicId, json.link_id);
    } catch {
      failed += 1;
    }
  }
  return { off: links.length - failed, failed, unread: found.partial };
}

function sweptLine({ off, failed, unread }: Swept): string {
  const parts: string[] = [];
  if (off > 0) parts.push(`Turned off ${plural(off, 'link')} it made.`);
  if (failed > 0) {
    parts.push(`${plural(failed, 'link')} couldn\u2019t be turned off.`);
  }
  if (unread) {
    parts.push('Relik couldn\u2019t check every relik for links it made.');
  }
  if (failed > 0 || unread) {
    parts.push(
      'Turn them off from this list or from each relik\u2019s Access panel.'
    );
  }
  return parts.join(' ');
}

/** The device list with revoke, for the dashboard. */
export function devicesSection(ctx: DevicesContext): HTMLElement {
  const list = h('ul', { class: 'row-list', id: 'devices' });
  const outcome = h('p', {
    class: 'dash-outcome',
    id: 'device-outcome',
    role: 'status',
    'aria-live': 'polite',
  });
  const dialog = h('dialog', {
    class: 'sheet',
    id: 'device-dialog',
    'aria-labelledby': 'device-dialog-title',
  });
  if (ctx.notice?.text) {
    outcome.className = `dash-outcome ${ctx.notice.bad ? 'is-bad' : 'is-ok'}`;
    setChildren(outcome, ctx.notice.text);
  }
  void loadDevices(ctx, list, outcome, dialog);
  return h(
    'section',
    { class: 'dashboard-section', 'aria-labelledby': 'devices-title' },
    h(
      'h2',
      { class: 'dashboard-section-title', id: 'devices-title' },
      'Devices'
    ),
    h(
      'p',
      { class: 'dashboard-section-note' },
      'Agents such as relic-mcp that publish private reliks for you without a passkey tap. Each one can read every private relik you own, and one you let authorize browsers can act as you. Revoking one deletes its keys.'
    ),
    list,
    outcome,
    dialog
  );
}

async function loadDevices(
  ctx: DevicesContext,
  list: HTMLElement,
  outcome: HTMLElement,
  dialog: HTMLDialogElement
): Promise<void> {
  try {
    const access = ctx.access ?? readOwnerAccess(ctx.deps, ctx.state);
    const devices = await access.devices;
    // Naming browsers is all this needs them for.
    const browsers = await access.browsers.catch(() => []);
    const current = await thisBrowserId(ctx.deps);
    // Without the listing, revoking still works; it just offers no links. With
    // sharing off, the dashboard is as it was: links made earlier are turned
    // off from each relik's Access panel.
    let made: MadeLinks | undefined;
    if (ctx.relics !== undefined && sharingOf(ctx.state)?.links === true) {
      made = await ctx.relics
        .then((relics) =>
          readMadeLinks(
            ctx.deps,
            relics.filter((relic) => mayHoldLinks(relic))
          )
        )
        .catch(() => undefined);
    }
    const page = {
      browsers,
      devices,
      current,
      outcome,
      dialog,
      made,
    };
    setChildren(
      list,
      ...(await Promise.all(
        devices.map((device) => deviceRow(ctx, device, page))
      ))
    );
    if (ctx.notice?.text) outcome.scrollIntoView?.({ block: 'nearest' });
  } catch (error) {
    setChildren(outcome, problemMessage(error));
    outcome.className = 'dash-outcome is-bad';
  }
}

interface DevicePage {
  readonly browsers: readonly BrowserListRowJSON[];
  readonly devices: readonly DeviceListRowJSON[];
  /** The authorized browser this page is in, if it is one. */
  readonly current: string | undefined;
  readonly outcome: HTMLElement;
  readonly dialog: HTMLDialogElement;
  readonly made: MadeLinks | undefined;
}

async function deviceRow(
  ctx: DevicesContext,
  device: DeviceListRowJSON,
  page: DevicePage
): Promise<HTMLElement> {
  const { outcome, made } = page;
  const fingerprint = formatFingerprint(
    await deviceFingerprint(device.device_id)
  );
  const revoked = device.revoked_at !== null;
  const may = !revoked && device.authorizes_browsers === true;
  const links = made?.byDevice.get(device.device_id) ?? [];
  let linkLine = '';
  if (made !== undefined && links.length > 0) {
    linkLine = ` Made ${plural(links.length, 'link')} that ${links.length === 1 ? 'works' : 'work'} now.`;
  } else if (made !== undefined && !made.partial) {
    linkLine = ' No links.';
  }
  const button = h(
    'button',
    {
      type: 'button',
      class: 'btn is-small is-danger',
      'data-action': 'revoke-device',
      'aria-label': `Revoke ${device.label}`,
    },
    'Revoke'
  );
  const start = (button: HTMLButtonElement): void => {
    const goes = goesWith(
      { deviceId: device.device_id, cascade: device.removal_cascade },
      page.browsers,
      page.devices
    );
    const removal: Removal = {
      goes,
      cascade: device.removal_cascade?.device_ids ?? [],
      takesThis:
        page.current !== undefined &&
        (device.removal_cascade?.browser_ids.includes(page.current) ?? false),
      links: links.length,
    };
    // A device that takes nothing with it is revoked without a dialog. Turning
    // its links off is the default, also when none are known yet.
    const alone =
      goes.removed.length + goes.revoked.length + goes.stops.length === 0;
    if (links.length === 0 && alone) {
      void revokeDevice(ctx, device, button, outcome, removal, {
        turnOff: true,
        confirmed: false,
      });
      return;
    }
    askRevoke(ctx, page.dialog, device, links, removal, (turnOff) => {
      void revokeDevice(ctx, device, button, outcome, removal, {
        turnOff,
        confirmed: true,
      });
    });
  };
  button.addEventListener('click', () => start(button));
  // A removal that stopped partway still lists what is left under this machine.
  const left = device.removal_cascade;
  let finish: HTMLButtonElement | null = null;
  if (revoked && left && left.browser_ids.length + left.device_ids.length > 0) {
    const retry = h(
      'button',
      {
        type: 'button',
        class: 'btn is-small is-danger',
        'data-action': 'finish-removal',
        'aria-label': `Finish removing ${device.label}`,
      },
      'Finish removing'
    );
    retry.addEventListener('click', () => start(retry));
    finish = retry;
  }
  // A retired machine whose links still work: kept on purpose, or a turn-off
  // that did not finish.
  let again: HTMLButtonElement | null = null;
  if (revoked && links.length > 0) {
    const retry = h(
      'button',
      {
        type: 'button',
        class: 'btn is-small is-danger',
        'data-action': 'turn-off-device-links',
      },
      links.length === 1 ? 'Turn off its link' : 'Turn off its links'
    );
    retry.addEventListener('click', () => {
      const restore = waiting(retry);
      void unlockOwner(ctx.deps)
        .then(async (identity) => {
          const swept = await turnOffDeviceLinks(
            ctx.deps,
            identity,
            device.device_id
          );
          ctx.onChanged(sweptLine(swept), swept.failed > 0 || swept.unread);
        })
        .catch((error: unknown) => {
          restore();
          outcome.className = 'dash-outcome is-bad';
          setChildren(outcome, problemMessage(error));
        });
    });
    again = retry;
  }
  let meta: (Node | string | null)[];
  if (revoked) {
    meta = [
      `Revoked ${formatUtcDay(device.revoked_at ?? 0)}.${finish ? ' Its removal did not finish.' : ''}${links.length > 0 ? linkLine : ''}`,
    ];
  } else {
    const approver = page.browsers.find(
      (browser) => browser.browser_id === device.approved_by_browser
    );
    const since = device.browser_authority_granted_at;
    meta = [
      `${device.backend}. Certified ${formatUtcDay(device.certified_at)}, until ${formatUtcDay(device.not_after)}.`,
      typeof device.approved_by_browser === 'string'
        ? ` Approved from ${approver ? nameOfBrowser(approver) : 'an authorized browser'}.`
        : null,
      may ? ' ' : null,
      may
        ? h(
            'span',
            { class: 'is-here' },
            `Can authorize browsers as you${since ? ` since ${formatUtcDay(since)}` : ''}.`
          )
        : null,
      linkLine,
    ];
  }
  let end: HTMLElement = button;
  if (revoked) {
    end = h(
      'span',
      { class: 'row-end' },
      finish,
      again,
      h('span', { class: 'row-kind' }, 'Revoked')
    );
  } else {
    // Taking authority away works with the feature off; granting does not.
    const authority = may
      ? stopButton(ctx, device, page)
      : ctx.state.browser_auth === true && device.not_after > nowMs(ctx.deps)
        ? letButton(ctx, device)
        : null;
    if (authority !== null) {
      end = h('span', { class: 'row-end' }, authority, button);
    }
  }
  return h(
    'li',
    { 'data-device': device.device_id },
    h(
      'span',
      { class: 'row-main' },
      h('strong', {}, device.label),
      h('span', { class: 'row-meta' }, ...meta),
      h('span', { class: 'row-meta is-mono' }, fingerprint)
    ),
    end
  );
}

/** Opens the grant screen at the top of the dashboard. */
function letButton(
  ctx: DevicesContext,
  device: DeviceListRowJSON
): HTMLButtonElement {
  const button = h(
    'button',
    {
      type: 'button',
      class: 'btn is-small',
      'data-action': 'let-authorize',
      'aria-label': `Let ${device.label} authorize browsers`,
    },
    'Let it authorize browsers'
  );
  button.addEventListener('click', () => {
    const dashboard = button.closest('[data-private-dashboard]');
    dashboard?.querySelector('#browser-authority')?.remove();
    const panel = authoritySection(ctx, device.device_id, () => panel.remove());
    dashboard?.prepend(panel);
    panel.scrollIntoView?.();
  });
  return button;
}

function stopButton(
  ctx: DevicesContext,
  device: DeviceListRowJSON,
  page: DevicePage
): HTMLButtonElement {
  const button = h(
    'button',
    {
      type: 'button',
      class: 'btn is-small',
      'data-action': 'stop-authorizing',
      'aria-label': `Stop ${device.label} authorizing browsers`,
    },
    'Stop authorizing'
  );
  button.addEventListener('click', () => {
    const stays = page.browsers.filter(
      (browser) =>
        browser.revoked_at === null &&
        browser.authorized_by.kind === 'device' &&
        browser.authorized_by.device_id === device.device_id
    );
    askSheet(
      page.dialog,
      {
        title: `Stop ${device.label} authorizing browsers?`,
        body: [
          h(
            'p',
            {},
            `Relik deletes the sealed copy of your private-share key it kept for ${device.label}. ${device.label} can still publish and read your private reliks.`
          ),
          ...goesList(
            'Stays until you remove it',
            stays.map((browser) => ({
              name: nameOfBrowser(browser),
              about: `Browser, authorized ${formatUtcDay(browser.authorized_at)} by ${device.label}`,
            }))
          ),
        ],
        button: signedLabel(ctx.deps, 'Stop'),
        action: 'confirm-stop',
      },
      () => {
        void stopAuthorizing(ctx, device, button, page.outcome);
      }
    );
  });
  return button;
}

async function stopAuthorizing(
  ctx: DevicesContext,
  device: DeviceListRowJSON,
  button: HTMLButtonElement,
  outcome: HTMLElement
): Promise<void> {
  const restore = waiting(button, 'Waiting');
  const at = nowMs(ctx.deps);
  try {
    const tapped = await privateKeysOf(ctx.deps).attest(ctx.deps, {
      purpose: 'device_authority',
      confirmed: true,
      build: (identityId) => [
        authorityStatement(device.device_id, false, at, identityId),
      ],
    });
    await privateApi(
      ctx.deps,
      'POST',
      `/api/devices/${device.device_id}/browser-authority`,
      { attestation: tapped.bundle, sealed_bundle: null }
    );
    ctx.onChanged(`${device.label} can no longer authorize browsers.`);
  } catch (error) {
    restore();
    outcome.className = 'dash-outcome is-bad';
    setChildren(outcome, problemMessage(error));
  }
}

function authorityStatement(
  deviceId: string,
  authorize: boolean,
  at: number,
  identityId: string
): StatementDraft {
  return {
    kind: 'device_authority',
    statement: {
      at,
      authorize_browsers: authorize,
      device_id: deviceId,
      owner_identity_id: identityId,
    },
  };
}

/**
 * The grant screen: for `/dashboard?browser-authority=<deviceId>`, which
 * relic-mcp hands out, and for a device row. `done` takes it off the page.
 */
export function authoritySection(
  ctx: DevicesContext,
  deviceId: string,
  done: () => void
): HTMLElement {
  const title = h(
    'h2',
    { class: 'dashboard-section-title', id: 'browser-authority-title' },
    'Let a computer authorize browsers as you?'
  );
  const body = h('div', {}, h('p', {}, 'Reading the device…'));
  const section = h(
    'section',
    {
      class: 'dashboard-section is-attention',
      id: 'browser-authority',
      'aria-labelledby': 'browser-authority-title',
    },
    title,
    body
  );
  void loadAuthority(ctx, deviceId, title, body, done);
  return section;
}

async function loadAuthority(
  ctx: DevicesContext,
  deviceId: string,
  title: HTMLElement,
  body: HTMLElement,
  done: () => void
): Promise<void> {
  const say = (text: string): void => {
    const close = h('button', { type: 'button', class: 'action' }, 'Close');
    close.addEventListener('click', done);
    setChildren(
      body,
      h('p', { class: 'dashboard-section-note' }, text),
      h('div', { class: 'card-actions' }, close)
    );
  };
  let device: DeviceListRowJSON | undefined;
  try {
    const devices = await (ctx.access ?? readOwnerAccess(ctx.deps, ctx.state))
      .devices;
    device = devices.find((row) => row.device_id === deviceId);
  } catch (error) {
    say(problemMessage(error));
    return;
  }
  if (device === undefined) {
    say('That device is not on your account.');
    return;
  }
  const { label, backend } = device;
  title.textContent = `Let ${label} authorize browsers as you?`;
  if (device.revoked_at !== null || device.not_after <= nowMs(ctx.deps)) {
    say(
      `${label} is revoked or its certificate expired. Approve it again from relic-mcp first.`
    );
    return;
  }
  if (device.authorizes_browsers === true) {
    say(
      `${label} can already authorize browsers as you. Go back to your agent and ask again.`
    );
    return;
  }
  if (ctx.state.identity === null) {
    say('First set up your private-share key below.');
    return;
  }
  if (ctx.state.browser_auth !== true) {
    say('Authorizing browsers is not available for your account yet.');
    return;
  }
  const enclave = backend === 'secure-enclave';
  const granted = device;
  const allow = h(
    'button',
    {
      type: 'button',
      class: 'action primary',
      'data-action': 'allow-authority',
    },
    signedLabel(ctx.deps, 'Allow')
  );
  const later = h('button', { type: 'button', class: 'action' }, 'Not now');
  later.addEventListener('click', done);
  const outcome = h('p', {
    class: 'dash-outcome',
    id: 'authority-outcome',
    role: 'status',
    'aria-live': 'polite',
  });
  allow.addEventListener('click', () => {
    void grantAuthority(ctx, granted, allow, outcome, done);
  });
  setChildren(
    body,
    h(
      'p',
      { class: 'dashboard-section-note' },
      `${label} can already publish for you and read every private relik you own. This also gives it your private-share key.`
    ),
    h(
      'dl',
      { class: 'facts' },
      h('dt', {}, 'DEVICE'),
      h('dd', {}, label),
      h('dt', {}, 'ITS OWN KEY'),
      h('dd', {}, enclave ? 'In the Secure Enclave' : 'In a file')
    ),
    h('p', { class: 'ab-can-lead' }, `Agents on ${label} will be able to`),
    h(
      'ul',
      { class: 'ab-can' },
      h('li', {}, 'Sign any browser in as you, without asking you'),
      h(
        'li',
        {},
        'Do anything you can do in Relik, stamping and signing included'
      )
    ),
    h(
      'p',
      { class: 'fp-instruction' },
      enclave
        ? `Its own key can’t be copied off this Mac, but any program running as you there can use it. This lasts until you turn it off or revoke ${label}.`
        : `Anyone who copies that file can act as you from anywhere, until you turn this off or revoke ${label}.`
    ),
    h('div', { class: 'card-actions' }, allow, later),
    outcome,
    h(
      'p',
      { class: 'dashboard-section-note' },
      'Relik emails you when you allow this, and each time a browser is added.'
    )
  );
}

/**
 * One tap signs the grant and seals the identity to the machine. The sealed
 * copy is sent only after the machine’s keys are shown to be the ones the
 * owner certified, so the service cannot substitute its own.
 */
async function grantAuthority(
  ctx: DevicesContext,
  device: DeviceListRowJSON,
  button: HTMLButtonElement,
  outcome: HTMLElement,
  done: () => void
): Promise<void> {
  const restore = waiting(button, 'Waiting');
  setChildren(outcome);
  const at = nowMs(ctx.deps);
  try {
    const tapped = await privateKeysOf(ctx.deps).attest(ctx.deps, {
      purpose: 'device_authority',
      confirmed: true,
      handOffTo: {
        kind: 'device',
        id: device.device_id,
        kemPublicKey: decodeBase64url(device.kem_public_key),
      },
      build: (identityId) => [
        authorityStatement(device.device_id, true, at, identityId),
      ],
    });
    await verifyDeviceCert(
      device,
      tapped.identity.sigPublicKey,
      tapped.identity.identityId,
      at
    );
    await privateApi(
      ctx.deps,
      'POST',
      `/api/devices/${device.device_id}/browser-authority`,
      { attestation: tapped.bundle, sealed_bundle: tapped.sealed }
    );
    done();
    ctx.onChanged(
      `${device.label} can now authorize browsers as you. Go back to your agent and ask again.`
    );
  } catch (error) {
    restore();
    outcome.className = 'dash-outcome is-bad';
    setChildren(
      outcome,
      error instanceof SealMismatchError
        ? `The keys listed for ${device.label} are not the ones you approved, so nothing was sent.`
        : problemMessage(error)
    );
  }
}

/** What revoking one machine takes with it. */
interface Removal {
  readonly goes: Goes;
  /** Other machines it revokes, each needing a signature. */
  readonly cascade: readonly string[];
  /** The browser this page is in goes too. */
  readonly takesThis: boolean;
  /** Live links the machine made. */
  readonly links: number;
}

/**
 * Mock state 11: revoking a machine that made links offers to turn them off,
 * on by default, and says what keeping them means. It names everything else
 * that goes with the machine.
 */
function askRevoke(
  ctx: DevicesContext,
  dialog: HTMLDialogElement,
  device: DeviceListRowJSON,
  links: readonly MadeLink[],
  removal: Removal,
  revoke: (turnOff: boolean) => void
): void {
  const check = h('input', {
    type: 'checkbox',
    checked: true,
    'data-machine-links': true,
  });
  const fine = h('p', { class: 'sheet-fine' });
  const count = links.length;
  const paintFine = (): void => {
    setChildren(
      fine,
      check.checked
        ? `People who opened ${count === 1 ? 'that link' : 'those links'} may have kept the file or its key.`
        : `${count === 1 ? 'That link keeps working' : 'Those links keep working'}. The machine keeps its copy, so anyone using it can still open ${count === 1 ? 'that relik' : 'those reliks'}.`
    );
  };
  paintFine();
  check.addEventListener('change', paintFine);
  const can =
    device.authorizes_browsers === true
      ? 'open your reliks, make links or authorize browsers'
      : 'open your reliks or make links';
  askSheet(
    dialog,
    {
      title:
        device.revoked_at === null
          ? `Revoke ${device.label}?`
          : `Finish removing ${device.label}?`,
      body: [
        h(
          'p',
          { class: 'sheet-warning' },
          `It can\u2019t publish, ${can} any more. Reliks it already published keep opening. Files it already read may still be on it.`
        ),
        removal.takesThis
          ? h(
              'p',
              { class: 'sheet-warning' },
              'The browser you are using goes with it: it signs out, and its key is deleted.'
            )
          : null,
        count === 0
          ? null
          : h(
              'div',
              {},
              h(
                'label',
                { class: 'sheet-check' },
                check,
                h(
                  'span',
                  {},
                  count === 1
                    ? 'Turn off the link it made'
                    : `Turn off the ${count} links it made`
                )
              ),
              h(
                'ul',
                { class: 'under-check' },
                ...links.map(({ relicId, json }) =>
                  h(
                    'li',
                    {},
                    'Link ',
                    h('span', { class: 'is-mono' }, shortLinkId(json.link_id)),
                    `, ${CAN_LABEL[json.level].toLowerCase()}, on `,
                    h('a', { href: `/${relicId}` }, relicId),
                    json.last_opened_at === null
                      ? '. Not opened yet.'
                      : `. Last opened ${formatUtcDay(json.last_opened_at)}.`
                  )
                )
              )
            ),
        ...goesLists(removal.goes),
        count === 0 ? null : fine,
      ],
      button: signedLabel(
        ctx.deps,
        device.revoked_at === null ? 'Revoke' : 'Finish removing'
      ),
      action: 'confirm-device',
    },
    () => revoke(check.checked)
  );
}

function revokedLine(label: string, goes: Goes): string {
  const revoked = [label, ...goes.revoked.map((item) => item.name)];
  const removed = goes.removed.map((item) => item.name);
  const [its, it] = revoked.length > 1 ? ['Their', 'them'] : ['Its', 'it'];
  const also = removed.length > 0 ? ` and removed ${listed(removed)}` : '';
  const stops =
    goes.stops.length > 0
      ? ` ${listed(goes.stops.map((item) => item.name))} can no longer authorize browsers.`
      : '';
  return `Revoked ${listed(revoked)}${also}. ${its} keys are deleted, and new versions aren’t wrapped to ${it}.${stops}`;
}

async function revokeDevice(
  ctx: DevicesContext,
  device: DeviceListRowJSON,
  button: HTMLButtonElement,
  outcome: HTMLElement,
  removal: Removal,
  { turnOff, confirmed }: { turnOff: boolean; confirmed: boolean }
): Promise<void> {
  const restore = waiting(button, 'Waiting');
  const at = nowMs(ctx.deps);
  try {
    const tapped = await privateKeysOf(ctx.deps).attest(ctx.deps, {
      purpose: 'device_revoke',
      // A dialog, when one was shown, was the confirmation.
      confirmed,
      build: (identityId) =>
        deviceRevocations(
          [device.device_id, ...removal.cascade],
          at,
          identityId
        ),
    });
    await privateApi(
      ctx.deps,
      'POST',
      `/api/devices/${device.device_id}/revoke`,
      { attestation: tapped.bundle }
    );
    if (removal.takesThis) {
      // The session ends with the browser, so nothing more can be turned off.
      await forgetBrowser(ctx.deps).catch(() => {});
      showRemovedHere(
        button,
        turnOff && removal.links > 0
          ? `Links ${device.label} made may still work. Turn them off from a device with your passkey.`
          : undefined
      );
      return;
    }
    const swept =
      turnOff && sharingOf(ctx.state)?.links === true
        ? await turnOffDeviceLinks(ctx.deps, tapped.identity, device.device_id)
        : undefined;
    const bad = swept !== undefined && (swept.failed > 0 || swept.unread);
    outcome.className = `dash-outcome ${bad ? 'is-bad' : 'is-ok'}`;
    const links = swept === undefined ? '' : ` ${sweptLine(swept)}`;
    const message = `${revokedLine(device.label, removal.goes)}${links}`.trim();
    setChildren(outcome, message);
    ctx.onChanged(message, bad);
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

/** The device-approval section for `/dashboard?approve-device=<enrollmentId>`. */
export function deviceApprovalSection(
  enrollmentId: string,
  ctx: DevicesContext
): HTMLElement {
  const body = h('div', {});
  void loadEnrollment(ctx, enrollmentId, body);
  return h(
    'section',
    {
      class: 'dashboard-section is-attention',
      id: 'device-approval',
      'data-device-approval': enrollmentId,
      'aria-labelledby': 'approval-title',
    },
    h(
      'h2',
      {
        class: 'dashboard-section-title',
        id: 'approval-title',
        tabindex: '-1',
      },
      'Approve a device'
    ),
    body
  );
}

interface EnrollmentJSON {
  readonly status: 'pending' | 'approved';
  readonly device_id: string;
  readonly label: string;
  readonly expires_at: string;
  /** The device's public keys, returned while the enrollment is pending. */
  readonly kem_public_key?: string;
  readonly sig_public_key?: string;
}

async function loadEnrollment(
  ctx: DevicesContext,
  enrollmentId: string,
  body: HTMLElement
): Promise<void> {
  let enrollment: EnrollmentJSON;
  try {
    enrollment = await privateApi<EnrollmentJSON>(
      ctx.deps,
      'GET',
      `/api/devices/enrollments/${enrollmentId}`
    );
  } catch (error) {
    setChildren(
      body,
      h('p', { class: 'dashboard-section-note' }, problemMessage(error))
    );
    return;
  }
  if (enrollment.status !== 'pending') {
    setChildren(
      body,
      h(
        'p',
        { class: 'dashboard-section-note' },
        'This device is already approved.'
      )
    );
    return;
  }
  const facts = h(
    'dl',
    { class: 'facts' },
    h('dt', {}, 'DEVICE'),
    h('dd', {}, enrollment.label),
    h('dt', {}, 'REQUEST EXPIRES'),
    h(
      'dd',
      { class: 'is-mono' },
      `${formatUtcMinute(enrollment.expires_at)} UTC`
    )
  );
  if (ctx.state.identity === null) {
    // Approval signs with the owner's key, so the key comes first. The
    // dashboard carries the setup and draws this section again after it.
    setChildren(
      body,
      facts,
      h(
        'p',
        { class: 'dashboard-section-note' },
        'First set up your private-share key below. Then type the device fingerprint here.'
      )
    );
    return;
  }
  const field = typedFingerprint({
    id: 'device-fp',
    label: 'Device fingerprint relic-mcp showed you',
    inputHook: 'data-device-fingerprint-input',
    placeholder: 'Type it from relic-mcp\u2019s output on your own machine',
    expected: await deviceFingerprint(enrollment.device_id),
    who: enrollment.label,
  });
  const approve = h(
    'button',
    {
      type: 'button',
      class: 'action primary',
      'data-action': 'approve-device',
      disabled: true,
    },
    signedLabel(ctx.deps, 'Approve')
  );
  const outcome = h('p', {
    class: 'dash-outcome',
    role: 'status',
    'aria-live': 'polite',
  });
  const step2 = h('li', {
    id: 'approval-step-2',
    'aria-disabled': 'true',
    hidden: true,
  });
  field.onChange((state) => {
    approve.disabled = state !== 'match';
  });
  approve.addEventListener('click', () => {
    const typed = field.matched();
    if (!typed) return;
    void approveDevice(
      ctx,
      enrollmentId,
      enrollment,
      typed,
      approve,
      outcome,
      step2
    );
  });
  setChildren(
    body,
    facts,
    h(
      'ol',
      { class: 'approval-steps' },
      h(
        'li',
        { id: 'approval-step-1' },
        field.element,
        h('div', { class: 'card-actions' }, approve),
        outcome
      ),
      step2
    )
  );
}

async function approveDevice(
  ctx: DevicesContext,
  enrollmentId: string,
  enrollment: EnrollmentJSON,
  typed: string,
  button: HTMLButtonElement,
  outcome: HTMLElement,
  step2: HTMLElement
): Promise<void> {
  const kemHex = enrollment.kem_public_key;
  const sigHex = enrollment.sig_public_key;
  if (!kemHex || !sigHex) {
    setChildren(
      outcome,
      'This enrollment did not carry the device keys. Start the enrollment again from relic-mcp. Nothing was approved.'
    );
    return;
  }
  const kemPublicKey = decodeBase64url(kemHex);
  const sigPublicKey = decodeBase64url(sigHex);
  if ((await deviceIdOf(kemPublicKey, sigPublicKey)) !== enrollment.device_id) {
    setChildren(
      outcome,
      'The device keys do not match the device ID. Nothing was approved.'
    );
    return;
  }
  const restore = waiting(button);
  const at = Date.now();
  try {
    const tapped = await privateKeysOf(ctx.deps).attest(ctx.deps, {
      purpose: 'device_approve',
      build: (identityId) => [
        {
          kind: 'device_cert',
          statement: {
            at,
            device_fingerprint_typed: typed,
            device_id: enrollment.device_id,
            kem_public_key: kemHex,
            label: enrollment.label,
            not_after: at + DEVICE_CERT_MS,
            owner_identity_id: identityId,
            sig_public_key: sigHex,
          },
        },
      ],
    });
    await privateApi(
      ctx.deps,
      'POST',
      `/api/devices/enrollments/${enrollmentId}/approve`,
      {
        attestation: tapped.bundle,
      }
    );
    restore();
    const owner = formatFingerprint(
      await identityFingerprint(
        tapped.identity.identityId,
        tapped.identity.email
      )
    );
    setChildren(
      step2,
      h(
        'p',
        { class: 'fp-caption', id: 'fp-device-owner-caption' },
        'Now give relic-mcp your fingerprint'
      ),
      h(
        'p',
        {
          class: 'fingerprint',
          'data-fingerprint': 'owner-for-device',
          'aria-labelledby': 'fp-device-owner-caption',
        },
        ...fingerprintGroups(owner)
      ),
      h(
        'p',
        { class: 'dashboard-section-note', id: 'approval-step-2-note' },
        'Type it into relic_confirm_device. relic-mcp compares it with the owner Relik reports and won\u2019t publish until they match.'
      )
    );
    step2.hidden = false;
    step2.setAttribute('aria-disabled', 'false');
    button.hidden = true;
    ctx.onChanged('');
  } catch (error) {
    restore();
    setChildren(outcome, problemMessage(error));
  }
}
