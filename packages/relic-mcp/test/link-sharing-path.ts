/**
 * Loopback end-to-end check for sharing links (`docs/plans/sharing-links`
 * section I), over what the other paths do not cover: a private relik opened
 * signed out by link, view against comment, turning a link off, a republish
 * and a removal with a live link, a new version uploaded by someone holding an
 * edit link, the owner's Access panel mailing a link, an old link relik, and an
 * outdated client. RELIC_ACCESS_SHOTS=<dir> keeps screenshots of the panel.
 *
 *   RELIC_CHROME_PATH=<owned headless shell> bun packages/relic-mcp/test/link-sharing-path.ts
 *
 * Boots the real server (createApp, MemoryStore, MemoryStorage) on loopback
 * with sharing on for the owner, serves the built viewer, drives isolated
 * headless browsers and the real built relic-mcp over stdio. The outdated
 * client is the republish request an installed client sends; set
 * RELIC_OUTDATED_MCP to an old relic-mcp bundle to drive that bundle too.
 * Prints one LINK_STEP receipt per step, then LINK_SHARING_PATH_OK.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decodeKey,
  encodeKey,
  encryptedSize,
  keyToMnemonic,
  normalizeEmail,
  parseLinkFragment,
} from '@relic/format';
import {
  deriveLinkSecrets,
  encodeBase64url,
  encodeLinkProof,
  LINK_PROOF_HEADER,
} from '@relic/format/private';
import { createApp } from '@relic/server/src/app.ts';
import { diskAssets } from '@relic/server/src/assets.ts';
import { memoryKeyWrapper } from '@relic/server/src/key-wrap.ts';
import { MemoryStorage } from '@relic/server/src/storage.ts';
import { MemoryStore } from '@relic/server/src/store.ts';
import { discoverChrome } from '../src/cover/chrome.ts';
import {
  deviceSigner,
  loadDeviceEntry,
  signDeviceRequest,
} from '../src/device.ts';
import { secureEnclaveHelper } from '../src/secure-enclave.ts';
import {
  launchProofBrowser,
  type RunningProofBrowser,
} from './decision-proof-steps.ts';
import {
  type Actor,
  type CapturedMail,
  click,
  cookieHeader,
  goto,
  callMcpRaw,
  launchActor,
  localPrivateState,
  type Mailbox,
  openPanel,
  poll,
  type PrivateShareEnv,
  setField,
  stepSeven,
  stepsFourAndFive,
  stepsOneToThree,
  submitForm,
  waitForState,
} from './private-shares-steps.ts';

const viewerDist = fileURLToPath(
  new URL('../../relic-viewer/dist/', import.meta.url)
);
const relicMcpBundle = fileURLToPath(
  new URL('../dist/relic-mcp.js', import.meta.url)
);

const OWNER = 'owner+links@example.test';
const INVITEE = 'invitee+links@example.test';
const COMMENTER = 'commenter+links@example.test';
const EDITOR = 'editor+links@example.test';
const NEWCOMER = 'newcomer+links@example.test';
const VERSION_EDITED = 'Link sharing path, the version an editor uploaded.';
const EDITOR_COMMENT = 'A comment the editor left on their version.';
const VERSION_ONE = 'Relik private shares proof document';
const VERSION_TWO = 'Link sharing path, second version.';
const LINK_COMMENT = 'A comment left through the comment link.';
const OLD_ONE = 'An old link relik, first version.';
const OLD_TWO = 'An old link relik, second version.';
const OLD_COMMENT = 'A comment on the old link relik.';

async function resolveChrome(): Promise<string> {
  const envChrome = process.env['RELIC_CHROME_PATH'];
  if (envChrome && envChrome !== 'none') return envChrome;
  const discovered = await discoverChrome(undefined);
  if (discovered.kind === 'found') return discovered.path;
  throw new Error(
    'RELIC_CHROME_PATH must name an owned headless Chrome or chrome-headless-shell binary'
  );
}

/* -------------------------------------------------------------------------- */
/* The service, with everything it receives, stores and logs kept             */
/* -------------------------------------------------------------------------- */

const chromePath = await resolveChrome();
const scratch = await mkdtemp(join(tmpdir(), 'relic-link-sharing-path-'));
const statePath = join(scratch, 'publish-state.json');

/** Every request the service was sent: line, headers and raw body. */
const received: string[] = [];
/** Everything written to the console in this process, which is the server's log. */
const logged: string[] = [];
for (const name of ['log', 'info', 'warn', 'error', 'debug'] as const) {
  const write = console[name].bind(console);
  console[name] = (...args: unknown[]) => {
    logged.push(Bun.inspect(args));
    write(...args);
  };
}

const store = new MemoryStore();
const mails: CapturedMail[] = [];
const defects: string[] = [];

let handler: ((request: Request) => Promise<Response>) | undefined;
const service = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    if (!handler) return new Response('Not ready', { status: 503 });
    return handler(request);
  },
});
const serviceOrigin = `http://localhost:${service.port}`;
const storage = new MemoryStorage(`${serviceOrigin}/__storage`);

const app = createApp({
  config: {
    serviceOrigin,
    publishIdentity: 'required',
    sharingLinks: [normalizeEmail(OWNER)],
    linkPublish: 'allowed',
    publicCopies: 'all',
  },
  keyWrapper: memoryKeyWrapper(),
  store,
  storage,
  now: () => Date.now(),
  operatorTokens: new Map([['operator-token', 'test-operator-secret']]),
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

handler = async (request: Request): Promise<Response> => {
  const url = new URL(request.url);
  const body = new Uint8Array(await request.clone().arrayBuffer());
  received.push(
    `${request.method} ${request.url}\n${JSON.stringify([...request.headers])}\n${Buffer.from(body).toString('latin1')}`
  );
  if (
    url.pathname.startsWith('/__storage/upload/') &&
    request.method === 'PUT'
  ) {
    storage.put(url.pathname.slice('/__storage/upload/'.length), body);
    return new Response(null, { status: 200 });
  }
  if (url.pathname.startsWith('/__storage/o/') && request.method === 'GET') {
    const bytes = await storage.read(
      url.pathname.slice('/__storage/o/'.length)
    );
    if (!bytes) return new Response('Not found', { status: 404 });
    return new Response(Buffer.from(bytes), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
    });
  }
  return app.fetch(request);
};

const mailbox: Mailbox = {
  mark: () => mails.length,
  all: () => mails,
  async await(to, since, match, label) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const found = mails
        .slice(since)
        .find(
          (mail) => mail.to.toLowerCase() === to.toLowerCase() && match(mail)
        );
      if (found) return found;
      await Bun.sleep(50);
    }
    throw new Error(`${label} for ${to} did not arrive in the captured mailer`);
  },
};

const env: PrivateShareEnv = {
  serviceOrigin,
  scratchDir: scratch,
  statePath,
  mcpCommand: ['node', relicMcpBundle],
  chromePath,
  owner: OWNER,
  reader: INVITEE,
  third: 'third+links@example.test',
  noPrf: 'noprf+links@example.test',
  mailbox,
  store,
  storage,
  // The reused owner and invitee steps print their own receipts.
  receipt: (_step, line) => console.log(line),
  defect: (id, evidence) => {
    defects.push(id);
    console.error(`DEFECT ${id}: ${evidence}`);
  },
};

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const browsers: RunningProofBrowser[] = [];

async function newBrowser(): Promise<RunningProofBrowser> {
  const browser = await launchProofBrowser(chromePath, serviceOrigin);
  browsers.push(browser);
  return browser;
}

/**
 * Loads a URL as a new document. A link opened over its own stripped page
 * differs only in the fragment, which would not load anything.
 */
async function load(browser: RunningProofBrowser, url: string): Promise<void> {
  await goto(browser, 'about:blank');
  await goto(browser, url);
}

/** Waits until a page expression is truthy, and shows the page when it never is. */
async function see(
  browser: RunningProofBrowser,
  label: string,
  expression: string
): Promise<void> {
  await poll(label, 25000, async () =>
    (await browser.evaluate<boolean>(`!!(${expression})`)) ? true : undefined
  ).catch(async (error: unknown) => {
    const text = await browser.evaluate<string>(
      'document.body.innerText.slice(0, 1200)'
    );
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; page=${JSON.stringify(text)}`
    );
  });
}

const showing = (text: string): string =>
  `document.querySelector('.prose')?.textContent.includes(${JSON.stringify(text)})`;
const stripText = `document.querySelector('#ready-strip')?.textContent ?? ''`;
const linkDead = `document.querySelector('#relic-private[data-private-state="link-dead"]')`;

async function mcp(
  toolName: string,
  args: Record<string, unknown>
): Promise<{ structured: Record<string, unknown>; everything: string }> {
  const result = await callMcpRaw(env, toolName, args);
  assert.equal(result.isError, false, `${toolName} failed: ${result.text}`);
  return {
    structured: result.structured,
    everything: `${result.text}\n${JSON.stringify(result.structured)}`,
  };
}

interface Link {
  readonly url: string;
  readonly linkId: string;
  readonly secret: Uint8Array;
  readonly proof: string;
}

/** Makes a link with the built relic-mcp, and derives the proof its holder sends. */
async function createLink(
  relicId: string,
  level: 'view' | 'comment'
): Promise<Link> {
  const { structured } = await mcp('relic_create_link', {
    relic_id: relicId,
    level,
  });
  const link = structured['link'] as { url: string; level: string };
  assert.equal(link.level, level);
  const url = new URL(link.url);
  assert.equal(url.origin + url.pathname, `${serviceOrigin}/${relicId}`);
  assert.match(url.hash, /^#s1/, 'the link does not carry a link secret');
  const { secret } = parseLinkFragment(url.hash);
  const { linkId, linkAuth } = await deriveLinkSecrets(secret, relicId);
  return {
    url: link.url,
    linkId,
    secret,
    proof: encodeLinkProof(linkId, linkAuth),
  };
}

async function call(
  path: string,
  init: {
    readonly proof?: string;
    readonly cookie?: string;
    readonly body?: unknown;
  } = {}
): Promise<{ status: number; code: string | undefined; json: unknown }> {
  const headers: Record<string, string> = { origin: serviceOrigin };
  if (init.proof !== undefined) headers[LINK_PROOF_HEADER] = init.proof;
  if (init.cookie !== undefined) headers['cookie'] = init.cookie;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${serviceOrigin}${path}`, {
    method: init.body === undefined ? 'GET' : 'POST',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const json: unknown = await response.json().catch(() => undefined);
  const code =
    typeof json === 'object' && json !== null && 'code' in json
      ? String(json.code)
      : undefined;
  return { status: response.status, code, json };
}

/**
 * The republish an installed client sends, signed by this machine's approved
 * device: no `recipients` and no `base_version`, so it would seal no link.
 */
async function republishAsOldClient(
  relicId: string
): Promise<{ status: number; code: string | undefined }> {
  const size = Buffer.byteLength(VERSION_TWO);
  const path = `/api/relics/${relicId}/republish`;
  const body = {
    publish_token: (await localPrivateState(env, relicId)).publishToken,
    renderer_class: (await store.getRelic(relicId))?.rendererClass,
    declared_size_bytes: size,
    declared_ciphertext_bytes: encryptedSize(size),
  };
  process.env['RELIC_DEVICE_KEYS'] = join(scratch, 'device-keys.json');
  const entry = await loadDeviceEntry(serviceOrigin);
  assert.ok(entry, 'this machine holds no device for the service');
  const device_auth = await signDeviceRequest(
    await deviceSigner(entry, secureEnclaveHelper()),
    path,
    body
  );
  return call(path, { body: { ...body, device_auth } });
}

/** Email-code sign-in in the comment thread, then one comment, as a reader does it. */
async function signInAndComment(
  browser: RunningProofBrowser,
  email: string,
  text: string
): Promise<void> {
  const emailBox = '#comment-thread input[type="email"]';
  await see(
    browser,
    'comment sign-in',
    `document.querySelector('${emailBox}')`
  );
  const since = mailbox.mark();
  await setField(browser, emailBox, email);
  await browser.evaluate<void>(
    `document.querySelector('${emailBox}').form.requestSubmit()`
  );
  const mail = await mailbox.await(
    email,
    since,
    (m) => m.code !== undefined,
    'comment sign-in code'
  );
  const codeBox = '#comment-thread input[autocomplete="one-time-code"]';
  await see(browser, 'code box', `document.querySelector('${codeBox}')`);
  await setField(browser, codeBox, mail.code ?? '');
  const box = '#comment-thread .compose-textarea';
  await see(browser, 'comment composer', `document.querySelector('${box}')`);
  await setField(browser, box, text);
  await submitForm(browser, '#comment-thread form.compose');
  await see(
    browser,
    'the posted comment',
    `document.querySelector('#comment-thread').textContent.includes(${JSON.stringify(text)})`
  );
}

/** A link reader's page: no key left in the address, and the level in words. */
async function openByLink(
  browser: RunningProofBrowser,
  link: Link,
  relicId: string,
  content: string,
  may: 'view' | 'comment' | 'edit'
): Promise<void> {
  await load(browser, link.url);
  await see(browser, `${may} link content`, showing(content));
  assert.equal(
    await browser.evaluate<string>('location.href'),
    `${serviceOrigin}/${relicId}`,
    'the link secret stayed in the address bar'
  );
  await see(
    browser,
    `${may} strip`,
    `(${stripText}).includes('a link that lets you ${may}')`
  );
}

/** A value and everything it holds, as text a secret could be found in. */
function dump(value: unknown, seen = new Set<object>()): string {
  if (typeof value === 'string') return `${value}\n`;
  if (typeof value !== 'object' || value === null) return '';
  if (seen.has(value)) return '';
  seen.add(value);
  if (value instanceof Uint8Array) {
    const bytes = Buffer.from(value);
    return `${bytes.toString('latin1')}\n${bytes.toString('hex')}\n${bytes.toString('base64url')}\n`;
  }
  const entries =
    value instanceof Map
      ? [...value].flat()
      : value instanceof Set || Array.isArray(value)
        ? [...value]
        : Object.entries(value).flat();
  return entries.map((entry) => dump(entry, seen)).join('');
}

/** Each way a 128 or 256 bit secret could be written down. */
function formsOf(secret: Uint8Array): string[] {
  const bytes = Buffer.from(secret);
  return [
    encodeBase64url(secret),
    bytes.toString('hex'),
    bytes.toString('base64').replace(/=+$/, ''),
    bytes.toString('latin1'),
    ...(secret.length === 16 ? [keyToMnemonic(secret).join(' ')] : []),
  ];
}

/** Clicks the button that reads `label`, once it is there. */
async function press(
  browser: RunningProofBrowser,
  label: string
): Promise<void> {
  const find = `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled)`;
  await see(browser, `the "${label}" button`, find);
  await browser.evaluate<void>(`${find}.click()`);
}

/** The owner makes an edit link in the Access panel, with their passkey. */
async function makeEditLink(
  owner: Actor,
  relicId: string,
  relicUrl: string
): Promise<Link> {
  await openPanel(owner, relicUrl, 'access=share');
  await click(owner.browser, '[data-action="make-link"]');
  await owner.browser.waitForSelector('.link-form input[value="edit"]', 25000);
  await owner.browser.evaluate<void>(
    `document.querySelector('.link-form input[value="edit"]').click()`
  );
  await submitForm(owner.browser, '.link-form');
  await see(
    owner.browser,
    'the edit link',
    `document.querySelector('[data-link-url]')?.textContent.includes('#s1')`
  );
  const shown = await owner.browser.evaluate<string>(
    `document.querySelector('[data-link-url]').textContent`
  );
  const url = `${serviceOrigin}/${relicId}${shown.slice(shown.indexOf('#'))}`;
  const { secret } = parseLinkFragment(new URL(url).hash);
  const { linkId, linkAuth } = await deriveLinkSecrets(secret, relicId);
  return { url, linkId, secret, proof: encodeLinkProof(linkId, linkAuth) };
}

/**
 * A new person with the edit link signs in by code, sets up a passkey, and
 * uploads a file as the next version from the browser.
 */
async function uploadByEditLink(
  editor: Actor,
  link: Link,
  relicId: string,
  current: string
): Promise<void> {
  const { browser } = editor;
  await openByLink(browser, link, relicId, current, 'edit');
  await click(browser, '[data-action="upload-version"]');
  await waitForState(browser, ['signin'], 'editor sign-in');
  const since = mailbox.mark();
  await setField(browser, '#signin-email', editor.email);
  await submitForm(browser, '#signin-email-form');
  const mail = await mailbox.await(
    editor.email,
    since,
    (m) => m.code !== undefined,
    'editor sign-in code'
  );
  await see(
    browser,
    'editor code box',
    `!document.querySelector('#signin-code-form').hidden`
  );
  await setField(browser, '#signin-code', mail.code ?? '');
  await submitForm(browser, '#signin-code-form');
  await waitForState(browser, ['setup'], 'editor key setup');
  await click(browser, '[data-action="private-setup"]');
  const panel = `document.querySelector('#upload-file')`;
  await poll('the upload panel', 60000, async () => {
    if (await browser.evaluate<boolean>(`!!(${panel})`)) return true;
    await browser.evaluate<void>(
      `document.querySelector('#relic-private[data-private-state="replace-offer"] [data-action="private-replace-passkey"]')?.click()`
    );
    return undefined;
  });
  await browser.evaluate<void>(`(() => {
    const input = document.querySelector('#upload-file');
    const files = new DataTransfer();
    files.items.add(new File([${JSON.stringify(`${VERSION_EDITED}\n`)}], 'private-proof.md', { type: 'text/markdown' }));
    input.files = files.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await press(browser, 'Encrypt and upload');
  await see(
    browser,
    'the upload finishing',
    `document.querySelector('#upload-panel')?.textContent.includes('is live')`
  );
}

/** Keeps the owner's page at desktop and phone width when RELIC_ACCESS_SHOTS is set. */
async function shots(browser: RunningProofBrowser, name: string) {
  const dir = process.env['RELIC_ACCESS_SHOTS'];
  if (dir === undefined) return;
  const send = (method: string, params: Record<string, unknown>) =>
    browser.cdp.send(method, params, browser.sessionId);
  for (const [width, height] of [
    [1440, 1000],
    [390, 844],
  ] as const) {
    await send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await Bun.sleep(300);
    const panel = `document.querySelector('.access-panel:not([hidden])')`;
    const pages = await browser.evaluate<number>(
      `(() => { const p = ${panel}; if (!p) return 1; p.scrollTop = 0; return Math.ceil(p.scrollHeight / p.clientHeight); })()`
    );
    for (let page = 0; page < pages; page++) {
      await browser.evaluate<void>(
        `(() => { const p = ${panel}; if (p) p.scrollTop = ${page} * (p.clientHeight - 60); })()`
      );
      await Bun.sleep(100);
      const { data } = (await send('Page.captureScreenshot', {
        format: 'png',
      })) as { data: string };
      await Bun.write(
        join(dir, `${name}-${width}-${page + 1}.png`),
        Buffer.from(data, 'base64')
      );
    }
  }
  await send('Emulation.clearDeviceMetricsOverride', {});
}

/* -------------------------------------------------------------------------- */
/* The steps of section I                                                     */
/* -------------------------------------------------------------------------- */

async function run(owner: Actor, invitee: Actor): Promise<void> {
  const docPath = join(scratch, 'private-proof.md');

  // 1. An approved machine publishes. A stranger's browser is refused.
  await Bun.write(docPath, `${VERSION_ONE}\n`);
  const published = await stepsOneToThree(env, owner, docPath);
  const { relicId, relicUrl, ownerKeys } = published;
  const api = `/api/relics/${relicId}`;
  const stranger = await newBrowser();
  await load(stranger, relicUrl);
  await waitForState(stranger, ['signin'], 'stranger');
  assert.equal(
    await stranger.evaluate<boolean>(
      `document.body.innerText.includes(${JSON.stringify(VERSION_ONE)})`
    ),
    false
  );
  const nobody = await call(`${api}/versions/1/key`, { body: {} });
  assert.equal(nobody.status, 401, `stranger key: ${nobody.code}`);
  console.log('LINK_STEP_1_PRIVATE_BY_DEFAULT stranger=refused');

  // 2. The machine makes a comment link and a view link. Both open signed out.
  const comment = await createLink(relicId, 'comment');
  const view = await createLink(relicId, 'view');
  const commenter = await newBrowser();
  const viewer = await newBrowser();
  await openByLink(commenter, comment, relicId, VERSION_ONE, 'comment');
  await openByLink(viewer, view, relicId, VERSION_ONE, 'view');
  // Reloading without the fragment still reads: the browser kept the link.
  await load(viewer, relicUrl);
  await see(viewer, 'view link after reload', showing(VERSION_ONE));
  console.log('LINK_STEP_2_SIGNED_OUT comment=ok view=ok reload=ok');

  // 3. A reader signs in by code and comments. The view link cannot read it.
  await signInAndComment(commenter, COMMENTER, LINK_COMMENT);
  assert.equal(
    (await store.listComments(relicId))[0]?.author,
    normalizeEmail(COMMENTER)
  );
  assert.equal(
    await viewer.evaluate<boolean>(
      `!!document.querySelector('#comment-thread, .action-comments, .action-share')`
    ),
    false,
    'the view link page shows comment or share controls'
  );
  const read = await call(`${api}/comments`, { proof: comment.proof });
  assert.equal(read.status, 200, `comment link read: ${read.code}`);
  const hidden = await call(`${api}/comments`, { proof: view.proof });
  assert.equal(
    hidden.status,
    403,
    `the view link read the comments (${hidden.status} ${hidden.code})`
  );
  assert.equal(hidden.code, 'level_required');
  // The same comment, sent again by a signed-in holder of the view link.
  const posted = received.find(
    (entry) =>
      entry.startsWith(`POST ${serviceOrigin}${api}/comments\n`) &&
      entry.includes(comment.proof)
  );
  assert.ok(posted, 'the comment post was not seen');
  const written = await call(`${api}/comments`, {
    proof: view.proof,
    cookie: await cookieHeader(commenter),
    body: JSON.parse(posted.slice(posted.lastIndexOf('\n') + 1)) as unknown,
  });
  assert.equal(
    written.status,
    403,
    `the view link wrote a comment (${written.status} ${written.code})`
  );
  assert.equal(written.code, 'level_required');
  assert.equal((await store.listComments(relicId)).length, 1);
  console.log(
    'LINK_STEP_3_LEVELS comment_link=reads_and_writes view_link=level_required'
  );

  // A person invited directly, for step 6 to remove.
  const identity = await stepsFourAndFive(
    env,
    owner,
    invitee,
    relicId,
    relicUrl,
    ownerKeys
  );
  await stepSeven(env, owner, invitee, relicId, relicUrl, identity);

  // 4. The machine republishes. Both URLs show version 2.
  await Bun.write(docPath, `${VERSION_TWO}\n`);
  const republished = await mcp('relic_republish', {
    relic_id: relicId,
    path: docPath,
  });
  assert.equal(republished.structured['version'], 2);
  await openByLink(commenter, comment, relicId, VERSION_TWO, 'comment');
  await openByLink(viewer, view, relicId, VERSION_TWO, 'view');
  console.log('LINK_STEP_4_REPUBLISHED comment=v2 view=v2 urls=unchanged');

  // An installed client that would leave the links out is refused first.
  const old = await republishAsOldClient(relicId);
  assert.equal(old.status, 409, `old republish: ${old.status} ${old.code}`);
  assert.equal(old.code, 'client_outdated');
  const oldBundle = process.env['RELIC_OUTDATED_MCP'];
  if (oldBundle) {
    // Changed content, so its own duplicate check does not answer first.
    const changed = join(scratch, 'outdated-client.md');
    await Bun.write(changed, 'What an old client tried to publish.\n');
    const refused = await callMcpRaw(
      { ...env, mcpCommand: ['node', oldBundle] },
      'relic_republish',
      { relic_id: relicId, path: changed }
    );
    assert.equal(refused.isError, true, 'the old client republished');
    assert.match(refused.text, /client_outdated/);
    console.log(`outdated client said: ${refused.text.split('\n')[0]}`);
  }
  assert.equal((await store.getRelic(relicId))?.version, 2);
  console.log(
    `LINK_STEP_OUTDATED_CLIENT code=client_outdated version=unchanged bundle=${oldBundle ? 'refused' : 'request_only'}`
  );

  // 5. The owner turns off the comment link. The view link still works.
  await openPanel(owner, relicUrl, 'access=share');
  await click(
    owner.browser,
    `[data-link="${comment.linkId}"] [data-action="turn-off"]`
  );
  await click(owner.browser, 'dialog[open] [data-action="confirm-off"]');
  await poll('the link revoked', 25000, async () =>
    (await store.listLinks(relicId)).find(
      (link) => link.linkId === comment.linkId
    )?.revokedAt === undefined
      ? undefined
      : true
  );
  for (const path of [`${api}/comments`, `${api}/access`]) {
    const after = await call(path, { proof: comment.proof });
    assert.equal(after.status, 410, `${path}: ${after.status} ${after.code}`);
    assert.equal(after.code, 'link_revoked');
  }
  await load(commenter, comment.url);
  await see(commenter, 'the turned off card', linkDead);
  await openByLink(viewer, view, relicId, VERSION_TWO, 'view');
  console.log('LINK_STEP_5_TURNED_OFF comment=link_revoked view=ok');

  // 6. The owner removes a direct invitee. The view link opens version 3.
  await openPanel(owner, relicUrl, 'access=share');
  await click(
    owner.browser,
    `[data-action="revoke"][aria-label$="${normalizeEmail(INVITEE)}"]`
  );
  // The dialog is in the page before it opens, and a click then does nothing.
  await click(owner.browser, 'dialog[open] [data-action="confirm-revoke"]');
  await poll('version 3 sealed', 60000, async () =>
    (await store.getRelic(relicId))?.sealedVersion === 3 ? true : undefined
  );
  await openByLink(viewer, view, relicId, VERSION_TWO, 'view');
  const access = await call(`${api}/access`, { proof: view.proof });
  assert.ok(
    typeof access.json === 'object' &&
      access.json !== null &&
      'current_version' in access.json &&
      access.json.current_version === 3,
    'the view link does not read the version the removal made'
  );
  assert.ok(
    received.some(
      (entry) =>
        entry.includes(`${api}/versions/3/key`) && entry.includes(view.proof)
    ),
    'the view link never asked for the version 3 key'
  );
  console.log('LINK_STEP_6_PERSON_REMOVED view_link=v3');

  // 6b. A person with an edit link uploads version 4. The owner, the view link
  // and the owner's machine open it; the machine's next republish is stopped.
  const edit = await makeEditLink(owner, relicId, relicUrl);
  const editor = await launchActor(env, 'editor', EDITOR, true);
  browsers.push(editor.browser);
  await uploadByEditLink(editor, edit, relicId, VERSION_TWO);
  const row = await store.getRelic(relicId);
  assert.deepEqual([row?.sealedVersion, row?.editorSealedVersion], [4, 4]);
  await press(editor.browser, 'Read version 4');
  await see(editor.browser, 'the editor reading v4', showing(VERSION_EDITED));
  await setField(
    editor.browser,
    '#comment-thread .compose-textarea',
    EDITOR_COMMENT
  );
  await submitForm(editor.browser, '#comment-thread form.compose');
  await see(
    editor.browser,
    'the editor comment',
    `document.querySelector('#comment-thread').textContent.includes(${JSON.stringify(EDITOR_COMMENT)})`
  );
  await load(owner.browser, relicUrl);
  await poll('the owner reading v4', 60000, async () => {
    if (await owner.browser.evaluate<boolean>(showing(VERSION_EDITED))) {
      return true;
    }
    await owner.browser.evaluate<void>(
      `document.querySelector('#relic-private[data-private-state="unlock"] [data-action="private-unlock"]')?.click()`
    );
    return undefined;
  });
  await openByLink(viewer, view, relicId, VERSION_EDITED, 'view');
  // The machine opens the editor's version to decrypt the comment on it.
  const comments = await mcp('relic_read_comments', { relic_id: relicId });
  assert.ok(
    comments.everything.includes(EDITOR_COMMENT),
    'the machine did not open the editor version'
  );
  // The file is unchanged here, but readers now see the editor's: the machine
  // hears the version moved, not that there is nothing new.
  const unchanged = await callMcpRaw(env, 'relic_republish', {
    relic_id: relicId,
    path: docPath,
  });
  assert.match(unchanged.text, /version_moved/);
  await Bun.write(docPath, `${VERSION_TWO} A change made from version 3.\n`);
  const stale = await callMcpRaw(env, 'relic_republish', {
    relic_id: relicId,
    path: docPath,
  });
  assert.equal(stale.isError, true, 'the machine replaced the editor version');
  assert.match(stale.text, /version_moved/);
  assert.equal((await store.getRelic(relicId))?.sealedVersion, 4);
  console.log(
    'LINK_STEP_EDIT editor=v4 owner=ok view_link=ok machine=opens republish=version_moved'
  );

  // 6c. Everything about who can open the relik is in Access, and nowhere else.
  const sent = await createLink(relicId, 'comment');
  await load(owner.browser, relicUrl);
  await poll('the owner on the open relik', 60000, async () => {
    if (await owner.browser.evaluate<boolean>(showing(VERSION_EDITED))) {
      return true;
    }
    await owner.browser.evaluate<void>(
      `document.querySelector('#relic-private[data-private-state="unlock"] [data-action="private-unlock"]')?.click()`
    );
    return undefined;
  });
  await owner.browser.waitForSelector(
    '.bar [data-action="open-access-panel"]',
    25000
  );
  const band = await owner.browser.evaluate<string[]>(
    `[...document.querySelectorAll('.bar button, .bar a')].map((control) => control.textContent.trim())`
  );
  // Its label is followed by the count of people waiting.
  assert.equal(band.filter((label) => /^Access\d*$/.test(label)).length, 1);
  for (const gone of ['Share', 'Copy link']) {
    assert.ok(!band.includes(gone), `the owner's band still has ${gone}`);
  }
  const readerBand = await viewer.evaluate<string[]>(
    `[...document.querySelectorAll('.bar button')].map((control) => control.textContent.trim())`
  );
  assert.ok(readerBand.includes('Copy link'), 'a reader lost Copy link');
  assert.ok(!readerBand.includes('Share'), 'a reader has Share');
  await shots(owner.browser, 'band');
  await click(owner.browser, '[data-action="open-settings"]');
  await owner.browser.waitForSelector('#settings-panel form', 25000);
  assert.equal(
    await owner.browser.evaluate<boolean>(
      `/public cop/i.test(document.querySelector('#settings-panel').textContent)`
    ),
    false,
    'Settings mentions public copies'
  );
  await shots(owner.browser, 'settings');
  await click(owner.browser, '#settings-panel .panel-close');
  await click(owner.browser, '.bar [data-action="open-access-panel"]');
  const sentRow = `[data-link="${sent.linkId}"]`;
  await see(
    owner.browser,
    'the whole Access panel',
    `document.querySelector('${sentRow}') && document.querySelector('#access-panel [data-action="make-public-copy"]')`
  );
  assert.deepEqual(
    await owner.browser.evaluate<string[]>(
      `[...document.querySelectorAll('#access-panel .panel-body > section:not([hidden]) > h3')].map((h) => h.firstChild.textContent.trim())`
    ),
    ['People', 'Links', 'Public copies', 'Delete']
  );
  assert.equal(
    await owner.browser.evaluate<string>(
      `document.querySelector('#access-panel [data-action="copy-address"]').textContent`
    ),
    'Copy link'
  );
  await shots(owner.browser, 'access');

  // Send mails the link, which opens signed out.
  await click(owner.browser, `${sentRow} [data-action="send-link"]`);
  await setField(owner.browser, `${sentRow} [data-mail-to]`, COMMENTER);
  await shots(owner.browser, 'access-send');
  const sentSince = mailbox.mark();
  const sentRequests = received.length;
  await click(owner.browser, `${sentRow} [data-action="mail-link"]`);
  const mail = await mailbox.await(
    COMMENTER,
    sentSince,
    (m) => m.subject.includes('shared a relik with you'),
    'the mailed link'
  );
  await see(
    owner.browser,
    'what was sent',
    `document.querySelector('${sentRow} .mail-form [role="status"]').textContent === ${JSON.stringify(`Sent to ${COMMENTER}.`)}`
  );
  const mailedUrl = /Open it: (\S+)/.exec(mail.text)?.[1];
  assert.equal(mailedUrl, sent.url, 'the mail carries another link');
  const recipient = await newBrowser();
  await openByLink(recipient, sent, relicId, VERSION_EDITED, 'comment');
  // Only that request carried the secret. Another link's secret is refused.
  assert.equal(
    received
      .slice(sentRequests)
      .filter((entry) => entry.includes(encodeBase64url(sent.secret))).length,
    1
  );
  const swapped = await call(`${api}/links/${view.linkId}/send`, {
    cookie: await cookieHeader(owner.browser),
    body: { secret: encodeBase64url(sent.secret), to: [COMMENTER] },
  });
  assert.deepEqual([swapped.status, swapped.code], [400, 'invalid_statement']);
  assert.equal(
    mails.filter((m) => m.subject.includes('shared a relik with you')).length,
    1,
    'a refused send mailed someone'
  );

  // Inviting mails the invitation in the same action.
  await click(owner.browser, '[data-action="add-people"]');
  await setField(owner.browser, '[data-share-input]', NEWCOMER);
  await click(owner.browser, '[data-add-address]');
  await owner.browser.waitForSelector('[data-share-invite]', 25000);
  await shots(owner.browser, 'access-add');
  await click(owner.browser, '[data-action="share-passkey"]');
  await mailbox.await(
    NEWCOMER,
    0,
    (m) => m.text.includes(`/${relicId}?invite=`) && m.text.includes('#k='),
    'the mailed invitation'
  );
  await see(
    owner.browser,
    'that the invitation was sent',
    `document.querySelector('[data-invite-status]')?.textContent === 'Sent to ${NEWCOMER}.'`
  );
  assert.equal(
    mails.filter((m) => m.to === NEWCOMER).length,
    1,
    'inviting mailed the address more than once'
  );
  await shots(owner.browser, 'access-invited');
  console.log(
    'LINK_STEP_ACCESS band=access_only settings=no_public_copies send=opens_signed_out wrong_secret=refused invite=mailed'
  );

  // 7. An old link relik opens, takes a comment and republishes as before.
  const oldPath = join(scratch, 'old-link.md');
  await Bun.write(oldPath, `${OLD_ONE}\n`);
  const plain = await mcp('relic_publish', { path: oldPath, private: false });
  const plainId = String(plain.structured['relic_id']);
  const plainUrl = String(plain.structured['url']);
  assert.match(new URL(plainUrl).hash, /^#r1/);
  const passerby = await newBrowser();
  await load(passerby, plainUrl);
  await see(passerby, 'old link relik', showing(OLD_ONE));
  await see(
    passerby,
    'comments control',
    `document.querySelector('#comment-thread input[type="email"], .action-comments')`
  );
  await passerby.evaluate<void>(
    `document.querySelector('#comment-thread input[type="email"]') || document.querySelector('.action-comments').click()`
  );
  await signInAndComment(passerby, COMMENTER, OLD_COMMENT);
  await Bun.write(oldPath, `${OLD_TWO}\n`);
  const [open] = await store.listComments(plainId);
  assert.ok(open, 'the old link relik comment was not stored');
  const again = await mcp('relic_republish', {
    relic_id: plainId,
    path: oldPath,
    addresses: [{ comment_id: open.id, note: 'Second version published.' }],
  });
  assert.equal(again.structured['version'], 2);
  await load(passerby, plainUrl);
  await see(passerby, 'old link relik v2', showing(OLD_TWO));
  console.log('LINK_STEP_7_OLD_LINK_RELIK open=ok comment=ok republish=v2');

  // 8. The service never held a link secret or a content key.
  const held = [
    ['requests', received.join('\n')],
    ['store', dump(store)],
    ['storage', dump(storage)],
    ['logs', logged.join('\n')],
  ] as const;
  // The search finds what the service was given, so a miss below means absent.
  assert.ok(held[0][1].includes(comment.proof), 'requests were not captured');
  assert.ok(held[1][1].includes(view.linkId), 'the store was not walked');
  const keys = [
    ...(await localPrivateState(env, relicId)).keys.map((key) =>
      decodeKey(key)
    ),
    decodeKey(new URL(plainUrl).hash.slice(3)),
  ];
  // The two versions this machine sealed, and the old relik's own key.
  assert.equal(keys.length, 3, 'the version keys were not read');
  for (const secret of [comment.secret, view.secret, edit.secret, ...keys]) {
    for (const form of formsOf(secret)) {
      for (const [where, text] of held) {
        assert.ok(!text.includes(form), `a secret is in the service ${where}`);
      }
    }
  }
  // The link the owner had mailed was received, and is kept nowhere.
  for (const form of formsOf(sent.secret)) {
    for (const [where, text] of held.slice(1)) {
      assert.ok(!text.includes(form), `a mailed secret is in the ${where}`);
    }
  }
  const later = await mcp('relic_revoke_link', {
    relic_id: relicId,
    link_id: view.linkId,
  });
  for (const output of [republished.everything, later.everything]) {
    for (const link of [comment, view]) {
      assert.ok(
        !output.includes(encodeKey(link.secret)),
        'a tool that returns no link put one in its output'
      );
    }
  }
  const gone = await call(`${api}/access`, { proof: view.proof });
  assert.equal(gone.code, 'link_revoked');
  console.log('LINK_STEP_8_SECRETS_KEPT service=none tool_output=none');
}

const actors: Actor[] = [];
try {
  const owner = await launchActor(env, 'owner', OWNER, true);
  actors.push(owner);
  const invitee = await launchActor(env, 'invitee', INVITEE, true);
  actors.push(invitee);
  await run(owner, invitee);
  if (defects.length > 0) {
    console.error(`LINK_SHARING_PATH_BLOCKED defects=${defects.join(',')}`);
    process.exitCode = 1;
  } else {
    console.log('LINK_SHARING_PATH_OK');
  }
} catch (error) {
  console.error(
    `LINK_SHARING_PATH_FAILED ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
  );
  process.exitCode = 1;
} finally {
  for (const browser of [...actors.map((actor) => actor.browser), ...browsers])
    await browser.close().catch(() => {});
  service.stop(true);
  await rm(scratch, { recursive: true, force: true }).catch(() => {});
}
