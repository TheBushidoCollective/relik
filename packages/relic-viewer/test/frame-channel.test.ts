import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  isFramePing,
  isFramePong,
  isFrameReadyType,
} from '../src/frame-channel-protocol.ts';
import {
  bindFrameChannel,
  type FrameChannel,
  type FrameChannelState,
  frameChannel,
  type FramePort,
} from '../src/frame-channel.ts';
import { openParentChannel } from '../src/frame-port.ts';

class FakePort implements FramePort {
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  readonly sent: { message: unknown; transfer: Transferable[] | undefined }[] =
    [];
  closed = 0;

  postMessage(message: unknown, transfer?: Transferable[]): void {
    this.sent.push({ message, transfer });
  }

  close(): void {
    this.closed++;
  }

  receive(data: unknown): void {
    this.onmessage?.({ data });
  }
}

let originalWindow: PropertyDescriptor | undefined;
let host: EventTarget;
const channels: FrameChannel[] = [];

beforeEach(() => {
  originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  host = new EventTarget();
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: host,
  });
});

afterEach(() => {
  for (const channel of channels.splice(0)) channel.dispose();
  if (originalWindow)
    Object.defineProperty(globalThis, 'window', originalWindow);
  else Reflect.deleteProperty(globalThis, 'window');
});

function fixture() {
  const source = {};
  const frame = new EventTarget() as HTMLIFrameElement;
  Object.defineProperty(frame, 'contentWindow', { value: source });
  const bound: FrameChannel[] = [];
  const channel = bindFrameChannel({
    frame,
    role: 'docx',
    readyType: 'relic:sandbox-ready',
    onBound: (current) => bound.push(current),
  });
  channels.push(channel);
  const states: FrameChannelState[] = [];
  channel.onState((state) => states.push(state));
  const send = (
    data: unknown,
    ports: readonly FakePort[] = [],
    options: { source?: unknown; origin?: string } = {}
  ) => {
    const event = new Event('message');
    Object.assign(event, {
      data,
      ports,
      origin: options.origin ?? 'null',
      source: 'source' in options ? options.source : source,
    });
    host.dispatchEvent(event);
  };
  const load = () => frame.dispatchEvent(new Event('load'));
  return { bound, channel, frame, load, send, source, states };
}

describe('frame channel protocol', () => {
  test('accepts only exact ready types and plain nonce messages', () => {
    expect(isFrameReadyType('relic:sandbox-ready')).toBe(true);
    expect(isFrameReadyType('relic:docx-print-ready')).toBe(true);
    expect(isFrameReadyType('relic:frame-ping')).toBe(false);
    expect(isFramePing({ type: 'relic:frame-ping', nonce: 1 })).toBe(true);
    expect(isFramePong({ type: 'relic:frame-pong', nonce: 2 })).toBe(true);
    for (const nonce of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN]) {
      expect(isFramePing({ type: 'relic:frame-ping', nonce })).toBe(false);
      expect(isFramePong({ type: 'relic:frame-pong', nonce })).toBe(false);
    }
    expect(isFramePing({ type: 'relic:frame-ping', nonce: 1, extra: 0 })).toBe(
      false
    );
    expect(isFramePong({ type: 'relic:frame-pong', nonce: 1, extra: 0 })).toBe(
      false
    );
    expect(
      isFramePing(Object.assign([], { type: 'relic:frame-ping', nonce: 1 }))
    ).toBe(false);
  });
});

describe('host frame channel', () => {
  test('ignores unrelated senders and malformed ready messages', () => {
    const { channel, send, bound } = fixture();
    const port = new FakePort();
    const ready = { type: 'relic:sandbox-ready' };
    send(ready, [port], { source: {} });
    send(ready, [port], { source: null });
    send({ ...ready, extra: true }, [port]);
    send({ type: 'relic:other' }, [port]);
    send(['relic:sandbox-ready'], [port]);
    expect(channel.state).toBe('waiting');
    expect(bound).toEqual([]);
    expect(channel.post({ type: 'secret' })).toBe(false);
    expect(port.sent).toEqual([]);
  });

  test('rejects nonopaque origin and zero or multiple ports without binding', () => {
    const { channel, send, bound } = fixture();
    const wrongOrigin = new FakePort();
    const first = new FakePort();
    const second = new FakePort();
    const ready = { type: 'relic:sandbox-ready' };
    send(ready, [wrongOrigin], { origin: 'https://example.test' });
    send(ready);
    send(ready, [first, second]);
    expect(wrongOrigin.closed).toBe(1);
    expect(first.closed).toBe(1);
    expect(second.closed).toBe(1);
    expect(channel.state).toBe('waiting');
    expect(bound).toEqual([]);
    const valid = new FakePort();
    send(ready, [valid]);
    expect(channel.state).toBe('waiting');
    expect(bound).toEqual([]);
    expect(valid.sent[0]?.message).toEqual({
      type: 'relic:frame-ping',
      nonce: 1,
    });
    valid.receive({ type: 'relic:frame-pong', nonce: 1 });
    expect(channel.state).toBe('bound');
    expect(bound).toEqual([channel]);
  });

  test('a load during initial challenge requires a fresh pong', () => {
    const { channel, send, load, bound } = fixture();
    const port = new FakePort();
    const received: unknown[] = [];
    channel.subscribe((data) => received.push(data));
    send({ type: 'relic:sandbox-ready' }, [port]);
    expect(channel.state).toBe('waiting');
    expect(channel.post({ type: 'payload' })).toBe(false);
    load();
    expect(port.sent.map((entry) => entry.message)).toEqual([
      { type: 'relic:frame-ping', nonce: 1 },
      { type: 'relic:frame-ping', nonce: 2 },
    ]);
    port.receive({ type: 'relic:frame-pong', nonce: 1 });
    port.receive({ type: 'untrusted-before-bind' });
    expect(channel.state).toBe('waiting');
    expect(bound).toEqual([]);
    expect(received).toEqual([]);
    port.receive({ type: 'relic:frame-pong', nonce: 2 });
    expect(channel.state).toBe('bound');
    expect(bound).toEqual([channel]);
  });

  test('a delayed ready from a closed peer cannot announce readiness', async () => {
    const { channel, send, load, bound } = fixture();
    load();
    const peer = new MessageChannel();
    peer.port2.close();
    send({ type: 'relic:sandbox-ready' }, [peer.port1 as unknown as FakePort]);
    expect(channel.state).toBe('waiting');
    expect(channel.post({ type: 'payload' })).toBe(false);
    const barrier = new MessageChannel();
    const progressed = Promise.withResolvers<void>();
    barrier.port1.onmessage = () => progressed.resolve();
    barrier.port2.postMessage('event-loop progressed');
    try {
      await progressed.promise;
      expect(channel.state).toBe('waiting');
      expect(bound).toEqual([]);
      expect(channel.post({ type: 'payload' })).toBe(false);
    } finally {
      barrier.port1.close();
      barrier.port2.close();
    }
  });

  test('revokes a valid ready for the wrong shim role', () => {
    const { channel, frame, send, bound, states } = fixture();
    const port = new FakePort();
    send({ type: 'relic:docx-print-ready' }, [port]);
    expect(port.closed).toBe(1);
    expect(channel.state).toBe('revoked');
    expect(states).toEqual(['revoked']);
    expect(bound).toEqual([]);
    expect(frameChannel(frame)).toBe(channel);
    expect(channel.post({ type: 'secret' })).toBe(false);
    channel.dispose();
    expect(frameChannel(frame)).toBeUndefined();
  });

  for (const suspended of [false, true]) {
    test(`a second ready revokes ${suspended ? 'suspended' : 'bound'} channel and closes both ports`, () => {
      const { channel, frame, send, load, states, bound } = fixture();
      const original = new FakePort();
      const replacement = new FakePort();
      send({ type: 'relic:sandbox-ready' }, [original]);
      original.receive({ type: 'relic:frame-pong', nonce: 1 });
      if (suspended) load();
      send({ type: 'relic:docx-print-ready' }, [replacement]);
      expect(channel.state).toBe('revoked');
      expect(original.closed).toBe(1);
      expect(replacement.closed).toBe(1);
      expect(frameChannel(frame)).toBe(channel);
      expect(bound).toEqual([channel]);
      expect(states.filter((state) => state === 'revoked')).toEqual([
        'revoked',
      ]);
      expect(channel.post({ type: 'secret' })).toBe(false);
      send({ type: 'relic:sandbox-ready' }, [new FakePort()]);
      load();
      expect(channel.state).toBe('revoked');
    });
  }

  test('a second ready without a port revokes the provisional binding', () => {
    const { channel, send } = fixture();
    const original = new FakePort();
    send({ type: 'relic:sandbox-ready' }, [original]);
    send({ type: 'relic:sandbox-ready' }, [], { origin: 'https://other.test' });
    expect(channel.state).toBe('revoked');
    expect(original.closed).toBe(1);
  });

  test('pings each load, ignores stale pongs, and permits traffic while suspended', () => {
    const { channel, send, load, states, bound } = fixture();
    const port = new FakePort();
    const received: unknown[] = [];
    const unsubscribe = channel.subscribe((data) => received.push(data));
    load();
    expect(channel.state).toBe('waiting');
    send({ type: 'relic:sandbox-ready' }, [port]);
    expect(bound).toEqual([]);
    expect(port.sent[0]?.message).toEqual({
      type: 'relic:frame-ping',
      nonce: 1,
    });
    port.receive({ type: 'relic:frame-pong', nonce: 1 });
    expect(bound).toEqual([channel]);
    port.sent.length = 0;
    load();
    expect(channel.state).toBe('suspended');
    expect(port.sent[0]?.message).toEqual({
      type: 'relic:frame-ping',
      nonce: 2,
    });
    load();
    expect(port.sent[1]?.message).toEqual({
      type: 'relic:frame-ping',
      nonce: 3,
    });
    port.receive({ type: 'relic:frame-pong', nonce: 2 });
    expect(channel.state).toBe('suspended');
    const payload = { type: 'document-state' };
    port.receive(payload);
    expect(channel.post({ type: 'repaint' })).toBe(true);
    expect(received).toEqual([payload]);
    port.receive({ type: 'relic:frame-pong', nonce: 3 });
    expect(channel.state).toBe('bound');
    expect(states).toEqual(['bound', 'suspended', 'bound']);
    expect(received).toEqual([payload]);
    unsubscribe();
    port.receive({ type: 'later' });
    expect(received).toEqual([payload]);
  });

  test('forwards only port traffic and unregisters on disposal', () => {
    const { channel, frame, send, states } = fixture();
    const port = new FakePort();
    const received: unknown[] = [];
    channel.subscribe((data) => received.push(data));
    send({ type: 'relic:sandbox-ready' }, [port]);
    port.receive({ type: 'relic:frame-pong', nonce: 1 });
    send({ type: 'untrusted-window-message' });
    port.receive({ type: 'trusted-port-message' });
    const buffer = new ArrayBuffer(1);
    expect(channel.post({ type: 'render' }, [buffer])).toBe(true);
    expect(port.sent).toEqual([
      { message: { type: 'relic:frame-ping', nonce: 1 }, transfer: undefined },
      { message: { type: 'render' }, transfer: [buffer] },
    ]);
    expect(received).toEqual([{ type: 'trusted-port-message' }]);
    channel.dispose();
    channel.dispose();
    expect(port.closed).toBe(1);
    expect(states).toEqual(['bound', 'revoked']);
    expect(channel.post({ type: 'render' })).toBe(false);
    expect(frameChannel(frame)).toBeUndefined();
  });
});

test('host and child exchange data through a real channel across a load ping', async () => {
  const { channel, load, source } = fixture();
  Object.defineProperty(host, 'parent', {
    value: {
      postMessage(data: unknown, _target: string, ports: Transferable[]) {
        const event = new Event('message');
        Object.assign(event, { data, ports, source, origin: 'null' });
        host.dispatchEvent(event);
      },
    },
  });
  const child = openParentChannel('relic:sandbox-ready');
  const childReceived = Promise.withResolvers<unknown>();
  const initialBound = Promise.withResolvers<void>();
  const hostReceived = Promise.withResolvers<unknown>();
  const rebound = Promise.withResolvers<void>();
  let suspended = false;
  channel.onState((state) => {
    if (state === 'suspended') suspended = true;
    if (state === 'bound') {
      if (suspended) rebound.resolve();
      else initialBound.resolve();
    }
  });
  channel.subscribe(hostReceived.resolve);
  child.onMessage(childReceived.resolve);
  child.announce();
  expect(channel.state).toBe('waiting');
  await initialBound.promise;
  expect(channel.state).toBe('bound');
  load();
  expect(channel.state).toBe('suspended');
  expect(channel.post({ type: 'render' })).toBe(true);
  child.post({ type: 'placement' });
  expect(await childReceived.promise).toEqual({ type: 'render' });
  expect(await hostReceived.promise).toEqual({ type: 'placement' });
  await rebound.promise;
  expect(channel.state).toBe('bound');
  channel.dispose();
});

test('a replaced port method is never handed the frame port', () => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { parent: { postMessage() {} } },
  });
  const child = openParentChannel('relic:sandbox-ready');
  const native = MessagePort.prototype.postMessage;
  const taken: unknown[] = [];
  MessagePort.prototype.postMessage = function (this: MessagePort) {
    taken.push(this);
  };
  try {
    child.post({ type: 'child-message' });
  } finally {
    MessagePort.prototype.postMessage = native;
  }
  expect(taken).toEqual([]);
});

test('child announces one port and answers pings without forwarding them', async () => {
  const announcements: {
    message: unknown;
    target: string;
    ports: Transferable[];
  }[] = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      parent: {
        postMessage(message: unknown, target: string, ports: Transferable[]) {
          announcements.push({ message, target, ports });
        },
      },
    },
  });
  const child = openParentChannel('relic:docx-print-ready');
  const incoming: unknown[] = [];
  child.onMessage((data) => incoming.push(data));
  child.announce();
  child.announce();
  expect(announcements).toHaveLength(1);
  expect(announcements[0]?.message).toEqual({ type: 'relic:docx-print-ready' });
  expect(announcements[0]?.target).toBe('*');
  expect(announcements[0]?.ports).toHaveLength(1);
  const peer = announcements[0]!.ports[0] as MessagePort;
  const pong = Promise.withResolvers<void>();
  const outgoing: unknown[] = [];
  peer.onmessage = (event: MessageEvent<unknown>) => {
    outgoing.push(event.data);
    if (isFramePong(event.data)) pong.resolve();
  };
  try {
    child.post({ type: 'child-message' });
    peer.postMessage({ type: 'host-message' });
    peer.postMessage({ type: 'relic:frame-ping', nonce: 42 });
    await pong.promise;
    expect(incoming).toEqual([{ type: 'host-message' }]);
    expect(outgoing).toEqual([
      { type: 'child-message' },
      { type: 'relic:frame-pong', nonce: 42 },
    ]);
  } finally {
    peer.close();
  }
});
