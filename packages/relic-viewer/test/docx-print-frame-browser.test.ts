import { expect, test as bunTest } from 'bun:test';
import { resolve } from 'node:path';
import { Document, Packer, Paragraph } from 'docx';
import { createApp, type RelicApp } from '../../relic-server/src/app.ts';
import { memoryAssets } from '../../relic-server/src/assets.ts';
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

// CDP stubs only the native print dialog. It inspects the actual print frame's
// rendered DOM and sends afterprint; this test does not claim printed output.
const PRINT_STUB = `
if (location.pathname === '/sandbox.html/document' && !window.__relicPrintStubInstalled) {
  window.__relicPrintStubInstalled = true;
  console.debug('DOCX print stub installed');
  if (location.search.includes('replacement=1')) {
    window.addEventListener('message', event => {
      if (event.source === parent && typeof event.data?.type === 'string' &&
          event.data.type.startsWith('relic:'))
        parent.postMessage({ type: 'test:replacement-message', received: event.data.type }, '*');
    });
  }
  window.print = () => {
    const pages = document.querySelectorAll('.docx-wrapper > section.docx');
    const box = [...pages]
      .map(page => page.querySelector('.relic-docx-signing-layer')?.shadowRoot?.querySelector('[data-relic-signing-box="0"]'))
      .find(Boolean);
    const svg = box?.querySelector('svg');
    const boxRect = box?.getBoundingClientRect();
    const markRect = svg?.getBoundingClientRect();
    const rules = [...document.styleSheets].flatMap(sheet => {
      try { return [...sheet.cssRules].map(rule => rule.cssText); }
      catch { return []; }
    });
    const acknowledge = event => {
      if (event.source !== parent || event.data?.type !== 'test:print-ack') return;
      window.removeEventListener('message', acknowledge);
      console.debug('DOCX print stub acknowledged');
      window.dispatchEvent(new Event('afterprint'));
    };
    window.addEventListener('message', acknowledge);
    parent.postMessage({
      type: 'test:print-called',
      pageCount: pages.length,
      anchor: box?.getAttribute('data-anchor'),
      signature: svg?.querySelector('text')?.textContent,
      withinBox: !!(boxRect && markRect && markRect.width > 0 && markRect.height > 0 &&
        markRect.left >= boxRect.left - 1 && markRect.top >= boxRect.top - 1 &&
        markRect.right <= boxRect.right + 1 && markRect.bottom <= boxRect.bottom + 1),
      summary: document.querySelector('#relic-print-summary')?.shadowRoot?.querySelector('section')?.textContent,
      summaryHasMarkup: !!document.querySelector('#relic-print-summary')?.shadowRoot?.querySelector('b, img, script'),
      hasPrintStyles: rules.some(rule => rule.startsWith('@page')) &&
        rules.some(rule => rule.startsWith('@media print')),
    }, '*');
  };
}`;

async function runDocxPrintFrame(siteIsolation: boolean): Promise<void> {
  if (!shell) throw new Error('A headless Chrome executable is required');
  const builtFrame = await Bun.build({
    entrypoints: [resolve(import.meta.dir, '../src/frame-print-docx.ts')],
    target: 'browser',
    format: 'esm',
    minify: true,
    splitting: false,
    plugins: [
      {
        name: 'docx-entry-archive',
        setup(build) {
          build.onResolve({ filter: /^jszip$/ }, () => ({
            path: resolve(import.meta.dir, '../src/frame-zip-entries.ts'),
          }));
        },
      },
    ],
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  if (!builtFrame.success)
    throw new Error(builtFrame.logs.map(String).join('\n'));
  const script = await builtFrame.outputs[0]!.text();
  // Scoped source proof can run before the full viewer build. CI tests the dist asset.
  const sourceOnly = process.env['RELIC_DOCX_PRINT_SOURCE_ONLY'] === '1';
  const shellFile = Bun.file(
    new URL('../dist/sandbox-document.html', import.meta.url)
  );
  if (!sourceOnly && !(await shellFile.exists()))
    throw new Error('Build the viewer before the DOCX print browser test');
  const printHtml = sourceOnly
    ? '<!doctype html><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<title>Relik document print</title>' +
      `<script type="module">${script.replace(/<\/script/gi, '<\\/script')}</script>`
    : await shellFile.text();
  // Fail if the checked-in source changed after the served bundle was built.
  expect(printHtml).toContain(
    `<script type="module">${script.replace(/<\/script/gi, '<\\/script')}</script>`
  );
  const builtCase = await Bun.build({
    entrypoints: [resolve(import.meta.dir, 'docx-print-frame-cases.ts')],
    target: 'browser',
    format: 'esm',
  });
  if (!builtCase.success)
    throw new Error(builtCase.logs.map(String).join('\n'));
  const caseScript = await builtCase.outputs[0]!.text();
  const docx = await Packer.toBuffer(
    new Document({
      sections: [{ children: [new Paragraph('Signer approval line')] }],
    })
  );
  const result = Promise.withResolvers<string>();
  const requests: string[] = [];
  const progress: string[] = [];
  const failures: string[] = [];
  let app: RelicApp | undefined;
  const usercontent = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      requests.push(`frame:${new URL(request.url).pathname}`);
      return app?.fetch(request) ?? new Response('not ready', { status: 503 });
    },
  });
  const usercontentOrigin = `http://127.0.0.1:${usercontent.port}`;
  const service = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const pathname = new URL(request.url).pathname;
      requests.push(pathname);
      if (pathname === '/case.js')
        return new Response(caseScript, {
          headers: { 'content-type': 'text/javascript' },
        });
      if (pathname === '/fixture.docx')
        return new Response(new Uint8Array(docx), {
          headers: {
            'content-type':
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          },
        });
      if (pathname === '/result') {
        result.resolve(await request.text());
        return new Response('ok');
      }
      return new Response(
        `<!doctype html><html data-usercontent="${usercontentOrigin}"><head><meta charset="utf-8"><script type="module" src="/case.js"></script></head><body></body></html>`,
        {
          headers: {
            'content-type': 'text/html',
            'content-security-policy': `default-src 'none'; script-src 'self'; connect-src 'self'; frame-src ${usercontentOrigin}/sandbox.html/document`,
          },
        }
      );
    },
  });
  const serviceOrigin = `http://127.0.0.1:${service.port}`;
  app = createApp({
    config: { serviceOrigin, usercontentOrigin },
    assets: memoryAssets({ 'sandbox-document.html': printHtml }),
  });
  let browser: RunningChrome | undefined;
  const timeout = Promise.withResolvers<never>();
  // Chrome runs out of process, so fake timers cannot bound a stalled browser.
  const timer = setTimeout(
    () =>
      timeout.reject(
        new Error(
          `DOCX print browser timed out; requests: ${requests.join(', ')}; progress: ${progress.join(', ')}; failures: ${failures.join('; ')}`
        )
      ),
    30000
  );
  try {
    browser = await launchChrome(shell, {
      startupTimeoutMs: 10000,
      extraArgs: [
        '--enable-automation',
        '--no-sandbox',
        '--proxy-bypass-list=127.0.0.1',
        ...(siteIsolation
          ? ['--site-per-process', '--isolate-sandboxed-iframes']
          : []),
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      ],
    });
    await assertHeadlessChrome(browser);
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
    const cdp = browser.cdp;
    const frameSessions = new Set<string>();
    browser.cdp.onEvent((event) => {
      if (
        event.sessionId === sessionId &&
        event.method === 'Target.attachedToTarget' &&
        typeof event.params['sessionId'] === 'string'
      ) {
        const child = event.params['sessionId'];
        const targetInfo = event.params['targetInfo'] as
          | Record<string, unknown>
          | undefined;
        if (targetInfo?.['type'] === 'iframe') frameSessions.add(child);
        void (async () => {
          try {
            if (targetInfo?.['type'] === 'iframe') {
              await cdp.send('Page.enable', {}, child);
              await cdp.send('Runtime.enable', {}, child);
              await cdp.send(
                'Page.addScriptToEvaluateOnNewDocument',
                { source: PRINT_STUB, runImmediately: true },
                child
              );
            }
          } catch (error) {
            failures.push(`iframe instrumentation: ${String(error)}`);
          } finally {
            try {
              await cdp.send('Runtime.runIfWaitingForDebugger', {}, child);
            } catch (error) {
              failures.push(`iframe resume: ${String(error)}`);
            }
          }
        })();
      }
      if (
        (event.sessionId === sessionId ||
          (typeof event.sessionId === 'string' &&
            frameSessions.has(event.sessionId))) &&
        event.method === 'Runtime.consoleAPICalled'
      )
        progress.push(JSON.stringify(event.params['args']));
      if (
        (event.sessionId === sessionId ||
          (typeof event.sessionId === 'string' &&
            frameSessions.has(event.sessionId))) &&
        (event.method === 'Runtime.exceptionThrown' ||
          event.method === 'Network.loadingFailed')
      )
        failures.push(`${event.method}: ${JSON.stringify(event.params)}`);
    });
    await browser.cdp.send('Page.enable', {}, sessionId);
    await browser.cdp.send('Runtime.enable', {}, sessionId);
    await browser.cdp.send('Network.enable', {}, sessionId);
    await browser.cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      { source: PRINT_STUB },
      sessionId
    );
    // A sandboxed frame can be an out-of-process target. Pause it until the
    // print stub is installed there as well as on the parent page.
    await browser.cdp.send(
      'Target.setAutoAttach',
      { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
      sessionId
    );
    const navigation = await browser.cdp.send(
      'Page.navigate',
      { url: `${serviceOrigin}/` },
      sessionId
    );
    if (typeof navigation['errorText'] === 'string')
      throw new Error(navigation['errorText']);
    const outcome = await Promise.race([result.promise, timeout.promise]);
    if (outcome !== 'ok')
      throw new Error(
        `${outcome}; progress: ${progress.join(', ')}; failures: ${failures.join('; ')}`
      );
    expect(outcome).toBe('ok');
    if (siteIsolation) expect(frameSessions.size).toBeGreaterThan(0);
  } finally {
    clearTimeout(timer);
    await browser?.close();
    service.stop(true);
    usercontent.stop(true);
  }
}

test(
  'DOCX print frame accepts anchored marks and rejects untrusted code and tampering',
  () => runDocxPrintFrame(false),
  60000
);
test(
  'DOCX print frame handles out-of-process sandbox frames',
  () => runDocxPrintFrame(true),
  60000
);
