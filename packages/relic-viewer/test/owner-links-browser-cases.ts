/**
 * The owner's sharing surfaces in a real browser, against the stub service in
 * `owner-links-service.ts`. Each case is one page load in its own browser
 * process, so what one case reads was written by an earlier one.
 */

import { openRelic, parseLinkFragment } from '@relic/format';
import {
  decodeBase64url,
  decryptLinkBundle,
  deriveLinkSecrets,
  encodeBase64url,
  type PrivateAccessJSON,
  statementBytes,
  unwrapVersionKey,
  signStatement,
  parseStatement,
} from '@relic/format/private';
import { openAccessPanel } from '../src/private/owner-panel.ts';
import { renderPrivateDashboard } from '../src/private/dashboard-private.ts';
import type { UnlockedIdentity } from '../src/private/keys.ts';
import type { PrivateKeyOps } from '../src/private/ops.ts';
import type { ViewerDeps } from '../src/viewer.ts';

const RELIC_ID = '0123456789abcdefghjkmnpqrs';
const DANA = 'dana@pikelaw.example';

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** What the page is waiting for, named in the runner's timeout report. */
export let waitingFor = '';

/** Wait on the page's own changes. */
async function until<T>(
  read: () => T | null | undefined | false,
  what: string
): Promise<T> {
  const first = read();
  if (first) return first;
  waitingFor = what;
  const { promise, resolve } = Promise.withResolvers<T>();
  const observer = new MutationObserver(() => {
    const value = read();
    if (value) resolve(value);
  });
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  const value = await promise;
  observer.disconnect();
  return value;
}

const one = <T extends Element = HTMLElement>(
  selector: string,
  what = selector
): Promise<T> => until(() => document.querySelector<T>(selector), what);

const click = async (selector: string): Promise<void> => {
  const button = await one<HTMLButtonElement>(selector);
  button.click();
};

const text = (selector: string): string =>
  document.querySelector(selector)?.textContent ?? '';

async function stubDeps(): Promise<ViewerDeps> {
  const owner = (await (await fetch('/test/owner')).json()) as {
    identity: {
      identity_id: string;
      email: string;
      kem_public_key: string;
      sig_public_key: string;
    };
    kem: JsonWebKey;
    sig: JsonWebKey;
  };
  const kem = await crypto.subtle.importKey(
    'jwk',
    owner.kem,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );
  const sig = await crypto.subtle.importKey(
    'jwk',
    owner.sig,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
  const kemPublicKey = decodeBase64url(owner.identity.kem_public_key);
  const identity: UnlockedIdentity = {
    identityId: owner.identity.identity_id,
    email: owner.identity.email,
    kemPublicKey,
    sigPublicKey: decodeBase64url(owner.identity.sig_public_key),
    kemKeyId: new Uint8Array(
      await crypto.subtle.digest('SHA-256', new Uint8Array(kemPublicKey))
    ),
    credentialId: 'cred',
    async dh(peer) {
      const publicKey = await crypto.subtle.importKey(
        'raw',
        new Uint8Array(peer),
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      );
      return new Uint8Array(
        await crypto.subtle.deriveBits(
          { name: 'ECDH', public: publicKey },
          kem,
          256
        )
      );
    },
    async sign(bytes) {
      return new Uint8Array(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          sig,
          new Uint8Array(bytes)
        )
      );
    },
  };
  const keys = {
    unlock: async () => identity,
    loadIdentityState: async () => (await fetch('/api/identity')).json(),
    attest: async (
      _deps: ViewerDeps,
      request: {
        build(
          id: string
        ): { kind: never; statement: Record<string, unknown> }[];
      }
    ) => ({
      identity,
      bundle: {
        nonce: 'n',
        credential: {},
        statements: await Promise.all(
          request.build(identity.identityId).map(async (draft) => ({
            ...draft,
            identity_signature: await signStatement(
              (bytes) => identity.sign(bytes),
              statementBytes(
                draft.kind,
                parseStatement(draft.kind, draft.statement)
              )
            ),
          }))
        ),
      },
    }),
    fetchVersionKey: async (
      _deps: ViewerDeps,
      _relic: string,
      version: number
    ) => {
      const answer = (await (
        await fetch(`/test/version-key/${version}`)
      ).json()) as { key: string; owner: unknown };
      return {
        key: decodeBase64url(answer.key),
        keyJson: { owner: answer.owner },
      };
    },
    fetchAndDecryptVersion: async () => {
      const content = new Uint8Array(
        await (await fetch('/test/content')).arrayBuffer()
      );
      return {
        envelope: {
          version: 1,
          entries: [
            {
              filename: 'lease.md',
              mimetype: 'text/markdown',
              offset: 0,
              length: content.length,
            },
          ],
        },
        content,
        digest: '',
      };
    },
  } as unknown as PrivateKeyOps;
  return {
    serviceOrigin: location.origin,
    locationHref: `${location.origin}/${RELIC_ID}`,
    fetch: window.fetch.bind(window),
    privateKeys: keys,
  } as unknown as ViewerDeps;
}

async function openPanel(): Promise<void> {
  const deps = await stubDeps();
  const access = (await (
    await fetch(`/api/relics/${RELIC_ID}/access`)
  ).json()) as PrivateAccessJSON;
  const host = document.createElement('div');
  document.body.append(host);
  openAccessPanel(host, {
    relicId: RELIC_ID,
    access,
    deps,
    onChanged: () => {},
  });
}

/** Neither the page nor the open panel or sheet scrolls sideways. */
function checkNoOverflow(where: string): void {
  const limit = document.documentElement.clientWidth;
  check(
    document.documentElement.scrollWidth <= limit,
    `${where}: the page is ${document.documentElement.scrollWidth}px wide in ${limit}px`
  );
  for (const element of document.querySelectorAll<HTMLElement>(
    '.access-panel, dialog[open], .dashboard-section, .link-card, .link-form'
  )) {
    check(
      element.scrollWidth <= element.clientWidth + 1,
      `${where}: ${element.className || element.tagName} scrolls sideways (${element.scrollWidth} > ${element.clientWidth})`
    );
    check(
      element.getBoundingClientRect().right <= limit + 1,
      `${where}: ${element.className || element.tagName} runs off the page`
    );
  }
}

/** What a link holder can do with its URL: open the sealed version and read it. */
async function readThroughLink(url: string): Promise<string | 'refused'> {
  const { secret } = parseLinkFragment(new URL(url).hash.slice(1));
  const secrets = await deriveLinkSecrets(secret, RELIC_ID);
  const response = await fetch('/test/open-link', {
    method: 'POST',
    body: JSON.stringify({
      link_id: secrets.linkId,
      link_auth: encodeBase64url(secrets.linkAuth),
    }),
  });
  if (response.status === 410) return 'refused';
  check(response.ok, `link open answered ${response.status}`);
  const opened = (await response.json()) as {
    bundle: string;
    version: number;
    wrap: { enc: string; ct: string } | null;
    owner_identity_id: string;
    object: string;
  };
  check(opened.wrap !== null, 'no key for this link on the sealed version');
  const keys = await decryptLinkBundle({
    kek: secrets.linkKek,
    bundle: opened.bundle,
    relicId: RELIC_ID,
    linkId: secrets.linkId,
    ownerIdentityId: opened.owner_identity_id,
  });
  const key = await unwrapVersionKey({
    recipient: keys.recipient,
    relicId: RELIC_ID,
    version: opened.version,
    enc: opened.wrap.enc,
    ct: opened.wrap.ct,
  });
  const file = await openRelic(decodeBase64url(opened.object), key);
  return `v${opened.version}:${new TextDecoder().decode(file.content)}`;
}

function linkRows(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('li[data-link]')];
}

async function rowNamed(name: string): Promise<HTMLElement> {
  return until(
    () => linkRows().find((row) => row.textContent?.includes(name)),
    `a link row holding ${name}`
  );
}

/** Case A: the status, a new comment link with a name, then view. */
export async function createAndLevel(): Promise<{ url: string }> {
  await openPanel();
  await until(
    () => text('[data-share-count]') === '1 person, 1 link',
    'the status line'
  );
  // The machine-made link says it cannot edit, and no edit is offered yet.
  await rowNamed('studio-mac');
  check(
    ![...document.querySelectorAll('option')].some(
      (option) => option.getAttribute('value') === 'edit'
    ),
    'edit was offered without edits'
  );
  checkNoOverflow('share panel');

  await click('[data-action="make-link"]');
  const name = await one<HTMLInputElement>('[data-link-name]');
  name.value = 'Counsel';
  name.dispatchEvent(new Event('input'));
  checkNoOverflow('new link form');
  await click('[data-action="create-link"]');
  const card = await one('[data-link-card]', 'the made link');
  const url = card.querySelector('[data-link-url]')!.textContent!;
  check(
    /#s1[A-Za-z0-9_-]{22}$/.test(url),
    `not an s1 link: ${url.slice(0, 40)}`
  );
  check(card.querySelectorAll('.copy-phrase li').length === 12, 'no 12 words');
  checkNoOverflow('made link card');
  check(
    (await readThroughLink(url)).startsWith('v1:# Studio lease'),
    'the new link does not open version 1'
  );
  await until(
    () => text('[data-share-count]') === '1 person, 2 links',
    'two links'
  );

  const row = await rowNamed('Counsel');
  const select = row.querySelector<HTMLSelectElement>('select[data-level]')!;
  check(select.value === 'comment', 'a new link is not at comment');
  select.value = 'view';
  select.dispatchEvent(new Event('change'));
  await until(
    () => text('[data-links-section] .dash-outcome').includes('can now view'),
    'the level outcome'
  );
  return { url };
}

/** Case B: a second browser copies the same link again, after a reload. */
export async function copyAgain(input: { url: string }): Promise<void> {
  await openPanel();
  // Names are sealed to the owner: hidden until a tap.
  await click('[data-action="link-names"]');
  const row = await rowNamed('Counsel');
  check(
    row.querySelector<HTMLSelectElement>('select[data-level]')!.value ===
      'view',
    'the level did not reach a second browser'
  );
  row.querySelector<HTMLButtonElement>('[data-action="copy-again"]')!.click();
  const card = await one('[data-link-card]', 'the copied link');
  check(
    card.querySelector('[data-link-url]')!.textContent === input.url,
    'copy again gave another link'
  );
  checkNoOverflow('copied link');
}

/** Case C: remove a person; the existing link opens the new version. */
export async function removePerson(input: { url: string }): Promise<void> {
  await openPanel();
  await until(
    () => text('[data-share-count]') === '1 person, 2 links',
    'the status line'
  );
  await click(`[aria-label="Remove ${DANA}"]`);
  const dialog = await one<HTMLDialogElement>('#revoke-dialog[open]');
  check(
    text('#revoke-title') === `Remove ${DANA}?`,
    `dialog title: ${text('#revoke-title')}`
  );
  const boxes = dialog.querySelectorAll<HTMLInputElement>('[data-also-off]');
  check(boxes.length === 2, `the dialog lists ${boxes.length} links`);
  check(
    [...boxes].every((box) => !box.checked),
    'a link is checked by default'
  );
  checkNoOverflow('remove dialog');
  dialog
    .querySelector<HTMLButtonElement>('[data-action="confirm-revoke"]')!
    .click();
  await until(
    () => text('#rekey-outcome').includes('2 links still work'),
    'the removal outcome'
  );
  check(
    text('#rekey-outcome').startsWith(`${DANA} is removed. Version 2`),
    text('#rekey-outcome')
  );
  checkNoOverflow('removal done');
  const read = await readThroughLink(input.url);
  check(
    read.startsWith('v2:# Studio lease'),
    `the existing link reads ${read.slice(0, 20)} after removal`
  );
  await until(
    () => text('[data-share-count]') === '2 links',
    'the person gone'
  );
}

/** Case D: a second browser turns the link off; it stops opening. */
export async function turnOff(input: { url: string }): Promise<void> {
  await openPanel();
  await click('[data-action="link-names"]');
  const row = await rowNamed('Counsel');
  row.querySelector<HTMLButtonElement>('[data-action="turn-off"]')!.click();
  const dialog = await one<HTMLDialogElement>('#link-off-dialog[open]');
  check(dialog.textContent?.includes('Stops now'), 'no ledger');
  checkNoOverflow('turn off dialog');
  dialog
    .querySelector<HTMLButtonElement>('[data-action="confirm-off"]')!
    .click();
  await until(
    () => text('[data-links-section] .dash-outcome').includes('is off'),
    'the turn-off outcome'
  );
  await until(() => text('[data-share-count]') === '1 link', 'one link left');
  check(
    text('[data-links-section] details summary') === '1 link turned off',
    'the turned-off list'
  );
  check(
    (await readThroughLink(input.url)) === 'refused',
    'the link still opens'
  );
  checkNoOverflow('after turn off');
}

/** Case E: the dashboard badges and titles, and revoking the machine. */
export async function dashboard(): Promise<void> {
  const deps = await stubDeps();
  const host = document.createElement('main');
  host.className = 'dashboard-container';
  document.body.append(host);
  renderPrivateDashboard(host, { deps, email: 'ines@harborstudio.example' });
  const row = await one(`li[data-owned="${RELIC_ID}"]`);
  check(
    row.querySelector('.row-kind')!.textContent === '1 link',
    `badge: ${row.querySelector('.row-kind')!.textContent}`
  );
  check(!row.textContent!.includes('Studio lease'), 'a title before a tap');
  await click('[data-action="show-titles"]');
  await until(
    () => row.textContent!.includes('Studio lease, Unit 4B.md'),
    'the sealed title'
  );
  await until(
    () => text('li[data-device]').includes('Made 1 link that works now.'),
    'the machine link count'
  );
  checkNoOverflow('dashboard');
  await click('[data-action="revoke-device"]');
  const dialog = await one<HTMLDialogElement>('#device-dialog[open]');
  check(
    dialog.querySelector<HTMLInputElement>('[data-machine-links]')!.checked,
    'turning off its links is not the default'
  );
  checkNoOverflow('revoke machine dialog');
  dialog
    .querySelector<HTMLButtonElement>('[data-action="confirm-device"]')!
    .click();
  // The machine commits a second link as it is retired, and one turn-off
  // fails: the retired row keeps a way to finish.
  await until(
    () =>
      text('#device-outcome').includes('Turned off 1 link it made.') &&
      text('#device-outcome').includes('1 link couldn\u2019t be turned off.'),
    'the partial revoke outcome'
  );
  checkNoOverflow('partial revoke outcome');
  await click('[data-action="turn-off-device-links"]');
  await until(
    () => text('#device-outcome') === 'Turned off 1 link it made.',
    'the retry outcome'
  );
  await until(
    () => text('li[data-device]').includes('Revoked'),
    'the retired row'
  );
  check(
    document.querySelector('[data-action="turn-off-device-links"]') === null,
    'a retry is still offered'
  );
}

/** Case H: no link is known at the click, and one lands during the retirement. */
export async function retireWithRace(): Promise<void> {
  const deps = await stubDeps();
  const host = document.createElement('main');
  document.body.append(host);
  renderPrivateDashboard(host, { deps, email: 'ines@harborstudio.example' });
  await until(
    () => text('li[data-device]').includes('No links.'),
    'a machine with no links'
  );
  await click('[data-action="revoke-device"]');
  await until(
    () => text('#device-outcome').includes('Turned off 1 link it made.'),
    'the raced link turned off'
  );
}

/** Case F: with edits served, an edit link is made with an attestation. */
export async function editLink(): Promise<void> {
  await openPanel();
  await click('[data-action="make-link"]');
  const edit = await one<HTMLInputElement>(
    'input[name="link-level"][value="edit"]'
  );
  edit.click();
  await until(
    () => text('[data-action="create-link"]') === 'Make edit link with passkey',
    'the passkey button'
  );
  await click('[data-action="create-link"]');
  const card = await one('[data-link-card]', 'the made link');
  check(
    card.textContent?.includes('Anyone with it can edit.'),
    'not an edit link'
  );
}

/** Case H: Send mails a link, first from its row and then from its card. */
export async function send(input: { url: string }): Promise<void> {
  await openPanel();
  await click('[data-action="link-names"]');
  const row = async (): Promise<HTMLElement> => rowNamed('Counsel');
  (await row())
    .querySelector<HTMLButtonElement>('[data-action="send-link"]')!
    .click();
  const field = async (): Promise<HTMLInputElement> => {
    const found = (await row()).querySelector<HTMLInputElement>(
      '[data-mail-to]'
    );
    if (found === null) throw new Error('no Send field in the row');
    return found;
  };
  const type = async (value: string): Promise<void> => {
    const to = await field();
    to.value = value;
    to.dispatchEvent(new Event('input', { bubbles: true }));
    to.form!.requestSubmit();
  };
  check(document.activeElement === (await field()), 'the field has no focus');
  check(
    text('[data-action="mail-link"]') === 'Send with passkey',
    'the tap is not announced'
  );
  checkNoOverflow('send from a row');
  await type('not an address');
  await until(
    () => text('.mail-form [role="status"]').includes('isn\u2019t an email'),
    'the bad address named'
  );
  await type(
    'lin@example.com, bounce@example.com, stopped@example.com, late@example.com'
  );
  await until(
    () =>
      text('.mail-form [role="status"]') ===
      'Sent to lin@example.com. ' +
        'Not sent to bounce@example.com: the email failed. Try again, or copy the link. ' +
        'Not sent to stopped@example.com: they stopped emails about this relik. Copy the link instead. ' +
        'Not sent to late@example.com: the link was turned off or expired first.',
    'what was sent, what was not and why'
  );
  checkNoOverflow('reasons an address got nothing');
  check(
    (await field()).value === 'bounce@example.com',
    'only the address worth another try stays in the field'
  );
  // Closing and reopening the field while a send runs offers no second one.
  await type('slow@example.com');
  const sending = (): HTMLButtonElement | null =>
    document.querySelector('[data-action="mail-link"]');
  await until(() => sending()?.disabled === true, 'the send to start');
  for (let toggles = 0; toggles < 2; toggles++) {
    (await row())
      .querySelector<HTMLButtonElement>('[data-action="send-link"]')!
      .click();
  }
  check(
    sending()?.disabled === true && (await field()).readOnly,
    'a redrawn form offers Send while one is running'
  );
  (await field()).form!.requestSubmit();
  await fetch('/test/release');
  await until(
    () => text('.mail-form [role="status"]') === 'Sent to slow@example.com.',
    'the outcome on the redrawn form'
  );
  check(sending()?.disabled === false, 'Send stays off after it finished');
  // The card a copy opens holds the secret, so sending from it takes no tap.
  (await row())
    .querySelector<HTMLButtonElement>('[data-action="copy-again"]')!
    .click();
  await until(() => text('[data-action="mail-link"]') === 'Send', 'the card');
  check(
    document.querySelectorAll('[data-link-card]').length === 1 &&
      (await row()).querySelector('[data-action="send-link"]') === null,
    'the row still offers what its card does'
  );
  await type('sam@example.com');
  await until(
    () => text('.mail-form [role="status"]') === 'Sent to sam@example.com.',
    'the second send'
  );
  check(input.url.length > 0, 'no link');
  checkNoOverflow('send from the card');
}

/** Case I: inviting mails each invitation at once, and a failure can be retried. */
export async function invite(): Promise<void> {
  await openPanel();
  await click('[data-action="add-people"]');
  const field = await one<HTMLInputElement>('[data-share-input]');
  field.value = 'ada@example.com, grace@example.com';
  await click('[data-add-address]');
  await until(
    () => document.querySelectorAll('[data-share-invite]').length === 2,
    'both addresses'
  );
  check(
    text('[data-invite-mail-note]').startsWith(
      'Relik emails each invitation when you share.'
    ),
    'the email is not announced before the tap'
  );
  await click('[data-action="share-passkey"]:enabled');
  const statuses = (): string[] =>
    [...document.querySelectorAll('[data-invite-status]')].map(
      (node) => node.textContent ?? ''
    );
  const offered = (): boolean[] =>
    [
      ...document.querySelectorAll<HTMLElement>('[data-action="invite-send"]'),
    ].map((node) => node.checkVisibility());
  const done = await one<HTMLButtonElement>('[data-action="links-done"]');
  await until(
    () => statuses()[0] === 'Sending to ada@example.com.',
    'the first invitation on its way'
  );
  check(done.disabled, 'Done is offered while an invitation is being sent');
  await fetch('/test/release');
  await until(
    () => statuses()[1] === 'Sent to grace@example.com.',
    'the second invitation sent'
  );
  check(
    statuses()[0]!.includes('couldn\u2019t send that email'),
    `the failure is not said: ${statuses()[0]}`
  );
  check(
    offered().join() === 'true,false',
    'Send again is not offered on the failure alone'
  );
  check(
    document.querySelectorAll('[data-action="invite-copy"]').length === 2,
    'a card has no Copy'
  );
  check(done.disabled, 'Done would drop an invitation nobody has');
  checkNoOverflow('invitations');
  await click('[data-action="invite-send"]');
  await until(
    () => statuses()[0] === 'Sent to ada@example.com.',
    'the retry to send'
  );
  check(!offered()[0], 'Send again stays after it worked');
  await until(() => !done.disabled, 'Done once every invitation is out');
  done.click();
  check(statuses().length === 0, 'Done left a card');
}

/** Case J: the status line for one set of invitations. */
export async function summary(input: { expected: string }): Promise<string> {
  await openPanel();
  await until(
    () => text('[data-share-count]') === input.expected,
    input.expected
  );
  checkNoOverflow('the status line');
  return text('.share-status .panel-lead');
}

/** Case G: with links closed, the same panel holds people and no link offer. */
export async function closed(): Promise<void> {
  await openPanel();
  await until(() => text('[data-share-count]') !== '', 'the status line');
  for (const absent of [
    '[data-action="make-link"]',
    '[data-action="send-link"]',
    '#grants select[data-level]',
  ]) {
    check(document.querySelector(absent) === null, `${absent} is offered`);
  }
  await one('[data-action="add-people"]');
  await one('[data-action="copy-address"]');
  check(text('#panel-title').startsWith('Access'), 'title');
  checkNoOverflow('closed panel');
}
