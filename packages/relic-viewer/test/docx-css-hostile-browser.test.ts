import { afterAll, beforeAll, expect, test as bunTest } from 'bun:test';
import { resolve } from 'node:path';
import { Document, Packer, Paragraph, TextRun } from 'docx';
import JSZip from 'jszip';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { sha256Hex } from '../../relic-format/src/sha256.ts';
import {
  launchChrome,
  type RunningChrome,
} from '../../relic-mcp/src/cover/chrome.ts';
import { contentFromBytes } from '../src/content.ts';
import { selectDocxParts } from '../src/document-payload-docx.ts';
import { readDocumentParts } from '../src/document-route.ts';
import type { SigningFrameBox } from '../src/signing/frame-protocol.ts';
import type { SigningPrintSummary } from '../src/signing/print-summary.ts';
import { printDocxShimToPdf } from './docx-print-pdf-harness.ts';
import {
  assertHeadlessChrome,
  chromeRequired,
  findHeadlessShell,
} from './headless-shell.ts';

const shell = findHeadlessShell();
const test = bunTest.skipIf(!shell && !chromeRequired);

let originalPdfWorker: PropertyDescriptor | undefined;
beforeAll(() => {
  originalPdfWorker = Object.getOwnPropertyDescriptor(
    globalThis,
    'pdfjsWorker'
  );
});
afterAll(() => {
  // The legacy fake worker installs a global that other PDF.js builds reuse.
  if (originalPdfWorker) {
    Object.defineProperty(globalThis, 'pdfjsWorker', originalPdfWorker);
  } else {
    Reflect.deleteProperty(globalThis, 'pdfjsWorker');
  }
});
const payload = 'normal"} body { opacity:0 !important; }/*';
const escaped = payload
  .replaceAll('&', '&amp;')
  .replaceAll('"', '&quot;')
  .replaceAll('<', '&lt;');
const box: SigningFrameBox = {
  index: 0,
  signer: 0,
  page: 1,
  rect: { x: 0.55, y: 0.1, w: 0.38, h: 0.14 },
  anchor: {
    block: 0,
    offset: 0,
    sha256: sha256Hex(new TextEncoder().encode('Approval line')),
  },
  state: 'signed',
  mark: { name: 'Alice Example', strokes: null },
  caption: 'alice@example.test · 2026-01-01 00:00 UTC',
};
const summary: SigningPrintSummary = {
  version: 1,
  ciphertextSha256: '1'.repeat(64),
  member: null,
  signers: [
    { email: 'alice@example.test', state: 'signed', signedAt: 1767225600000 },
  ],
};

async function hostileDocument(): Promise<Uint8Array> {
  const fontBytes = Buffer.from(
    await Bun.file(
      resolve(
        import.meta.dir,
        '../node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf'
      )
    ).arrayBuffer()
  );
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(
      new Document({
        fonts: [{ name: 'DOCX Fixture', data: fontBytes }],
        sections: [
          {
            children: [
              new Paragraph({
                children: [
                  new TextRun({ text: 'Approval line', font: 'DOCX Fixture' }),
                ],
              }),
            ],
          },
        ],
      })
    )
  );
  const change = async (name: string, edit: (xml: string) => string) => {
    const file = zip.file(name);
    if (!file) throw new Error(`missing fixture part ${name}`);
    const before = await file.async('string');
    const after = edit(before);
    if (before === after) throw new Error(`fixture did not modify ${name}`);
    zip.file(name, after);
  };
  await change('word/styles.xml', (xml) =>
    xml.replace(
      '</w:styles>',
      `<w:style w:type="paragraph" w:styleId="${escaped}"><w:name w:val="hostile"/><w:rPr><w:rFonts w:ascii="${escaped}"/><w:color w:val="${escaped}"/></w:rPr></w:style></w:styles>`
    )
  );
  await change('word/document.xml', (xml) =>
    xml
      .replace('<w:p>', `<w:p><w:pPr><w:pStyle w:val="${escaped}"/></w:pPr>`)
      .replace(
        '</w:p>',
        '<w:r><w:pict><v:rect xmlns:v="urn:schemas-microsoft-com:vml" style="position:absolute;left:10pt;width:12pt;height:12pt;z-index:999;visibility:hidden;opacity:0;transform:scale(0)"/></w:pict></w:r></w:p>'
      )
  );
  await change('word/numbering.xml', (xml) =>
    xml.replace(
      '</w:numbering>',
      `<w:numPicBullet w:numPicBulletId="200"><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml" style="width:12pt;height:12pt;z-index:999;visibility:hidden"><v:imagedata r:id="missing"/></v:shape></w:pict></w:numPicBullet>` +
        `<w:abstractNum w:abstractNumId="200"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${escaped}"/><w:lvlText w:val="${escaped}%1"/></w:lvl></w:abstractNum>` +
        `<w:num w:numId="${escaped}"><w:abstractNumId w:val="200"/></w:num>` +
        `<w:abstractNum w:abstractNumId="201"><w:lvl w:ilvl="0"><w:lvlPicBulletId w:val="200"/></w:lvl></w:abstractNum><w:num w:numId="201"><w:abstractNumId w:val="201"/></w:num></w:numbering>`
    )
  );
  await change('word/theme/theme1.xml', (xml) =>
    xml
      .replace('lastClr="000000"', `lastClr="${escaped}"`)
      .replace(/(<a:latin typeface=")[^"]*(")/, `$1${escaped}$2`)
  );
  return zip.generateAsync({ type: 'uint8array' });
}

test('hostile DOCX CSS cannot move the screen mark or printed caption', async () => {
  if (!shell) throw new Error('A headless Chrome executable is required');
  const docx = await hostileDocument();
  const selection = await readDocumentParts(
    contentFromBytes(docx),
    'docx',
    selectDocxParts
  );
  if (!selection.ok) throw new Error('Could not read hostile DOCX fixture');
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, 'docx-css-hostile-cases.ts')],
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
  const script = await build.outputs[0]!.text();
  const result = Promise.withResolvers<{ error?: string }>();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === '/case.js')
        return new Response(script, {
          headers: { 'content-type': 'text/javascript' },
        });
      if (path === '/entries')
        return Response.json(
          selection.entries.map(([name, bytes]) => [name, Array.from(bytes)])
        );
      if (path === '/result') {
        result.resolve(await request.json());
        return new Response('ok');
      }
      return new Response(
        `<script type="module">import {hostileDocxScreenCase} from '/case.js'; try { await hostileDocxScreenCase(); await fetch('/result',{method:'POST',body:'{}'}); } catch(e) { await fetch('/result',{method:'POST',body:JSON.stringify({error:e.stack||String(e)})}); }</script>`,
        { headers: { 'content-type': 'text/html' } }
      );
    },
  });
  const deadline = Promise.withResolvers<never>();
  // Chrome is a separate process; fake timers cannot bound a stalled browser.
  const timer = setTimeout(
    () => deadline.reject(new Error('hostile DOCX screen timed out')),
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
    const attached = await browser.cdp.send('Target.attachToTarget', {
      targetId: target['targetId'],
      flatten: true,
    });
    if (typeof attached['sessionId'] !== 'string')
      throw new Error('No browser session');
    const session = attached['sessionId'];
    browser.cdp.onEvent((event) => {
      if (
        event.sessionId === session &&
        event.method === 'Runtime.exceptionThrown'
      )
        result.resolve({ error: JSON.stringify(event.params) });
    });
    await browser.cdp.send('Runtime.enable', {}, session);
    await browser.cdp.send('Page.enable', {}, attached['sessionId']);
    const navigation = await browser.cdp.send(
      'Page.navigate',
      { url: `http://127.0.0.1:${server.port}/` },
      session
    );
    if (typeof navigation['errorText'] === 'string')
      throw new Error(navigation['errorText']);
    const screen = await Promise.race([result.promise, deadline.promise]);
    if (screen.error) throw new Error(screen.error);
  } finally {
    clearTimeout(timer);
    await browser?.close();
    server.stop(true);
  }
  const printed = await printDocxShimToPdf({ docx, boxes: [box], summary });
  expect(printed.status).toBe('printed');
  if (printed.status !== 'printed') return;
  const task = getDocument({ data: printed.pdf, isEvalSupported: false });
  const pdf = await task.promise;
  try {
    const page = await pdf.getPage(1);
    const viewport = page.getViewport({ scale: 1 });
    const items = (await page.getTextContent()).items.filter(
      (item) => 'str' in item
    );
    const caption = items.find((item) =>
      item.str.includes('alice@example.test')
    );
    expect(caption).toBeDefined();
    if (!caption) return;
    expect(caption.transform[4]!).toBeGreaterThanOrEqual(printed.box.x - 3);
    expect(caption.transform[4]! + caption.width).toBeLessThanOrEqual(
      printed.box.x + printed.box.width + 3
    );
    const baseline = viewport.height - caption.transform[5]!;
    expect(baseline).toBeLessThanOrEqual(
      printed.box.y + printed.box.height + 3
    );
    expect(baseline - caption.height).toBeGreaterThanOrEqual(printed.box.y - 3);
  } finally {
    await task.destroy();
  }
}, 60_000);
