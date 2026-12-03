import { type FrameReadyType, isFramePing } from './frame-channel-protocol.ts';

export interface ParentChannel {
  post(message: object, transfer?: Transferable[]): void;
  onMessage(handler: (data: unknown) => void): void;
  announce(): void;
}

/** Create the channel inside the frame so navigation cannot transfer it to a replacement. */
export function openParentChannel(readyType: FrameReadyType): ParentChannel {
  const channel = new MessageChannel();
  const port = channel.port1;
  let handler: ((data: unknown) => void) | undefined;
  let announced = false;

  port.onmessage = (event: MessageEvent<unknown>): void => {
    if (isFramePing(event.data)) {
      port.postMessage({ type: 'relic:frame-pong', nonce: event.data.nonce });
      return;
    }
    handler?.(event.data);
  };

  return {
    post(message, transfer = []) {
      port.postMessage(message, transfer);
    },
    onMessage(next) {
      handler = next;
    },
    announce() {
      if (announced) return;
      announced = true;
      window.parent.postMessage({ type: readyType }, '*', [channel.port2]);
    },
  };
}
