import type { RelicContent } from '../content.ts';
import { selectDocxParts } from '../document-payload-docx.ts';
import { readDocumentParts } from '../document-route.ts';
import {
  bindFrameChannel,
  createFrameSlot,
  type FrameChannel,
} from '../frame-channel.ts';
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
  const frameUrl = `${new URL(options.usercontentOrigin).origin}/sandbox.html/document`;
  frame.src = frameUrl;
  const mount = createFrameSlot(frame);

  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let channel: FrameChannel | undefined;
  let unsubscribeMessage: (() => void) | undefined;
  let unsubscribeState: (() => void) | undefined;
  let pendingMessages: unknown[] = [];
  const navigationObserver = new MutationObserver(() => {
    finish(new Error('The DOCX print frame navigated before printing.'));
  });
  let stage: 'ready' | 'rendering' | 'prepared' | 'printing' = 'ready';
  let settled = false;
  let livenessTimer: number | undefined;
  const timer = window.setTimeout(
    () => finish(new Error('The DOCX print frame did not become ready.')),
    30_000
  );
  function finish(error?: Error): void {
    if (settled) return;
    settled = true;
    window.clearTimeout(timer);
    window.clearTimeout(livenessTimer);
    navigationObserver.disconnect();
    unsubscribeMessage?.();
    unsubscribeState?.();
    channel?.dispose();
    options.signal?.removeEventListener('abort', onAbort);
    mount.remove();
    if (error) reject(error);
    else resolve();
  }
  function onAbort(): void {
    finish(new DOMException('Printing cancelled', 'AbortError'));
  }
  function onMessage(data: unknown): void {
    if (
      settled ||
      typeof data !== 'object' ||
      data === null ||
      !('type' in data) ||
      !channel
    )
      return;
    if (channel.state === 'suspended') {
      if (
        typeof data.type === 'string' &&
        data.type.startsWith('relic:docx-print-')
      ) {
        if (pendingMessages.length >= 4) {
          finish(
            new Error('The DOCX print frame sent too many pending messages.')
          );
          return;
        }
        pendingMessages.push(data);
      }
      return;
    }
    if (channel.state !== 'bound') return;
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
      if (!channel.post({ type: 'relic:docx-print-go' }))
        finish(new Error('The DOCX print frame navigated before printing.'));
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
  channel = bindFrameChannel({
    frame,
    role: 'print',
    readyType: 'relic:docx-print-ready',
    onBound(bound) {
      if (settled || stage !== 'ready' || bound.state !== 'bound') return;
      stage = 'rendering';
      if (!bound.post(payload, buffers))
        finish(new Error('The DOCX print frame navigated before printing.'));
    },
  });
  unsubscribeMessage = channel.subscribe(onMessage);
  unsubscribeState = channel.onState((state) => {
    if (state === 'revoked') {
      finish(new Error('The DOCX print frame navigated before printing.'));
    } else if (state === 'suspended') {
      // A replaced document cannot answer the liveness probe, even if a
      // print dialog had already cleared the ordinary readiness deadline.
      window.clearTimeout(livenessTimer);
      livenessTimer = window.setTimeout(
        () =>
          finish(new Error('The DOCX print frame navigated before printing.')),
        30_000
      );
    } else if (state === 'bound') {
      window.clearTimeout(livenessTimer);
      const messages = pendingMessages;
      pendingMessages = [];
      for (const message of messages) onMessage(message);
      if (stage === 'printing') window.clearTimeout(timer);
    }
  });
  if (!settled) document.body.appendChild(mount);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted) onAbort();
  if (!settled)
    navigationObserver.observe(frame, {
      attributes: true,
      attributeFilter: ['src', 'srcdoc', 'sandbox'],
    });
  return promise;
}
