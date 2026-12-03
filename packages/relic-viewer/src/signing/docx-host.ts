import type { AnchoredSigningBox } from '@relic/format/signing';
import { frameCanPost } from '../frame-handshake.ts';
import {
  isSigningFrameEvent,
  type SigningFrameBox,
  type SigningFrameMessage,
  type SigningParentMessage,
} from './frame-protocol.ts';

export interface DocxSigningHost {
  update(): void;
  send(message: SigningParentMessage): void;
  canUse(frame: HTMLIFrameElement): boolean;
  dispose(): void;
}
const editingStages = new WeakMap<HTMLElement, number>();

/** Connect only to the currently mounted, ready DOCX frame. */
export function mountDocxSigningHost(input: {
  readonly stage: HTMLElement;
  readonly editable: boolean;
  readonly signer: () => number;
  readonly generation: () => number;
  readonly boxes: () => readonly SigningFrameBox[];
  /** Fires when a ready frame loads a different document. */
  readonly onNavigation?: () => void;
  readonly onMessage: (message: SigningFrameMessage, source: Window) => void;
}): DocxSigningHost {
  let pageCount = 0;
  let seenRenderReady = false;
  let frame: HTMLIFrameElement | null = null;
  let rejectedFrame: HTMLIFrameElement | null = null;
  let ready = false;
  let disposed = false;
  if (input.editable) {
    editingStages.set(input.stage, (editingStages.get(input.stage) ?? 0) + 1);
  }
  const onLoad = (): void => {
    // This host may attach after the shim's first load, so a load after
    // readiness is a navigation even when the browsing-context Window persists.
    if ((!ready && !seenRenderReady) || frame === null || disposed) return;
    rejectedFrame = frame;
    ready = false;
    pageCount = 0;
    input.onNavigation?.();
  };
  const send = (message: SigningParentMessage): void => {
    if (ready && frame && frameCanPost(frame))
      frame.contentWindow?.postMessage(message, '*');
  };
  const update = (): void => {
    if (disposed) return;
    if (!input.editable && (editingStages.get(input.stage) ?? 0) > 0) return;
    const documentRoot =
      input.stage.querySelector<HTMLElement>('.doc-document');
    const next =
      documentRoot?.querySelector<HTMLIFrameElement>('iframe') ?? null;
    if (next !== frame) {
      frame?.removeEventListener('load', onLoad);
      rejectedFrame = null;
      frame = next;
      frame?.addEventListener('load', onLoad);
      seenRenderReady = false;
      pageCount = 0;
      ready = false;
    }
    if (
      !frame ||
      !frameCanPost(frame) ||
      rejectedFrame === frame ||
      documentRoot?.dataset['renderState'] !== 'ready'
    )
      return;
    ready = true;
    send({
      type: 'relic:signing-layer',
      generation: input.generation(),
      editable: input.editable,
      signer: Math.max(0, input.signer()),
      boxes: input.boxes(),
    });
    send({ type: 'relic:signing-arm', armed: input.editable });
  };
  const onMessage = (event: MessageEvent<unknown>): void => {
    if (!input.editable && (editingStages.get(input.stage) ?? 0) > 0) return;
    const source = frame?.contentWindow ?? null;
    if (
      source === null ||
      frame === null ||
      !frameCanPost(frame) ||
      !isSigningFrameEvent(
        event,
        source,
        ready,
        pageCount,
        input.boxes().length
      )
    ) {
      // A removed box may no longer fit the current count, so the normal
      // protocol guard rejects the stale reply before the composer can resync.
      const data: unknown = event.data;
      if (
        source !== null &&
        source === event.source &&
        input.editable &&
        frame !== null &&
        frameCanPost(frame) &&
        ready &&
        typeof data === 'object' &&
        data !== null &&
        'type' in data &&
        (data.type === 'relic:signing-box-drawn' ||
          data.type === 'relic:signing-box-changed') &&
        'generation' in data &&
        typeof data.generation === 'number' &&
        Number.isSafeInteger(data.generation) &&
        data.generation >= 0 &&
        data.generation !== input.generation()
      )
        update();
      return;
    }
    if (event.data.type === 'relic:document-pages')
      pageCount = event.data.count;
    input.onMessage(event.data, source);
  };
  const onReady = (event: Event): void => {
    if ((event as CustomEvent<unknown>).detail !== 'ready') return;
    update();
    seenRenderReady = true;
  };
  window.addEventListener('message', onMessage);
  input.stage.addEventListener('relic:render-state', onReady);
  input.stage.addEventListener('relic:signing-refresh', update);
  const observer = new MutationObserver(update);
  observer.observe(input.stage, { childList: true, subtree: true });
  update();
  return {
    update,
    send,
    canUse(current) {
      return !disposed && ready && frame === current && frameCanPost(current);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (input.editable) {
        const remaining = (editingStages.get(input.stage) ?? 1) - 1;
        if (remaining > 0) editingStages.set(input.stage, remaining);
        else editingStages.delete(input.stage);
      }
      if (input.editable || (editingStages.get(input.stage) ?? 0) === 0) {
        send({ type: 'relic:signing-arm', armed: false });
        send({
          type: 'relic:signing-layer',
          generation: input.generation(),
          editable: false,
          signer: 0,
          boxes: [],
        });
      }
      frame?.removeEventListener('load', onLoad);
      observer.disconnect();
      window.removeEventListener('message', onMessage);
      input.stage.removeEventListener('relic:render-state', onReady);
      input.stage.removeEventListener('relic:signing-refresh', update);
    },
  };
}

/** A frame box created by an authoring interaction is always anchored. */
export type DocxBox = AnchoredSigningBox;
