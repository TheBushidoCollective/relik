import { expect, test as bunTest } from 'bun:test';
import { resolve } from 'node:path';
import { Document, Packer, Paragraph } from 'docx';
import JSZip from 'jszip';
import {
  docxPrintSandboxPolicy,
  sandboxPolicy,
} from '../../relic-server/src/sandbox-policy.ts';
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

test('real opaque shims bind to their document under production CSP', async () => {
  if (!shell) throw new Error('A headless Chrome executable is required');
  const viewer = resolve(import.meta.dir, '../dist');
  const reading = await Bun.file(`${viewer}/sandbox.html`).text();
  const printing = await Bun.file(`${viewer}/sandbox-document.html`).text();
  const renderer = await Bun.file(
    resolve(import.meta.dir, '../dist-frame/frame-docx.frame.js')
  ).text();
  const compiled = await Bun.build({
    entrypoints: [resolve(import.meta.dir, 'frame-channel-browser-cases.ts')],
    target: 'browser',
    format: 'esm',
  });
  if (!compiled.success) throw new Error(compiled.logs.map(String).join('\n'));
  const cases = await compiled.outputs[0]!.text();
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(
      new Document({
        sections: [
          { children: [new Paragraph('A document for the signing frame.')] },
        ],
      })
    )
  );
  const entries = await Promise.all(
    Object.values(zip.files)
      .filter((entry) => !entry.dir)
      .map(
        async (entry) =>
          [entry.name, Array.from(await entry.async('uint8array'))] as const
      )
  );
  const result = Promise.withResolvers<string>();
  const errors: string[] = [];
  let serviceOrigin = '';
  let contentOrigin = '';
  let releaseShimLoad: (() => void) | undefined;
  const content = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path !== '/sandbox.html' && path !== '/sandbox.html/document')
        return new Response('not found', { status: 404 });
      const isPrint = path.endsWith('/document');
      const html = isPrint ? printing : reading;
      if (!isPrint && url.searchParams.has('nonopaque-control')) {
        // Deliberately unsandboxed test sender for the native origin guard.
        // The separate port proves this document is alive after ready is refused.
        return new Response(
          `<!doctype html><script>
          function pair() {
            const channel = new MessageChannel();
            channel.port1.onmessage = ({data}) => {
              if (data && data.type === 'relic:frame-ping')
                channel.port1.postMessage({type:'relic:frame-pong', nonce:data.nonce});
            };
            return channel.port2;
          }
          parent.postMessage({type:'relic:sandbox-ready'}, '*', [pair()]);
          parent.postMessage({type:'test:alive'}, '*', [pair()]);
        </script>`,
          {
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'no-store',
            },
          }
        );
      }
      if (!isPrint && url.searchParams.has('hold-load')) {
        // Keep the response open after the exact built script. Marking the
        // module async lets it run before EOF while its frame load is held.
        const asyncHtml = html.replace(
          '<script type="module">',
          '<script type="module" async>'
        );
        if (asyncHtml === html) throw new Error('Inline shim script not found');
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(asyncHtml));
            releaseShimLoad = () => {
              controller.close();
              releaseShimLoad = undefined;
            };
          },
          cancel() {
            releaseShimLoad = undefined;
          },
        });
        return new Response(stream, {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'content-security-policy': sandboxPolicy(serviceOrigin, html),
          },
        });
      }
      return new Response(html, {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': isPrint
            ? docxPrintSandboxPolicy(serviceOrigin, html)
            : sandboxPolicy(serviceOrigin, html),
        },
      });
    },
  });
  contentOrigin = `http://127.0.0.1:${content.port}`;
  const service = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === '/case.js')
        return new Response(
          `${cases}\nframeChannelCases(${JSON.stringify(contentOrigin)}).then(() => fetch('/result', {method:'POST',body:'ok'}), error => fetch('/result', {method:'POST',body:error.stack || String(error)}));`,
          { headers: { 'content-type': 'text/javascript' } }
        );
      if (path === '/docx.json')
        return Response.json({ module: renderer, entries });
      if (path === '/release-shim-load') {
        if (!releaseShimLoad)
          return new Response('no held load', { status: 409 });
        releaseShimLoad();
        return new Response('ok');
      }
      if (path === '/result') {
        result.resolve(await request.text());
        return new Response('ok');
      }
      return new Response(
        '<!doctype html><script type="module" src="/case.js"></script>',
        {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': `default-src 'none'; script-src 'self'; connect-src 'self'; frame-src ${contentOrigin}/sandbox.html ${contentOrigin}/sandbox.html/document`,
          },
        }
      );
    },
  });
  // localhost and 127.0.0.1 are distinct sites, not just distinct ports.
  serviceOrigin = `http://localhost:${service.port}`;
  let browser: RunningChrome | undefined;
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(
    () =>
      timeout.reject(
        new Error(`Channel browser timed out: ${errors.join('; ')}`)
      ),
    30000
  );
  try {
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
    const target = await browser.cdp.send('Target.createTarget', {
      url: 'about:blank',
    });
    if (typeof target['targetId'] !== 'string')
      throw new Error('Chrome did not create a page');
    const attached = await browser.cdp.send('Target.attachToTarget', {
      targetId: target['targetId'],
      flatten: true,
    });
    const sessionId = attached['sessionId'];
    if (typeof sessionId !== 'string')
      throw new Error('Chrome did not attach to its page');
    browser.cdp.onEvent((event) => {
      if (
        event.sessionId === sessionId &&
        event.method === 'Runtime.exceptionThrown'
      )
        errors.push(JSON.stringify(event.params));
    });
    await browser.cdp.send('Runtime.enable', {}, sessionId);
    const navigation = await browser.cdp.send(
      'Page.navigate',
      { url: serviceOrigin },
      sessionId
    );
    if (typeof navigation['errorText'] === 'string')
      throw new Error(navigation['errorText']);
    expect(await Promise.race([result.promise, timeout.promise])).toBe('ok');
  } finally {
    clearTimeout(timer);
    await browser?.close();
    service.stop(true);
    content.stop(true);
  }
}, 60000);
