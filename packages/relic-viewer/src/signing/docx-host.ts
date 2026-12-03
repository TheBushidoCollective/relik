import type { AnchoredSigningBox } from '@relic/format/signing';
import {
  frameChannel,
  type FrameChannel,
  type FrameChannelState,
} from '../frame-channel.ts';
import {
  isSigningFrameMessage,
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
const placementEpochs = new WeakMap<FrameChannel, number>();

/** Connect only to the currently mounted, ready DOCX frame. */
export function mountDocxSigningHost(input: {
  readonly stage: HTMLElement;
  readonly editable: boolean;
  readonly signer: () => number;
  readonly generation: () => number;
  readonly boxes: () => readonly SigningFrameBox[];
  /** Fires when the bound renderer is revoked after navigation. */
  readonly onNavigation?: () => void;
  /** Refresh controls when liveness is suspended or restored. */
  readonly onAvailabilityChange?: (state: FrameChannelState) => void;
  /** The current renderer must issue a new placement confirmation. */
  readonly onPlacementInvalidated?: () => void;
  readonly onMessage: (
    message: SigningFrameMessage,
    channel: FrameChannel
  ) => void;
}): DocxSigningHost {
  let pageCount = 0;
  let frame: HTMLIFrameElement | null = null;
  let channel: FrameChannel | undefined;
  let unsubscribeMessage: (() => void) | undefined;
  let unsubscribeState: (() => void) | undefined;
  let pendingPages:
    | Extract<SigningFrameMessage, { type: 'relic:document-pages' }>
    | undefined;
  let placementEpoch: number | undefined;
  let ready = false;
  let disposed = false;
  if (input.editable) {
    editingStages.set(input.stage, (editingStages.get(input.stage) ?? 0) + 1);
  }
  const currentDocument = (): boolean => {
    const root = input.stage.querySelector<HTMLElement>('.doc-document');
    return (
      frame !== null &&
      root?.dataset['renderState'] === 'ready' &&
      root.querySelector<HTMLIFrameElement>('iframe') === frame &&
      channel !== undefined &&
      frameChannel(frame) === channel &&
      channel.role === 'docx'
    );
  };
  const usable = (): boolean =>
    !disposed &&
    (input.editable || (editingStages.get(input.stage) ?? 0) === 0) &&
    ready &&
    currentDocument() &&
    channel?.state === 'bound' &&
    placementEpoch !== undefined &&
    placementEpochs.get(channel) === placementEpoch;
  const send = (message: SigningParentMessage): void => {
    if (usable()) channel?.post(message);
  };
  const onMessage = (data: unknown): void => {
    if (!input.editable && (editingStages.get(input.stage) ?? 0) > 0) return;
    if (!ready || !currentDocument() || !channel) return;
    if (channel.state === 'suspended') {
      // Retain page metadata until the same document proves it is alive.
      if (
        isSigningFrameMessage(data, pageCount, input.boxes().length) &&
        data.type === 'relic:document-pages'
      )
        pendingPages = data;
      return;
    }
    if (!usable()) return;
    if (!isSigningFrameMessage(data, pageCount, input.boxes().length)) {
      // A removed box may no longer fit the current count, so the normal
      // protocol guard rejects the stale reply before the composer can resync.
      if (
        input.editable &&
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
    if (
      data.type === 'relic:signing-placed' &&
      data.placementEpoch !== placementEpoch
    )
      return;
    if (data.type === 'relic:document-pages') pageCount = data.count;
    input.onMessage(data, channel);
  };
  const update = (): void => {
    if (disposed) return;
    const documentRoot =
      input.stage.querySelector<HTMLElement>('.doc-document');
    const next =
      documentRoot?.querySelector<HTMLIFrameElement>('iframe') ?? null;
    const nextChannel = next ? frameChannel(next) : undefined;
    if (next !== frame || nextChannel !== channel) {
      unsubscribeMessage?.();
      unsubscribeState?.();
      frame = next;
      channel = nextChannel;
      pageCount = 0;
      pendingPages = undefined;
      placementEpoch = undefined;
      ready = false;
      if (channel?.role === 'docx') {
        unsubscribeMessage = channel.subscribe(onMessage);
        unsubscribeState = channel.onState((state) => {
          if (state === 'revoked') {
            placementEpoch = undefined;
            ready = false;
            pageCount = 0;
            pendingPages = undefined;
            input.onNavigation?.();
          } else if (state === 'suspended') {
            placementEpoch = undefined;
          } else if (state === 'bound') {
            update();
            if (pendingPages && usable() && channel) {
              const pages = pendingPages;
              pendingPages = undefined;
              pageCount = pages.count;
              input.onMessage(pages, channel);
            }
          }
          input.onAvailabilityChange?.(state);
        });
      } else {
        unsubscribeMessage = undefined;
        unsubscribeState = undefined;
      }
    }
    if (!input.editable && (editingStages.get(input.stage) ?? 0) > 0) return;
    if (!currentDocument() || channel?.state !== 'bound') {
      if (documentRoot?.dataset['renderState'] !== 'ready') ready = false;
      return;
    }
    if (
      placementEpoch === undefined ||
      placementEpoch !== placementEpochs.get(channel)
    ) {
      placementEpoch = (placementEpochs.get(channel) ?? 0) + 1;
      placementEpochs.set(channel, placementEpoch);
      input.onPlacementInvalidated?.();
    }
    ready = true;
    send({
      type: 'relic:signing-layer',
      generation: input.generation(),
      placementEpoch,
      editable: input.editable,
      signer: Math.max(0, input.signer()),
      boxes: input.boxes(),
    });
    send({ type: 'relic:signing-arm', armed: input.editable });
  };
  const onReady = (event: Event): void => {
    if ((event as CustomEvent<unknown>).detail === 'ready') update();
  };
  input.stage.addEventListener('relic:render-state', onReady);
  input.stage.addEventListener('relic:signing-refresh', update);
  const observer = new MutationObserver(update);
  observer.observe(input.stage, { childList: true, subtree: true });
  update();
  return {
    update,
    send,
    canUse(current) {
      return frame === current && usable();
    },
    dispose() {
      if (disposed) return;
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
      disposed = true;
      unsubscribeMessage?.();
      unsubscribeState?.();
      observer.disconnect();
      input.stage.removeEventListener('relic:render-state', onReady);
      input.stage.removeEventListener('relic:signing-refresh', update);
    },
  };
}

/** A frame box created by an authoring interaction is always anchored. */
export type DocxBox = AnchoredSigningBox;
