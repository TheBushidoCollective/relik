import { expect, test as bunTest } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createApp } from '@relic/server/src/app.ts';
import {
  launchChrome,
  type RunningChrome,
} from '../../relic-mcp/src/cover/chrome.ts';
import {
  assertHeadlessChrome,
  chromeRequired,
  findHeadlessShell,
} from './headless-shell.ts';

const shell = findHeadlessShell();
const test = bunTest.skipIf(!shell && !chromeRequired);

test('the publish page offers sharing only where the service does', async () => {
  if (!shell) throw new Error('A headless Chrome executable is required');
  const out = await mkdtemp(join(tmpdir(), 'relik-publish-sharing-'));
  const compiled = await Bun.build({
    entrypoints: [resolve(import.meta.dir, 'publish-sharing-browser-cases.ts')],
    outdir: out,
    target: 'browser',
    format: 'esm',
    splitting: true,
    naming: '[name].js',
  });
  if (!compiled.success) throw new Error(compiled.logs.map(String).join('\n'));

  // The exact policy the app serves the viewer with.
  const viewerShell = await createApp().fetch(
    new Request('http://localhost/publish')
  );
  const policy = viewerShell.headers.get('content-security-policy')!;

  const result = Promise.withResolvers<string>();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { pathname, origin } = new URL(request.url);
      const script = { 'content-type': 'text/javascript' };
      if (pathname === '/')
        return new Response(
          '<!doctype html><body><script type="module" src="/run.js"></script>',
          {
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'content-security-policy': policy,
            },
          }
        );
      if (pathname === '/run.js')
        return new Response(
          `import { publishSharingCases } from '/publish-sharing-browser-cases.js';
           const send = fetch.bind(globalThis);
           publishSharingCases(${JSON.stringify(origin)}).then(() => 'ok', (error) => error.stack || String(error))
             .then((body) => send('/result', { method: 'POST', body }));`,
          { headers: script }
        );
      if (pathname === '/result') {
        result.resolve(await request.text());
        return new Response('ok');
      }
      if (pathname.startsWith('/storage/')) return new Response('ok');
      if (pathname.startsWith('/assets/'))
        return new Response(
          Bun.file(resolve(import.meta.dir, '../src', pathname.slice(8))),
          { headers: { 'content-type': 'text/css' } }
        );
      const chunk = Bun.file(join(out, pathname.slice(1)));
      return pathname.endsWith('.js') && (await chunk.exists())
        ? new Response(chunk, { headers: script })
        : new Response('not found', { status: 404 });
    },
  });
  let browser: RunningChrome | undefined;
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => timeout.reject(new Error('Publish browser timed out')),
    45000
  );
  try {
    browser = await launchChrome(shell, {
      startupTimeoutMs: 10000,
      extraArgs: [
        '--enable-automation',
        '--no-sandbox',
        '--proxy-bypass-list=127.0.0.1',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      ],
    });
    await assertHeadlessChrome(browser);
    await browser.cdp.send('Target.createTarget', {
      url: `http://127.0.0.1:${server.port}/`,
    });
    expect(await Promise.race([result.promise, timeout.promise])).toBe('ok');
  } finally {
    clearTimeout(timer);
    await browser?.close();
    server.stop(true);
    await rm(out, { recursive: true, force: true });
  }
}, 90000);
