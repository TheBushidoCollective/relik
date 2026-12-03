import { afterAll, beforeAll, expect, test as bunTest } from 'bun:test';
import {
  Document,
  Packer,
  PageOrientation,
  Paragraph,
  SectionType,
} from 'docx';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { sha256Hex } from '../../relic-format/src/sha256.ts';
import type { SigningFrameBox } from '../src/signing/frame-protocol.ts';
import type { SigningPrintSummary } from '../src/signing/print-summary.ts';
import { printDocxShimToPdf } from './docx-print-pdf-harness.ts';
import {
  assertHeadlessChrome,
  chromeRequired,
  findHeadlessShell,
} from './headless-shell.ts';

const test = bunTest.skipIf(!findHeadlessShell() && !chromeRequired);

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

bunTest('headless verification uses the actual Chrome switches', async () => {
  const browser = (args: unknown) => ({
    product: 'Chrome/158.0.8127.0',
    cdp: {
      async send(method: string): Promise<Record<string, unknown>> {
        expect(method).toBe('Browser.getBrowserCommandLine');
        return { arguments: args };
      },
    },
  });
  const required = [
    '--enable-automation',
    '--remote-debugging-pipe',
    '--user-data-dir=/tmp/relic-chrome-test',
  ];
  for (const flag of ['--headless', '--headless=new']) {
    await expect(
      assertHeadlessChrome(browser([...required, flag]))
    ).resolves.toBeUndefined();
  }
  for (const args of [
    required,
    [...required, '--headless=false'],
    [...required, '--headless', '--headless=new'],
    [...required, '--', '--headless'],
    [
      '--enable-automation',
      '--user-data-dir=/tmp/relic-chrome-test',
      '--headless',
    ],
    null,
  ]) {
    await expect(assertHeadlessChrome(browser(args))).rejects.toThrow();
  }
});
const digest = '0123456789abcdef'.repeat(4);
const summary: SigningPrintSummary = {
  version: 7,
  ciphertextSha256: digest,
  member: null,
  signers: [
    { email: 'alice@example.test', state: 'signed', signedAt: 1767225600000 },
  ],
};
const landscapeText = 'Landscape approval line';
const box: SigningFrameBox = {
  index: 0,
  signer: 0,
  page: 2,
  rect: { x: 0.65, y: 0.2, w: 0.3, h: 0.14 },
  anchor: {
    block: 1,
    offset: 0,
    sha256: sha256Hex(new TextEncoder().encode(landscapeText)),
  },
  state: 'signed',
  mark: { name: 'Alice Example', strokes: null },
  caption: 'alice@example.test · 2026-01-01 00:00 UTC',
};

async function mixedDocument(): Promise<Uint8Array> {
  return new Uint8Array(
    await Packer.toBuffer(
      new Document({
        sections: [
          {
            properties: { page: { size: { width: 12240, height: 15840 } } },
            children: [new Paragraph('Portrait approval line')],
          },
          {
            properties: {
              type: SectionType.NEXT_PAGE,
              page: {
                size: {
                  width: 12240,
                  height: 15840,
                  orientation: PageOrientation.LANDSCAPE,
                },
              },
            },
            children: [new Paragraph(landscapeText)],
          },
        ],
      })
    )
  );
}

test('printed DOCX preserves mixed page sizes, mark position, and summary', async () => {
  const output = await printDocxShimToPdf({
    docx: await mixedDocument(),
    boxes: [box],
    summary,
  });
  expect(output.status).toBe('printed');
  if (output.status !== 'printed') return;
  const task = getDocument({ data: output.pdf, isEvalSupported: false });
  const pdf = await task.promise;
  try {
    expect(pdf.numPages).toBe(3);
    const first = await pdf.getPage(1);
    const second = await pdf.getPage(2);
    const appendix = await pdf.getPage(3);
    for (const [page, width, height] of [
      [first, 612, 792],
      [second, 792, 612],
      [appendix, 612, 792],
    ] as const) {
      const viewport = page.getViewport({ scale: 1 });
      expect(Math.abs(viewport.width - width)).toBeLessThanOrEqual(1);
      expect(Math.abs(viewport.height - height)).toBeLessThanOrEqual(1);
    }
    const content = await second.getTextContent();
    const items = content.items
      .filter((item) => 'str' in item)
      .filter((item) => item.str.trim());
    const text = items.map((item) => item.str).join(' ');
    expect(text).toContain('Alice Example');
    expect(text).toContain('alice@example.test');
    const printedMarks = items.filter(
      (item) =>
        item.str.includes('Alice Example') ||
        item.str.includes('alice@example.test')
    );
    expect(printedMarks.length).toBeGreaterThanOrEqual(2);
    const { x, y, width, height } = output.box;
    expect(x).toBeGreaterThanOrEqual(0.65 * 792 - 3);
    expect(Math.abs(width - 0.3 * 792)).toBeLessThanOrEqual(3);
    expect(x + width).toBeLessThanOrEqual(792 + 3);
    for (const item of printedMarks) {
      const left = item.transform[4]!;
      const baseline = 612 - item.transform[5]!;
      expect(left).toBeGreaterThanOrEqual(x - 3);
      expect(left + item.width).toBeLessThanOrEqual(x + width + 3);
      expect(baseline).toBeLessThanOrEqual(y + height + 3);
      expect(baseline - item.height).toBeGreaterThanOrEqual(y - 3);
    }
    const summaryText = (await appendix.getTextContent()).items
      .filter((item) => 'str' in item)
      .map((item) => item.str)
      .join(' ');
    expect(summaryText).toContain('Version 7');
    expect(summaryText).toContain(digest);
    expect(summaryText).toContain('alice@example.test');
    expect(summaryText).toContain('Signed');
  } finally {
    await task.destroy();
  }
}, 60_000);

test('DOCX print refuses an anchor whose offset places the box outside the page', async () => {
  const output = await printDocxShimToPdf({
    docx: await mixedDocument(),
    boxes: [{ ...box, anchor: { ...box.anchor!, offset: 1 } }],
    summary,
  });
  expect(output).toEqual({ status: 'failed', reason: 'placement' });
}, 60_000);

test('DOCX print refuses a page larger than 14400 points when it contains a box', async () => {
  const text = 'Oversize approval line';
  const docx = new Uint8Array(
    await Packer.toBuffer(
      new Document({
        sections: [
          {
            properties: { page: { size: { width: 295000, height: 15840 } } },
            children: [new Paragraph(text)],
          },
        ],
      })
    )
  );
  const output = await printDocxShimToPdf({
    docx,
    boxes: [
      {
        ...box,
        page: 1,
        anchor: {
          block: 0,
          offset: 0,
          sha256: sha256Hex(new TextEncoder().encode(text)),
        },
      },
    ],
    summary,
  });
  expect(output).toEqual({ status: 'failed', reason: 'placement' });
}, 60_000);
