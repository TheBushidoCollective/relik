import {
  type FrameReadyType,
  isFramePong,
  isFrameReadyType,
} from './frame-channel-protocol.ts';

export type FrameRole =
  | 'author'
  | 'docx'
  | 'epub'
  | 'compare'
  | 'print'
  | 'cover';
/**
 * Waiting requires the initial pong; suspended awaits a pong after a load.
 * Bound records the latest acknowledgement, not whether the peer is still
 * alive or the iframe still holds that document. Revoked is terminal.
 */
export type FrameChannelState = 'waiting' | 'bound' | 'suspended' | 'revoked';

/** The host needs only this part of MessagePort; tests can supply a fake. */
export interface FramePort {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  close(): void;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
}

export interface FrameChannel {
  readonly frame: HTMLIFrameElement;
  readonly role: FrameRole;
  readonly state: FrameChannelState;
  /** True means postMessage returned without throwing on the retained port, not that it enqueued or delivered anything. */
  post(message: object, transfer?: Transferable[]): boolean;
  subscribe(listener: (data: unknown) => void): () => void;
  onState(listener: (state: FrameChannelState) => void): () => void;
  dispose(): void;
}

const channels = new WeakMap<HTMLIFrameElement, FrameChannel>();

/** Only a plain, data-free ready message can attempt to bind a frame. */
function readyType(data: unknown): FrameReadyType | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const prototype = Object.getPrototypeOf(data);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const keys = Reflect.ownKeys(data);
  if (keys.length !== 1 || keys[0] !== 'type') return undefined;
  const type = (data as Record<string, unknown>)['type'];
  return isFrameReadyType(type) ? type : undefined;
}

/** Bind once to the port transferred by the frame's own document. */
export function bindFrameChannel(input: {
  readonly frame: HTMLIFrameElement;
  readonly role: FrameRole;
  readonly readyType: FrameReadyType;
  /** Called once after the first matching pong, without requiring a load. */
  readonly onBound: (channel: FrameChannel) => void;
}): FrameChannel {
  const { frame } = input;
  if (channels.has(frame)) throw new Error('Frame already has a channel');
  let state: FrameChannelState = 'waiting';
  let port: FramePort | undefined;
  let nonce = 0;
  let observer: MutationObserver | undefined;
  let seenConnected = frame.isConnected;
  const subscribers = new Set<(data: unknown) => void>();
  const stateListeners = new Set<(state: FrameChannelState) => void>();

  const setState = (next: FrameChannelState): void => {
    if (state === next) return;
    state = next;
    for (const listener of stateListeners) listener(next);
  };

  const revoke = (): void => {
    if (state === 'revoked') return;
    window.removeEventListener('message', onWindowMessage);
    frame.removeEventListener('load', onLoad);
    observer?.disconnect();
    if (port) {
      port.onmessage = null;
      port.close();
      port = undefined;
    }
    setState('revoked');
  };

  const channel: FrameChannel = {
    frame,
    role: input.role,
    get state() {
      if (observer) onFrameMutations(observer.takeRecords());
      return state;
    },
    post(message, transfer = []) {
      if (observer) onFrameMutations(observer.takeRecords());
      if ((state !== 'bound' && state !== 'suspended') || !port) return false;
      port.postMessage(message, transfer);
      return true;
    },
    subscribe(listener) {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    onState(listener) {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    dispose() {
      revoke();
      if (channels.get(frame) === channel) channels.delete(frame);
      subscribers.clear();
      stateListeners.clear();
    },
  };

  const onPortMessage = (event: { readonly data: unknown }): void => {
    if (state === 'revoked' || !port) return;
    if (isFramePong(event.data)) {
      if (event.data.nonce !== nonce) return;
      if (state === 'waiting') {
        setState('bound');
        if (channel.state === 'bound') input.onBound(channel);
      } else if (state === 'suspended') {
        setState('bound');
      }
      return;
    }
    if (state === 'waiting') return;
    for (const listener of subscribers) listener(event.data);
  };

  const challenge = (): void => {
    if (!port || state === 'revoked') return;
    if (nonce === Number.MAX_SAFE_INTEGER) {
      revoke();
      return;
    }
    port.postMessage({ type: 'relic:frame-ping', nonce: ++nonce });
  };
  const onFrameMutations = (records: readonly MutationRecord[]): void => {
    for (const record of records) {
      if (record.type === 'attributes') {
        if (port) {
          revoke();
          return;
        }
        continue;
      }
      for (const removed of record.removedNodes) {
        if (seenConnected && (removed === frame || removed.contains(frame))) {
          revoke();
          return;
        }
      }
      for (const added of record.addedNodes) {
        if (added === frame || added.contains(frame)) {
          if (seenConnected && port) {
            revoke();
            return;
          }
          seenConnected = true;
        }
      }
    }
  };

  const onWindowMessage = (event: MessageEvent<unknown>): void => {
    const source = frame.contentWindow;
    if (source === null || event.source !== source) return;
    const type = readyType(event.data);
    if (type === undefined) return;
    if (observer) {
      onFrameMutations(observer.takeRecords());
      if (channel.state === 'revoked') {
        for (const incoming of event.ports) incoming.close();
        return;
      }
    }
    if (port || state === 'bound' || state === 'suspended') {
      for (const incoming of event.ports) incoming.close();
      revoke();
      return;
    }
    if (state !== 'waiting') return;
    if (event.origin !== 'null' || event.ports.length !== 1) {
      for (const incoming of event.ports) incoming.close();
      return;
    }
    if (type !== input.readyType) {
      event.ports[0]!.close();
      revoke();
      return;
    }
    const incoming = event.ports[0]! as unknown as FramePort;
    incoming.onmessage = onPortMessage;
    port = incoming;
    challenge();
  };

  const onLoad = (): void => {
    if (!port || state === 'revoked') return;
    if (state === 'bound') setState('suspended');
    challenge();
  };

  channels.set(frame, channel);
  window.addEventListener('message', onWindowMessage);
  frame.addEventListener('load', onLoad);
  if (
    typeof MutationObserver === 'function' &&
    typeof Node === 'function' &&
    frame instanceof Node
  ) {
    observer = new MutationObserver(onFrameMutations);
    observer.observe(frame, {
      attributes: true,
      attributeFilter: ['src', 'srcdoc', 'sandbox'],
    });
    observer.observe(frame.ownerDocument, { childList: true, subtree: true });
  }
  return channel;
}

/** The same channel remains registered after revocation until it is disposed. */
export function frameChannel(
  frame: HTMLIFrameElement
): FrameChannel | undefined {
  return channels.get(frame);
}
