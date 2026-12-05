import { resolve } from 'node:path';
import {
  launchChrome,
  type RunningChrome,
} from '../../relic-mcp/src/cover/chrome.ts';
import { contentFromBytes } from '../src/content.ts';
import { selectDocxParts } from '../src/document-payload-docx.ts';
import { readDocumentParts } from '../src/document-route.ts';
import type { SigningFrameBox } from '../src/signing/frame-protocol.ts';
import type { SigningPrintSummary } from '../src/signing/print-summary.ts';
import { assertHeadlessChrome, findHeadlessShell } from './headless-shell.ts';

interface Rectangle {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type DocxPdfOutput =
  | { readonly status: 'failed'; readonly reason: string }
  | {
      readonly status: 'printed';
      readonly pdf: Uint8Array;
      readonly box: Rectangle;
    };

let frameScript: Promise<string> | undefined;
function buildFrameScript(): Promise<string> {
  frameScript ??= (async () => {
    const build = await Bun.build({
      entrypoints: [resolve(import.meta.dir, '../src/frame-print-docx.ts')],
      target: 'browser',
      format: 'esm',
      minify: true,
      splitting: false,
      plugins: [
        {
          name: 'docx-entry-archive',
          setup(builder) {
            builder.onResolve({ filter: /^jszip$/ }, () => ({
              path: resolve(import.meta.dir, '../src/frame-zip-entries.ts'),
            }));
          },
        },
      ],
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    if (!build.success) throw new Error(build.logs.map(String).join('\n'));
    return build.outputs[0]!.text();
  })();
  return frameScript;
}

/** Print the real shim as a top-level page, so CDP captures its named pages. */
export async function printDocxShimToPdf(input: {
  readonly docx: Uint8Array;
  readonly boxes: readonly SigningFrameBox[];
  readonly summary: SigningPrintSummary;
}): Promise<DocxPdfOutput> {
  const shell = findHeadlessShell();
  if (!shell) throw new Error('A headless Chrome executable is required');
  const selection = await readDocumentParts(
    contentFromBytes(input.docx),
    'docx',
    selectDocxParts
  );
  if (!selection.ok) throw new Error('Could not select DOCX fixture parts');
  const script = await buildFrameScript();
  // This is the exact top-level shim assembled by the viewer build.
  const html =
    '<!doctype html><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Relik document print</title>' +
    `<script type="module">${script.replace(/<\/script/gi, '<\\/script')}</script>`;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== '/sandbox.html/document')
        return new Response('Not found', { status: 404 });
      return new Response(html, { headers: { 'content-type': 'text/html' } });
    },
  });
  const ready = Promise.withResolvers<void>();
  const prepared = Promise.withResolvers<Record<string, unknown>>();
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => deadline.reject(new Error('DOCX PDF print timed out')),
    20_000
  );
  let browser: RunningChrome | undefined;
  try {
    browser = await launchChrome(shell, {
      startupTimeoutMs: 10_000,
      extraArgs: [
        '--enable-automation',
        '--no-sandbox',
        '--proxy-bypass-list=127.0.0.1',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      ],
    });
    await assertHeadlessChrome(browser);
    const target = await browser.cdp.send('Target.createTarget', {
      url: 'about:blank',
    });
    if (typeof target['targetId'] !== 'string')
      throw new Error('No browser target');
    const attached = await browser.cdp.send('Target.attachToTarget', {
      targetId: target['targetId'],
      flatten: true,
    });
    const session = attached['sessionId'];
    if (typeof session !== 'string') throw new Error('No browser session');
    const failures: string[] = [];
    browser.cdp.onEvent((event) => {
      if (event.sessionId !== session) return;
      if (event.method === 'Runtime.exceptionThrown')
        failures.push(JSON.stringify(event.params));
      if (event.method !== 'Runtime.consoleAPICalled') return;
      const args = event.params['args'];
      if (
        !Array.isArray(args) ||
        typeof args[0]?.value !== 'string' ||
        !args[0].value.startsWith('DOCX_PRINT:')
      )
        return;
      const message = JSON.parse(
        args[0].value.slice('DOCX_PRINT:'.length)
      ) as Record<string, unknown>;
      if (message['type'] === 'relic:docx-print-ready') ready.resolve();
      if (
        message['type'] === 'relic:docx-print-placements' ||
        message['type'] === 'relic:docx-print-failed'
      )
        prepared.resolve(message);
    });
    await browser.cdp.send('Page.enable', {}, session);
    await browser.cdp.send('Runtime.enable', {}, session);
    await browser.cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      {
        source: `window.addEventListener('message', event => {
        if (event.source !== window || event.data?.type !== 'relic:docx-print-ready' || event.ports.length !== 1) return;
        window.__relicPrintPort = event.ports[0];
        window.__relicPrintPort.onmessage = ({data}) => {
          if (data && ['relic:docx-print-placements', 'relic:docx-print-failed'].includes(data.type))
            console.log('DOCX_PRINT:' + JSON.stringify(data));
        };
        console.log('DOCX_PRINT:' + JSON.stringify(event.data));
      });`,
      },
      session
    );
    const navigation = await browser.cdp.send(
      'Page.navigate',
      { url: `http://127.0.0.1:${server.port}/sandbox.html/document` },
      session
    );
    if (typeof navigation['errorText'] === 'string')
      throw new Error(navigation['errorText']);
    await Promise.race([ready.promise, deadline.promise]);
    const entries = selection.entries.map(([name, bytes]) => [
      name,
      Buffer.from(bytes).toString('base64'),
    ]);
    const payload = {
      type: 'relic:docx-print-render',
      entries,
      layer: {
        type: 'relic:signing-layer',
        generation: 0,
        editable: false,
        signer: 0,
        boxes: input.boxes,
      },
      summary: input.summary,
    };
    await browser.cdp.send(
      'Runtime.evaluate',
      {
        expression: `(() => { const payload = ${JSON.stringify(payload)};
        payload.entries = payload.entries.map(([name, data]) => [name, Uint8Array.from(atob(data), c => c.charCodeAt(0))]);
        window.__relicPrintPort.postMessage(payload); })()`,
      },
      session
    );
    const message = await Promise.race([prepared.promise, deadline.promise]);
    if (message['type'] === 'relic:docx-print-failed') {
      return { status: 'failed', reason: String(message['reason']) };
    }
    const measurement = await browser.cdp.send(
      'Runtime.evaluate',
      {
        expression: `(() => {
        const pages = [...document.querySelectorAll('.docx-wrapper > section.docx')];
        for (const page of pages) {
          const box = page.querySelector('.relic-docx-signing-layer')?.shadowRoot?.querySelector('[data-relic-signing-box="0"]');
          if (!box) continue;
          const p = page.getBoundingClientRect(), b = box.getBoundingClientRect();
          return { x: (b.left-p.left)*.75, y: (b.top-p.top)*.75, width: b.width*.75, height: b.height*.75 };
        }
        return null;
      })()`,
        returnByValue: true,
      },
      session
    );
    const result = measurement['result'] as
      | { value?: Rectangle | null }
      | undefined;
    if (!result?.value)
      throw new Error(
        `No placed signature box; errors: ${failures.join('; ')}`
      );
    const printed = await browser.cdp.send(
      'Page.printToPDF',
      {
        printBackground: true,
        preferCSSPageSize: true,
        marginTop: 0,
        marginBottom: 0,
        marginLeft: 0,
        marginRight: 0,
      },
      session
    );
    if (typeof printed['data'] !== 'string')
      throw new Error('Chrome returned no PDF');
    if (failures.length)
      throw new Error(`Browser exception: ${failures.join('; ')}`);
    return {
      status: 'printed',
      pdf: new Uint8Array(Buffer.from(printed['data'], 'base64')),
      box: result.value,
    };
  } finally {
    clearTimeout(timer);
    await browser?.close();
    server.stop(true);
  }
}
