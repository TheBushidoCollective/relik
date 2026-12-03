import { createSigningLayer, render } from './frame-docx.ts';
import { openParentChannel } from './frame-port.ts';
import {
  confirmedDocxPrintPlacements,
  isDocxPrintRenderMessage,
  type DocxPrintRenderMessage,
} from './signing/docx-print-protocol.ts';
import {
  isSigningFrameMessage,
  type SigningPlacementResult,
} from './signing/frame-protocol.ts';
import {
  renderSigningPrintSummary,
  type SigningPrintSummary,
} from './signing/print-summary.ts';

// This frame has no HTML/JSX rendering path and never imports code from a
// message. Its only executable code is this bundle and the DOCX renderer.
type PrintState = 'waiting' | 'rendering' | 'prepared' | 'printing' | 'done';
let state: PrintState = 'waiting';
const channel = openParentChannel('relic:docx-print-ready');
const post = (message: object): void => channel.post(message);

function fail(reason: 'render' | 'placement'): void {
  state = 'done';
  post({ type: 'relic:docx-print-failed', reason });
}

interface PrintPage {
  readonly element: HTMLElement;
  readonly width: number;
  readonly height: number;
}

function printStyles(
  root: HTMLElement,
  pages: readonly PrintPage[],
  summary: SigningPrintSummary
): void {
  const first = pages[0];
  if (!first) throw new Error('No printable pages');
  const rules = pages.map(({ element, width, height }, index) => {
    const name = `relicdocxpage${index}`;
    element.style.setProperty('page', name, 'important');
    return `@page ${name} { size: ${width}px ${height}px; margin: 0; }`;
  });

  const appendix = document.createElement('div');
  appendix.id = 'relic-print-summary';
  appendix.setAttribute('data-relic-page-chrome', '');
  for (const [name, value] of [
    ['all', 'initial'],
    ['display', 'block'],
    ['box-sizing', 'border-box'],
    ['width', `${first.width}px`],
    ['min-height', `${first.height}px`],
    ['page', 'relicdocxsummary'],
    ['color', '#111'],
    ['background', '#fff'],
    ['print-color-adjust', 'exact'],
  ])
    appendix.style.setProperty(name!, value!, 'important');
  const shadow = appendix.attachShadow({ mode: 'open' });
  const summaryStyle = document.createElement('style');
  summaryStyle.textContent = `
    .print-pdf-summary { box-sizing: border-box; padding: 36pt; color: #111; background: #fff; font: 10pt/1.4 sans-serif; direction: ltr; text-transform: none; }
    h1 { margin: 0 0 14pt; font-size: 18pt; }
    p { margin: 0 0 12pt; overflow-wrap: anywhere; }
    ul { margin: 0; padding: 0; list-style: none; }
    li { margin: 0 0 9pt; overflow-wrap: anywhere; break-inside: avoid; }
    li span { display: block; }
  `;
  shadow.append(summaryStyle, renderSigningPrintSummary(document, summary));
  root.appendChild(appendix);

  const style = document.createElement('style');
  style.textContent = `
    ${rules.join('\n')}
    @page relicdocxsummary { size: ${first.width}px ${first.height}px; margin: 0; }
    @media print {
      html, body, #relic-document { margin: 0 !important; padding: 0 !important; }
      .docx-wrapper { display: block !important; margin: 0 !important; padding: 0 !important; background: none !important; }
      .docx-wrapper > section.docx { margin: 0 !important; zoom: 1 !important; box-shadow: none !important; break-after: page; page-break-after: always; }
    }
  `;
  document.head.appendChild(style);
  if (!style.sheet) throw new Error('No print stylesheet');
}
/** An out-of-process frame may receive its render command before its viewport. */
async function waitForViewport(): Promise<void> {
  if (window.innerWidth > 0 && window.innerHeight > 0) return;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const check = (): void => {
    if (window.innerWidth > 0 && window.innerHeight > 0) resolve();
  };
  const observer = new ResizeObserver(check);
  window.addEventListener('resize', check);
  const timer = window.setTimeout(
    () => reject(new Error('Print viewport unavailable')),
    10_000
  );
  observer.observe(document.documentElement);
  try {
    if (window.innerWidth > 0 && window.innerHeight > 0) return;
    await promise;
  } finally {
    observer.disconnect();
    window.removeEventListener('resize', check);
    window.clearTimeout(timer);
  }
}

async function prepare(message: DocxPrintRenderMessage): Promise<void> {
  try {
    await waitForViewport();
    const root = document.createElement('div');
    root.id = 'relic-document';
    document.body.replaceChildren(root);
    const outcome = await render(root, {
      entries: new Map(message.entries),
      post,
    });
    if (outcome.state !== 'ready') {
      fail('render');
      return;
    }
    const elements = [
      ...root.querySelectorAll<HTMLElement>('.docx-wrapper > section.docx'),
    ];
    const pageCount = elements.length;
    if (pageCount === 0 || pageCount > 2_000)
      throw new Error('No printable pages');
    for (const page of elements) {
      page.style.setProperty('zoom', '1', 'important');
      page.style.setProperty('--relic-page-zoom', '1');
    }
    let results: readonly SigningPlacementResult[] = [];
    if (message.layer.boxes.length > 0) {
      const layer = createSigningLayer(root, (value) => {
        if (
          isSigningFrameMessage(value, pageCount, message.layer.boxes.length) &&
          value.type === 'relic:signing-placed'
        )
          results = value.results;
      });
      if (!layer || !layer.handle(message.layer)) {
        fail('placement');
        return;
      }
    }
    if (
      !confirmedDocxPrintPlacements(results, pageCount, message.layer.boxes)
    ) {
      fail('placement');
      return;
    }
    const pages = elements.map((element) => {
      const { width, height } = element.getBoundingClientRect();
      if (
        !(
          Number.isFinite(width) &&
          Number.isFinite(height) &&
          width > 0 &&
          height > 0
        )
      )
        throw new Error('Invalid page size');
      return { element, width, height };
    });
    if (
      results.some(({ page }) => {
        const size = page === null ? undefined : pages[page - 1];
        return (
          size !== undefined && (size.width > 19_200 || size.height > 19_200)
        );
      })
    ) {
      fail('placement');
      return;
    }
    printStyles(root, pages, message.summary);
    state = 'prepared';
    post({ type: 'relic:docx-print-placements', pageCount, results });
  } catch {
    fail('render');
  }
}

channel.onMessage((data: unknown) => {
  if (state === 'waiting' && isDocxPrintRenderMessage(data)) {
    state = 'rendering';
    void prepare(data);
    return;
  }
  if (
    state === 'prepared' &&
    typeof data === 'object' &&
    data !== null &&
    Object.keys(data).length === 1 &&
    'type' in data &&
    data.type === 'relic:docx-print-go'
  ) {
    state = 'printing';
    window.addEventListener(
      'afterprint',
      () => {
        if (state !== 'printing') return;
        state = 'done';
        post({ type: 'relic:docx-print-done' });
      },
      { once: true }
    );
    post({ type: 'relic:docx-print-started' });
    try {
      window.print();
    } catch {
      fail('render');
    }
  }
});

channel.announce();
