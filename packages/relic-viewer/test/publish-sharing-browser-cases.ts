/**
 * The publish page driven in a real browser against the stubbed service: the
 * sharing review, the passkey refusal, the unchanged review with sharing off,
 * and the second-way prompt.
 */

import { parseLinkFragment } from '@relic/format';
import { mountPublish } from '../src/publish-view.ts';
import {
  sharingService,
  type SharingServiceOptions,
} from './sharing-service.ts';

function check(value: unknown, message: string): asserts value {
  if (!value) {
    throw new Error(`${message}\n${document.body.textContent ?? ''}`);
  }
}

/** Resolves on the DOM change that makes `read` true. */
async function until(read: () => unknown, message: string): Promise<void> {
  if (read()) return;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const observer = new MutationObserver(() => {
    if (read()) resolve();
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  // A real browser has no fake clock: this only names the step that stalled.
  const stalled = setTimeout(
    () =>
      reject(
        new Error(
          `timed out waiting for ${message}\n${document.body.textContent ?? ''}`
        )
      ),
    8000
  );
  try {
    await promise;
  } finally {
    clearTimeout(stalled);
    observer.disconnect();
  }
}

const one = <T extends Element = HTMLElement>(selector: string): T => {
  const node = document.querySelector<T>(selector);
  check(node, `missing ${selector}`);
  return node;
};
const shown = (selector: string): boolean => {
  const node = document.querySelector<HTMLElement>(selector);
  return node !== null && node.closest('[hidden]') === null;
};
const go = (): HTMLButtonElement => one('.pub-row button[type=submit]');
const pressed = (label: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll('button')].find(
    (button) => button.textContent === label
  );
const published = (): boolean =>
  document.querySelector('.pub-card-title')?.textContent === 'Published';

async function open(origin: string, options: Partial<SharingServiceOptions>) {
  const service = await sharingService({ origin, ...options });
  Object.defineProperty(navigator, 'credentials', {
    configurable: true,
    value: service.credentials,
  });
  globalThis.fetch = service.fetch as unknown as typeof fetch;
  // Uploads are XHRs to the real server: the timeline is how a case sees them.
  performance.clearResourceTimings();
  const host = document.createElement('div');
  document.body.replaceChildren(host);
  await mountPublish(document.body);
  const input = one<HTMLInputElement>(
    '.pub input[type=file]:not([webkitdirectory])'
  );
  const transfer = new DataTransfer();
  transfer.items.add(
    new File(['a private letter\nabout a lease'], 'letter.txt', {
      type: 'text/plain',
    })
  );
  input.files = transfer.files;
  input.dispatchEvent(new Event('change'));
  const sent = (path: string) =>
    service.calls.filter((call) => call.path.endsWith(path));
  return { service, sent };
}

async function commentLink(origin: string): Promise<void> {
  const { service, sent } = await open(origin, { links: true });
  await until(() => shown('.pub-open-me') && !go().disabled, 'sharing review');
  check(one<HTMLInputElement>('.pub-open-me').checked, 'Only me is default');
  check(!shown('.pub-public'), 'the public choice is gone');
  check(!one<HTMLInputElement>('.pub-show-preview').checked, 'preview is off');
  check(!shown('.pub-title'), 'no title field with the preview off');
  check(one<HTMLSelectElement>('.pub-life').value === 'never', 'never expires');
  check(!shown('.pub-ttl'), 'no days field');
  check(go().textContent === 'Publish with passkey', 'button');

  one<HTMLInputElement>('.pub-open-comment').click();
  go().click();
  await until(published, 'the result');
  const text = document.body.textContent ?? '';
  check(text.includes('Anyone with this link can comment.'), 'level line');
  check(text.includes('Never expires. No link preview.'), 'lifetime line');
  const [address, phrase] = document.querySelectorAll('textarea');
  parseLinkFragment(new URL(address!.value).hash);
  check(phrase!.value.split(' ').length === 12, '12 words');
  check(service.assertions === 1, `one tap, saw ${service.assertions}`);
  check(sent('/links').length === 1, 'one link made');

  await until(() => pressed('Set up a second way in'), 'the prompt');
  pressed('Set up a second way in')!.click();
  await until(() => pressed('Skip for now'), 'the choices');
  check(pressed('Add a passkey'), 'second passkey offered');
  check(pressed('Choose a recovery holder'), 'recovery offered');
  pressed('Skip for now')!.click();
  check(one('.pub-second-way').childElementCount === 0, 'skipped');
}

async function noPrf(origin: string): Promise<void> {
  const { sent } = await open(origin, { links: true, noPrf: true });
  await until(() => shown('.pub-open-me') && !go().disabled, 'sharing review');
  go().click();
  await until(() => shown('.pub-review-notice'), 'the refusal');
  const notice = one('.pub-review-notice').textContent ?? '';
  check(notice.startsWith('This passkey can\u2019t hold a key.'), notice);
  check(notice.includes('PRF'), 'the reason is named');
  check(sent('/api/grant').length === 0, 'no grant was requested');
  check(
    !performance
      .getEntriesByType('resource')
      .some((entry) => entry.name.includes('/storage/')),
    'nothing was uploaded'
  );
}

/** Old publishing closed, this account not offered links. */
async function closedWithoutLinks(origin: string): Promise<void> {
  const { sent } = await open(origin, { links: false, linkPublish: 'refused' });
  await until(() => !go().disabled, 'a publishable review');
  check(!shown('.pub-public'), 'the closed public choice is not offered');
  check(one<HTMLInputElement>('.pub-open-me').checked, 'Only me');
  check(!shown('.pub-open-view'), 'no view link without sharing');
  check(!shown('.pub-open-comment'), 'no comment link without sharing');
  go().click();
  await until(published, 'the result');
  check(sent('/api/grant')[0]!.body['access'] === 'private', 'private');
  check(sent('/links').length === 0, 'no link made');
}

async function unchanged(origin: string): Promise<void> {
  await open(origin, {});
  await until(() => shown('.pub-public') && !go().disabled, 'the old review');
  check(one<HTMLInputElement>('.pub-public').checked, 'public is default');
  check(!shown('.pub-open-me'), 'no sharing choices');
  check(!shown('.pub-life'), 'no lifetime group');
  check(!shown('.pub-show-preview'), 'no preview switch');
  check(shown('.pub-title') && shown('.pub-ttl'), 'old fields');
  check(go().textContent === 'Encrypt and publish', 'old button');
}

async function signsIn(origin: string): Promise<void> {
  await open(origin, { links: true, anonymous: true, passkeys: 2 });
  await until(
    () => pressed('Sign in with passkey')?.disabled === false,
    'sign-in'
  );
  check(go().disabled, 'nothing to publish while signed out');
  pressed('Sign in with passkey')!.click();
  await until(() => shown('.pub-open-me') && !go().disabled, 'sharing review');
  check(!shown('.pub-public'), 'the public choice is gone after sign-in');
  go().click();
  await until(published, 'the result');
  check(
    document.body.textContent?.includes(
      'Only you can open it. To let someone in, open it and choose Access.'
    ),
    'keyless'
  );
  const address = one<HTMLTextAreaElement>('textarea').value;
  check(new URL(address).hash === '', 'no fragment');
  check(!pressed('Set up a second way in'), 'two passkeys need no prompt');
}

async function previewAndDays(origin: string): Promise<void> {
  const { sent } = await open(origin, { links: true });
  await until(() => shown('.pub-open-me') && !go().disabled, 'sharing review');
  one<HTMLInputElement>('.pub-show-preview').click();
  check(shown('.pub-title'), 'title field');
  check(go().disabled, 'waits for the picture');
  await until(() => shown('.pub-preview img') && !go().disabled, 'the picture');
  const life = one<HTMLSelectElement>('.pub-life');
  life.value = 'days';
  life.dispatchEvent(new Event('change', { bubbles: true }));
  const ttl = one<HTMLInputElement>('.pub-ttl');
  check(shown('.pub-ttl') && ttl.value === '30', 'days default');
  ttl.value = '7';
  go().click();
  await until(published, 'the result');
  const grant = sent('/api/grant')[0]!.body;
  check(grant['ttl_days'] === 7 && !('lifetime' in grant), 'lifetime');
  check(
    JSON.stringify(grant['link_preview']) === '{"title":"letter.txt"}',
    'preview title'
  );
  const cover = sent('/cover')[0]!.body;
  check(!('publish_token' in cover), 'no publish token');
  check(document.body.textContent?.includes('Link preview on.'), 'stated');
  check(
    !document.body.textContent?.includes('could not be confirmed'),
    'picture confirmed'
  );
}

export async function publishSharingCases(origin: string): Promise<void> {
  await commentLink(origin);
  await noPrf(origin);
  await closedWithoutLinks(origin);
  await unchanged(origin);
  await signsIn(origin);
  await previewAndDays(origin);
}
