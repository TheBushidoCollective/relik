/**
 * Loopback path for shared state (docs/plans/shared-state section 6, "Before
 * merge", steps 1 to 8).
 *
 *   RELIC_CHROME_PATH=<owned headless shell> bun packages/relic-mcp/test/shared-state-path.ts
 *
 * Boots the real server (createApp, MemoryStore, MemoryStorage) on loopback,
 * serves the built viewer and the usercontent frame on a second site, publishes
 * through the built relic-mcp over stdio, and drives isolated headless browsers
 * with real mouse and keyboard input: two signed-in readers and one signed out.
 * Prints one SHARED_STATE_STEP receipt per step, then SHARED_STATE_PATH_OK.
 * Needs `bun run build` and `bun run --cwd packages/relic-mcp build` first.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '@relic/server/src/app.ts';
import { diskAssets } from '@relic/server/src/assets.ts';
import { sha256Hex } from '@relic/server/src/gcs.ts';
import { MemoryStorage } from '@relic/server/src/storage.ts';
import { MemoryStore } from '@relic/server/src/store.ts';
import { discoverChrome } from '../src/cover/chrome.ts';
import {
  callMcp,
  launchProofBrowser,
  type RunningProofBrowser,
} from './decision-proof-steps.ts';
import {
  type CapturedMail,
  click,
  FILE_NAME,
  goto,
  identityOf,
  inPage,
  launchActor,
  type Mailbox,
  pageCreatePasskey,
  type PrivateShareEnv,
  stepsOneToThree,
  viewerSignIn,
  waitForState,
} from './private-shares-steps.ts';

const viewerDist = fileURLToPath(
  new URL('../../relic-viewer/dist/', import.meta.url)
);
const relicMcp = [
  'node',
  fileURLToPath(new URL('../dist/relic-mcp.js', import.meta.url)),
];

const discovered = await discoverChrome(process.env['RELIC_CHROME_PATH']);
if (discovered.kind !== 'found')
  throw new Error('RELIC_CHROME_PATH must name an owned headless shell');
const chromePath = discovered.path;

const ALICE = 'alice+state@example.test';
const BOB = 'bob+state@example.test';

let step = 'startup';
const watchdog = setTimeout(() => {
  console.error(`SHARED_STATE_PATH_TIMEOUT at ${step}`);
  process.exit(1);
}, 420_000);

/* ---------- the service ---------- */

const store = new MemoryStore();
const mails: CapturedMail[] = [];
/** Refuses the next private carry, so the owner's browser has to do it. */
let refuseCarry = 0;
let handler: (request: Request) => Promise<Response>;
const service = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: (request) => handler(request),
});
const origin = `http://localhost:${service.port}`;
const storage = new MemoryStorage(`${origin}/__storage`);
const usercontent = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    const file = Bun.file(join(viewerDist, pathname.slice(1)));
    if (!(await file.exists()))
      return new Response('Not found', { status: 404 });
    return new Response(file, {
      headers: {
        'access-control-allow-origin': '*',
        ...(pathname === '/sandbox.html'
          ? {
              'content-security-policy':
                "default-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
            }
          : {}),
      },
    });
  },
});
const app = createApp({
  config: {
    serviceOrigin: origin,
    usercontentOrigin: `http://127.0.0.1:${usercontent.port}`,
  },
  store,
  storage,
  now: () => Date.now(),
  operatorTokens: new Map([['operator', 'operator-secret']]),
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
  if (url.pathname.startsWith('/__storage/upload/')) {
    storage.put(
      url.pathname.slice('/__storage/upload/'.length),
      new Uint8Array(await request.arrayBuffer())
    );
    return new Response(null, { status: 200 });
  }
  if (url.pathname.startsWith('/__storage/o/')) {
    const bytes = await storage.read(
      url.pathname.slice('/__storage/o/'.length)
    );
    if (!bytes) return new Response('Not found', { status: 404 });
    return new Response(Buffer.from(bytes), {
      headers: { 'content-type': 'application/octet-stream' },
    });
  }
  if (refuseCarry > 0 && url.pathname.endsWith('/state/carry')) {
    refuseCarry -= 1;
    return new Response('refused by the path', { status: 500 });
  }
  return app.fetch(request);
};

const mailbox: Mailbox = {
  mark: () => mails.length,
  all: () => mails,
  async await(to, since, match, label) {
    return until(`${label} for ${to}`, async () =>
      mails.slice(since).find((mail) => mail.to === to && match(mail))
    );
  },
};

/* ---------- waiting and input ---------- */

async function until<T>(
  label: string,
  check: () => Promise<T | undefined | null | false>,
  timeoutMs = 25_000
): Promise<T> {
  step = label;
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value !== undefined && value !== null && value !== false)
        return value;
    } catch (error) {
      // A page or frame replaced mid-read is read again.
      last = error;
    }
    await Bun.sleep(100);
  }
  throw new Error(
    `timed out waiting for ${label}${last === undefined ? '' : `: ${last instanceof Error ? last.message : String(last)}`}`
  );
}

interface Point {
  readonly x: number;
  readonly y: number;
}

interface Reader {
  readonly name: string;
  readonly browser: RunningProofBrowser;
  /** Sessions of the cross-site frames this page has. */
  readonly frames: Set<string>;
}

const readers: Reader[] = [];

async function watchFrames(
  name: string,
  browser: RunningProofBrowser
): Promise<Reader> {
  const frames = new Set<string>();
  browser.cdp.onEvent((event) => {
    const params = event.params as {
      sessionId?: string;
      targetInfo?: { type?: string };
      exceptionDetails?: { exception?: { description?: string } };
    };
    if (
      event.method === 'Target.attachedToTarget' &&
      params.targetInfo?.type === 'iframe'
    )
      frames.add(params.sessionId!);
    if (event.method === 'Target.detachedFromTarget')
      frames.delete(params.sessionId!);
    if (event.method === 'Runtime.exceptionThrown')
      console.error(
        `[${name}]`,
        params.exceptionDetails?.exception?.description
      );
  });
  await browser.cdp.send(
    'Target.setAutoAttach',
    { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
    browser.sessionId
  );
  await browser.cdp.send(
    'Emulation.setDeviceMetricsOverride',
    { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false },
    browser.sessionId
  );
  const reader = { name, browser, frames };
  readers.push(reader);
  return reader;
}

async function openReader(name: string, email?: string): Promise<Reader> {
  const browser = await launchProofBrowser(chromePath, origin);
  if (email !== undefined) {
    const token = `session-${name}`;
    await store.putSession({
      tokenHash: await sha256Hex(token),
      email,
      createdAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
    });
    await browser.cdp.send(
      'Network.setCookie',
      { name: 'relic_session', value: token, url: origin, httpOnly: true },
      browser.sessionId
    );
  }
  return watchFrames(name, browser);
}

/** A full navigation, also when only the fragment would change. */
async function open(reader: Reader, url: string): Promise<void> {
  await goto(reader.browser, 'about:blank');
  reader.frames.clear();
  await goto(reader.browser, url);
}

const page = <T>(reader: Reader, expression: string): Promise<T> =>
  reader.browser.evaluate<T>(expression);

/**
 * Evaluate in the rendered relik's frame, the one holding `[data-path]`. A
 * browser that isolates sandboxed frames attaches each as its own target; one
 * that does not keeps it in the page's frame tree.
 */
async function frame<T>(reader: Reader, expression: string): Promise<T> {
  const { cdp, sessionId: top } = reader.browser;
  const contexts: { sessionId: string; contextId?: number }[] = [
    ...reader.frames,
  ].map((sessionId) => ({ sessionId }));
  if (contexts.length === 0) {
    const { frameTree } = (await cdp.send('Page.getFrameTree', {}, top)) as {
      frameTree: { childFrames?: { frame: { id: string } }[] };
    };
    for (const child of frameTree.childFrames ?? []) {
      const world = (await cdp.send(
        'Page.createIsolatedWorld',
        { frameId: child.frame.id, worldName: 'shared-state-path' },
        top
      )) as { executionContextId: number };
      contexts.push({ sessionId: top, contextId: world.executionContextId });
    }
  }
  for (const { sessionId, contextId } of contexts) {
    const answer = (await cdp.send(
      'Runtime.evaluate',
      {
        expression: `document.querySelector('[data-path]') ? { value: (${expression}) } : null`,
        returnByValue: true,
        ...(contextId === undefined ? {} : { contextId }),
      },
      sessionId
    )) as {
      result?: { value?: { value: T } | null };
      exceptionDetails?: object;
    };
    assert.ok(
      !answer.exceptionDetails,
      `frame evaluation failed: ${JSON.stringify(answer.exceptionDetails)}`
    );
    if (answer.result?.value) return answer.result.value.value;
  }
  throw new Error(`${reader.name} has no rendered frame yet`);
}

async function mouse(reader: Reader, { x, y }: Point): Promise<void> {
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await reader.browser.cdp.send(
      'Input.dispatchMouseEvent',
      { type, x, y, button: 'left', clickCount: 1 },
      reader.browser.sessionId
    );
  }
}

const centre = (find: string): string => `(() => {
  const el = ${find};
  if (!el || el.disabled) return null;
  el.scrollIntoView({ block: 'center' });
  const r = el.getBoundingClientRect();
  return r.width ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
})()`;

/** A trusted click on an element of the page. */
async function press(reader: Reader, find: string): Promise<void> {
  const at = await until(`${reader.name} can click ${find}`, () =>
    page<Point | null>(reader, centre(find))
  );
  await mouse(reader, at);
}

/** A trusted click on an element inside the rendered relik. */
async function pressFrame(reader: Reader, selector: string): Promise<void> {
  const at = await until(`${reader.name} can click ${selector}`, async () => {
    const inner = await frame<Point | null>(
      reader,
      centre(`document.querySelector(${JSON.stringify(selector)})`)
    );
    const outer = await page<Point | null>(
      reader,
      `(() => { const r = document.querySelector('iframe')?.getBoundingClientRect(); return r ? { x: r.x, y: r.y } : null })()`
    );
    return inner && outer
      ? { x: inner.x + outer.x, y: inner.y + outer.y }
      : null;
  });
  await mouse(reader, at);
}

/** Click a field, select what it holds and type over it. */
async function type(
  reader: Reader,
  selector: string,
  text: string
): Promise<void> {
  await pressFrame(reader, selector);
  await frame(
    reader,
    `document.querySelector(${JSON.stringify(selector)}).select() ?? true`
  );
  for (const key of text) {
    for (const event of [
      { type: 'keyDown', key, text: key, unmodifiedText: key },
      { type: 'keyUp', key },
    ]) {
      await reader.browser.cdp.send(
        'Input.dispatchKeyEvent',
        event,
        reader.browser.sessionId
      );
    }
  }
}

const value = (selector: string): string =>
  `document.querySelector(${JSON.stringify(selector)})?.value ?? null`;
const checked = (selector: string): string =>
  `document.querySelector(${JSON.stringify(selector)})?.checked ?? null`;

const frameHas = (
  reader: Reader,
  expression: string,
  expected: unknown,
  label: string
) =>
  until(
    `${reader.name}: ${label}`,
    async () => (await frame(reader, expression)) === expected
  );

const taskBox = (text: string): string =>
  `[...document.querySelectorAll('li.task')].find((li) => li.textContent.includes(${JSON.stringify(text)}))?.querySelector(':scope > input')`;

const taskState = (reader: Reader, text: string) =>
  page<{ checked: boolean; disabled: boolean } | null>(
    reader,
    `(() => { const box = ${taskBox(text)}; return box ? { checked: box.checked, disabled: box.disabled } : null })()`
  );

const taskIs = (reader: Reader, text: string, ticked: boolean) =>
  until(
    `${reader.name}: "${text}" ${ticked ? 'ticked' : 'unticked'}`,
    async () => {
      const state = await taskState(reader, text);
      return state !== null && !state.disabled && state.checked === ticked;
    }
  );

/** The reader's "Save my changes", which waits out its reading delay. */
const consent = async (reader: Reader) => {
  const note = await until(`${reader.name}: the question`, () =>
    page<string | null>(
      reader,
      `document.querySelector('.state-ask .link-confirm-note')?.textContent ?? null`
    )
  );
  // What is agreed to is said beside the button, before it can be pressed.
  assert.match(
    note,
    /code chooses what gets saved, including anything you type in it/
  );
  await press(
    reader,
    `[...document.querySelectorAll('.state-ask button')].find((b) => b.textContent === 'Save my changes')`
  );
};

const askButton = (label: string): string =>
  `[...document.querySelectorAll('.state-ask button')].find((b) => b.textContent === ${JSON.stringify(label)})`;

const strip = (reader: Reader, pattern: RegExp) =>
  until(`${reader.name}: strip ${pattern}`, async () => {
    const text = await page<string>(
      reader,
      `document.querySelector('.state-strip')?.textContent ?? ''`
    );
    return pattern.test(text) ? text : undefined;
  });

async function selectVersion(reader: Reader, version: number): Promise<void> {
  await until(`${reader.name}: version ${version} offered`, () =>
    page<boolean>(
      reader,
      `(() => { const o = document.querySelector('.version-option[data-version="${version}"]'); o?.click(); return !!o })()`
    )
  );
}

/* ---------- publishing and the store ---------- */

const scratch = await mkdtemp(join(tmpdir(), 'relic-state-path-'));
const statePath = join(scratch, 'publish-state.json');
const tool = (name: string, args: Record<string, unknown>) =>
  callMcp(relicMcp, scratch, statePath, origin, name, args);

interface Published {
  readonly id: string;
  readonly url: string;
  readonly path: string;
}

async function publish(name: string, source: string): Promise<Published> {
  const path = join(scratch, name);
  await Bun.write(path, source);
  const result = await tool('relic_publish', { path, cover: false });
  return {
    id: String(result['relic_id']),
    url: String(result['url']),
    path,
  };
}

async function republish(relik: Published, source: string) {
  await Bun.write(relik.path, source);
  return tool('relic_republish', {
    relic_id: relik.id,
    path: relik.path,
    cover: false,
    notify: false,
  });
}

interface ReadValue {
  readonly kind: string;
  readonly name: string;
  readonly value: unknown;
  readonly saved_by: string;
  readonly saved_at: string;
  readonly version: number;
  readonly written_by_page_code: boolean;
}

const readState = async (relicId: string): Promise<ReadValue[]> =>
  (await tool('relic_read_state', { relic_id: relicId }))[
    'values'
  ] as ReadValue[];

const entryCount = async (relicId: string, epoch = 0): Promise<number> =>
  Object.keys((await store.readState(relicId, epoch))?.entries ?? {}).length;

/** Wait until what the agent reads back holds this value. */
const saved = (relicId: string, name: string, expected: unknown) =>
  until(`saved ${name}=${JSON.stringify(expected)}`, async () =>
    (await readState(relicId)).find(
      (row) => row.name === name && row.value === expected
    )
  );

/* ---------- fixtures ---------- */

const PLAN_V1 = `# Launch plan

## Before

- [ ] Book the venue
- [ ] Order the badges
- [ ] Draft the welcome note
- [ ] Rent a projector
- [ ] Confirm catering

## After

Thank the hosts.
`;

const PLAN_V2 = `# Launch plan

## Before

- [ ] Order the badges
- [ ] Draft the welcome letter and agenda
- [x] Confirm catering

## After

- [ ] Book the venue

Thank the hosts.
`;

const ORDER = (heading: string) => `<!doctype html>
<meta charset="utf-8">
<main data-path>
<h1 id="heading">${heading}</h1>
<form name="order">
<p><label>Delivery notes <input name="delivery-notes" id="notes"></label></p>
<p><label><input type="checkbox" name="gift-wrap" id="gift"> Gift wrap</label></p>
<p><label>Door code <input type="password" name="door-code" id="code"></label></p>
</form>
</main>`;

const TALLY = `export default function Tally() {
  const [count, setCount] = useRelikState('tally', 0);
  return (
    <main data-path>
      <button id="add" onClick={() => setCount((n) => n + 1)}>Add one</button>
      <output id="total">{count}</output>
    </main>
  );
}
`;

const HOSTILE = `<!doctype html>
<meta charset="utf-8">
<main data-path>
<form><input name="loot" id="loot"><input type="checkbox" name="agree" id="agree"></form>
<button id="own" type="button">Save mine</button>
<script>
  let tries = 0;
  const attack = () => {
    tries += 1;
    document.body.dataset.tries = String(tries);
    relik.state.set('stolen', 'at ' + Date.now() + ' ' + tries);
    const loot = document.getElementById('loot');
    loot.value = 'forged ' + tries;
    loot.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('agree').click();
    parent.postMessage({ type: 'relic:state-set', op: 9000 + tries, kind: 'state', key: 'forged', json: '1' }, '*');
  };
  attack();
  addEventListener('load', attack);
  setInterval(attack, 400);
  document.getElementById('own').addEventListener('click', () => relik.state.set('own', 'clicked'));
</script>
</main>`;

/* ---------- the path ---------- */

const receipt = (n: number, line: string) =>
  console.log(`SHARED_STATE_STEP_${n} ${line}`);

let lastPrivate = 'none';
try {
  // Step 1. Markdown, HTML and JSX through the built MCP client.
  const plan = await publish('plan.md', PLAN_V1);
  const order = await publish('order.html', ORDER('Order'));
  const tally = await publish('tally.jsx', TALLY);
  receipt(1, 'PUBLISHED markdown html jsx');

  // Step 2. A ticks, types and clicks. B, already looking, sees all three.
  const alice = await openReader('alice', ALICE);
  const bob = await openReader('bob', BOB);
  const visitor = await openReader('visitor');

  await open(bob, plan.url);
  await taskIs(bob, 'Book the venue', false);
  await open(alice, plan.url);
  for (const text of [
    'Book the venue',
    'Order the badges',
    'Draft the welcome note',
    'Rent a projector',
  ]) {
    await taskIs(alice, text, false);
    await press(alice, taskBox(text));
  }
  // Ticked, then unticked: the publisher's later `[x]` must still win.
  await press(alice, taskBox('Confirm catering'));
  await saved(plan.id, 'Confirm catering', true);
  await press(alice, taskBox('Confirm catering'));
  await saved(plan.id, 'Confirm catering', false);
  await saved(plan.id, 'Rent a projector', true);
  await taskIs(bob, 'Book the venue', true);
  await taskIs(bob, 'Rent a projector', true);

  await open(visitor, plan.url);
  await taskIs(visitor, 'Book the venue', true);
  await press(visitor, taskBox('Confirm catering'));
  await until('the signed out visitor is asked to sign in', () =>
    page<boolean>(visitor, `!!document.querySelector('.state-signin')`)
  );
  assert.equal(
    (await taskState(visitor, 'Confirm catering'))?.checked,
    false,
    'a signed out tick changed the box'
  );

  await open(bob, order.url);
  await frameHas(bob, value('#notes'), '', 'form shown');
  await open(alice, order.url);
  await type(alice, '#code', 'sesame');
  await type(alice, '#notes', 'leave at the desk');
  await pressFrame(alice, '#gift');
  assert.equal(await entryCount(order.id), 0, 'saved before consent');
  await consent(alice);
  await saved(order.id, 'delivery-notes', 'leave at the desk');
  await saved(order.id, 'gift-wrap', true);
  assert.equal(await entryCount(order.id), 2, 'the password was saved');
  await frameHas(bob, value('#notes'), 'leave at the desk', 'sees the notes');
  await frameHas(bob, checked('#gift'), true, 'sees the tick');
  assert.equal(await frame(bob, value('#code')), '');
  await open(visitor, order.url);
  await frameHas(visitor, value('#notes'), 'leave at the desk', 'reads notes');

  const total = `document.querySelector('#total')?.textContent`;
  await open(bob, tally.url);
  await frameHas(bob, total, '0', 'JSX rendered');
  await open(alice, tally.url);
  await frameHas(alice, total, '0', 'JSX rendered');
  await pressFrame(alice, '#add');
  await consent(alice);
  await saved(tally.id, 'tally', 1);
  await frameHas(alice, total, '1', 'counted');
  // Bob has not polled yet: his click conflicts and the updater is re-run.
  await pressFrame(bob, '#add');
  await consent(bob);
  const both = await saved(tally.id, 'tally', 2);
  assert.equal(both.saved_by, BOB);
  await frameHas(alice, total, '2', 'sees bob count');
  await frameHas(bob, total, '2', 'counted on alice');
  receipt(2, 'SEEN_BY_B markdown html jsx signed_out=asked_to_sign_in');

  // Step 3. Both edit one text field; B is asked which to keep.
  await open(alice, order.url);
  await frameHas(alice, value('#notes'), 'leave at the desk', 'form shown');
  await open(bob, order.url);
  await frameHas(bob, value('#notes'), 'leave at the desk', 'form shown');
  const conflictRound = async (theirs: string, mine: string) => {
    await pressFrame(bob, '#notes');
    await type(alice, '#notes', theirs);
    await saved(order.id, 'delivery-notes', theirs);
    await type(bob, '#notes', mine);
    // The first change after saving needs consent on this browser.
    if (
      await until('bob is asked something', () =>
        page<string | null>(
          bob,
          `document.querySelector('.state-ask')?.textContent ?? null`
        )
      ).then((text) => text.includes('Save my changes'))
    )
      await consent(bob);
    await until('bob gets the choice', () =>
      page<boolean>(bob, `!!${askButton('Keep mine')}`)
    );
    assert.equal(await frame(bob, value('#notes')), mine, 'overwritten');
    assert.equal(
      (await readState(order.id)).find((r) => r.name === 'delivery-notes')
        ?.value,
      theirs,
      'the conflicting text was saved unasked'
    );
  };
  await conflictRound('side door please', 'ring twice');
  await press(bob, askButton('Keep mine'));
  const kept = await saved(order.id, 'delivery-notes', 'ring twice');
  assert.equal(kept.saved_by, BOB);
  await pressFrame(alice, '#heading');
  await frameHas(alice, value('#notes'), 'ring twice', 'sees what bob kept');
  await until('the question closes', () =>
    page<boolean>(bob, `!document.querySelector('.state-ask')`)
  );
  await pressFrame(bob, '#heading');
  await conflictRound('call on arrival', 'no rush');
  await press(bob, askButton('Use theirs'));
  await frameHas(bob, value('#notes'), 'call on arrival', 'took theirs');
  assert.equal(
    (await readState(order.id)).find((r) => r.name === 'delivery-notes')?.value,
    'call on arrival'
  );
  receipt(3, 'CONFLICT keep_mine=saved use_theirs=shown');

  // Step 4. A hostile page tries to save on load and on a timer.
  const hostile = await publish('hostile.html', HOSTILE);
  await open(alice, hostile.url);
  await until('the page has attacked repeatedly', async () =>
    frame<boolean>(alice, 'Number(document.body.dataset.tries) > 10')
  );
  assert.equal(await entryCount(hostile.id), 0, 'a load write was saved');
  assert.equal(
    await page<boolean>(alice, `!!document.querySelector('.state-ask')`),
    false,
    'page code opened the consent bar on its own'
  );
  // Even after this reader has agreed once, a reload saves nothing by itself.
  await pressFrame(alice, '#own');
  await consent(alice);
  await saved(hostile.id, 'own', 'clicked');
  // Outlive the activation window of that click before measuring.
  await Bun.sleep(6000);
  await open(alice, hostile.url);
  const before = (await store.readState(hostile.id, 0))?.rev;
  await until('the reloaded page has attacked repeatedly', async () =>
    frame<boolean>(alice, 'Number(document.body.dataset.tries) > 15')
  );
  assert.equal((await store.readState(hostile.id, 0))?.rev, before);
  receipt(4, 'HOSTILE_PAGE load_and_timer_writes_saved=0');

  // Step 5. Republish with an item moved, one reworded and one removed.
  await open(bob, plan.url);
  await taskIs(bob, 'Book the venue', true);
  await republish(plan, PLAN_V2);
  await strip(bob, /Version 2 is published/);
  assert.equal((await taskState(bob, 'Order the badges'))?.disabled, true);
  await open(bob, plan.url);
  await taskIs(bob, 'Book the venue', true);
  await taskIs(bob, 'Order the badges', true);
  await taskIs(bob, 'Draft the welcome letter and agenda', false);
  await taskIs(bob, 'Confirm catering', true);
  assert.equal(await taskState(bob, 'Rent a projector'), null);

  // An old version shows the file as published, with nothing to change.
  await selectVersion(bob, 1);
  await strip(bob, /Version 1 is shown as it was published/);
  await until('version 1 boxes are as published and disabled', async () => {
    const state = await taskState(bob, 'Book the venue');
    return state?.disabled && !state.checked;
  });
  await press(
    bob,
    `[...document.querySelectorAll('.state-strip button')].find((b) => b.textContent === 'View current')`
  );
  await taskIs(bob, 'Book the venue', true);

  await republish(order, ORDER('Order, second printing'));
  await open(bob, order.url);
  await frameHas(bob, value('#notes'), 'call on arrival', 'carried to v2');
  await selectVersion(bob, 1);
  await strip(bob, /Version 1 is shown as it was published/);
  await frameHas(
    bob,
    `document.querySelector('#heading')?.textContent`,
    'Order',
    'version 1 rendered'
  );
  await frameHas(bob, value('#notes'), '', 'version 1 has no saved values');
  await type(bob, '#notes', 'typed on an old version');
  await Bun.sleep(1500);
  assert.equal(
    await page<boolean>(bob, `!!document.querySelector('.state-ask')`),
    false,
    'an old version asked to save'
  );
  assert.equal(
    (await readState(order.id)).find((r) => r.name === 'delivery-notes')?.value,
    'call on arrival'
  );
  receipt(
    5,
    'REPUBLISH moved=kept unchanged=kept reworded=unticked removed=gone old_version=read_only'
  );

  // Step 6. The agent reads values and authors; the store holds no plaintext.
  const planValues = await readState(plan.id);
  const venue = planValues.find((row) => row.name === 'Book the venue');
  assert.equal(venue?.value, true);
  assert.equal(venue.saved_by, ALICE);
  assert.equal(venue.version, 1);
  assert.equal(venue.written_by_page_code, false);
  assert.ok(Date.parse(venue.saved_at) > 0);
  const orderValues = await readState(order.id);
  assert.equal(
    orderValues.find((row) => row.name === 'delivery-notes')
      ?.written_by_page_code,
    true
  );
  const stored = JSON.stringify([
    await store.readState(plan.id, 0),
    await store.readState(order.id, 0),
    await store.readState(tally.id, 0),
  ]);
  for (const plain of [
    'Book the venue',
    'Launch plan',
    'delivery-notes',
    'gift-wrap',
    'call on arrival',
    'tally',
  ])
    assert.ok(!stored.includes(plain), `stored in the clear: ${plain}`);
  receipt(6, 'AGENT_READ values_and_authors stored_plaintext=none');

  // Step 7. Private: a reader granted only the new version.
  const env: PrivateShareEnv = {
    serviceOrigin: origin,
    scratchDir: scratch,
    statePath,
    mcpCommand: relicMcp,
    chromePath,
    owner: 'owner+state@example.test',
    reader: 'reader+state@example.test',
    third: 'third+state@example.test',
    noPrf: 'noprf+state@example.test',
    mailbox,
    store,
    storage,
    receipt: (_step, line) => {
      lastPrivate = line;
    },
    defect: (id, evidence) => {
      throw new Error(`private setup defect ${id}: ${evidence}`);
    },
  };
  const ownerActor = await launchActor(env, 'owner', env.owner, true);
  const owner = await watchFrames('owner', ownerActor.browser);
  const docPath = join(scratch, FILE_NAME);
  await Bun.write(docPath, PLAN_V1);
  step = 'private setup';
  const secret = await stepsOneToThree(env, ownerActor, docPath);
  const secretRelik = {
    id: secret.relicId,
    url: secret.relicUrl,
    path: docPath,
  };

  /** Open a private relik, unlocking with the passkey when asked. */
  const unlock = async (reader: Reader, url: string) => {
    await open(reader, url);
    await until(`${reader.name} opens the private relik`, () =>
      page<boolean>(
        reader,
        `(() => {
          if (document.querySelector('li.task')) return true;
          const button = document.querySelector('button[data-action="private-unlock"]');
          if (button && !button.disabled) button.click();
          return false;
        })()`
      )
    );
  };

  await unlock(owner, secretRelik.url);
  await taskIs(owner, 'Book the venue', false);
  await press(owner, taskBox('Book the venue'));
  await until(
    'the private tick is stored',
    async () => (await entryCount(secretRelik.id, 1)) === 1
  );

  const second = await republish(secretRelik, PLAN_V2);
  assert.notEqual(second['state_carried'], false, 'the carry failed');
  assert.equal(await entryCount(secretRelik.id, 2), 1, 'not carried');

  const readerActor = await launchActor(env, 'reader', env.reader, true);
  const guest = await watchFrames('reader', readerActor.browser);
  step = 'private reader asks for access';
  await viewerSignIn(env, readerActor, secretRelik.url);
  await inPage(readerActor.browser, pageCreatePasskey, { prf: true });
  await click(readerActor.browser, '[data-action="private-setup"]');
  await waitForState(readerActor.browser, ['request'], 'reader request');
  const identity = await identityOf(env, readerActor);
  await click(readerActor.browser, '[data-action="private-request"]');
  await waitForState(readerActor.browser, ['requested'], 'reader requested');

  await open(
    owner,
    `${secretRelik.url}?access=requests&grant=${identity.identityId}`
  );
  const card = `article[data-request-identity="${identity.identityId}"]`;
  await until('the request card', () =>
    page<boolean>(
      owner,
      `!!document.querySelector('${card} button[data-action="grant"]')`
    )
  );
  await page(
    owner,
    `(() => { const old = document.querySelector('${card} input[data-grant-version="1"]'); if (old?.checked) old.click(); return true })()`
  );
  await click(ownerActor.browser, `${card} button[data-action="grant"]`);
  await until(
    'the grant notice',
    () =>
      page<boolean>(
        owner,
        `(document.getElementById('panel-notice')?.textContent ?? '').includes('can open')`
      ),
    60_000
  );
  await unlock(guest, secretRelik.url);
  await taskIs(guest, 'Book the venue', true);
  await press(guest, `document.querySelector('[data-action="state-values"]')`);
  const author = await until('the carried author', () =>
    page<string>(
      guest,
      `document.querySelector('.state-panel .state-by')?.textContent ?? ''`
    )
  );
  assert.ok(author.startsWith(env.owner), `carried author: ${author}`);
  // The guest saves on the version they hold.
  await press(guest, `document.querySelector('.state-panel .panel-close')`);
  await press(guest, taskBox('Order the badges'));
  await until(
    'the guest tick is stored',
    async () => (await entryCount(secretRelik.id, 2)) === 2
  );

  // A carry that fails never fails the publish; the owner's page repeats it.
  refuseCarry = 1;
  const third = await republish(secretRelik, `${PLAN_V2}\nSee you there.\n`);
  assert.equal(third['state_carried'], false, 'the refused carry was not told');
  assert.equal(await entryCount(secretRelik.id, 3), 0);
  await unlock(owner, secretRelik.url);
  await until(
    "the owner's page carries the values",
    async () => (await entryCount(secretRelik.id, 3)) === 2
  );
  await taskIs(owner, 'Order the badges', true);
  const privateValues = await readState(secretRelik.id);
  assert.deepEqual(
    privateValues.map((row) => [row.name, row.value, row.saved_by]).sort(),
    [
      ['Book the venue', true, env.owner],
      ['Order the badges', true, env.reader],
    ]
  );
  receipt(
    7,
    'PRIVATE new_version_only_reader=sees_value author=kept failed_carry=carried_by_owner_page'
  );

  // Step 8. Delete; no state object remains.
  for (const id of [plan.id, order.id, tally.id, hostile.id, secretRelik.id]) {
    assert.ok(
      (await store.listStateEpochs(id)).length > 0,
      `${id} had no state to delete`
    );
    const response = await fetch(`${origin}/api/relics/${id}?reason=abuse`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer operator-secret' },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await store.listStateEpochs(id), [], `state left: ${id}`);
  }
  receipt(8, 'DELETED state_objects_remaining=0');
  console.log('SHARED_STATE_PATH_OK');
} catch (error) {
  console.error(
    `SHARED_STATE_PATH_FAILED step="${step}" private=${lastPrivate}`,
    error
  );
  for (const reader of readers) {
    console.error(
      `[${reader.name}]`,
      await page<string>(
        reader,
        `[location.pathname, document.querySelector('.state-strip')?.textContent, document.querySelector('.state-ask')?.textContent, document.querySelector('.state-chip')?.getAttribute('aria-label'), document.body.innerText.slice(0, 300)].join(' | ')`
      ).catch((reason) => String(reason))
    );
    // Whether a press reached the rendered relik at all.
    console.error(
      `[${reader.name} frame]`,
      await frame<string>(
        reader,
        `document.body.innerText.slice(0, 300)`
      ).catch((reason) => String(reason))
    );
  }
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  await Promise.all(
    readers.map((reader) => reader.browser.close().catch(() => {}))
  );
  service.stop(true);
  usercontent.stop(true);
  await rm(scratch, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
}
