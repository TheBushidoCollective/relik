/**
 * Every way a folder page can name a sibling file, clicked with real input in
 * a headless browser, against the production frame policies: the usercontent
 * origin is separate, the shim carries its own CSP, and the viewer page's
 * `frame-src` admits the shim alone.
 *
 * `FOLDER_NAV_REPORT=1` prints every case without failing.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { isRecord } from '../../../relic-format/src/guards.ts';
import { sandboxPolicy } from '../../../relic-server/src/sandbox-policy.ts';
import {
  chromeRequired,
  findHeadlessShell,
} from '../../../relic-viewer/test/headless-shell.ts';
import { connectPipe } from '../../src/cover/cdp.ts';
import { LINK_COOLDOWN_MS } from '../../../relic-viewer/src/open-link-confirm.ts';

const chrome = findHeadlessShell();
if (!chrome) {
  if (chromeRequired) throw new Error('Headless Chrome is required');
  console.log(
    'MULTI_FILE_STAGE folder-navigation SKIP (headless shell missing)'
  );
} else await run(chrome);

async function run(executable: string): Promise<void> {
  const built = await Bun.build({
    entrypoints: [
      new URL('./folder-navigation-browser.ts', import.meta.url).pathname,
    ],
    target: 'browser',
    splitting: false,
  });
  if (!built.success || !built.outputs[0])
    throw new Error('browser fixture bundle failed');
  const script = await built.outputs[0].text();
  const sandbox = await Bun.file(
    new URL('../../../relic-viewer/dist/sandbox.html', import.meta.url)
  ).text();
  const frameRequests: string[] = [];
  let serviceOrigin = '';
  const usercontent = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      frameRequests.push(path);
      if (path !== '/sandbox.html')
        return new Response('not found', { status: 404 });
      return new Response(sandbox, {
        headers: {
          'content-type': 'text/html',
          'content-security-policy': sandboxPolicy(serviceOrigin, sandbox),
        },
      });
    },
  });
  const frameOrigin = `http://127.0.0.1:${usercontent.port}`;
  const service = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === '/viewer.css')
        return new Response(
          Bun.file(
            new URL('../../../relic-viewer/src/styles.css', import.meta.url)
          ),
          { headers: { 'content-type': 'text/css' } }
        );
      if (path === '/fixture.js')
        return new Response(script, {
          headers: { 'content-type': 'text/javascript' },
        });
      return new Response(
        `<head><link rel="stylesheet" href="/viewer.css"></head><body data-usercontent="${frameOrigin}"><script type="module" src="/fixture.js"></script></body>`,
        {
          headers: {
            'content-type': 'text/html',
            'content-security-policy': [
              "default-src 'none'",
              "script-src 'self'",
              "style-src 'self' 'unsafe-inline'",
              "img-src 'self' blob: data:",
              "connect-src 'self'",
              `frame-src ${frameOrigin}/sandbox.html`,
              "base-uri 'none'",
              "form-action 'none'",
            ].join('; '),
          },
        }
      );
    },
  });
  serviceOrigin = `http://127.0.0.1:${service.port}`;
  const profile = await mkdtemp(join(tmpdir(), 'relic-nav-'));
  const child = spawn(
    executable,
    [
      '--headless',
      '--remote-debugging-pipe',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--disable-site-isolation-trials',
      '--disable-features=IsolateSandboxedIframes,site-per-process',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] }
  );
  const cdp = connectPipe(
    child.stdio[3] as Writable,
    child.stdio[4] as Readable
  );
  try {
    const target = await cdp.send('Target.createTarget', {
      url: 'about:blank',
    });
    const attached = await cdp.send('Target.attachToTarget', {
      targetId: target.targetId,
      flatten: true,
    });
    const session = attached.sessionId as string;
    const send = (method: string, params: Record<string, unknown> = {}) =>
      cdp.send(method, params, session);
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await send('Page.navigate', { url: `${serviceOrigin}/` });

    const value = (response: Record<string, unknown>): unknown => {
      const result = response['result'];
      return isRecord(result) ? result['value'] : undefined;
    };
    const page = async (expression: string): Promise<unknown> =>
      value(
        await send('Runtime.evaluate', { expression, returnByValue: true })
      );
    /** Evaluate in the render frame; nothing while it is being replaced. */
    const frame = async (expression: string): Promise<unknown> => {
      try {
        const tree = await send('Page.getFrameTree');
        const root = tree['frameTree'];
        const children = isRecord(root) ? root['childFrames'] : undefined;
        const first = Array.isArray(children) ? children[0] : undefined;
        const info = isRecord(first) ? first['frame'] : undefined;
        if (!isRecord(info)) return undefined;
        const world = await send('Page.createIsolatedWorld', {
          frameId: info['id'],
          worldName: 'probe',
        });
        return value(
          await send('Runtime.evaluate', {
            expression,
            contextId: world['executionContextId'],
            returnByValue: true,
          })
        );
      } catch {
        return undefined;
      }
    };
    const until = async (
      probe: () => Promise<unknown>,
      timeout = 3_000
    ): Promise<boolean> => {
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        if (await probe()) return true;
        await Bun.sleep(25);
      }
      return false;
    };
    const heading = () => frame("document.querySelector('h1')?.textContent");
    const stateText = () =>
      frame("document.getElementById('state')?.textContent");
    const shows = (name: string, state?: string) =>
      until(
        async () =>
          (await heading()) === name &&
          (state === undefined || (await stateText()) === state)
      );
    const scrolled = () =>
      until(async () => Number(await frame('window.scrollY')) > 500);
    const open = async (entry: string, name = entry): Promise<void> => {
      // A fresh frame every time, even when the entry is already on screen.
      for (const step of entry === 'docs/index.html'
        ? [entry]
        : ['docs/index.html', entry]) {
        await page(
          `(document.querySelector('.folder-row[title="${step}"]').click(), true)`
        );
        const expected = step === entry ? name : step;
        assert.ok(await shows(expected), `could not open ${step}`);
      }
      // Author scripts run from blob URLs after the markup is written.
      assert.ok(
        await until(
          async () => (await frame('document.readyState')) === 'complete'
        )
      );
    };
    const mouse = async (x: number, y: number): Promise<void> => {
      for (const type of ['mousePressed', 'mouseReleased'])
        await send('Input.dispatchMouseEvent', {
          type,
          x,
          y,
          button: 'left',
          clickCount: 1,
        });
    };
    const click = async (id: string): Promise<void> => {
      const box = (await frame(
        `(() => { const e = document.getElementById(${JSON.stringify(id)}); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`
      )) as [number, number];
      const host = (await page(
        "(() => { const r = document.querySelector('iframe').getBoundingClientRect(); return [r.x, r.y]; })()"
      )) as [number, number];
      await mouse(host[0] + box[0], host[1] + box[1]);
    };
    const pressEnter = async (): Promise<void> => {
      for (const type of ['keyDown', 'keyUp'])
        await send('Input.dispatchKeyEvent', {
          type,
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          ...(type === 'keyDown' ? { text: '\r' } : {}),
        });
    };

    const failed: string[] = [];
    const check = async (
      name: string,
      body: () => Promise<boolean>
    ): Promise<void> => {
      let ok = false;
      try {
        ok = await body();
      } catch (error) {
        console.log(`FOLDER_NAV ${name}: ${String(error)}`);
      }
      console.log(`FOLDER_NAV ${ok ? 'ok  ' : 'FAIL'} ${name}`);
      if (!ok) failed.push(name);
    };
    /** Click `id` on the home page and expect another file. */
    const goes = (
      name: string,
      id: string,
      to: string,
      state?: string,
      after?: () => Promise<boolean>
    ) =>
      check(name, async () => {
        await open('index.html');
        await click(id);
        return (await shows(to, state)) && (after ? await after() : true);
      });
    const stays = () =>
      frame('window.__probe = 1')
        .then(() => Bun.sleep(400))
        .then(async () => (await heading()) === 'index.html');

    await until(
      async () =>
        (await page("document.body?.dataset.fixtureReady === 'yes'")) === true,
      30_000
    );
    await check('opens on index.html ahead of README.md', () =>
      shows('index.html')
    );
    await goes('<a href="./a.html">', 'dot', 'a.html');
    await goes('<a href="docs/b.html">', 'down', 'docs/b.html');
    // The script reads its address while the markup is being parsed, so the
    // fragment has to be there by then.
    await goes(
      '<a href="/docs/b.html?x=1#s2"> keeps query and scrolls',
      'root',
      'docs/b.html',
      '?x=1|#s2',
      scrolled
    );
    await goes('<a href="docs/">', 'dir', 'docs/index.html');
    await goes('<a href="docs">', 'bare', 'docs/index.html');
    await check('<a href="../a.html"> from a subfolder', async () => {
      await open('docs/b.html');
      await click('up');
      return shows('a.html');
    });
    await check('<a href="../"> opens the root index', async () => {
      await open('docs/b.html');
      await click('top');
      return shows('index.html');
    });
    await check('<a href="/"> opens the root index', async () => {
      await open('a.html');
      await click('back');
      return shows('index.html');
    });
    await check('<a href="#bottom"> scrolls the same page', async () => {
      await open('index.html');
      await frame("document.body.dataset.same = 'yes'");
      await click('hash');
      return (
        (await scrolled()) &&
        (await frame('document.body.dataset.same')) === 'yes'
      );
    });
    await goes('link added by script', 'added', 'a.html');
    await goes('location.href =', 'href', 'a.html');
    await goes('window.location =', 'assignWindow', 'a.html');
    await goes(
      'window.location.href = with a query',
      'windowHref',
      'docs/b.html',
      '?w=1|'
    );
    await check('location.replace takes no history entry', async () => {
      await open('index.html');
      const before = await page('history.length');
      await click('replace');
      return (
        (await shows('a.html')) && (await page('history.length')) === before
      );
    });
    await goes(
      'document.location.assign with query and hash',
      'assign',
      'docs/b.html',
      '?y=2|#s2',
      scrolled
    );
    await check('location.href = "#bottom" scrolls', async () => {
      await open('index.html');
      await frame("document.body.dataset.same = 'yes'");
      await click('hashScript');
      return (
        (await scrolled()) &&
        (await frame('document.body.dataset.same')) === 'yes'
      );
    });
    await goes('window.open of a sibling', 'opened', 'a.html');
    await goes('script a.click()', 'clicked', 'a.html');
    await goes('target="_blank" sibling', 'blank', 'a.html');
    await goes('link whose handler calls stopPropagation', 'stopped', 'a.html');
    await check('link the page preventDefaults stays put', async () => {
      await open('index.html');
      await click('kept');
      return (
        (await stays()) &&
        (await frame("document.getElementById('kept').textContent")) ===
          'handled'
      );
    });
    await goes('form GET submit button', 'go', 'a.html', '?q=one+two&n=2|');
    await check('form GET by Enter with no button', async () => {
      await open('index.html');
      await click('enter');
      await pressEnter();
      return shows('docs/b.html', '?s=typed|');
    });
    await goes('form.submit() from script', 'formSubmit', 'a.html', '?z=9|');
    await check('submit handler runs and may refuse', async () => {
      await open('index.html');
      await click('handledGo');
      return (
        (await until(
          async () =>
            (await frame(
              "document.getElementById('handledGo')?.textContent"
            )) === 'ran'
        )) && (await stays())
      );
    });
    await goes('meta refresh to a sibling', 'meta', 'a.html');
    await check('missing target keeps the page and says so', async () => {
      await open('index.html');
      await click('gone');
      return (
        (await until(
          async () =>
            (await page(
              "document.body.innerText.includes('missing.html is not in this relik.')"
            )) === true
        )) && (await stays())
      );
    });
    await check('external link asks before opening', async () => {
      await open('index.html');
      await click('ext');
      return (
        (await until(
          async () =>
            (await page("document.body.innerText.includes('example.com')")) ===
            true
        )) && (await stays())
      );
    });
    await check('location.href to another host asks first', async () => {
      await open('index.html');
      await click('away');
      return (
        (await until(
          async () =>
            (await page(
              "document.body.innerText.includes('example.com/away')"
            )) === true
        )) && (await stays())
      );
    });
    await check('JSX page link to a sibling', async () => {
      await open('page.jsx');
      await click('jsxLink');
      return shows('a.html');
    });
    await check('JSX page script sets window.location', async () => {
      await open('page.jsx');
      await click('jsxScript');
      return shows('docs/b.html', '?j=1|');
    });
    await check('JSX link its handler preventDefaults stays put', async () => {
      await open('page.jsx');
      await click('jsxKept');
      return until(
        async () =>
          (await frame("document.getElementById('jsxKept')?.textContent")) ===
            'handled' && (await heading()) === 'page.jsx'
      );
    });
    await check('back and forward move between files', async () => {
      await open('index.html');
      await click('dot');
      if (!(await shows('a.html'))) return false;
      await page('(history.back(), true)');
      if (!(await shows('index.html'))) return false;
      await page('(history.forward(), true)');
      return shows('a.html');
    });
    const markdown = async (label: string): Promise<void> => {
      await page(
        '(document.querySelector(\'.folder-row[title="docs/index.html"]\').click(), true)'
      );
      await shows('docs/index.html');
      await page(
        '(document.querySelector(\'.folder-row[title="README.md"]\').click(), true)'
      );
      await until(
        async () => (await page("!!document.querySelector('.prose')")) === true
      );
      await page(
        `([...document.querySelectorAll('.prose a')].find((a) => a.textContent === ${JSON.stringify(label)}).click(), true)`
      );
    };
    await check('markdown [sibling](a.html)', async () => {
      await markdown('sibling');
      return shows('a.html');
    });
    await check('markdown [folder](docs/)', async () => {
      await markdown('folder');
      return shows('docs/index.html');
    });
    await check('markdown [up](./) opens the root index', async () => {
      await markdown('up');
      return shows('index.html');
    });
    await check('markdown link with query and hash', async () => {
      await markdown('down');
      return (await shows('docs/b.html', '?x=2|#s2')) && (await scrolled());
    });
    await check('markdown [anchor](#end)', async () => {
      await markdown('anchor');
      return until(
        async () =>
          (await page(
            "[...document.querySelectorAll('.prose h2')].some((h) => h.getBoundingClientRect().top < innerHeight)"
          )) === true
      );
    });
    await check(
      'inline onclick handler (refused by the frame policy)',
      async () => {
        await open('index.html');
        await click('inline');
        return stays();
      }
    );

    const textOf = (id: string) =>
      frame(`document.getElementById('${id}')?.textContent`);
    for (const id of ['byProto', 'byValue', 'byReturn'])
      await check(`a handler cancelling ${id.slice(2)} stays put`, async () => {
        await open('index.html');
        await click(id);
        return (await stays()) && (await textOf(id)) === 'handled';
      });
    await goes(
      'href changed by a handler wins',
      'moved',
      'docs/b.html',
      '?m=1|'
    );
    await check('href moved off the relik asks first', async () => {
      await open('index.html');
      await click('movedOut');
      return (
        (await until(
          async () =>
            (await page(
              "document.body.innerText.includes('example.com/moved')"
            )) === true
        )) && (await stays())
      );
    });
    await goes('download link to a sibling opens it', 'dl', 'a.html');
    /** Arrive at docs/b.html?x=1#s2. */
    const deep = async (): Promise<void> => {
      await open('index.html');
      await click('root');
      assert.ok(await shows('docs/b.html', '?x=1|#s2'));
    };
    await check('location.pathname keeps query and hash', async () => {
      await deep();
      await click('path');
      return shows('a.html', '?x=1|#s2');
    });
    await check('location.search keeps the hash', async () => {
      await deep();
      await click('search');
      return shows('docs/b.html', '?n=2|#s2');
    });
    await check('location.reload of a fragment page loads again', async () => {
      await deep();
      await frame("document.body.dataset.same = 'yes'");
      await click('again');
      return (
        (await until(
          async () =>
            (await frame(
              "document.body.dataset.same === undefined && !!document.getElementById('again')"
            )) === true
        )) && (await shows('docs/b.html', '?x=1|#s2'))
      );
    });
    await check('JSX reads its fragment and scrolls to it', async () => {
      await open('page.jsx');
      await click('jsxDeep');
      return (await shows('tall.jsx', '#s2')) && (await scrolled());
    });
    await check('a version switch drops the last address', async () => {
      await deep();
      await page("(document.querySelector('.version-trigger').click(), true)");
      await page(
        '(document.querySelector(\'.version-option[data-version="2"]\').click(), true)'
      );
      return until(
        async () =>
          (await page(
            'JSON.stringify([history.state.version, history.state.relicEntry, history.state.relicSearch, history.state.relicFragment])'
          )) === '[2,"docs/b.html","",""]'
      );
    });
    await check('remembered links still ask when script asks', async () => {
      await open('index.html');
      await page(
        '(window.__opened = [], window.open = (url) => void window.__opened.push(url), true)'
      );
      const bar = (selector: string) =>
        page(
          `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e || !e.getBoundingClientRect().width || e.disabled) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`
        ) as Promise<[number, number] | null>;
      const press = async (selector: string): Promise<boolean> => {
        if (!(await until(async () => (await bar(selector)) !== null)))
          return false;
        await mouse(...((await bar(selector)) as [number, number]));
        return true;
      };
      await click('ext');
      if (!(await press('.link-confirm-remember input'))) return false;
      if (!(await press('.link-confirm .popover-action.is-primary')))
        return false;
      // Remembered: the next real link click opens at once.
      await click('ext');
      const opened = () => page('window.__opened.length');
      if (!(await until(async () => (await opened()) === 2))) return false;
      // Past the pause the bar keeps after the reader's own confirmation.
      await Bun.sleep(LINK_COOLDOWN_MS);
      await click('away');
      return (
        (await until(async () => (await bar('.link-confirm')) !== null)) &&
        (await opened()) === 2
      );
    });

    await check(
      'two pages that refresh into each other are stopped',
      async () => {
        await page(
          '(document.querySelector(\'.folder-row[title="loop.html"]\').click(), true)'
        );
        return until(
          async () =>
            (await page(
              "document.body.innerText.includes('keeps opening other files')"
            )) === true,
          15_000
        );
      }
    );
    await check(
      'a page that reloads itself on a delay is stopped',
      async () => {
        await page(
          '(document.querySelector(\'.folder-row[title="slow.html"]\').click(), true)'
        );
        // Each load adds a history entry; a stopped loop adds no more.
        const length = () => page('history.length') as Promise<number>;
        let last = await length();
        let since = Date.now();
        const settled = await until(async () => {
          const now = await length();
          if (now !== last) [last, since] = [now, Date.now()];
          return Date.now() - since > 2_500;
        }, 30_000);
        return settled && (await heading()) === 'slow.html';
      }
    );

    console.log(
      `FOLDER_NAV frame requests: ${[...new Set(frameRequests)].join(' ')}`
    );
    if (process.env['FOLDER_NAV_REPORT'] !== '1') {
      assert.deepEqual(failed, []);
      // No folder path ever reached the usercontent server.
      assert.deepEqual([...new Set(frameRequests)], ['/sandbox.html']);
    }
    console.log('MULTI_FILE_STAGE folder-navigation OK');
  } finally {
    cdp.dispose();
    child.kill();
    usercontent.stop(true);
    service.stop(true);
    await rm(profile, { recursive: true, force: true });
  }
}
