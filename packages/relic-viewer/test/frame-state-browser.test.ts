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
import { sandboxPolicy } from '../../relic-server/src/sandbox-policy.ts';
import { transpileJsx } from '../src/jsx.ts';
import type { CaseLog, CaseOptions } from './frame-state-browser-cases.ts';
import {
  assertHeadlessChrome,
  chromeRequired,
  findHeadlessShell,
} from './headless-shell.ts';

// The shared-state frame bridge against hostile and honest author pages, with
// the real shim under its production policy on another site, and real input.
// Real time throughout: activation and input are the browser's own, so fake
// timers cannot drive it. A fixed wait appears only before asserting that
// something did not happen.

const shell = findHeadlessShell();
const test = bunTest.skipIf(!shell && !chromeRequired);

type Options = Omit<CaseOptions, 'contentOrigin'>;

const html = (body: string): Options => ({
  consent: 'yes',
  payload: { type: 'relic:render', html: `<!doctype html><body>${body}` },
});

const jsx = (source: string, cover = false): Options => ({
  consent: 'yes',
  payload: {
    type: 'relic:render-jsx',
    code: transpileJsx(source, 'case.jsx'),
    ...(cover ? { cover: true } : {}),
  },
});

/** Absolute, so the test knows where to click. */
const at = (row: number) =>
  `style="position:absolute;left:20px;top:${20 + row * 40}px;width:300px;height:30px;margin:0"`;

let browser: RunningChrome | undefined;
let servers: { stop(force: boolean): void }[] = [];
let serviceOrigin = '';
let contentOrigin = '';

beforeAll(async () => {
  if (!shell) return;
  const bundle = async (entry: string, define?: Record<string, string>) => {
    const built = await Bun.build({
      entrypoints: [resolve(import.meta.dir, entry)],
      target: 'browser',
      format: 'esm',
      ...(define ? { define } : {}),
    });
    if (!built.success) throw new Error(built.logs.map(String).join('\n'));
    return built.outputs[0]!.text();
  };
  // The shim as build.ts ships it: bundled and inlined into its shell.
  const sandbox = await bundle('../src/sandbox.ts', {
    'process.env.NODE_ENV': '"production"',
  });
  const page = (
    await Bun.file(resolve(import.meta.dir, '../public/sandbox.html')).text()
  ).replace(
    '<script type="module" src="/assets/sandbox.js"></script>',
    () =>
      `<script type="module">${sandbox.replace(/<\/script/gi, '<\\/script')}</script>`
  );
  const cases = await bundle('frame-state-browser-cases.ts');
  const content = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () =>
      new Response(page, {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': sandboxPolicy(serviceOrigin, page),
        },
      }),
  });
  contentOrigin = `http://127.0.0.1:${content.port}`;
  const service = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === '/case.js')
        return new Response(cases, {
          headers: { 'content-type': 'text/javascript' },
        });
      return new Response(
        '<!doctype html><body><script type="module" src="/case.js"></script>',
        {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': `default-src 'none'; script-src 'self'; frame-src ${contentOrigin}/sandbox.html`,
          },
        }
      );
    },
  });
  // localhost and 127.0.0.1 are distinct sites, not just distinct ports.
  serviceOrigin = `http://localhost:${service.port}`;
  servers = [content, service];
  browser = await launchChrome(shell, {
    startupTimeoutMs: 10000,
    extraArgs: [
      '--enable-automation',
      '--no-sandbox',
      '--proxy-bypass-list=localhost;127.0.0.1',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
    ],
  });
  await assertHeadlessChrome(browser);
}, 60000);

afterAll(async () => {
  await browser?.close();
  for (const server of servers) server.stop(true);
});

async function open(options: Options) {
  const cdp = browser!.cdp;
  const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const targetId = created['targetId'] as string;
  const attached = await cdp.send('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  const session = attached['sessionId'] as string;
  await cdp.send('Page.enable', {}, session);
  // Full Chrome's headless window is shorter than the headless shell's, which
  // would leave the consent button under the frame off screen and unclickable.
  await cdp.send(
    'Emulation.setDeviceMetricsOverride',
    { width: 800, height: 700, deviceScaleFactor: 1, mobile: false },
    session
  );

  const evaluate = async <T>(expression: string): Promise<T> => {
    const answer = await cdp.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      session
    );
    if (answer['exceptionDetails'])
      throw new Error(JSON.stringify(answer['exceptionDetails']));
    return (answer['result'] as { value: T }).value;
  };
  const log = () => evaluate<CaseLog>('window.caseLog');
  const until = async (ready: (seen: CaseLog) => boolean): Promise<CaseLog> => {
    const deadline = Date.now() + 8000;
    for (;;) {
      const seen = await log();
      if (ready(seen)) return seen;
      if (Date.now() > deadline)
        throw new Error(`Timed out: ${JSON.stringify(seen).slice(0, 2000)}`);
      await Bun.sleep(25);
    }
  };

  await cdp.send('Page.navigate', { url: serviceOrigin }, session);
  const deadline = Date.now() + 8000;
  while (!(await evaluate<boolean>('typeof window.openCase === "function"'))) {
    if (Date.now() > deadline) throw new Error('Case script did not load');
    await Bun.sleep(25);
  }

  return {
    evaluate,
    log,
    until,
    start: () =>
      evaluate(
        `window.openCase(${JSON.stringify({ ...options, contentOrigin })})`
      ),
    async click(x: number, y: number) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await cdp.send(
          'Input.dispatchMouseEvent',
          { type, x, y, button: 'left', clickCount: 1 },
          session
        );
      }
    },
    async type(text: string) {
      for (const key of text) {
        await cdp.send(
          'Input.dispatchKeyEvent',
          { type: 'keyDown', key, text: key, unmodifiedText: key },
          session
        );
        await cdp.send(
          'Input.dispatchKeyEvent',
          { type: 'keyUp', key },
          session
        );
      }
    },
    close: () => cdp.send('Target.closeTarget', { targetId }),
  };
}

const sets = (seen: CaseLog) =>
  seen.messages.filter((message) => message.type === 'relic:state-set');

/** Reports a marker once the frame has parsed everything before it. */
const PARSED = `<script>addEventListener('load', () => setTimeout(() => parent.postMessage({probe: 'loaded'}, '*'), 50))</script>`;
const loaded = (seen: CaseLog) =>
  seen.probes.some((probe) => probe['probe'] === 'loaded');

describe('shared state across the frame', () => {
  test('forged writes on load and on a timer save nothing', async () => {
    // Author code that tries to take the port and post its own frames, besides
    // driving the API and the fields the ordinary ways.
    const page = await open(
      html(`<input name="title"><input type="checkbox" name="agree">
<script>
let port;
const native = MessagePort.prototype.postMessage;
MessagePort.prototype.postMessage = function (...args) { port = this; return native.apply(this, args); };
let op = 1000, ticks = 0;
function forge() {
  relik.state.set('score', Math.random());
  document.querySelector('[name=agree]').click();
  const title = document.querySelector('[name=title]');
  title.value = 'forged ' + ticks;
  title.dispatchEvent(new Event('input', {bubbles: true}));
  if (!port) return;
  native.call(port, {type: 'relic:state-set', op: ++op, kind: 'state', key: 'stolen', json: '"forged"'});
  native.call(port, {type: 'relic:state-set', op: ++op, kind: 'field', key: JSON.stringify(['', 'title', null, 0]), json: '"forged"', text: true});
}
forge();
addEventListener('load', () => {
  forge();
  const timer = setInterval(() => {
    forge();
    if (++ticks === 6) { clearInterval(timer); parent.postMessage({probe: 'forged', captured: !!port}, '*'); }
  }, 100);
});
</script>`)
    );
    try {
      await page.start();
      await page.until((seen) =>
        seen.probes.some((probe) => probe['probe'] === 'forged')
      );
      await Bun.sleep(100);
      const seen = await page.log();
      // The port is bound before author code runs, so it cannot be captured and
      // no hand-made frame reaches the page.
      expect(
        seen.probes.find((probe) => probe['probe'] === 'forged')?.['captured']
      ).toBe(false);
      expect(sets(seen).filter((set) => set.key === 'stolen')).toEqual([]);
      // The public API's writes did reach the page, so the gate is what stopped
      // them.
      expect(
        sets(seen).filter((set) => set.key === 'score').length
      ).toBeGreaterThan(0);
      expect(seen.saves).toEqual([]);
      expect(seen.consents).toBe(0);
    } finally {
      await page.close();
    }
  }, 30000);

  test('a real keystroke saves once, and only after consent', async () => {
    const page = await open({
      ...html(`<form id="f"><input name="title" ${at(0)}></form>${PARSED}`),
      consent: 'click',
    });
    try {
      await page.start();
      await page.until(loaded);
      await page.click(30, 35);
      await page.type('a');
      await page.until((seen) => seen.consents > 0);
      await Bun.sleep(200);
      expect((await page.log()).saves).toEqual([]);
      await page.click(100, 540);
      const seen = await page.until((now) => now.saves.length > 0);
      await Bun.sleep(100);
      expect(seen.saves).toEqual([
        {
          identity: {
            kind: 'field',
            path: '',
            form: 'f',
            name: 'title',
            option: null,
            nth: 0,
          },
          value: 'a',
          meta: { text: true },
        },
      ]);
    } finally {
      await page.close();
    }
  }, 30000);

  test('a browser that cannot report activation saves nothing', async () => {
    const page = await open(html(`<input name="title" ${at(0)}>${PARSED}`));
    try {
      await page.evaluate(
        `Object.defineProperty(navigator, 'userActivation', {value: undefined})`
      );
      await page.start();
      await page.until(loaded);
      await page.click(30, 35);
      await page.type('a');
      await page.until((seen) => sets(seen).length > 0);
      await Bun.sleep(100);
      const seen = await page.log();
      expect(seen.saves).toEqual([]);
      expect(seen.consents).toBe(0);
    } finally {
      await page.close();
    }
  }, 30000);

  test('passwords, card fields and opted out fields never leave the frame', async () => {
    const page = await open(
      html(`<form>
<input type="password" name="pw" ${at(0)}>
<input name="card" autocomplete="billing cc-number" ${at(1)}>
<input name="code" autocomplete="one-time-code" ${at(2)}>
<input type="password" name="shown" id="shown" ${at(3)}>
<div data-relik-state="off"><input name="private" ${at(4)}></div>
<input ${at(5)}>
<input type="hidden" name="token" value="s-hidden">
<input name="plain" ${at(6)}>
</form>
<script>
shown.addEventListener('focus', () => { shown.type = 'text'; });
document.addEventListener('input', () => parent.postMessage({probe: 'typed',
  values: [...document.querySelectorAll('input:not([type=hidden])')].map((i) => i.value)}, '*'));
</script>${PARSED}`)
    );
    try {
      await page.start();
      await page.until(loaded);
      const secrets = [
        's-pass',
        's-card',
        's-code',
        's-shown',
        's-off',
        's-anon',
      ];
      for (const [row, secret] of secrets.entries()) {
        await page.click(30, 35 + row * 40);
        await page.type(secret);
      }
      // A field that is saved, typed last: once its write is in, any earlier
      // one would be too.
      await page.click(30, 35 + 6 * 40);
      await page.type('ok');
      // The write is posted before the page's own probe of the same keystroke,
      // so both have to have arrived.
      const seen = await page.until(
        (now) =>
          sets(now).some((set) => set.json === '"ok"') &&
          (now.probes.at(-1)?.['values'] as string[] | undefined)?.at(-1) ===
            'ok'
      );
      expect(seen.probes.at(-1)?.['values']).toEqual([...secrets, 'ok']);
      // Everything but the tree of the published page.
      const sent = JSON.stringify(
        seen.messages.filter((message) => message.type !== 'relic:tree')
      );
      for (const secret of [...secrets, 's-hidden']) {
        expect(sent).not.toContain(secret);
      }
      expect(sets(seen).map((set) => JSON.parse(set.key!)[1])).toEqual([
        'plain',
        'plain',
      ]);
    } finally {
      await page.close();
    }
  }, 30000);

  test('saved values reach the fields and are not saved back', async () => {
    const field = (name: string, value: string | boolean, option = null) => ({
      v: 1 as const,
      kind: 'field' as const,
      path: '',
      form: '',
      name,
      option,
      nth: 0,
      value,
    });
    const page = await open({
      ...html(`<input name="title" value="published">
<input type="checkbox" name="agree">
<input type="radio" name="size" value="s" checked><input type="radio" name="size" value="l">
<select name="colour"><option>red</option><option>blue</option></select>
<script>
const q = (s) => document.querySelector(s);
document.addEventListener('change', () => parent.postMessage({probe: 'change',
  values: [q('[name=title]').value, q('[name=agree]').checked, q('[value=l]').checked, q('select').value]}, '*'));
</script>`),
      records: [
        field('title', 'saved'),
        field('agree', true),
        field('size', 'l'),
        field('colour', 'blue'),
      ],
    });
    try {
      await page.start();
      const seen = await page.until((now) => now.probes.length >= 4);
      expect(seen.probes.at(-1)?.['values']).toEqual([
        'saved',
        true,
        true,
        'blue',
      ]);
      expect(sets(seen)).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30000);

  test('a page declaring its own relik and useRelikState still runs', async () => {
    const page = await open(
      html(
        `<script>let relik = 'mine'; let useRelikState = 2; parent.postMessage({probe: 'own', relik, useRelikState}, '*');</script>`
      )
    );
    try {
      await page.start();
      const seen = await page.until((now) => now.probes.length > 0);
      expect(seen.probes[0]).toEqual({
        probe: 'own',
        relik: 'mine',
        useRelikState: 2,
      });
    } finally {
      await page.close();
    }
  }, 30000);

  test('the hook renders in a cover, which saves nothing', async () => {
    const page = await open(
      jsx(
        `export default function Cover() {
  const [count] = useRelikState('count', 7);
  relik.state.ready.then(() => parent.postMessage({probe: 'ready'}, '*'));
  return <p>count is {count}</p>;
}`,
        true
      )
    );
    try {
      await page.start();
      const seen = await page.until(
        (now) => now.probes.length > 0 && now.messages.length > 0
      );
      expect(JSON.stringify(seen.messages)).toContain('"text":"7"');
      expect(JSON.stringify(seen.messages)).not.toContain('relic:state');
    } finally {
      await page.close();
    }
  }, 30000);

  test('a conflicting update is re-run once on the newer value', async () => {
    const page = await open({
      ...jsx(`export default function Counter() {
  const [count, setCount] = useRelikState('count', 0);
  React.useEffect(() => { parent.postMessage({probe: 'count', count}, '*'); }, [count]);
  return <button ${'style={{position: "absolute", left: 20, top: 20, width: 300, height: 30}}'}
    onClick={() => setCount((previous) => previous + 1)}>{count}</button>;
}`),
      conflictWith: 10,
    });
    try {
      await page.start();
      await page.until((seen) => seen.probes.length > 0);
      await page.click(30, 35);
      const seen = await page.until(
        (now) => now.saves.length === 2 && now.probes.at(-1)?.['count'] === 11
      );
      expect(seen.saves.map((save) => save.value)).toEqual([1, 11]);
    } finally {
      await page.close();
    }
  }, 30000);

  test('a flood after a click is held to the burst, newest per key', async () => {
    const page = await open(
      html(`<button ${at(0)}>go</button>
<script>
document.querySelector('button').addEventListener('click', () => {
  for (let i = 0; i < 200; i++) relik.state.set('k' + i, 1);
  for (let i = 2; i < 40; i++) relik.state.set('k199', i);
});
</script>${PARSED}`)
    );
    try {
      await page.start();
      await page.until(loaded);
      await page.click(30, 35);
      const first = await page.until((seen) => seen.saves.length >= 60);
      expect(first.saves.length).toBeLessThan(120);
      // The rest follow at the rate, and the overwritten key saves only its
      // newest value.
      const all = await page.until((seen) => seen.saves.length === 200);
      const last = all.saves.filter(
        ({ identity }) => identity.kind === 'state' && identity.key === 'k199'
      );
      expect(last.map((save) => save.value)).toEqual([39]);
    } finally {
      await page.close();
    }
  }, 30000);
});
