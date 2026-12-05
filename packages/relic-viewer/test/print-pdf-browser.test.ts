import { expect, test as bunTest } from 'bun:test';
import { resolve } from 'node:path';
import {
  launchChrome,
  type RunningChrome,
} from '../../relic-mcp/src/cover/chrome.ts';
import { chromeRequired, findHeadlessShell } from './headless-shell.ts';

const shell = findHeadlessShell();
const test = bunTest.skipIf(!shell && !chromeRequired);

test('PDF print renders every rotated page and only verified marks at their boxes', async () => {
  if (!shell) throw new Error('A headless Chrome executable is required');
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, 'print-pdf-cases.ts')],
    target: 'browser',
    format: 'esm',
  });
  if (!build.success) throw new Error(build.logs.map(String).join('\n'));
  const script = await build.outputs[0]!.text();
  const worker = Bun.file(
    new URL('../node_modules/pdfjs-dist/build/pdf.worker.mjs', import.meta.url)
  );
  const result = Promise.withResolvers<string>();
  const requests: string[] = [];
  const failures: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const pathname = new URL(request.url).pathname;
      requests.push(pathname);
      if (pathname === '/case.js')
        return new Response(script, {
          headers: { 'content-type': 'text/javascript' },
        });
      if (pathname === '/assets/pdf.worker.js')
        return new Response(worker, {
          headers: { 'content-type': 'text/javascript' },
        });
      if (pathname === '/result') {
        result.resolve(await request.text());
        return new Response('ok');
      }
      return new Response(
        `<!doctype html><script type="module">
        try {
          // A static import fails outside this catch and leaves the browser test waiting.
          const { printPdfCases } = await import('/case.js');
          await printPdfCases(); await fetch('/result', {method:'POST', body:'ok'});
        }
        catch (error) { await fetch('/result', {method:'POST', body:error.stack || String(error)}); }
      </script>`,
        { headers: { 'content-type': 'text/html' } }
      );
    },
  });
  let browser: RunningChrome | undefined;
  const timeout = Promise.withResolvers<never>();
  // The external Chrome process cannot use Bun's fake clock; bound a stalled browser.
  const timer = setTimeout(
    () =>
      timeout.reject(
        new Error(
          `PDF print browser timed out; requests: ${requests.join(', ')}; failures: ${failures.join('; ')}`
        )
      ),
    30000
  );
  try {
    browser = await launchChrome(shell, {
      startupTimeoutMs: 10000,
      extraArgs: [
        '--no-sandbox',
        '--proxy-bypass-list=127.0.0.1',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      ],
    });
    const target = await browser.cdp.send('Target.createTarget', {
      url: 'about:blank',
    });
    const targetId = target['targetId'];
    if (typeof targetId !== 'string')
      throw new Error('Chrome did not create a page');
    const attached = await browser.cdp.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    const sessionId = attached['sessionId'];
    if (typeof sessionId !== 'string')
      throw new Error('Chrome did not attach to its page');
    browser.cdp.onEvent((event) => {
      if (
        event.sessionId === sessionId &&
        (event.method === 'Runtime.exceptionThrown' ||
          event.method === 'Network.loadingFailed')
      )
        failures.push(`${event.method}: ${JSON.stringify(event.params)}`);
    });
    await browser.cdp.send('Runtime.enable', {}, sessionId);
    await browser.cdp.send('Network.enable', {}, sessionId);
    await browser.cdp.send(
      'Emulation.setEmulatedMedia',
      { media: 'print' },
      sessionId
    );
    const navigation = await browser.cdp.send(
      'Page.navigate',
      { url: `http://127.0.0.1:${server.port}/` },
      sessionId
    );
    if (typeof navigation['errorText'] === 'string')
      throw new Error(
        `PDF print page navigation failed: ${navigation['errorText']}`
      );
    expect(await Promise.race([result.promise, timeout.promise])).toBe('ok');
  } finally {
    clearTimeout(timer);
    await browser?.close();
    server.stop(true);
  }
}, 60000);
