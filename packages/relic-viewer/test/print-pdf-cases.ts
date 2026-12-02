import type { SigningBox } from '@relic/format/signing';
import { contentFromBytes } from '../src/content.ts';
import type { SigningBoxAppearance } from '../src/signing/boxes.ts';
import { renderPdfPrint } from '../src/signing/print-pdf.ts';

function fixture(): Uint8Array {
  const streams = [
    '1 0 0 rg 0 0 300 400 re f\n',
    '0 1 0 rg 0 0 240 360 re f\n',
    '0 0 1 rg 0 0 300 400 re f\n',
  ];
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /OpenAction 9 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R] /Count 3 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 4 0 R >>',
    `<< /Length ${streams[0]!.length} >>\nstream\n${streams[0]}endstream`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 360] /Rotate 90 /Contents 6 0 R >>',
    `<< /Length ${streams[1]!.length} >>\nstream\n${streams[1]}endstream`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 8 0 R >>',
    `<< /Length ${streams[2]!.length} >>\nstream\n${streams[2]}endstream`,
    '<< /S /JavaScript /JS <6170702e616c657274282273686f756c646e742072756e2229> >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets)
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function close(actual: number, expected: number, message: string): void {
  check(
    Math.abs(actual - expected) < 1,
    `${message}: ${actual} != ${expected}`
  );
}

function pixel(image: HTMLImageElement): Uint8ClampedArray {
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext('2d');
  check(context, 'canvas context missing');
  context.drawImage(image, 0, 0, 1, 1);
  return context.getImageData(0, 0, 1, 1).data;
}

export async function printPdfCases(): Promise<void> {
  check(matchMedia('print').matches, 'test did not enable print media');
  const bytes = fixture();
  const boxes: SigningBox[] = [
    { signer: 0, page: 2, rect: { x: 0.25, y: 0.1, w: 0.5, h: 0.2 } },
    { signer: 1, page: 1, rect: { x: 0.1, y: 0.1, w: 0.3, h: 0.1 } },
    { signer: 2, page: 1, rect: { x: 0.5, y: 0.1, w: 0.3, h: 0.1 } },
    { signer: 3, page: 3, rect: { x: 0.1, y: 0.6, w: 0.3, h: 0.1 } },
    { signer: 4, page: 3, rect: { x: 0.5, y: 0.6, w: 0.3, h: 0.1 } },
  ];
  const malicious = { name: '<img src=x onerror=alert(1)>', strokes: null };
  const originalAlert = window.alert;
  let pdfAlerted = false;
  window.alert = () => {
    pdfAlerted = true;
  };
  const job = await renderPdfPrint({
    content: contentFromBytes(bytes),
    boxes,
    appearance(signer): SigningBoxAppearance | undefined {
      if (signer === 0)
        return {
          state: 'signed',
          mark: malicious,
          caption: 'signer@example.test · 2026-01-01 00:00 UTC',
        };
      if (signer === 4)
        return {
          state: 'signed',
          mark: { name: 'Drawn', strokes: [[0.1, 0.2, 0.8, 0.9]] },
          caption: 'drawn@example.test',
        };
      // Deliberately bypass TypeScript to prove only the verified state draws a mark.
      if (signer === 1)
        return {
          state: 'unverified',
          mark: malicious,
          caption: 'unverified@example.test',
        } as SigningBoxAppearance;
      if (signer === 2)
        return {
          state: 'withheld',
          mark: malicious,
          caption: 'withheld@example.test',
        } as SigningBoxAppearance;
      return undefined;
    },
    summary: {
      version: 7,
      ciphertextSha256: '0123456789abcdef'.repeat(4),
      signers: [
        {
          email: 'signer@example.test',
          state: 'signed',
          at: '2026-01-01T00:00:00Z',
        },
        {
          email: 'unverified@example.test',
          state: 'unverified',
          at: '2026-01-01T00:00:00Z',
        },
        { email: 'withheld@example.test', state: 'withheld' },
        { email: 'waiting@example.test', state: 'unsigned' },
        { email: 'drawn@example.test', state: 'signed' },
      ],
    },
  }).finally(() => {
    window.alert = originalAlert;
  });
  try {
    check(!pdfAlerted, 'the PDF open action executed');
    check(
      job.root.isConnected &&
        document.documentElement.classList.contains('printing'),
      'print root not active'
    );
    check(
      job.pageSize.width === 300 && job.pageSize.height === 400,
      'first page point dimensions'
    );
    const pages = Array.from(
      job.root.querySelectorAll<HTMLElement>('.print-pdf-page')
    );
    check(pages.length === 3, 'not every PDF page rendered');
    check(
      job.root.querySelectorAll('.print-pdf-summary').length === 1,
      'summary missing'
    );
    const images = pages.map((page) =>
      page.querySelector<HTMLImageElement>('img')
    );
    check(images[0] && images[1] && images[2], 'page images missing');
    check(
      images[0].naturalWidth === 600 && images[0].naturalHeight === 800,
      'first page not rendered at 2x'
    );
    check(
      images[1].naturalWidth === 720 && images[1].naturalHeight === 480,
      'rotated page not rendered at 2x'
    );
    const first = pixel(images[0]);
    const second = pixel(images[1]);
    const third = pixel(images[2]);
    check(first[0]! > 240 && first[1]! < 15, 'first page content is not red');
    check(
      second[1]! > 240 && second[0]! < 15,
      'second page content is not green'
    );
    check(third[2]! > 240 && third[0]! < 15, 'third page content is not blue');
    const rotated = pages[1]!;
    check(
      rotated.style.width === '360pt' && rotated.style.height === '240pt',
      'rotation was not reflected in page size'
    );
    const mark = rotated.querySelector<HTMLElement>(
      '.print-pdf-box[data-signer="0"]'
    );
    check(mark, 'verified mark missing from page two');
    const pageBounds = rotated.getBoundingClientRect();
    const markBounds = mark.getBoundingClientRect();
    close(markBounds.left - pageBounds.left, pageBounds.width * 0.25, 'mark x');
    close(markBounds.top - pageBounds.top, pageBounds.height * 0.1, 'mark y');
    close(markBounds.width, pageBounds.width * 0.5, 'mark width');
    close(markBounds.height, pageBounds.height * 0.2, 'mark height');
    check(
      mark.querySelector('svg text')?.textContent === malicious.name,
      'typed mark missing'
    );
    check(
      pages[2]
        ?.querySelector('.print-pdf-box[data-signer="4"] svg path')
        ?.getAttribute('d') === 'M 100 60 L 800 270',
      'drawn mark missing from page three'
    );
    check(
      !job.root.querySelector('svg img, svg script'),
      'mark interpreted as markup'
    );
    check(
      job.root.querySelectorAll('.print-pdf-box[data-state="unverified"] svg')
        .length === 0,
      'unverified mark rendered'
    );
    check(
      job.root.querySelectorAll('.print-pdf-box[data-state="withheld"] svg')
        .length === 0,
      'withheld mark rendered'
    );
    check(
      job.root.querySelector('.print-pdf-box[data-state="unsigned"]')
        ?.textContent === 'Not signed',
      'unsigned state missing'
    );
    const summary = job.root.querySelector<HTMLElement>('.print-pdf-summary');
    check(summary, 'print summary missing');
    check(
      summary?.textContent?.includes('Version 7 · 0123456789abcdef'),
      'summary fingerprint missing'
    );
    check(
      summary.textContent?.includes('Signed · 2026-01-01 00:00 UTC'),
      'verified time missing'
    );
    const invalidRow = Array.from(summary.querySelectorAll('li')).find((row) =>
      row.textContent?.includes('unverified@example.test')
    );
    check(
      invalidRow?.textContent?.includes('Signature unverified') &&
        !invalidRow.textContent.includes('2026-01-01'),
      'unverified time misrepresented'
    );
    const style = job.root.querySelector('style');
    check(style?.sheet, 'print stylesheet missing');
    const pageRules = Array.from(style.sheet.cssRules).filter(
      (rule) => rule instanceof CSSPageRule
    );
    check(
      pageRules.some((rule) => rule.cssText.includes('360pt 240pt')),
      'rotated sheet size missing'
    );
    check(
      rotated.style.getPropertyValue('page').length > 0,
      'rotated page lacks its named sheet'
    );
    check(
      summary.style.breakAfter === 'auto',
      'print job ends with a page break'
    );
    for (const bad of [
      { ...boxes[0]!, page: 4 },
      { ...boxes[0]!, rect: { x: 0.8, y: 0, w: 0.4, h: 0.1 } },
    ]) {
      let rejected = false;
      try {
        await renderPdfPrint({
          content: contentFromBytes(bytes),
          boxes: [bad],
        });
      } catch {
        rejected = true;
      }
      check(rejected, 'invalid box was silently dropped or clipped');
    }
    check(
      document.querySelectorAll('.print-pdf-root').length === 1,
      'failed job leaked a print root'
    );
  } finally {
    job.dispose();
  }
  check(
    !job.root.isConnected &&
      !document.documentElement.classList.contains('printing'),
    'print root not disposed'
  );
  const unsigned = await renderPdfPrint({
    content: contentFromBytes(bytes),
    boxes: [],
  });
  try {
    check(
      unsigned.root.querySelectorAll('.print-pdf-page').length === 3,
      'repeat print did not render pages'
    );
    check(
      !unsigned.root.querySelector('.print-pdf-summary'),
      'unsolicited summary was added'
    );
  } finally {
    unsigned.dispose();
  }
}
