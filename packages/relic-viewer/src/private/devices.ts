/**
 * Devices (section 4.7 and 4.12, mock `#devices` and `#device-approval`). An
 * agent such as relic-mcp publishes private relics with a certified device
 * key. Approval is two typed comparisons: the owner types the device
 * fingerprint relic-mcp shows before tapping, then types the owner fingerprint
 * this page shows into `relic_confirm_device`. Both are the full 160-bit form.
 */

import {
  type DevicePublicJSON,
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
  h,
  privateApi,
  problemMessage,
  setChildren,
  typedFingerprint,
  waiting,
  fingerprintGroups,
} from './fingerprint-input.ts';
import type { UnlockedIdentity } from './keys.ts';
import {
  CAN_LABEL,
  listLinks,
  plural,
  sharingOf,
  shortLinkId,
  turnOffLink,
  unlockOwner,
} from './links-section.ts';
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
      'Agents such as relic-mcp that publish private reliks for you without a passkey tap. Each one can read every private relik you own. Revoking one deletes its keys.'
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
    const answer = await privateApi<{ devices: DevicePublicJSON[] }>(
      ctx.deps,
      'GET',
      '/api/devices'
    );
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
    const rows = await Promise.all(
      answer.devices.map((device) =>
        deviceRow(ctx, device, outcome, dialog, made)
      )
    );
    setChildren(list, ...rows);
  } catch (error) {
    setChildren(outcome, problemMessage(error));
    outcome.className = 'dash-outcome is-bad';
  }
}

async function deviceRow(
  ctx: DevicesContext,
  device: DevicePublicJSON,
  outcome: HTMLElement,
  dialog: HTMLDialogElement,
  made: MadeLinks | undefined
): Promise<HTMLElement> {
  const fingerprint = formatFingerprint(
    await deviceFingerprint(device.device_id)
  );
  const revoked = device.revoked_at !== null;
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
  button.addEventListener('click', () => {
    // Turning its links off is the default, also when none are known yet.
    if (links.length === 0) {
      void revokeDevice(ctx, device, button, outcome, true);
      return;
    }
    askRevoke(dialog, device, links, (turnOff) => {
      void revokeDevice(ctx, device, button, outcome, turnOff);
    });
  });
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
  return h(
    'li',
    { 'data-device': device.device_id },
    h(
      'span',
      { class: 'row-main' },
      h('strong', {}, device.label),
      h(
        'span',
        { class: 'row-meta' },
        revoked
          ? `Revoked ${formatUtcDay(device.revoked_at ?? 0)}.${links.length > 0 ? linkLine : ''}`
          : `${device.backend}. Certified ${formatUtcDay(device.certified_at)}, until ${formatUtcDay(device.not_after)}.${linkLine}`
      ),
      h('span', { class: 'row-meta is-mono' }, fingerprint)
    ),
    revoked
      ? h(
          'span',
          { class: 'row-end' },
          again,
          h('span', { class: 'row-kind' }, 'Revoked')
        )
      : button
  );
}

/**
 * Mock state 11: revoking a machine that made links offers to turn them off,
 * on by default, and says what keeping them means.
 */
function askRevoke(
  dialog: HTMLDialogElement,
  device: DevicePublicJSON,
  links: readonly MadeLink[],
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
  const confirm = h(
    'button',
    { type: 'button', class: 'action danger', 'data-action': 'confirm-device' },
    'Revoke with passkey'
  );
  const cancel = h('button', { type: 'button', class: 'btn' }, 'Cancel');
  cancel.addEventListener('click', () => dialog.close());
  confirm.addEventListener('click', () => {
    dialog.close();
    revoke(check.checked);
  });
  setChildren(
    dialog,
    h(
      'div',
      { class: 'sheet-body' },
      h('h2', { id: 'device-dialog-title' }, `Revoke ${device.label}?`),
      h(
        'p',
        { class: 'sheet-warning' },
        'It can\u2019t publish, open your reliks or make links any more. Reliks it already published keep opening. Files it already read may still be on it.'
      ),
      h(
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
      fine,
      h('div', { class: 'sheet-actions' }, confirm, cancel)
    )
  );
  dialog.showModal();
}

async function revokeDevice(
  ctx: DevicesContext,
  device: DevicePublicJSON,
  button: HTMLButtonElement,
  outcome: HTMLElement,
  turnOff: boolean
): Promise<void> {
  const restore = waiting(button, 'Waiting');
  const at = Date.now();
  try {
    const tapped = await privateKeysOf(ctx.deps).attest(ctx.deps, {
      purpose: 'device_revoke',
      build: (identityId) => [
        {
          kind: 'device_revocation',
          statement: {
            at,
            device_id: device.device_id,
            owner_identity_id: identityId,
          },
        },
      ],
    });
    await privateApi(
      ctx.deps,
      'POST',
      `/api/devices/${device.device_id}/revoke`,
      { attestation: tapped.bundle }
    );
    // The retirement above is the fence; only now is the list of links final.
    const swept =
      turnOff && sharingOf(ctx.state)?.links === true
        ? await turnOffDeviceLinks(ctx.deps, tapped.identity, device.device_id)
        : undefined;
    restore();
    const bad = swept !== undefined && (swept.failed > 0 || swept.unread);
    outcome.className = `dash-outcome ${bad ? 'is-bad' : 'is-ok'}`;
    const links = swept === undefined ? '' : ` ${sweptLine(swept)}`;
    const message =
      `Revoked ${device.label}. Its keys are deleted, and new versions aren\u2019t wrapped to it.${links}`.trim();
    setChildren(outcome, message);
    ctx.onChanged(message, bad);
  } catch (error) {
    restore();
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
    'Approve with passkey'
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
