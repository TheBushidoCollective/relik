/**
 * Authorized browsers, end to end (docs/plans/authorized-browsers section 8).
 *
 *   RELIC_CHROME_PATH=<owned headless shell> bun packages/relic-mcp/test/authorized-browser-path.ts
 *
 * Boots the real server (createApp, MemoryStore, MemoryStorage) on loopback
 * with a captured mailer, serves the built viewer and drives the built
 * relic-mcp over stdio. Browser A has a virtual passkey. Browsers B and C have
 * `navigator.credentials` and `PublicKeyCredential` removed from every page, so
 * nothing they do can have used a passkey. One more browser is the reader who
 * is granted and revoked.
 *
 * Machine 1 is approved by A's passkey. Machine 2 is approved, and allowed to
 * authorize browsers, by B, so removing B must take machine 2 and the browser
 * it authorized (C) with it while the link machine 2 signed keeps working.
 *
 * Prints the AUTH_BROWSER_* receipts in order, then AUTHORIZED_BROWSER_PATH_OK.
 * A failed assertion names its step and exits nonzero.
 */

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeEmail } from '@relic/format';
import { identityFingerprint } from '@relic/format/private';
import { createApp } from '@relic/server/src/app.ts';
import { diskAssets } from '@relic/server/src/assets.ts';
import { memoryKeyWrapper } from '@relic/server/src/key-wrap.ts';
import { MemoryStorage } from '@relic/server/src/storage.ts';
import { MemoryStore } from '@relic/server/src/store.ts';

import { clickPrivateControl } from './confirmation-private-proof.ts';
import { within } from './decision-proof-steps.ts';
import { harnessEnv } from './harness-env.ts';
import {
  type Actor,
  approveDeviceFromProcess,
  bootstrapOwner,
  callMcpRaw,
  type CapturedMail,
  click,
  goto,
  identityOf,
  inPage,
  launchActor,
  nodeSignIn,
  pageCreatePasskey,
  poll,
  type PrivateShareEnv,
  sessionCookieParams,
  setField,
  viewerSignIn,
  waitForState,
} from './private-shares-steps.ts';

const OWNER = 'owner+authorized-browsers@example.test';
const READER = 'reader+authorized-browsers@example.test';

const chromePath = process.env['RELIC_CHROME_PATH'];
if (!chromePath || chromePath === 'none') {
  throw new Error(
    'RELIC_CHROME_PATH must name an owned headless Chrome or chrome-headless-shell binary'
  );
}

const viewerDist = fileURLToPath(
  new URL('../../relic-viewer/dist/', import.meta.url)
);
const bundle = fileURLToPath(new URL('../dist/relic-mcp.js', import.meta.url));

const scratch = await mkdtemp(join(tmpdir(), 'relic-authorized-browser-'));
const scratchTwo = join(scratch, 'machine-two');
await mkdir(scratchTwo);

const store = new MemoryStore();
const mails: CapturedMail[] = [];
let handler: ((request: Request) => Promise<Response>) | undefined;
const service = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: (request) =>
    handler ? handler(request) : new Response('not ready', { status: 503 }),
});
const origin = `http://localhost:${service.port}`;
const storage = new MemoryStorage(`${origin}/__storage`);
const app = createApp({
  config: {
    serviceOrigin: origin,
    publishIdentity: 'required',
    authorizedBrowsers: [normalizeEmail(OWNER)],
    sharingLinks: [normalizeEmail(OWNER)],
  },
  keyWrapper: memoryKeyWrapper(),
  store,
  storage,
  now: () => Date.now(),
  operatorTokens: new Map(),
  assets: diskAssets(viewerDist),
  mailer: {
    send: async (to, link, code) => {
      mails.push({
        to,
        subject: 'sign-in',
        text: link,
        link,
        ...(code === undefined ? {} : { code }),
      });
    },
    sendMail: async (to, mail) => {
      mails.push({ to, subject: mail.subject, text: mail.text });
    },
  },
});
handler = async (request) => {
  const url = new URL(request.url);
  if (
    url.pathname.startsWith('/__storage/upload/') &&
    request.method === 'PUT'
  ) {
    storage.put(
      url.pathname.slice('/__storage/upload/'.length),
      new Uint8Array(await request.arrayBuffer())
    );
    return new Response(null, { status: 200 });
  }
  if (url.pathname.startsWith('/__storage/o/') && request.method === 'GET') {
    const data = await storage.read(url.pathname.slice('/__storage/o/'.length));
    return data
      ? new Response(Buffer.from(data))
      : new Response('not found', { status: 404 });
  }
  return app.fetch(request);
};

const env: PrivateShareEnv = {
  serviceOrigin: origin,
  scratchDir: scratch,
  statePath: join(scratch, 'publish-state.json'),
  mcpCommand: ['node', bundle],
  chromePath,
  owner: OWNER,
  reader: READER,
  third: 'unused+third@example.test',
  noPrf: 'unused+noprf@example.test',
  store,
  storage,
  receipt: () => {},
  defect: (id, evidence) => {
    throw new Error(`DEFECT ${id}: ${evidence}`);
  },
  mailbox: {
    mark: () => mails.length,
    all: () => mails,
    async await(to, since, match, label) {
      return poll(label, 20000, async () =>
        mails
          .slice(since)
          .find(
            (mail) => mail.to.toLowerCase() === to.toLowerCase() && match(mail)
          )
      );
    },
  },
};
/** The second computer: its own keys, pin and publish state. */
const envTwo: PrivateShareEnv = {
  ...env,
  scratchDir: scratchTwo,
  statePath: join(scratchTwo, 'publish-state.json'),
};

const actors: Actor[] = [];
const listeners: { close(): Promise<void> }[] = [];

type Json = Record<string, unknown>;

/** A tool call that must succeed, on the first machine unless `on` says so. */
async function mcp(
  name: string,
  args: Json,
  on: PrivateShareEnv = env
): Promise<Json> {
  const result = await callMcpRaw(on, name, args);
  assert.equal(result.isError, false, `${name} failed: ${result.text}`);
  return result.structured;
}

/** A tool call that must be refused; answers what it said. */
async function mcpRefused(
  name: string,
  args: Json,
  on: PrivateShareEnv
): Promise<string> {
  const result = await callMcpRaw(on, name, args);
  assert.equal(result.isError, true, `${name} was not refused: ${result.text}`);
  return `${JSON.stringify(result.structured)}\n${result.text}`;
}

/**
 * `relic_authorize_browser` answers with a loopback address that the same
 * process then serves, so the process stays up until the caller closes it.
 */
async function startAuthorize(
  on: PrivateShareEnv
): Promise<{ openUrl: string; close(): Promise<void> }> {
  const child = Bun.spawn(['node', bundle], {
    cwd: on.scratchDir,
    env: harnessEnv(on.scratchDir, on.statePath, {
      serviceOrigin: origin,
      chromePath: 'none',
      clientName: 'relic-mcp/authorized-browser-path',
    }),
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'inherit',
  });
  const listener = {
    async close() {
      child.stdin.end();
      await within(
        'relic-mcp to exit after its stdin closed',
        child.exited,
        20_000
      ).catch((error: unknown) => {
        child.kill();
        throw error;
      });
    },
  };
  listeners.push(listener);
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'relic_authorize_browser', arguments: {} } })}\n`
  );
  await child.stdin.flush();
  const decoder = new TextDecoder();
  let buffered = '';
  const reader = child.stdout.getReader();
  while (!buffered.includes('\n')) {
    const { value, done } = await within(
      'relic_authorize_browser to answer',
      reader.read()
    );
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
  }
  reader.releaseLock();
  const response = JSON.parse(buffered.slice(0, buffered.indexOf('\n'))) as {
    result?: { isError?: boolean; structuredContent?: { open_url?: string } };
  };
  const openUrl = response.result?.structuredContent?.open_url;
  assert.ok(
    response.result?.isError !== true && openUrl !== undefined,
    `relic_authorize_browser failed: ${buffered}`
  );
  assert.match(openUrl, /^http:\/\/127\.0\.0\.1:\d+\/[\w-]+$/);
  return { openUrl, close: listener.close };
}

/** A connection that never sends a request, as a browser's spare one does not. */
async function silentConnection(url: string): Promise<Socket> {
  const { hostname, port } = new URL(url);
  const socket = connect(Number(port), hostname);
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  socket.once('connect', resolve);
  socket.on('error', reject);
  await within('a connection to the loopback listener', promise);
  return socket;
}

/** `fetch` against a loopback listener, with a deadline. */
const ask = (url: string, headers?: Record<string, string>) =>
  fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(20_000),
    ...(headers === undefined ? {} : { headers }),
  });

/* ---------------------------------------------------------------- browsers */

const evaluate = <T>(actor: Actor, expression: string): Promise<T> =>
  actor.browser.evaluate<T>(expression);

/** Waits for a truthy page expression, and says what the page showed if not. */
async function see(
  actor: Actor,
  label: string,
  expression: string,
  timeoutMs = 30000
): Promise<void> {
  await poll(`${actor.name}: ${label}`, timeoutMs, async () =>
    (await evaluate<unknown>(actor, expression).catch(() => false))
      ? true
      : undefined
  ).catch(async (error: unknown) => {
    const page = await evaluate<string>(
      actor,
      `location.pathname + location.search + ' | ' + document.body.innerText.slice(0, 1500)`
    );
    throw new Error(
      `${(error as Error).message}; page=${JSON.stringify(page)}`
    );
  });
}

const bodyHas = (text: string): string =>
  `document.body.innerText.includes(${JSON.stringify(text)})`;
const exists = (selector: string): string =>
  `document.querySelector(${JSON.stringify(selector)}) !== null`;
const heading = (text: string): string =>
  `(document.querySelector('h1.card-title')?.textContent ?? '').includes(${JSON.stringify(text)})`;

/** A full load even when only the fragment differs from the current address. */
async function visit(actor: Actor, url: string): Promise<void> {
  await goto(actor.browser, 'about:blank');
  await goto(actor.browser, url);
}

async function clearCookies(actor: Actor): Promise<void> {
  await actor.browser.cdp.send(
    'Network.clearBrowserCookies',
    {},
    actor.browser.sessionId
  );
}

/**
 * A browser like Tern: no WebAuthn at all, on any page. Every input event a
 * page receives is counted, so a step can show that it needed none.
 */
async function launchWithoutPasskeys(name: string): Promise<Actor> {
  const actor = await launchActor(env, name, OWNER, true);
  actors.push(actor);
  await actor.browser.cdp.send(
    'WebAuthn.removeVirtualAuthenticator',
    { authenticatorId: actor.browser.authenticatorId },
    actor.browser.sessionId
  );
  await actor.browser.cdp.send(
    'Page.addScriptToEvaluateOnNewDocument',
    {
      source: `
        Object.defineProperty(Navigator.prototype, 'credentials', { configurable: true, get: () => undefined });
        delete globalThis.PublicKeyCredential;
        for (const type of ['pointerdown', 'click', 'keydown']) {
          addEventListener(type, () => {
            sessionStorage.setItem('path-inputs', String(Number(sessionStorage.getItem('path-inputs') ?? 0) + 1));
          }, true);
        }
      `,
    },
    actor.browser.sessionId
  );
  return actor;
}

const inputsSeen = (actor: Actor): Promise<number> =>
  evaluate<number>(actor, `Number(sessionStorage.getItem('path-inputs') ?? 0)`);

async function assertNoWebAuthn(actor: Actor): Promise<void> {
  assert.equal(
    await evaluate<string>(
      actor,
      `typeof navigator.credentials + ' ' + typeof PublicKeyCredential`
    ),
    'undefined undefined',
    `${actor.name} still has WebAuthn`
  );
}

/** A same-origin request from the page, with this browser's cookies. */
async function pageFetch(
  actor: Actor,
  method: string,
  path: string,
  body?: Json
): Promise<{ status: number; body: Json }> {
  return inPage(
    actor.browser,
    async (args: { method: string; path: string; body?: string }) => {
      const response = await fetch(args.path, {
        method: args.method,
        ...(args.body === undefined
          ? {}
          : {
              headers: { 'content-type': 'application/json' },
              body: args.body,
            }),
      });
      return {
        status: response.status,
        body: (await response.json().catch(() => ({}))) as Record<
          string,
          unknown
        >,
      };
    },
    {
      method,
      path,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }
  );
}

/** No button offers a passkey to a browser that has none. */
async function assertNoPasskeyWording(actor: Actor): Promise<void> {
  assert.deepEqual(
    await evaluate<string[]>(
      actor,
      `[...document.querySelectorAll('button')].filter((b) => b.checkVisibility()).map((b) => b.textContent).filter((t) => /with passkey/i.test(t))`
    ),
    [],
    `${actor.name} offers a passkey it cannot have`
  );
}

/**
 * Waits for an action in an authorized browser to land, answering the one
 * confirmation shown where a passkey sheet would have been.
 */
async function confirmUntil(
  actor: Actor,
  label: string,
  done: () => Promise<unknown>
): Promise<void> {
  await poll(`${actor.name}: ${label}`, 90000, async () => {
    await evaluate(
      actor,
      `document.querySelector('[data-browser-confirm][open] [data-confirm]')?.click()`
    );
    return (await done()) ? true : undefined;
  }).catch(async (error: unknown) => {
    const page = await evaluate<string>(
      actor,
      `document.body.innerText.slice(0, 1500)`
    );
    throw new Error(
      `${(error as Error).message}; page=${JSON.stringify(page)}`
    );
  });
}

const codeMailsSince = (mark: number): number =>
  mails
    .slice(mark)
    .filter((mail) => mail.to === OWNER && mail.code !== undefined).length;

function text(value: unknown, what: string): string {
  assert.equal(typeof value, 'string', `${what} is not a string`);
  return value as string;
}

/* -------------------------------------------------------------------- path */

let step = 'setup';
try {
  // The owner: a passkey browser with an identity, and a first machine.
  const owner = await launchActor(env, 'A', OWNER, true);
  actors.push(owner);
  const ownerCookie = await nodeSignIn(env, OWNER);
  await owner.browser.cdp.send(
    'Network.setCookie',
    sessionCookieParams(env, ownerCookie),
    owner.browser.sessionId
  );
  await goto(owner.browser, `${origin}/dashboard`);
  await inPage(owner.browser, pageCreatePasskey, { prf: true });
  const ownerKeys = await bootstrapOwner(env, owner, ownerCookie);
  const ownerFingerprint = await identityFingerprint(
    ownerKeys.identityId,
    OWNER
  );
  const enrolled = await mcp('relic_enroll_device', { label: 'machine one' });
  await approveDeviceFromProcess(
    env,
    owner,
    ownerKeys,
    text(enrolled['enrollment_id'], 'enrollment_id'),
    text(enrolled['device_fingerprint'], 'device_fingerprint')
  );
  await mcp('relic_confirm_device', { owner_fingerprint: ownerFingerprint });

  const publishPrivate = async (
    on: PrivateShareEnv,
    file: string
  ): Promise<{ id: string; url: string; file: string }> => {
    const path = join(on.scratchDir, file);
    await Bun.write(path, `The body of ${file}.\n`);
    const published = await mcp(
      'relic_publish',
      { path, private: true, cover: false, decisions: true },
      on
    );
    return {
      id: text(published['relic_id'], 'relic_id'),
      url: text(published['url'], 'url'),
      file,
    };
  };
  const kept = await publishPrivate(env, 'kept-private.txt');
  const managed = await publishPrivate(env, 'managed-private.txt');

  /* 1. A browser with no passkey is authorized from the QR link. */
  step = '1';
  const b = await launchWithoutPasskeys('B');
  const beforeB = mails.length;
  await goto(b.browser, `${origin}/authorize-browser`);
  await see(b, 'a code to scan', exists('[data-approve-link]'));
  await assertNoWebAuthn(b);
  const approveUrl = await evaluate<string>(
    b,
    `document.querySelector('[data-approve-link]').textContent`
  );
  assert.ok(
    approveUrl.startsWith(`${origin}/authorize-browser#a=`),
    approveUrl
  );
  const shownCode = await evaluate<string>(
    b,
    `document.querySelector('[data-browser-code]').textContent`
  );
  // A link whose fingerprint is not that of the enrolled keys is refused.
  const altered = `${approveUrl.slice(0, -1)}${approveUrl.endsWith('0') ? '1' : '0'}`;
  await visit(owner, altered);
  await see(owner, 'the swapped-key refusal', heading('trust this request'));
  assert.equal(
    await evaluate<boolean>(owner, exists('[data-approve-browser]')),
    false,
    'a mismatched fingerprint could still be approved'
  );
  await visit(owner, approveUrl);
  await see(owner, 'the approval question', exists('[data-approve-browser]'));
  assert.equal(
    await evaluate<string>(
      owner,
      `document.querySelector('[data-browser-code]').textContent`
    ),
    shownCode,
    'the two browsers show different codes'
  );
  await click(owner.browser, '[data-approve-browser]');
  await see(owner, 'the approval', heading('is authorized'));
  await see(b, 'authorized', heading('This browser is authorized'));
  await see(b, 'the owner address', bodyHas(`Signed in as ${OWNER}`));
  const added = mails.slice(beforeB).filter((mail) => mail.to === OWNER);
  assert.equal(added.length, 1, `mail to the owner: ${JSON.stringify(added)}`);
  console.log(`AUTH_BROWSER_1_QR_APPROVED mail=${added.length}`);

  /* 2. It signs itself back in, with no email code. */
  step = '2';
  await clearCookies(b);
  await goto(b.browser, `${origin}/dashboard`);
  await see(b, 'the dashboard', exists('#browser-list [data-browser]'));
  const session = await pageFetch(b, 'GET', '/api/auth/session');
  assert.equal(session.body['email'], OWNER);
  const browserB = text(session.body['browser_id'], 'browser_id');
  assert.equal(codeMailsSince(beforeB), 0, 'a sign-in code was mailed');
  console.log('AUTH_BROWSER_2_SIGNED_IN_NO_EMAIL');

  /* 3. A private relik opens with no tap. */
  step = '3';
  await clearCookies(b);
  await goto(b.browser, 'about:blank');
  await goto(b.browser, kept.url);
  await see(b, 'the private relik', bodyHas(`The body of ${kept.file}.`));
  const clicks = await inputsSeen(b);
  assert.equal(clicks, 0, 'opening took input');
  assert.equal(codeMailsSince(beforeB), 0, 'a sign-in code was mailed');
  console.log(`AUTH_BROWSER_3_PRIVATE_OPENED clicks=${clicks}`);

  // Adding a passkey, which could never be removed, still asks for one it
  // does not have.
  const passkeyAdd = await pageFetch(
    b,
    'POST',
    '/api/auth/passkeys/options',
    {}
  );
  assert.equal(
    passkeyAdd.body['mode'],
    'assert',
    'a browser could add a passkey'
  );

  /* 4. Owner actions from the authorized browser. */
  step = '4 grant';
  const reader = await launchActor(env, 'reader', READER, true);
  actors.push(reader);
  await viewerSignIn(env, reader, managed.url);
  await inPage(reader.browser, pageCreatePasskey, { prf: true });
  await click(reader.browser, '[data-action="private-setup"]');
  await waitForState(reader.browser, ['request'], 'reader request');
  const readerId = (await identityOf(env, reader)).identityId;
  await click(reader.browser, '[data-action="private-request"]');
  await waitForState(reader.browser, ['requested'], 'reader requested');

  const grantButton = `article[data-request-identity="${readerId}"] button[data-action="grant"]`;
  await visit(b, `${managed.url}?access=requests&grant=${readerId}`);
  await see(
    b,
    'an enabled grant button',
    `document.querySelector(${JSON.stringify(grantButton)})?.disabled === false`
  );
  await click(b.browser, grantButton);
  await confirmUntil(b, 'the grant', () =>
    evaluate<boolean>(
      b,
      `(document.getElementById('panel-notice')?.textContent ?? '').includes('can open')`
    )
  );
  await goto(reader.browser, managed.url);
  await waitForState(reader.browser, ['unlock'], 'reader unlock');
  await click(reader.browser, '[data-action="private-unlock"]');
  await see(reader, 'the granted relik', bodyHas(managed.file));

  step = '4 settings';
  const settingsBefore = JSON.stringify(
    (await store.getRelic(managed.id))?.settings ?? null
  );
  await visit(b, managed.url);
  await see(
    b,
    'the relik settings button',
    exists('[data-action="open-settings"]')
  );
  await click(b.browser, '[data-action="open-settings"]');
  await see(
    b,
    'the settings form',
    exists('#settings-panel input[role="switch"]')
  );
  await evaluate(
    b,
    `document.querySelector('#settings-panel input[role="switch"]').click()`
  );
  await click(b.browser, '#settings-panel button[type="submit"]');
  await confirmUntil(b, 'saved settings', () =>
    evaluate<boolean>(b, bodyHas('Saved. Changed just now.'))
  );
  const settingsAfter = JSON.stringify(
    (await store.getRelic(managed.id))?.settings ?? null
  );
  assert.notEqual(settingsAfter, settingsBefore, 'the settings did not change');

  step = '4 revoke';
  const revoke = `button[data-action="revoke"][aria-label="Remove ${READER}"]`;
  await visit(b, `${managed.url}?access=requests`);
  await see(b, 'the reader row', exists(revoke));
  await see(b, 'the opened relik behind the panel', bodyHas(managed.file));
  await clickPrivateControl(b.browser, revoke);
  await see(b, 'the revoke dialog', exists('#revoke-dialog[open]'));
  await click(b.browser, '[data-action="confirm-revoke"]');
  await confirmUntil(b, 'the revocation', () =>
    evaluate<boolean>(b, exists('#rekey[data-rekey-state="done"]'))
  );
  const revokedMint = await pageFetch(
    reader,
    'POST',
    `/api/relics/${managed.id}/mint`,
    { version: 1 }
  );
  assert.equal(revokedMint.status, 403, 'the revoked reader can still mint');

  step = '4 delete';
  await visit(b, `${managed.url}?access=requests`);
  await click(b.browser, '[data-action="delete-relic"]');
  await see(b, 'the delete dialog', exists('#delete-dialog[open]'));
  await assertNoPasskeyWording(b);
  await evaluate(
    b,
    `document.querySelector('#delete-dialog input[value="all"]').click()`
  );
  await click(b.browser, '[data-action="confirm-delete"]');
  await confirmUntil(b, 'the deletion', async () => {
    const access = await pageFetch(
      b,
      'GET',
      `/api/relics/${managed.id}/access`
    );
    return access.status === 404 || access.status === 410;
  });
  console.log('AUTH_BROWSER_4_OWNER_ACTIONS grant settings revoke delete');

  /* 5. A stamp from the authorized browser. */
  step = '5';
  await visit(b, kept.url);
  await see(b, 'the private relik', bodyHas(kept.file));
  await see(
    b,
    'the stamp button',
    exists('button.action-decisions[data-decision-open]')
  );
  await b.browser.clickSelector('button.action-decisions[data-decision-open]');
  await b.browser.clickSelector('[data-decision-verdict="approve"]');
  await b.browser.clickSelector('[data-decision-confirm]');
  await confirmUntil(b, 'the recorded stamp', () =>
    evaluate<boolean>(
      b,
      exists('[data-decision-outcome][data-state="recorded"]')
    )
  );
  await see(b, 'the stamp evidence', bodyHas('Authorized browser'));
  const read = await mcp('relic_read_decisions', { relic_id: kept.id });
  const decisions = read['decisions'] as {
    verdict: string;
    author: string;
    confirmed_by?: string;
  }[];
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0]?.verdict, 'approve');
  assert.equal(decisions[0]?.author, OWNER);
  assert.equal(decisions[0]?.confirmed_by, 'authorized_browser');
  console.log(
    `AUTH_BROWSER_5_STAMPED confirmed_by=${decisions[0]?.confirmed_by}`
  );

  /* 6. A second machine, approved by B, authorizes a browser by itself. */
  step = '6 approve machine two';
  const enrolledTwo = await mcp(
    'relic_enroll_device',
    { label: 'machine two' },
    envTwo
  );
  await visit(
    b,
    `${origin}/dashboard?approve-device=${text(enrolledTwo['enrollment_id'], 'enrollment_id')}`
  );
  await setField(
    b.browser,
    '[data-device-fingerprint-input]',
    text(enrolledTwo['device_fingerprint'], 'device_fingerprint')
  );
  await assertNoPasskeyWording(b);
  await click(b.browser, '[data-action="approve-device"]');
  await confirmUntil(b, 'the machine approval', async () => {
    const devices = await pageFetch(b, 'GET', '/api/devices');
    return (devices.body['devices'] as { label: string }[] | undefined)?.some(
      (device) => device.label === 'machine two'
    );
  });
  await mcp(
    'relic_confirm_device',
    { owner_fingerprint: ownerFingerprint },
    envTwo
  );
  // Machine two signs a link while it is good.
  const linked = await publishPrivate(envTwo, 'linked-private.txt');
  const created = await mcp(
    'relic_create_link',
    { relic_id: linked.id, level: 'view' },
    envTwo
  );
  // The tool's output schema declares `link` with its url.
  const createdLink = created['link'] as { url?: unknown };
  const linkUrl = text(createdLink.url, 'link.url');

  step = '6 authority';
  const unauthorized = await mcpRefused('relic_authorize_browser', {}, envTwo);
  assert.match(unauthorized, /browser_authority_required/);
  const grantUrl =
    /http:\/\/localhost:\d+\/dashboard\?browser-authority=[0-9a-z]+/.exec(
      unauthorized
    )?.[0];
  assert.ok(grantUrl, `no grant_url: ${unauthorized}`);
  await visit(b, grantUrl);
  await click(b.browser, '[data-action="allow-authority"]');
  await confirmUntil(b, 'the grant of authority', () =>
    evaluate<boolean>(b, bodyHas('can now authorize browsers as you'))
  );

  step = '6 loopback refusals';
  const c = await launchWithoutPasskeys('C');
  // A pending request of C's own, to offer with the wrong fingerprint.
  await goto(c.browser, `${origin}/authorize-browser`);
  await see(c, 'a code to scan', exists('[data-approve-link]'));
  await assertNoWebAuthn(c);
  const pending = (
    await evaluate<string>(
      c,
      `document.querySelector('[data-approve-link]').textContent`
    )
  ).split('#a=')[1] as string;
  const [pendingId, pendingFingerprint] = pending.split('.') as [
    string,
    string,
  ];
  const wrongFingerprint = `${pendingFingerprint.slice(0, -1)}${pendingFingerprint.endsWith('0') ? '1' : '0'}`;
  const spent = await startAuthorize(envTwo);
  // A browser holds spare connections open. Neither spending the address nor
  // closing the transport may wait for one.
  const spare = await silentConnection(spent.openUrl);
  const dropped = Promise.withResolvers<void>();
  spare.once('close', () => dropped.resolve());
  assert.equal(
    (await ask(spent.openUrl)).status,
    403,
    'a request that is not a browser navigation was answered'
  );
  const navigation = {
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
  };
  const opened = await ask(spent.openUrl, navigation);
  assert.equal(opened.status, 302);
  const cookie = (opened.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const state = /#m=\d+\.([\w-]+)/.exec(
    opened.headers.get('location') ?? ''
  )?.[1];
  assert.ok(cookie && state, 'the listener gave no cookie or state');
  const listener = new URL(spent.openUrl).origin;
  const refusalOf = async (headers: Record<string, string>, e: string) => {
    const answer = await ask(`${listener}/approve?s=${state}&e=${e}`, headers);
    return answer.headers.get('location')?.split('#')[1];
  };
  assert.equal(
    await refusalOf({ ...navigation, cookie: `${cookie}x` }, pending),
    'x=browser'
  );
  assert.equal(
    await refusalOf(
      { ...navigation, cookie },
      `${pendingId}.${wrongFingerprint}`
    ),
    'x=fingerprint'
  );
  await within(
    'the spent address to drop a silent connection',
    dropped.promise
  );
  const reused = await ask(spent.openUrl, navigation).then(
    () => 'answered',
    () => 'closed'
  );
  assert.equal(reused, 'closed', 'a spent address still answers');
  assert.equal(
    (await pageFetch(c, 'GET', `/api/browsers/enrollments/${pendingId}`)).body[
      'status'
    ],
    'pending',
    'a refused approval was applied'
  );
  await spent.close();

  // An address nobody finished, with a silent connection still on it.
  const unfinished = await startAuthorize(envTwo);
  const held = await silentConnection(unfinished.openUrl);
  // Answered on a later connection, so the silent one has been accepted.
  assert.equal((await ask(unfinished.openUrl)).status, 403);
  await unfinished.close();
  held.destroy();

  step = '6';
  const beforeC = mails.length;
  const flow = await startAuthorize(envTwo);
  await goto(c.browser, flow.openUrl);
  await see(c, 'authorized', heading('This browser is authorized'), 60000);
  await see(
    c,
    'the machine that approved it',
    bodyHas('machine two approved it.')
  );
  const humanInputs = await inputsSeen(c);
  assert.equal(humanInputs, 0, 'the machine flow took input');
  assert.equal(codeMailsSince(beforeC), 0, 'a sign-in code was mailed');
  const sessionC = await pageFetch(c, 'GET', '/api/auth/session');
  assert.equal(sessionC.body['email'], OWNER);
  const browserC = text(sessionC.body['browser_id'], 'browser_id');
  await flow.close();
  console.log(`AUTH_BROWSER_6_MACHINE_AUTHORIZED human_inputs=${humanInputs}`);

  /* 7. Removing B takes what came from it, and nothing it signed. */
  step = '7';
  const row = `[data-browser="${browserB}"] [data-action="remove-browser"]`;
  await visit(owner, `${origin}/dashboard#browsers`);
  await click(owner.browser, row);
  await see(
    owner,
    'what goes with it',
    `(document.querySelector('dialog[open]')?.textContent ?? '').includes('machine two')`
  );
  await click(owner.browser, 'dialog[open] [data-action="confirm-browser"]');
  await poll('browser B removed', 30000, async () =>
    (await store.getBrowser(browserB))?.revokedAt === undefined
      ? undefined
      : true
  );
  const identityId = ownerKeys.identityId;
  const revoked = (await store.listBrowsersForOwner(identityId)).filter(
    (record) => record.revokedAt !== undefined
  );
  const cascade = revoked.filter((record) => record.browserId !== browserB);
  assert.deepEqual(
    cascade.map((record) => record.browserId),
    [browserC]
  );
  const machines = await store.listDevicesForOwner(identityId);
  assert.deepEqual(
    machines
      .filter((device) => device.revokedAt !== undefined)
      .map((device) => device.label),
    ['machine two']
  );

  for (const gone of [b, c]) {
    const after = await pageFetch(gone, 'GET', '/api/auth/session');
    assert.equal(after.body['email'], null, `${gone.name} is still signed in`);
    const list = await pageFetch(gone, 'GET', '/api/browsers');
    assert.equal(list.status, 401, `${gone.name} can still list browsers`);
    await visit(gone, `${origin}/dashboard`);
    // The notice sits outside body, which pages replace as they draw.
    await see(
      gone,
      'the removal notice',
      `(document.querySelector('dialog[open]')?.textContent ?? '').includes('This browser was removed')`
    );
    await visit(gone, kept.url);
    await see(
      gone,
      'the private relik locked',
      `document.querySelector('#relic-private')?.getAttribute('data-private-state') === 'signin'`
    );
    assert.equal(await evaluate<boolean>(gone, bodyHas(kept.file)), false);
  }

  // The link machine two signed before the removal still opens.
  await visit(c, linkUrl);
  await see(c, 'the link content', bodyHas(linked.file));
  await see(c, 'the link strip', bodyHas('a link that lets you view'));
  console.log(
    `AUTH_BROWSER_7_REMOVED next_request=refused cascade=${cascade.length} machine_revoked=1 link_still_opens=1`
  );

  step = 'negatives';
  const newLink = await mcpRefused(
    'relic_create_link',
    { relic_id: linked.id, level: 'view' },
    envTwo
  );
  assert.match(newLink, /revoked/);
  assert.match(
    await mcpRefused('relic_authorize_browser', {}, envTwo),
    /revoked/
  );
  console.log(
    `AUTH_BROWSER_NEG_OK swapped_fingerprint=refused passkey_add=needs_existing_passkey unauthorized_machine=browser_authority_required no_sec_fetch=403 wrong_cookie=x=browser wrong_fingerprint=x=fingerprint second_use=closed removed_reader_mint=403 revoked_machine_new_link=refused revoked_machine_authorize=refused`
  );
  console.log('AUTHORIZED_BROWSER_PATH_OK');
} catch (error) {
  console.error(
    `AUTHORIZED_BROWSER_PATH_FAILED step=${step} ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
  );
  process.exitCode = 1;
} finally {
  for (const listener of listeners) await listener.close().catch(() => {});
  for (const actor of actors) await actor.browser.close().catch(() => {});
  service.stop(true);
  await rm(scratch, { recursive: true, force: true }).catch(() => {});
}
