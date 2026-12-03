import { afterEach, expect, test } from 'bun:test';
import {
  FRAME_SETTLE_MS,
  FRAME_TIMEOUT_MS,
  renderFrameCover,
} from '../src/cover/frame.ts';
import { frameChannel } from '../src/frame-channel.ts';

type MessageListener = (event: MessageEvent) => void;

class FakeElement {
  className = '';
  readonly children: FakeElement[] = [];
  readonly attributes = new Map<string, string>();
  constructor(private readonly onAppend?: (child: FakeElement) => void) {}

  appendChild(child: FakeElement): void {
    this.children.push(child);
    this.onAppend?.(child);
  }

  replaceChildren(...children: FakeElement[]): void {
    this.children.splice(0, this.children.length, ...children);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
}

class FakeFrame extends FakeElement {
  readonly windowPosts: unknown[] = [];
  readonly contentWindow = {
    postMessage: (message: unknown) => this.windowPosts.push(message),
  };
  srcdoc = '';
  private readonly loads = new Set<() => void>();

  addEventListener(type: string, listener: () => void): void {
    if (type === 'load') this.loads.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    if (type === 'load') this.loads.delete(listener);
  }

  load(): void {
    for (const listener of [...this.loads]) listener();
  }
}

class FakePort {
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  readonly posted: unknown[] = [];
  closed = false;

  postMessage(message: unknown): void {
    this.posted.push(message);
  }

  start(): void {}

  close(): void {
    this.closed = true;
  }

  send(data: unknown): void {
    this.onmessage?.({ data });
  }
}

function coverHarness() {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    'document'
  );
  const previousFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const previousClearTimeout = Object.getOwnPropertyDescriptor(
    globalThis,
    'clearTimeout'
  );
  const listeners = new Set<MessageListener>();
  const frames: FakeFrame[] = [];
  const timers = new Map<number, { callback: () => void; delay: number }>();
  const frameCreated = Promise.withResolvers<FakeFrame>();
  let nextTimer = 1;
  let listenersAtInsertion = 0;
  const root = new FakeElement();
  const fakeWindow = {
    addEventListener(type: string, listener: MessageListener) {
      if (type === 'message') listeners.add(listener);
    },
    removeEventListener(type: string, listener: MessageListener) {
      if (type === 'message') listeners.delete(listener);
    },
    setTimeout(callback: () => void, delay: number) {
      const id = nextTimer++;
      timers.set(id, { callback, delay });
      if (delay === FRAME_SETTLE_MS) {
        queueMicrotask(() => {
          const timer = timers.get(id);
          if (timer) {
            timers.delete(id);
            timer.callback();
          }
        });
      }
      return id;
    },
  };
  const fakeDocument = {
    createElement(tag: string) {
      if (tag === 'iframe') {
        const frame = new FakeFrame();
        frames.push(frame);
        frameCreated.resolve(frame);
        return frame;
      }
      return new FakeElement((child) => {
        if (child.children.some((item) => item instanceof FakeFrame))
          listenersAtInsertion = listeners.size;
      });
    },
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: fakeWindow,
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: fakeDocument,
  });
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async () => new Response('<!doctype html><title>cover shim</title>'),
  });
  Object.defineProperty(globalThis, 'clearTimeout', {
    configurable: true,
    value: (id: number) => timers.delete(id),
  });

  function dispatch(
    data: unknown,
    options: { source?: unknown; origin?: string; ports?: FakePort[] } = {}
  ): void {
    const frame = frames.at(-1);
    if (!frame) throw new Error('cover frame not created');
    const event = {
      source: options.source ?? frame.contentWindow,
      origin: options.origin ?? 'null',
      ports: options.ports ?? [],
      data,
    } as unknown as MessageEvent;
    for (const listener of [...listeners]) listener(event);
  }

  function restore(): void {
    for (const frame of frames) {
      frameChannel(frame as unknown as HTMLIFrameElement)?.dispose();
    }
    timers.clear();
    for (const [name, descriptor] of [
      ['window', previousWindow],
      ['document', previousDocument],
      ['fetch', previousFetch],
      ['clearTimeout', previousClearTimeout],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }

  return {
    root,
    frames,
    timers,
    listeners,
    dispatch,
    restore,
    frameCreated: frameCreated.promise,
    get listenersAtInsertion() {
      return listenersAtInsertion;
    },
  };
}

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

async function startCover(
  kind: 'html' | 'jsx',
  source: string,
  dialect?: 'jsx' | 'tsx'
) {
  const harness = coverHarness();
  restore = harness.restore;
  const result = renderFrameCover(
    kind,
    source,
    dialect,
    harness.root as unknown as HTMLElement
  );
  const frame = await harness.frameCreated;
  return { ...harness, frame, result };
}

test('HTML cover sends its payload only over the bound cover port', async () => {
  const html = '<main>private cover content</main>';
  const h = await startCover('html', html);
  expect(h.frame.attributes.get('sandbox')).toBe('allow-scripts');
  expect(h.frame.attributes.get('referrerpolicy')).toBe('no-referrer');
  expect(h.frame.srcdoc).toContain('cover shim');
  expect(frameChannel(h.frame as unknown as HTMLIFrameElement)?.role).toBe(
    'cover'
  );
  expect(h.listenersAtInsertion).toBe(1);

  const invalid = new FakePort();
  h.dispatch({ type: 'relic:sandbox-ready' });
  const otherFrame = new FakePort();
  h.dispatch(
    { type: 'relic:sandbox-ready' },
    { source: {}, ports: [otherFrame] }
  );
  expect(otherFrame.posted).toEqual([]);
  h.dispatch(
    { type: 'relic:sandbox-ready' },
    { origin: 'https://other.example', ports: [invalid] }
  );
  expect(frameChannel(h.frame as unknown as HTMLIFrameElement)?.state).toBe(
    'waiting'
  );
  expect(h.frame.windowPosts).toEqual([]);
  expect(invalid.closed).toBe(true);

  const accepted = new FakePort();
  h.dispatch({ type: 'relic:sandbox-ready' }, { ports: [accepted] });
  expect(accepted.posted).toEqual([{ type: 'relic:frame-ping', nonce: 1 }]);
  accepted.send({ type: 'relic:tree' });
  accepted.send({ type: 'relic:frame-pong', nonce: 2 });
  expect(frameChannel(h.frame as unknown as HTMLIFrameElement)?.state).toBe(
    'waiting'
  );
  expect(accepted.posted).toEqual([{ type: 'relic:frame-ping', nonce: 1 }]);
  accepted.send({ type: 'relic:frame-pong', nonce: 1 });
  expect(accepted.posted).toEqual([
    { type: 'relic:frame-ping', nonce: 1 },
    { type: 'relic:render', html, cover: true },
  ]);
  expect(h.frame.windowPosts).toEqual([]);

  h.dispatch({ type: 'relic:tree' });
  expect(frameChannel(h.frame as unknown as HTMLIFrameElement)?.state).toBe(
    'bound'
  );
  accepted.send({ type: 'relic:tree' });
  expect(await h.result).toEqual({ ok: true });
  expect(h.listeners.size).toBe(0);
  expect(frameChannel(h.frame as unknown as HTMLIFrameElement)).toBeUndefined();
});

test('TSX cover sends transformed component code and retains cover mode', async () => {
  const h = await startCover(
    'jsx',
    'export default function View(p: { name: string }) { return <h1>{p.name}</h1>; }',
    'tsx'
  );
  const channel = new FakePort();
  h.dispatch({ type: 'relic:sandbox-ready' }, { ports: [channel] });
  expect(channel.posted).toEqual([{ type: 'relic:frame-ping', nonce: 1 }]);
  channel.send({ type: 'relic:frame-pong', nonce: 1 });
  const message = channel.posted[1] as {
    type: string;
    code: string;
    cover: boolean;
  };
  expect(message.type).toBe('relic:render-jsx');
  expect(message.cover).toBe(true);
  expect(message.code).toContain('React.createElement');
  expect(message.code).not.toContain(': { name: string }');
  expect(h.frame.windowPosts).toEqual([]);
  channel.send({ type: 'relic:tree' });
  expect(await h.result).toEqual({ ok: true });
});

test('invalid JSX fails before creating a frame', async () => {
  const h = coverHarness();
  restore = h.restore;
  const result = await renderFrameCover(
    'jsx',
    'export default function View( {',
    'jsx',
    h.root as unknown as HTMLElement
  );
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error('invalid JSX unexpectedly parsed');
  expect(result.reason).toBe('parse_failed');
  expect(h.frames).toEqual([]);
  expect(h.listeners.size).toBe(0);
});

test('a render tree arriving during the frame load suspension still completes the cover', async () => {
  const h = await startCover('html', '<p>cover</p>');
  const port = new FakePort();
  h.dispatch({ type: 'relic:sandbox-ready' }, { ports: [port] });
  expect(port.posted).toEqual([{ type: 'relic:frame-ping', nonce: 1 }]);
  port.send({ type: 'relic:frame-pong', nonce: 1 });
  h.frame.load();
  expect(port.posted).toEqual([
    { type: 'relic:frame-ping', nonce: 1 },
    { type: 'relic:render', html: '<p>cover</p>', cover: true },
    { type: 'relic:frame-ping', nonce: 2 },
  ]);
  expect(frameChannel(h.frame as unknown as HTMLIFrameElement)?.state).toBe(
    'suspended'
  );
  port.send({ type: 'relic:tree' });
  expect(await h.result).toEqual({ ok: true });
});

test('a replacement ready revokes the channel without receiving the cover', async () => {
  const h = await startCover('html', '<p>private</p>');
  const first = new FakePort();
  h.dispatch({ type: 'relic:sandbox-ready' }, { ports: [first] });
  expect(first.posted).toEqual([{ type: 'relic:frame-ping', nonce: 1 }]);
  first.send({ type: 'relic:frame-pong', nonce: 1 });
  expect(first.posted).toEqual([
    { type: 'relic:frame-ping', nonce: 1 },
    {
      type: 'relic:render',
      html: '<p>private</p>',
      cover: true,
    },
  ]);

  const replacement = new FakePort();
  h.dispatch({ type: 'relic:sandbox-ready' }, { ports: [replacement] });
  expect(await h.result).toEqual({
    ok: false,
    reason: 'timeout',
    detail: 'Frame navigated before cover rendering finished',
  });
  expect(replacement.posted).toEqual([]);
  expect(replacement.closed).toBe(true);
  expect(first.closed).toBe(true);
  expect(h.frame.windowPosts).toEqual([]);
  expect(h.listeners.size).toBe(0);
});

test('a missing ready times out and disposes the cover channel', async () => {
  const h = await startCover('html', '<p>private</p>');
  const timer = [...h.timers.values()].find(
    (entry) => entry.delay === FRAME_TIMEOUT_MS
  );
  if (!timer) throw new Error('cover timeout not scheduled');
  timer.callback();
  expect(await h.result).toEqual({
    ok: false,
    reason: 'timeout',
    detail: 'Frame render timed out waiting for relic:tree',
  });
  expect(h.listeners.size).toBe(0);
  expect(frameChannel(h.frame as unknown as HTMLIFrameElement)).toBeUndefined();
});
