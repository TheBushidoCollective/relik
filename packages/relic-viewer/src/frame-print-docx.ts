import { createSigningLayer, render } from './frame-docx.ts';
import {
  confirmedDocxPrintPlacements,
  isDocxPrintRenderMessage,
  type DocxPrintRenderMessage,
} from './signing/docx-print-protocol.ts';
import {
  isSigningFrameMessage,
  type SigningPlacementResult,
} from './signing/frame-protocol.ts';

// This frame has no HTML/JSX rendering path and never imports code from a
// message. Its only executable code is this bundle and the DOCX renderer.
type PrintState = 'waiting' | 'rendering' | 'prepared' | 'printing' | 'done';
let state: PrintState = 'waiting';
const post = (message: object): void => window.parent.postMessage(message, '*');

function fail(reason: 'render' | 'placement'): void {
  state = 'done';
  post({ type: 'relic:docx-print-failed', reason });
}

function printStyles(root: HTMLElement, summary: string): number {
  const pages = [
    ...root.querySelectorAll<HTMLElement>('.docx-wrapper > section.docx'),
  ];
  const first = pages[0];
  if (!first || pages.length > 2_000) throw new Error('No printable pages');
  for (const page of pages) {
    page.style.zoom = '1';
    page.style.setProperty('--relic-page-zoom', '1');
  }
  const computed = getComputedStyle(first);
  const width = first.offsetWidth;
  const height = Number.parseFloat(computed.minHeight) || first.offsetHeight;
  if (!(width > 0 && height > 0)) throw new Error('Invalid page size');

  const appendix = document.createElement('section');
  appendix.id = 'relic-print-summary';
  appendix.setAttribute('data-relic-page-chrome', '');
  appendix.style.width = `${width}px`;
  appendix.style.minHeight = `${height}px`;
  appendix.textContent = summary;
  root.appendChild(appendix);

  const style = document.createElement('style');
  style.textContent = `
    @media print {
      html, body, #relic-document { margin: 0 !important; padding: 0 !important; }
      .docx-wrapper { display: block !important; margin: 0 !important; padding: 0 !important; background: none !important; }
      .docx-wrapper > section.docx { margin: 0 !important; zoom: 1 !important; box-shadow: none !important; break-after: page; page-break-after: always; }
      #relic-print-summary { box-sizing: border-box; padding: .5in; white-space: pre-wrap; color: #111; background: #fff; font: 12pt/1.4 sans-serif; }
      .relic-docx-signing-layer { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
    }
  `;
  document.head.appendChild(style);
  if (!style.sheet) throw new Error('No print stylesheet');
  style.sheet.insertRule(`@page { size: ${width}px ${height}px; margin: 0; }`);
  return pages.length;
}

async function prepare(message: DocxPrintRenderMessage): Promise<void> {
  try {
    const root = document.createElement('div');
    root.id = 'relic-document';
    document.body.replaceChildren(root);
    const outcome = await render(root, { entries: new Map(message.entries) });
    if (outcome.state !== 'ready') {
      fail('render');
      return;
    }
    const pageCount = printStyles(root, message.summary);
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
    state = 'prepared';
    post({ type: 'relic:docx-print-placements', pageCount, results });
  } catch {
    fail('render');
  }
}

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (event.source !== window.parent) return;
  if (state === 'waiting' && isDocxPrintRenderMessage(event.data)) {
    state = 'rendering';
    void prepare(event.data);
    return;
  }
  if (
    state === 'prepared' &&
    typeof event.data === 'object' &&
    event.data !== null &&
    Object.keys(event.data).length === 1 &&
    'type' in event.data &&
    event.data.type === 'relic:docx-print-go'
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

post({ type: 'relic:docx-print-ready' });
