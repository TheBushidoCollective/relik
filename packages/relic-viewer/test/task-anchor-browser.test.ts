import {
  afterAll,
  beforeAll,
  describe,
  expect,
  test as bunTest,
} from 'bun:test';
import { resolve } from 'node:path';
import {
  launchChrome,
  type RunningChrome,
} from '../../relic-mcp/src/cover/chrome.ts';
import {
  assertHeadlessChrome,
  chromeRequired,
  findHeadlessShell,
} from './headless-shell.ts';

// A task item's hidden marker is its own text node, so an old plain-text
// anchor that covers it spans two. It must still land where it was made.

const shell = findHeadlessShell();
const test = bunTest.skipIf(!shell && !chromeRequired);

let browser: RunningChrome | undefined;
let session = '';
let server: { stop(force: boolean): void } | undefined;

beforeAll(async () => {
  if (!shell) return;
  const built = await Bun.build({
    entrypoints: [resolve(import.meta.dir, 'task-anchor-browser-cases.ts')],
    target: 'browser',
    format: 'esm',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  if (!built.success) throw new Error(built.logs.map(String).join('\n'));
  const script = await built.outputs[0]!.text();
  const service = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) =>
      new URL(request.url).pathname === '/case.js'
        ? new Response(script, {
            headers: { 'content-type': 'text/javascript' },
          })
        : new Response(
            '<!doctype html><body><script type="module" src="/case.js"></script>',
            { headers: { 'content-type': 'text/html' } }
          ),
  });
  server = service;
  browser = await launchChrome(shell, {
    startupTimeoutMs: 10000,
    // The launcher proxies everything away; loopback has to be let through.
    extraArgs: [
      '--enable-automation',
      '--no-sandbox',
      '--proxy-bypass-list=127.0.0.1',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ],
  });
  await assertHeadlessChrome(browser);
  const created = await browser.cdp.send('Target.createTarget', {
    url: 'about:blank',
  });
  const attached = await browser.cdp.send('Target.attachToTarget', {
    targetId: created['targetId'] as string,
    flatten: true,
  });
  session = attached['sessionId'] as string;
  await browser.cdp.send(
    'Page.navigate',
    { url: `http://127.0.0.1:${service.port}` },
    session
  );
  // The browser says nothing when a module has run, so ask until it has.
  const deadline = Date.now() + 8000;
  while (
    !(await evaluate<boolean>('typeof window.anchorQuote === "function"'))
  ) {
    if (Date.now() > deadline) throw new Error('Case script did not load');
    await Bun.sleep(25);
  }
}, 60000);

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

async function evaluate<T>(expression: string): Promise<T> {
  const answer = await browser!.cdp.send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true },
    session
  );
  if (answer['exceptionDetails'])
    throw new Error(JSON.stringify(answer['exceptionDetails']));
  return (answer['result'] as { value: T }).value;
}

const anchor = (source: string, quote: string) =>
  evaluate(
    `window.anchorQuote(${JSON.stringify(source)}, ${JSON.stringify(quote)})`
  );

describe('legacy quote anchors and task items', () => {
  test('a quote over a marker stays on the item, not a later copy', async () => {
    expect(
      await anchor('- [ ] Do X\n\nWrite `[ ] Do X` to add one.', '[ ] Do X')
    ).toEqual({ found: true, text: '[ ] Do X', in: ['LI'] });
  });

  test('an earlier ordinary occurrence still comes first', async () => {
    expect(
      await anchor('Say [ ] Do X here.\n\n- [ ] Do X', '[ ] Do X')
    ).toEqual({ found: true, text: '[ ] Do X', in: ['P'] });
  });

  test('a quote never spans two blocks outside a task', async () => {
    expect(await anchor('one\n\ntwo', 'onetwo')).toEqual({
      found: false,
      text: '',
      in: [],
    });
  });
});
