import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  Document,
  FootnoteReferenceRun,
  Footer,
  Header,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
} from 'docx';
import JSZip from 'jszip';
import { connectPipe } from '../../relic-mcp/src/cover/cdp.ts';
import {
  attestBrowserHeadless,
  createBrowserHeadlessLaunch,
} from '../../relic-mcp/test/browser-headless.ts';

const cache = join(process.env['HOME'] ?? '', 'Library/Caches/ms-playwright');
const installed = existsSync(cache)
  ? readdirSync(cache)
      .filter((name) => name.startsWith('chromium_headless_shell-'))
      .sort()
      .reverse()
      .map((name) =>
        join(
          cache,
          name,
          'chrome-headless-shell-mac-arm64/chrome-headless-shell'
        )
      )
      .find(existsSync)
  : undefined;
const shell = process.env['RELIC_CHROME_PATH'] ?? installed;

async function packageEntries(kind: 'large' | 'oversize' | 'breaks' | 'row') {
  const paragraphs = Array.from(
    { length: 60 },
    (_, i) =>
      new Paragraph({
        children: [
          new TextRun(
            `Paragraph ${String(i + 1).padStart(2, '0')}: content that remains together across page breaks. ` +
              'Some additional words. '.repeat(3)
          ),
          ...(kind === 'large' && i === 0 ? [new FootnoteReferenceRun(1)] : []),
        ],
        spacing: { after: 100 },
      })
  );
  const rows = Array.from(
    { length: 40 },
    (_, i) =>
      new TableRow({
        children: [
          new TableCell({
            ...(i === 17 ? { rowSpan: 3 } : {}),
            children: [new Paragraph(`Row ${i + 1} left`)],
          }),
          new TableCell({ children: [new Paragraph(`Row ${i + 1} right`)] }),
        ],
      })
  );
  const document = new Document({
    ...(kind === 'large'
      ? { footnotes: { 1: { children: [new Paragraph('Original footnote')] } } }
      : {}),
    sections: [
      {
        properties: {
          page: {
            size: { width: 12240, height: 15840 },
            margin: { top: 1440, right: 1440, bottom: 1440, left: 1440 },
          },
        },
        headers: {
          default: new Header({ children: [new Paragraph('Original header')] }),
        },
        footers: {
          default: new Footer({ children: [new Paragraph('Original footer')] }),
        },
        children:
          kind === 'oversize'
            ? [
                new Paragraph({
                  children: [new TextRun({ text: 'Large', size: 3000 })],
                }),
                new Paragraph('Text after the oversized block'),
              ]
            : kind === 'breaks'
              ? Array.from(
                  { length: 3 },
                  (_, i) =>
                    new Paragraph({
                      text: `Explicit page ${i + 1}`,
                      pageBreakBefore: i > 0,
                    })
                )
              : kind === 'row'
                ? [
                    new Table({
                      rows: [
                        new TableRow({
                          children: [
                            new TableCell({
                              children: [
                                new Paragraph({
                                  children: [
                                    new TextRun({
                                      text: 'Large row',
                                      size: 3000,
                                    }),
                                  ],
                                }),
                              ],
                            }),
                          ],
                        }),
                      ],
                    }),
                    new Paragraph('Text after the oversized row'),
                  ]
                : [...paragraphs, new Table({ rows })],
      },
    ],
  });
  const zip = await JSZip.loadAsync(await Packer.toBuffer(document));
  return Promise.all(
    Object.values(zip.files)
      .filter((entry) => !entry.dir)
      .map(async (entry) => [
        entry.name,
        Array.from(await entry.async('uint8array')),
      ])
  );
}

test.skipIf(!shell)(
  'DOCX pagination preserves content and renders bounded pages',
  async () => {
    const build = await Bun.build({
      entrypoints: [resolve(import.meta.dir, 'docx-pagination-cases.ts')],
      target: 'browser',
      format: 'esm',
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
    });
    if (!build.success) throw new Error(build.logs.map(String).join('\n'));
    const source = await build.outputs[0]!.text();
    const fixtures = {
      large: await packageEntries('large'),
      oversize: await packageEntries('oversize'),
      breaks: await packageEntries('breaks'),
      row: await packageEntries('row'),
    };
    const result = Promise.withResolvers<{
      error?: string;
      pages?: number;
      rows?: number;
      blockCount?: number;
      quoteLength?: number;
      oversizedPageCount?: number;
    }>();
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === '/case.js')
          return new Response(source, {
            headers: { 'content-type': 'text/javascript' },
          });
        if (url.pathname === '/fixture/large')
          return Response.json(fixtures.large);
        if (url.pathname === '/fixture/oversize')
          return Response.json(fixtures.oversize);
        if (url.pathname === '/fixture/breaks')
          return Response.json(fixtures.breaks);
        if (url.pathname === '/fixture/row') return Response.json(fixtures.row);
        if (url.pathname === '/result') {
          result.resolve(await request.json());
          return new Response('ok');
        }
        return new Response(
          `<style>body{margin:0}</style><script type="module">import {docxPaginationCases,docxMarkSpaceCases} from '/case.js'; try {const markSpace = await docxMarkSpaceCases(); const result = await docxPaginationCases(); result.markSpace = markSpace; await fetch('/result',{method:'POST',body:JSON.stringify(result)});} catch(e) {await fetch('/result',{method:'POST',body:JSON.stringify({error:e.stack||String(e)})});}</script>`,
          { headers: { 'content-type': 'text/html' } }
        );
      },
    });
    const profile = await mkdtemp(join(tmpdir(), 'relic-docx-pages-'));
    const launch = createBrowserHeadlessLaunch(
      [
        '--headless',
        '--disable-gpu',
        '--no-sandbox',
        '--remote-debugging-pipe',
        `--user-data-dir=${profile}`,
        'about:blank',
      ],
      profile
    );
    const browser = spawn(shell!, launch.args, {
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    });
    const cdp = connectPipe(
      browser.stdio[3] as Writable,
      browser.stdio[4] as Readable
    );
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => timeout.reject(new Error('DOCX browser did not report')),
      30_000
    );
    try {
      await attestBrowserHeadless(cdp, launch);
      const { targetId } = await cdp.send('Target.createTarget', {
        url: 'about:blank',
      });
      const { sessionId } = await cdp.send('Target.attachToTarget', {
        targetId,
        flatten: true,
      });
      checkString(sessionId);
      await cdp.send('Page.enable', {}, sessionId);
      await cdp.send(
        'Emulation.setDeviceMetricsOverride',
        { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
        sessionId
      );
      await cdp.send(
        'Page.navigate',
        { url: `http://127.0.0.1:${server.port}/` },
        sessionId
      );
      const outcome = await Promise.race([result.promise, timeout.promise]);
      if (outcome.error) throw new Error(outcome.error);
      expect(outcome.pages).toBeGreaterThanOrEqual(3);
      expect(outcome.rows).toBe(40);
      expect(outcome.blockCount).toBeGreaterThan(60);
      if (process.env['RELIC_DOCX_SCREENSHOT']) {
        const shot = await cdp.send(
          'Page.captureScreenshot',
          { format: 'png' },
          sessionId
        );
        checkString(shot['data']);
        await Bun.write(
          process.env['RELIC_DOCX_SCREENSHOT'],
          Buffer.from(shot['data'], 'base64')
        );
      }
      await cdp.send(
        'Emulation.setDeviceMetricsOverride',
        { width: 390, height: 844, deviceScaleFactor: 1, mobile: false },
        sessionId
      );
      const measured = await cdp.send(
        'Runtime.evaluate',
        {
          expression: `new Promise(resolve => {
            dispatchEvent(new Event('resize'));
            requestAnimationFrame(() => requestAnimationFrame(() => {
              const wrapper = document.querySelector('.docx-wrapper');
              const pages = wrapper.querySelectorAll(':scope > section.docx');
              const page = pages[0];
              const last = pages[pages.length - 1];
              resolve(JSON.stringify({viewport: innerWidth, page: page.getBoundingClientRect().width, zoom: page.style.zoom, bottomGap: wrapper.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom}));
            }));
          })`,
          awaitPromise: true,
          returnByValue: true,
        },
        sessionId
      );
      const evaluation = measured['result'] as { value?: unknown } | undefined;
      checkString(evaluation?.value);
      const mobile = JSON.parse(evaluation.value) as {
        viewport: number;
        page: number;
        zoom: string;
        bottomGap: number;
      };
      expect(mobile.page).toBeLessThanOrEqual(mobile.viewport);
      expect(Number(mobile.zoom)).toBeLessThan(1);
      expect(mobile.bottomGap).toBeGreaterThanOrEqual(48);
      if (process.env['RELIC_DOCX_SCREENSHOT']) {
        const shot = await cdp.send(
          'Page.captureScreenshot',
          { format: 'png' },
          sessionId
        );
        checkString(shot['data']);
        await Bun.write(
          `${process.env['RELIC_DOCX_SCREENSHOT']}.mobile.png`,
          Buffer.from(shot['data'], 'base64')
        );
      }
      console.log('DOCX mobile proof:', JSON.stringify(mobile));
      console.log('DOCX browser proof:', JSON.stringify(outcome));
      console.log(
        'DOCX mark space proof:',
        JSON.stringify(Reflect.get(outcome, 'markSpace'))
      );
      expect(Reflect.get(outcome, 'markSpace')).toBeDefined();
    } finally {
      clearTimeout(timer);
      cdp.dispose();
      browser.kill('SIGKILL');
      if (browser.exitCode === null && browser.signalCode === null)
        await once(browser, 'exit');
      server.stop(true);
      await rm(profile, { recursive: true, force: true });
    }
  },
  60_000
);

function checkString(value: unknown): asserts value is string {
  if (typeof value !== 'string')
    throw new Error('Missing browser protocol value');
}
