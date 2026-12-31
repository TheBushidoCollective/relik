/**
 * Mock states 1 to 6 and 11 in headless Chrome, against the stub service in
 * `owner-links-service.ts`. Each step is a fresh browser process with its own
 * profile, so "a second browser" and "after a reload" read only what the
 * service holds. Phone and desktop widths are checked for sideways scroll.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { Server } from 'bun';
import { findHeadlessShell } from './headless-shell.ts';
import {
  createOwnerService,
  type OwnerService,
} from './owner-links-service.ts';

const shell = findHeadlessShell();
const styles = resolve(import.meta.dir, '../src/styles.css');
const PHONE = '390,844';
const DESKTOP = '1440,900';

let service: OwnerService;
let server: Server<undefined>;
let source = '';
let report:
  | ((outcome: { error?: string; value?: unknown }) => void)
  | undefined;

beforeAll(async () => {
  if (shell === undefined) return;
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, 'owner-links-browser-cases.ts')],
    target: 'browser',
    format: 'esm',
  });
  if (!build.success) throw new Error(build.logs.map(String).join('\n'));
  source = await build.outputs[0]!.text();
  service = await createOwnerService();
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/case.js') {
        return new Response(source, {
          headers: { 'content-type': 'text/javascript' },
        });
      }
      if (url.pathname === '/styles.css') return new Response(Bun.file(styles));
      if (url.pathname === '/result') {
        report?.((await request.json()) as { error?: string; value?: unknown });
        return new Response('ok');
      }
      const answer = await service.handle(request);
      if (answer !== undefined) return answer;
      if (url.pathname.startsWith('/api/')) {
        return Response.json({ code: 'not_found' }, { status: 404 });
      }
      const name = url.searchParams.get('case') ?? '';
      const input = url.searchParams.get('input') ?? 'null';
      return new Response(
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/styles.css"><body><script type="module">
import * as cases from '/case.js';
setTimeout(() => fetch('/result', { method: 'POST', body: JSON.stringify({ error: 'timed out waiting for ' + cases.waitingFor + ': ' + document.body.innerText.slice(0, 1500) }) }), 20000);
try {
  const value = await cases[${JSON.stringify(name)}](${input});
  await fetch('/result', { method: 'POST', body: JSON.stringify({ value: value ?? null }) });
} catch (error) {
  await fetch('/result', { method: 'POST', body: JSON.stringify({ error: error.stack || String(error) }) });
}
</script>`,
        { headers: { 'content-type': 'text/html' } }
      );
    },
  });
});

afterAll(() => {
  server?.stop(true);
});

/** Run one case in its own headless browser at one window size. */
async function inBrowser(
  name: string,
  size: string,
  input?: unknown
): Promise<unknown> {
  const outcome = Promise.withResolvers<{ error?: string; value?: unknown }>();
  report = outcome.resolve;
  // A real browser: the deadline is wall-clock because the page is out of process.
  const page = new URL(`http://127.0.0.1:${server.port}/`);
  page.searchParams.set('case', name);
  if (input !== undefined) {
    page.searchParams.set('input', JSON.stringify(input));
  }
  const profile = join(tmpdir(), `relik-owner-${crypto.randomUUID()}`);
  const browser = spawn(
    shell!,
    [
      '--headless',
      '--disable-gpu',
      '--no-sandbox',
      `--window-size=${size}`,
      `--user-data-dir=${profile}`,
      page.href,
    ],
    { stdio: 'ignore' }
  );
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => timeout.reject(new Error(`${name} did not report`)),
    30_000
  );
  try {
    const result = await Promise.race([outcome.promise, timeout.promise]);
    if (result.error) throw new Error(result.error);
    return result.value;
  } finally {
    clearTimeout(timer);
    browser.kill('SIGKILL');
    if (browser.exitCode === null && browser.signalCode === null) {
      await once(browser, 'exit');
    }
    await rm(profile, { recursive: true, force: true });
  }
}

describe.skipIf(shell === undefined)('owner sharing panel', () => {
  let url = '';

  test('one tap makes a comment link that opens, and its level changes', async () => {
    const made = (await inBrowser('createAndLevel', DESKTOP)) as {
      url: string;
    };
    url = made.url;
    expect(url).toContain('#s1');
  }, 60_000);

  test('a second browser copies the same link again', async () => {
    await inBrowser('copyAgain', PHONE, { url });
  }, 60_000);

  test('Send mails the same link from its row and from its card', async () => {
    await inBrowser('send', PHONE, { url });
    expect(service.facts.mailed).toEqual([
      { url, to: ['lin@example.com'] },
      { url, to: ['slow@example.com'] },
      { url, to: ['sam@example.com'] },
    ]);
    expect(service.facts.linkSends).toBe(3);
  }, 60_000);

  test('inviting mails each invitation once, and retries only on request', async () => {
    service.facts.mailed.length = 0;
    await inBrowser('invite', PHONE);
    const [first, second, retried, ...more] = service.facts.inviteSends;
    expect(more).toEqual([]);
    expect(retried).toBe(first);
    expect(second).not.toBe(first);
    expect(
      service.facts.mailed.map(
        ({ url }) => /invite=([0-9a-f]+)#k=/.exec(url)?.[1]
      )
    ).toEqual([second, first]);
  }, 60_000);

  test('removing a person signs an editor block and the link opens v2', async () => {
    await inBrowser('removePerson', PHONE, { url });
    expect(service.facts.revocationKinds).toEqual([
      'revocation',
      'republish',
      'editor_block',
    ]);
  }, 60_000);

  test('turning the link off in another browser refuses it', async () => {
    await inBrowser('turnOff', PHONE, { url });
  }, 60_000);

  test('retiring a machine also turns off a link it committed meanwhile', async () => {
    service.raceLinkOnRevoke();
    service.failNextTurnOff();
    await inBrowser('dashboard', PHONE);
    expect(service.liveMachineLinks()).toBe(0);
  }, 60_000);

  test('a machine with no known links is still swept after retirement', async () => {
    const first = service;
    service = await createOwnerService({ machineLink: false });
    service.raceLinkOnRevoke();
    try {
      await inBrowser('retireWithRace', DESKTOP);
      expect(service.liveMachineLinks()).toBe(0);
    } finally {
      service = first;
    }
  }, 60_000);

  test('the status line counts invitations before it says Only you', async () => {
    const first = service;
    service = await createOwnerService({ machineLink: false, reader: false });
    try {
      for (const [statuses, expected, alone] of [
        [['open'], '1 open invitation', false],
        [
          ['open', 'open', 'claimed'],
          '2 open invitations, 1 accepted invitation',
          false,
        ],
        [null, 'Invitations not loaded', false],
        [['expired', 'revoked'], 'Only you', true],
      ] as const) {
        service.setInvites(statuses);
        const lead = await inBrowser('summary', PHONE, { expected });
        expect(String(lead).includes('Nobody else can open')).toBe(alone);
      }
    } finally {
      service = first;
    }
  }, 120_000);

  test('with edits served an edit link is attested with a passkey', async () => {
    service.setSharing({ links: true, edits: true });
    await inBrowser('editLink', DESKTOP);
    expect(service.facts.linkAttestations).toEqual(['link_edit']);
  }, 60_000);

  test('with links closed the panel holds people and offers no link', async () => {
    service.setSharing(undefined);
    await inBrowser('closed', PHONE);
  }, 60_000);
});
