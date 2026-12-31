import type { IdentityStateJSON } from '@relic/format/private';
import { browsersSection, type OwnerAccess } from '../src/private/browsers.ts';
import { devicesSection } from '../src/private/devices.ts';
import type { AttestRequest } from '../src/private/keys.ts';
import type { ViewerDeps } from '../src/viewer.ts';

const at = '2026-12-31T10:00:00.000Z';
const root = 'a'.repeat(64);
const machine = 'b'.repeat(64);
const left = 'c'.repeat(64);

async function pause(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  await promise;
}

async function until(read: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if (read()) return;
    await pause(10);
  }
  throw new Error(`never ${what}`);
}

/** A removed browser and a removed machine, each with something left under it. */
export async function removalRetryCases(): Promise<void> {
  const signed: string[][] = [];
  const posted: string[] = [];
  const messages: string[] = [];
  let refuse = false;
  const deps = {
    serviceOrigin: 'https://relik.test',
    locationHref: 'https://relik.test/dashboard',
    fetch: async (input: unknown, init?: RequestInit) => {
      posted.push(`${init?.method} ${new URL(String(input)).pathname}`);
      return refuse
        ? Response.json(
            { code: 'device_revocations_required', device_ids: [left] },
            { status: 409 }
          )
        : Response.json({});
    },
    privateKeys: {
      attest: async (_deps: ViewerDeps, request: AttestRequest) => {
        signed.push(
          request
            .build('identity')
            .map(
              (draft) =>
                `${draft.kind}:${'device_id' in draft.statement ? draft.statement.device_id : ''}`
            )
        );
        return { bundle: {} };
      },
    },
  } as unknown as ViewerDeps;
  const browser = (id: string, devices: string[]) => ({
    browser_id: id,
    label: 'Safari',
    authorized_at: at,
    authorized_by: { kind: 'passkey', credential_id: 'c' },
    last_sign_in_at: null,
    revoked_at: at,
    revoked_with: null,
    removal_cascade: { browser_ids: [], device_ids: devices },
  });
  const device = {
    device_id: machine,
    label: 'render-box',
    backend: 'file',
    certified_at: at,
    not_after: 0,
    revoked_at: at,
    removal_cascade: { browser_ids: [], device_ids: [left] },
  };
  const context = {
    deps,
    state: { browser_auth: true } as IdentityStateJSON,
    access: {
      browsers: Promise.resolve([
        browser(root, [left]),
        browser('d'.repeat(64), []),
      ]),
      devices: Promise.resolve([device]),
    } as unknown as OwnerAccess,
    onChanged: (message: string) => messages.push(message),
  };
  const browsers = browsersSection(context);
  const devices = devicesSection(context);
  document.body.append(browsers, devices);
  await until(
    () =>
      browsers.querySelector('[data-browser]') !== null &&
      devices.querySelector('[data-device]') !== null,
    'listed'
  );

  const buttons = browsers.querySelectorAll('[data-action="finish-removal"]');
  if (buttons.length !== 1)
    throw new Error(`Finish offered ${buttons.length} times for browsers`);

  const finish = async (section: HTMLElement, confirm: string) => {
    const count = posted.length;
    section
      .querySelector<HTMLButtonElement>('[data-action="finish-removal"]')!
      .click();
    section
      .querySelector<HTMLButtonElement>(`[data-action="${confirm}"]`)!
      .click();
    await until(() => posted.length > count, 'posted');
    await pause(20);
  };

  await finish(browsers, 'confirm-browser');
  await finish(devices, 'confirm-device');
  const sent = [
    `POST /api/browsers/${root}/revoke`,
    `POST /api/devices/${machine}/revoke`,
  ];
  if (JSON.stringify(posted) !== JSON.stringify(sent))
    throw new Error(`Wrong requests: ${JSON.stringify(posted)}`);
  const statements = [
    ['browser_revocation:', `device_revocation:${left}`],
    [`device_revocation:${machine}`, `device_revocation:${left}`],
  ];
  if (JSON.stringify(signed) !== JSON.stringify(statements))
    throw new Error(`Wrong statements: ${JSON.stringify(signed)}`);

  // A machine approved mid-removal: the list is read again, not "nothing was
  // removed", because the root may already be gone.
  refuse = true;
  messages.length = 0;
  await finish(browsers, 'confirm-browser');
  if (messages.length !== 1 || messages[0]!.includes('nothing was removed'))
    throw new Error(`Wrong refusal: ${JSON.stringify(messages)}`);
}
