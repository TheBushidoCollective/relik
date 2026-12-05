import type { SigningBox } from '@relic/format/signing';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import type { RelicContent } from '../content.ts';
import { RelicPdfRangeTransport } from '../pdf.ts';
import type { SigningBoxAppearance } from './boxes.ts';
import { createSignatureMarkSvg } from './mark-svg.ts';
import {
  renderSigningPrintSummary,
  type SigningPrintSummary,
} from './print-summary.ts';

export interface PdfPrintJob {
  readonly root: HTMLElement;
  /** The first page's rotated viewport in PDF points. */
  readonly pageSize: { readonly width: number; readonly height: number };
  /** Remove the print root and release its page images after the print dialog closes. */
  readonly dispose: () => void;
}

const PRINT_SCALE = 2;
let nextPrintId = 0;

async function openPrintPdf(
  content: RelicContent,
  wait: <T>(pending: Promise<T>) => Promise<T>
) {
  const initialSize = Math.min(content.size, 1024 * 1024);
  const initialData = await wait(content.read(0, initialSize));
  if (initialData.byteLength !== initialSize)
    throw new Error('Short PDF initial read');
  const { promise: failure, reject } = Promise.withResolvers<never>();
  void failure.catch(() => undefined);
  const range = new RelicPdfRangeTransport(content, initialData, reject);
  const task = getDocument({
    range,
    length: content.size,
    rangeChunkSize: 65_536,
    disableAutoFetch: true,
    disableStream: true,
    // A print job never evaluates PDF-derived code or enables XFA scripting.
    isEvalSupported: false,
    enableXfa: false,
  });
  return { task, failure };
}

const PRINT_CSS = `
.print-pdf-root { display: none; }
@media print {
  html.printing, html.printing body {
    display: block; width: auto; height: auto; min-height: 0;
    margin: 0; padding: 0; overflow: visible !important; background: white;
  }
  html.printing body > :not(.print-pdf-root) { display: none !important; }
  html.printing .print-pdf-root {
    display: block; margin: 0; padding: 0; color: #111; background: white;
    color-scheme: light; -webkit-print-color-adjust: exact; print-color-adjust: exact;
  }
  .print-pdf-page, .print-pdf-summary {
    position: relative; box-sizing: border-box; display: block;
    margin: 0; break-after: page; page-break-after: always;
  }
  .print-pdf-page { padding: 0; overflow: hidden; }
  .print-pdf-image { position: absolute; inset: 0; width: 100%; height: 100%; }
  .print-pdf-box {
    position: absolute; box-sizing: border-box; display: flex; flex-direction: column;
    padding: 1pt; overflow: hidden; color: #111; font-family: sans-serif;
  }
  .print-pdf-box svg { display: block; flex: 1 1 0; min-height: 0; height: 0; }
  .print-pdf-caption { flex: none; line-height: 1.15; white-space: nowrap; overflow: hidden; }
  .print-pdf-status { line-height: 1.15; overflow-wrap: anywhere; }
  .print-pdf-summary { padding: 36pt; font: 10pt/1.4 sans-serif; }
  .print-pdf-summary h1 { margin: 0 0 14pt; font-size: 18pt; }
  .print-pdf-summary p { margin: 0 0 12pt; }
  .print-pdf-summary ul { margin: 0; padding: 0; list-style: none; }
  .print-pdf-summary li { margin: 0 0 9pt; overflow-wrap: anywhere; break-inside: avoid; }
  .print-pdf-summary li span { display: block; }
}
`;

function validBox(box: SigningBox, pages: number): boolean {
  const { x, y, w, h } = box.rect;
  return (
    Number.isInteger(box.page) &&
    box.page >= 1 &&
    box.page <= pages &&
    [x, y, w, h].every(Number.isFinite) &&
    x >= 0 &&
    y >= 0 &&
    w > 0 &&
    h > 0 &&
    x + w <= 1 &&
    y + h <= 1
  );
}

function toPng(canvas: HTMLCanvasElement): Promise<Blob> {
  const { promise, resolve, reject } = Promise.withResolvers<Blob>();
  canvas.toBlob((blob) => {
    if (blob) resolve(blob);
    else reject(new Error('The PDF page could not be prepared for printing.'));
  }, 'image/png');
  return promise;
}

function label(state: SigningPrintSummary['signers'][number]['state']): string {
  switch (state) {
    case 'signed':
      return 'Signed';
    case 'unsigned':
      return 'Not signed';
    case 'unverified':
      return 'Signature unverified';
    case 'withheld':
      return 'Signed (receipt withheld)';
  }
}

function appendBox(
  page: HTMLElement,
  box: SigningBox,
  width: number,
  height: number,
  appearance: SigningBoxAppearance | undefined
): void {
  const element = document.createElement('div');
  element.className = 'print-pdf-box';
  element.dataset['signer'] = String(box.signer);
  element.dataset['state'] = appearance?.state ?? 'unsigned';
  element.style.left = `${box.rect.x * 100}%`;
  element.style.top = `${box.rect.y * 100}%`;
  element.style.width = `${box.rect.w * 100}%`;
  element.style.height = `${box.rect.h * 100}%`;
  if (appearance?.state === 'signed') {
    // The caller may supply a mark only after verifying its signature and ciphertext.
    const mark = createSignatureMarkSvg(appearance.mark);
    const caption = document.createElement('span');
    caption.className = 'print-pdf-caption';
    caption.textContent = appearance.caption;
    const characters = Math.max(1, Array.from(appearance.caption).length);
    caption.style.fontSize = `${Math.max(0.5, Math.min(8, box.rect.h * height * 0.2, (box.rect.w * width - 2) / (characters * 0.6)))}pt`;
    element.append(mark, caption);
  } else {
    const status = document.createElement('span');
    status.className = 'print-pdf-status';
    const state = appearance?.state ?? 'unsigned';
    const caption = appearance?.caption;
    status.textContent = `${label(state)}${caption ? `: ${caption}` : ''}`;
    status.style.fontSize = `${Math.max(1, Math.min(8, box.rect.h * height * 0.2))}pt`;
    element.appendChild(status);
  }
  page.appendChild(element);
}

/**
 * Prepare all PDF pages for the shell's print dialog without executing document
 * code. The caller supplies only verified, decrypted marks as `signed`; absent
 * appearances are unsigned, and withheld or unverified ones never draw a mark.
 * On success the hidden print root is attached and ready for `window.print()`.
 * The caller owns `afterprint` and must call `dispose()` when it finishes.
 */
export async function renderPdfPrint(input: {
  readonly content: RelicContent;
  readonly boxes: readonly SigningBox[];
  readonly appearance?: (signer: number) => SigningBoxAppearance | undefined;
  readonly summary?: SigningPrintSummary;
  readonly signal?: AbortSignal;
}): Promise<PdfPrintJob> {
  const root = document.createElement('div');
  root.className = 'print-root print-pdf-root';
  const style = document.createElement('style');
  style.textContent = PRINT_CSS;
  root.appendChild(style);
  const urls: string[] = [];
  const sizes: { width: number; height: number }[] = [];
  let attached = false;
  const { promise: cancelled, reject: rejectCancelled } =
    Promise.withResolvers<never>();
  void cancelled.catch(() => undefined);
  const abortError = (): DOMException =>
    new DOMException('The operation was aborted.', 'AbortError');
  const checkAbort = (): void => {
    if (input.signal?.aborted) throw abortError();
  };
  const wait = async <T>(pending: Promise<T>): Promise<T> => {
    checkAbort();
    const value = await Promise.race([pending, cancelled]);
    checkAbort();
    return value;
  };
  const onAbort = (): void => {
    dispose();
    rejectCancelled(abortError());
  };
  const dispose = (): void => {
    input.signal?.removeEventListener('abort', onAbort);
    if (attached) {
      root.remove();
      attached = false;
      if (!document.querySelector('.print-root'))
        document.documentElement.classList.remove('printing');
    }
    for (const url of urls.splice(0)) URL.revokeObjectURL(url);
  };
  input.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    checkAbort();
    GlobalWorkerOptions.workerSrc = '/assets/pdf.worker.js';
    const { task, failure } = await openPrintPdf(input.content, wait);
    try {
      const pdf = await wait(Promise.race([task.promise, failure]));
      if (!Number.isInteger(pdf.numPages) || pdf.numPages < 1)
        throw new Error('The PDF has no pages to print.');
      if (!input.boxes.every((box) => validBox(box, pdf.numPages)))
        throw new Error('A signature box is outside the PDF.');
      const appearances = new Map<number, SigningBoxAppearance | undefined>();
      const boxesByPage = new Map<
        number,
        { box: SigningBox; appearance: SigningBoxAppearance | undefined }[]
      >();
      for (const box of input.boxes) {
        if (!appearances.has(box.signer))
          appearances.set(box.signer, input.appearance?.(box.signer));
        const boxes = boxesByPage.get(box.page) ?? [];
        boxes.push({ box, appearance: appearances.get(box.signer) });
        boxesByPage.set(box.page, boxes);
      }

      for (let number = 1; number <= pdf.numPages; number++) {
        const page = await wait(Promise.race([pdf.getPage(number), failure]));
        // PDF.js applies the page's rotation to both displayed viewports.
        const points = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: PRINT_SCALE });
        if (
          !Number.isFinite(points.width) ||
          !Number.isFinite(points.height) ||
          points.width <= 0 ||
          points.height <= 0
        )
          throw new Error('The PDF page has an invalid size.');
        sizes.push({ width: points.width, height: points.height });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const context = canvas.getContext('2d');
        if (!context) throw new Error('The PDF page canvas is unavailable.');
        const rendering = page.render({
          canvas,
          canvasContext: context,
          viewport,
        });
        let rendered = false;
        try {
          await wait(Promise.race([rendering.promise, failure]));
          rendered = true;
          const blob = await wait(toPng(canvas));
          const url = URL.createObjectURL(blob);
          urls.push(url);
          const image = document.createElement('img');
          image.className = 'print-pdf-image';
          image.alt = '';
          image.src = url;
          await wait(image.decode());
          const sheet = document.createElement('section');
          sheet.className = 'print-pdf-page';
          sheet.dataset['page'] = String(number);
          sheet.style.width = `${points.width}pt`;
          sheet.style.height = `${points.height}pt`;
          sheet.appendChild(image);
          for (const { box, appearance } of boxesByPage.get(number) ?? [])
            appendBox(sheet, box, points.width, points.height, appearance);
          root.appendChild(sheet);
        } finally {
          if (!rendered) rendering.cancel();
          canvas.width = 0;
          canvas.height = 0;
          page.cleanup();
        }
      }
    } finally {
      const destroyed = task.destroy();
      void destroyed.catch(() => undefined);
      if (!input.signal?.aborted) await wait(destroyed);
    }

    const first = sizes[0];
    if (!first) throw new Error('The PDF has no pages to print.');
    if (input.summary) {
      const summary = renderSigningPrintSummary(document, input.summary);
      summary.classList.add('print-pdf-summary');
      summary.style.width = `${first.width}pt`;
      summary.style.minHeight = `${first.height}pt`;
      root.appendChild(summary);
    }
    const last = root.lastElementChild as HTMLElement | null;
    if (last) {
      last.style.breakAfter = 'auto';
      last.style.pageBreakAfter = 'auto';
    }

    // CSSOM keeps the rule's values numeric and avoids treating document data as CSS.
    checkAbort();
    document.body.appendChild(root);
    attached = true;
    const sheet = style.sheet;
    if (!sheet) throw new Error('The PDF print stylesheet is unavailable.');
    sheet.insertRule(
      `@page { size: ${first.width}pt ${first.height}pt; margin: 0; }`,
      sheet.cssRules.length
    );
    const id = ++nextPrintId;
    for (const [index, size] of sizes.entries()) {
      const name = `relic-pdf-${id}-${index + 1}`;
      sheet.insertRule(
        `@page ${name} { size: ${size.width}pt ${size.height}pt; margin: 0; }`,
        sheet.cssRules.length
      );
      const page = root.querySelector<HTMLElement>(
        `.print-pdf-page[data-page="${index + 1}"]`
      );
      page?.style.setProperty('page', name);
      if (index === 0)
        root
          .querySelector<HTMLElement>('.print-pdf-summary')
          ?.style.setProperty('page', name);
      checkAbort();
    }
    document.documentElement.classList.add('printing');
    return { root, pageSize: first, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
