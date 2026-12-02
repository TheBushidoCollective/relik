import type { RelicContent } from '../content.ts';
import { selectDocxParts } from '../document-payload-docx.ts';
import { readDocumentParts } from '../document-route.ts';
import { FrameHandshake } from '../frame-handshake.ts';
import {
  confirmedDocxPrintPlacements,
  isDocxPrintRenderMessage,
  type DocxPrintRenderMessage,
} from './docx-print-protocol.ts';
import type { SigningFrameBox } from './frame-protocol.ts';
import type { SigningPrintSummary } from './print-summary.ts';

export interface PrintDocxOptions {
  readonly usercontentOrigin: string;
  readonly content: RelicContent;
  /** Marks must have been verified by the signing controller. */
  readonly boxes: readonly SigningFrameBox[];
  readonly summary: SigningPrintSummary;
  readonly signal?: AbortSignal;
}

/**
 * Render a fresh DOCX print frame. An unconfirmed placement refuses the print;
 * aborting the signal removes the frame and cancels its pending operation.
 */
export async function printDocx(options: PrintDocxOptions): Promise<void> {
  const selection = await readDocumentParts(
    options.content,
    'docx',
    selectDocxParts,
    options.signal
  );
  if (selection.ok === false) throw new Error('This DOCX could not be read.');
  const buffers = selection.buffers;
  if (options.signal?.aborted)
    throw new DOMException('Printing cancelled', 'AbortError');
  const payload: DocxPrintRenderMessage = {
    type: 'relic:docx-print-render',
    entries: selection.entries,
    layer: {
      type: 'relic:signing-layer',
      generation: 0,
      editable: false,
      signer: 0,
      boxes: options.boxes,
    },
    summary: options.summary,
  };
  if (!isDocxPrintRenderMessage(payload))
    throw new Error('The DOCX print data is invalid or too large.');
  const frame = document.createElement('iframe');
  frame.title = 'Document print';
  frame.setAttribute('aria-hidden', 'true');
  frame.setAttribute('sandbox', 'allow-scripts allow-modals');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.tabIndex = -1;
  // It must have a real viewport for pagination, but never receive input.
  frame.style.cssText =
    'position:fixed;top:0;left:-200vw;width:1200px;height:900px;border:0;pointer-events:none;';
  frame.src = `${new URL(options.usercontentOrigin).origin}/sandbox.html/document`;

  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const handshake = new FrameHandshake();
  let stage: 'ready' | 'rendering' | 'prepared' | 'printing' = 'ready';
  let settled = false;
  const timer = window.setTimeout(
    () => finish(new Error('The DOCX print frame did not become ready.')),
    30_000
  );
  function finish(error?: Error): void {
    if (settled) return;
    settled = true;
    window.clearTimeout(timer);
    window.removeEventListener('message', onMessage);
    frame.removeEventListener('load', onLoad);
    options.signal?.removeEventListener('abort', onAbort);
    frame.remove();
    if (error) reject(error);
    else resolve();
  }
  function onAbort(): void {
    finish(new DOMException('Printing cancelled', 'AbortError'));
  }
  function onLoad(): void {
    handshake.onLoad();
    if (handshake.navigated)
      finish(new Error('The DOCX print frame navigated before printing.'));
  }
  function onMessage(event: MessageEvent<unknown>): void {
    if (
      event.source !== frame.contentWindow ||
      event.origin !== 'null' ||
      typeof event.data !== 'object' ||
      event.data === null ||
      !('type' in event.data)
    )
      return;
    const data = event.data;
    if (data.type === 'relic:docx-print-ready' && stage === 'ready') {
      if (!handshake.onReady()) return;
      stage = 'rendering';
      frame.contentWindow?.postMessage(payload, '*', buffers);
      return;
    }
    if (!handshake.rendered || !handshake.canPost()) return;
    if (data.type === 'relic:docx-print-failed') {
      const placement = 'reason' in data && data.reason === 'placement';
      finish(
        new Error(
          placement
            ? 'A signature box could not be matched to the document. Printing was cancelled so no signature is shown at an unconfirmed position.'
            : 'The DOCX could not be prepared for printing.'
        )
      );
    } else if (
      data.type === 'relic:docx-print-placements' &&
      stage === 'rendering' &&
      'results' in data &&
      'pageCount' in data &&
      typeof data.pageCount === 'number'
    ) {
      if (
        !confirmedDocxPrintPlacements(
          data.results,
          data.pageCount,
          options.boxes
        )
      ) {
        finish(
          new Error(
            'A signature box could not be matched to the document. Printing was cancelled so no signature is shown at an unconfirmed position.'
          )
        );
        return;
      }
      stage = 'prepared';
      frame.contentWindow?.postMessage({ type: 'relic:docx-print-go' }, '*');
    } else if (
      data.type === 'relic:docx-print-started' &&
      stage === 'prepared'
    ) {
      stage = 'printing';
      // A person may leave the print dialog open. Its afterprint event, or
      // an abort from the caller, owns the frame's remaining lifetime.
      window.clearTimeout(timer);
    } else if (data.type === 'relic:docx-print-done' && stage === 'printing') {
      finish();
    }
  }
  window.addEventListener('message', onMessage);
  frame.addEventListener('load', onLoad);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  document.body.appendChild(frame);
  if (options.signal?.aborted) onAbort();
  return promise;
}
