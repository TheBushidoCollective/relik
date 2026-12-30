import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { transpileJsx } from '../src/jsx.ts';
import { contentFromBytes } from '../src/content.ts';
import {
  buildBar,
  markerLabelFor,
  renderSandboxedHtml,
  renderSandboxedJsx,
  sandboxFrame,
  safeDownloadName,
  sniffImageType,
} from '../src/main.ts';
import { frameChannel } from '../src/frame-channel.ts';
import { isFramePing } from '../src/frame-channel-protocol.ts';
import { MAX_TREE_BYTES, type Mark } from '../src/rendered-tree.ts';
import {
  type ComparedDocument,
  createAnnotator,
  createSandboxHandler,
  isRenderJsxMessage,
  isRenderMessage,
  mountDocument,
  type FrameInteraction,
} from '../src/sandbox.ts';
import { isCacheable } from '../src/sw-cache.ts';
import type { ReadyView, RenderRoute } from '../src/viewer.ts';

describe('safeDownloadName', () => {
  // The filename is untrusted display text used here as a lookup key, which
  // is the same defect class as archive entry names.
  const traversals: ReadonlyArray<readonly [string, string]> = [
    ['../../etc/passwd', 'passwd'],
    ['..\\..\\windows\\system32', 'system32'],
    ['/etc/shadow', 'shadow'],
    ['....//evil.sh', 'evil.sh'],
    ['.bashrc', 'bashrc'],
    ['', 'relic'],
    ['   ', 'relic'],
    ['/', 'relic'],
  ];

  for (const [input, expected] of traversals) {
    test(`${JSON.stringify(input)} becomes ${expected}`, () => {
      expect(safeDownloadName(input)).toBe(expected);
    });
  }

  test('keeps an ordinary name intact', () => {
    expect(safeDownloadName('Q3 report.md')).toBe('Q3 report.md');
  });

  test('bounds the length', () => {
    expect(safeDownloadName('a'.repeat(500))).toHaveLength(200);
  });
});

describe('sniffImageType', () => {
  // Derived from magic bytes, never from the declared type. A declared
  // image/svg+xml would otherwise be a route into script execution.
  test('recognizes real image formats', () => {
    expect(sniffImageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe(
      'image/png'
    );
    expect(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff]))).toBe(
      'image/jpeg'
    );
    expect(sniffImageType(new Uint8Array([0x47, 0x49, 0x46, 0x38]))).toBe(
      'image/gif'
    );
  });

  test('never returns an SVG or HTML type, whatever the bytes', () => {
    const svg = new TextEncoder().encode('<svg onload=alert(1)>');
    const type = sniffImageType(svg);
    expect(type).not.toContain('svg');
    expect(type).not.toContain('html');
    expect(type).toBe('application/octet-stream');
  });
});

describe('the sandbox handler', () => {
  const makeHandler = () => {
    const html: string[] = [];
    const jsx: string[] = [];
    const marks: Mark[][] = [];
    return {
      html,
      jsx,
      marks,
      handle: createSandboxHandler(
        (markup) => html.push(markup),
        (code) => jsx.push(code),
        (applied) => marks.push([...applied])
      ),
    };
  };

  test('renders a well-formed html message once', () => {
    const { html, jsx, handle } = makeHandler();

    expect(handle({ type: 'relic:render', html: '<p>hi</p>' })).toBe(true);
    expect(html).toEqual(['<p>hi</p>']);
    expect(jsx).toEqual([]);
  });

  test('renders a well-formed jsx message once', () => {
    const { html, jsx, handle } = makeHandler();

    expect(
      handle({ type: 'relic:render-jsx', code: 'export default App;' })
    ).toBe(true);
    expect(jsx).toEqual(['export default App;']);
    expect(html).toEqual([]);
  });

  test('refuses a second render, so content cannot be swapped after trust', () => {
    const { html, handle } = makeHandler();

    handle({ type: 'relic:render', html: 'first' });
    expect(handle({ type: 'relic:render', html: 'second' })).toBe(false);
    expect(html).toEqual(['first']);
  });

  test('the one render covers both types: jsx cannot follow html', () => {
    const { jsx, handle } = makeHandler();

    handle({ type: 'relic:render', html: 'first' });
    expect(handle({ type: 'relic:render-jsx', code: 'second' })).toBe(false);
    expect(jsx).toEqual([]);
  });

  test('the one render covers both types: html cannot follow jsx', () => {
    const { html, handle } = makeHandler();

    handle({ type: 'relic:render-jsx', code: 'first' });
    expect(handle({ type: 'relic:render', html: 'second' })).toBe(false);
    expect(handle({ type: 'relic:render-jsx', code: 'third' })).toBe(false);
    expect(html).toEqual([]);
  });

  const junk = [
    null,
    undefined,
    'a string',
    42,
    {},
    { type: 'relic:render' },
    { type: 'other', html: 'x' },
    { type: 'relic:render', html: 123 },
    { type: 'relic:render-jsx' },
    { type: 'relic:render-jsx', code: 123 },
    { type: 'relic:render-jsx', html: 'wrong field' },
    { type: 'relic:diff', before: 'old', current: 'new' },
  ];

  for (const data of junk) {
    test(`ignores ${JSON.stringify(data) ?? 'undefined'}`, () => {
      const { html, jsx, handle } = makeHandler();
      expect(handle(data)).toBe(false);
      expect(html).toEqual([]);
      expect(jsx).toEqual([]);
    });
  }

  test('junk does not consume the single render', () => {
    const { html, handle } = makeHandler();
    handle({ type: 'nope' });
    handle({ type: 'relic:render-jsx', code: 42 });
    expect(handle({ type: 'relic:render', html: 'real' })).toBe(true);
    expect(html).toEqual(['real']);
  });

  test('isRenderMessage is strict about both fields', () => {
    expect(isRenderMessage({ type: 'relic:render', html: '' })).toBe(true);
    expect(isRenderMessage({ type: 'relic:render' })).toBe(false);
    expect(isRenderMessage({ type: 'relic:render-jsx', code: 'x' })).toBe(
      false
    );
  });

  test('isRenderJsxMessage is strict about both fields', () => {
    expect(isRenderJsxMessage({ type: 'relic:render-jsx', code: '' })).toBe(
      true
    );
    expect(isRenderJsxMessage({ type: 'relic:render-jsx' })).toBe(false);
    expect(isRenderJsxMessage({ type: 'relic:render', html: 'x' })).toBe(false);
  });
});

/**
 * Annotation is the second message type the frame accepts, and it exists
 * because a rendered comparison has to outline what changed inside a frame the
 * parent cannot read. It is safe where a second render would not be, so the
 * boundary between the two gets its own tests.
 */
describe('the sandbox handler and annotation', () => {
  const makeHandler = () => {
    const html: string[] = [];
    const marks: Mark[][] = [];
    return {
      html,
      marks,
      handle: createSandboxHandler(
        (markup) => html.push(markup),
        () => {},
        (applied) => marks.push([...applied])
      ),
    };
  };

  const annotation = {
    type: 'relic:annotate',
    marks: [{ path: [1, 0], kind: 'changed' }],
  };

  test('refuses annotation before a render, because there is nothing to mark', () => {
    const { marks, handle } = makeHandler();

    expect(handle(annotation)).toBe(false);
    expect(marks).toEqual([]);
  });

  test('accepts one annotation after a render and passes its marks through', () => {
    const { marks, handle } = makeHandler();

    handle({ type: 'relic:render', html: '<p>hi</p>' });
    expect(handle(annotation)).toBe(true);
    expect(marks).toEqual([[{ path: [1, 0], kind: 'changed' }]]);
  });

  test('refuses a second annotation, for the same reason as a second render', () => {
    const { marks, handle } = makeHandler();

    handle({ type: 'relic:render', html: '<p>hi</p>' });
    handle(annotation);
    expect(handle(annotation)).toBe(false);
    expect(marks).toHaveLength(1);
  });

  test('refuses a malformed mark rather than salvaging the valid half', () => {
    const { marks, handle } = makeHandler();

    handle({ type: 'relic:render', html: '<p>hi</p>' });
    expect(
      handle({
        type: 'relic:annotate',
        marks: [
          { path: [0], kind: 'added' },
          { path: [-1], kind: 'added' },
        ],
      })
    ).toBe(false);
    expect(marks).toEqual([]);
  });

  test('annotating does not reopen the render guard', () => {
    const { html, handle } = makeHandler();

    handle({ type: 'relic:render', html: 'first' });
    handle(annotation);
    expect(handle({ type: 'relic:render', html: 'second' })).toBe(false);
    expect(html).toEqual(['first']);
  });
});

describe('the service worker caches the shell and nothing else', () => {
  const origin = (path: string) => new URL(`https://relic.example${path}`);

  test('caches the app shell', () => {
    for (const path of [
      '/assets/viewer.js',
      '/assets/styles.css',
      '/manifest.webmanifest',
    ]) {
      expect(isCacheable(origin(path), true)).toBe(true);
    }
  });

  test('never caches relik ciphertext from storage', () => {
    // A cache entry would outlive the TTL and the per-object cap, on the
    // recipient's disk, past a takedown.
    expect(
      isCacheable(new URL('https://storage.googleapis.com/o/abc'), false)
    ).toBe(false);
  });

  test('never caches the mint or anything else under /api/', () => {
    expect(isCacheable(origin('/api/relics/abc/mint'), true)).toBe(false);
    expect(isCacheable(origin('/api/grant'), true)).toBe(false);
    expect(isCacheable(origin('/api/anything-added-later'), true)).toBe(false);
  });

  test('never caches a relik shell, so a takedown is not papered over', () => {
    expect(isCacheable(origin('/aaaaaaaaaaaaaaaaaaaaaaaaaa'), true)).toBe(
      false
    );
  });
});

describe('the usercontent frame the render routes build', () => {
  // The frame's sandbox attribute is the popup boundary: CSP cannot govern
  // a top-level context a popup opens, so the flag must simply be absent.
  // These tests pin the attribute at both call sites so a future edit
  // cannot quietly restore allow-popups or allow-forms.
  class ElementStub {
    readonly tagName: string;
    className = '';
    textContent = '';
    readonly children: ElementStub[] = [];
    readonly attributes = new Map<string, string>();
    readonly listeners = new Map<string, Set<(event: Event) => void>>();
    readonly classList = { add: (_name: string): void => {} };

    constructor(tag: string) {
      // The DOM reports tag names uppercase; match it so a tagName search
      // behaves as it would in a browser.
      this.tagName = tag.toUpperCase();
    }
    get href(): string {
      return this.attributes.get('href') ?? '';
    }
    set href(v: string) {
      this.attributes.set('href', v);
    }
    get target(): string {
      return this.attributes.get('target') ?? '';
    }
    set target(v: string) {
      this.attributes.set('target', v);
    }
    get rel(): string {
      return this.attributes.get('rel') ?? '';
    }
    set rel(v: string) {
      this.attributes.set('rel', v);
    }

    setAttribute(name: string, value: string): void {
      this.attributes.set(name, value);
    }
    removeAttribute(name: string): void {
      this.attributes.delete(name);
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name);
    }
    appendChild(child: ElementStub): ElementStub {
      this.children.push(child);
      return child;
    }

    append(...kids: ElementStub[]): void {
      this.children.push(...kids);
    }

    addEventListener(type: string, listener: (event: Event) => void): void {
      const listeners = this.listeners.get(type) ?? new Set();
      listeners.add(listener);
      this.listeners.set(type, listeners);
    }
    removeEventListener(type: string, listener: (event: Event) => void): void {
      this.listeners.get(type)?.delete(listener);
    }
    dispatchEvent(event: Event): boolean {
      for (const listener of this.listeners.get(event.type) ?? [])
        listener(event);
      return true;
    }
  }

  class PortStub {
    readonly messages: Array<[unknown, Transferable[] | undefined]> = [];
    onmessage: ((event: { readonly data: unknown }) => void) | null = null;
    closed = false;
    postMessage(message: unknown, transfer?: Transferable[]): void {
      this.messages.push([message, transfer]);
    }
    close(): void {
      this.closed = true;
    }
    send(data: unknown): void {
      this.onmessage?.({ data });
    }
    answerPing(): void {
      for (let index = this.messages.length - 1; index >= 0; index--) {
        const ping = this.messages[index]?.[0];
        if (!isFramePing(ping)) continue;
        this.send({ type: 'relic:frame-pong', nonce: ping.nonce });
        return;
      }
      throw new Error('frame ping missing');
    }
  }

  /** Bun tests run without a DOM; the render routes only need createElement
   * and window message listeners, so a local stub is enough. Defined here,
   * never imported from another test file: that re-runs its describes. */
  let created: ElementStub[];

  beforeEach(() => {
    created = [];
    (globalThis as { document?: unknown }).document = {
      createElement: (tag: string) => {
        const element = new ElementStub(tag);
        created.push(element);
        return element;
      },
      // The bar's icons are inline SVG, which comes through the namespaced
      // constructor rather than createElement.
      createElementNS: (_ns: string, tag: string) => {
        const element = new ElementStub(tag);
        created.push(element);
        return element;
      },
    };
    (globalThis as { window?: unknown }).window = {
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  });

  afterEach(() => {
    delete (globalThis as { document?: unknown }).document;
    delete (globalThis as { window?: unknown }).window;
  });

  const USERCONTENT_ORIGIN = 'https://relik-usercontent.example';

  const view = (
    route: 'sandboxed-html' | 'sandboxed-jsx',
    source: string,
    componentModule?: string
  ): ReadyView => ({
    filename: route === 'sandboxed-jsx' ? 'Widget.tsx' : 'page.html',
    declaredMimetype: 'text/html',
    content: contentFromBytes(new TextEncoder().encode(source)),
    document: { bytes: new TextEncoder().encode(source), truncated: false },
    route,
    downgradeNotice: undefined,
    shareUrl: 'https://relik.example/aaaaaaaaaaaaaaaaaaaaaaaaaa#k',
    version: 1,
    currentVersion: 1,
    versionDigest: '0'.repeat(64),
    componentModule,
  });

  const sandboxAttributeOf = (wrapper: HTMLElement): string => {
    const frame = created.find((element) => element.tagName === 'IFRAME');
    // A throw rather than an assertion, so the rest of this helper reads a
    // defined frame instead of threading an optional through it.
    if (frame === undefined) throw new Error('the render path built no iframe');
    // The render functions return HTMLElement but build with this file's
    // stubs, so the children read needs one unchecked cast to the stub type.
    const wrapperChildren = (wrapper as unknown as ElementStub).children;
    const slot = wrapperChildren.find(
      (element) => element.tagName === 'RELIC-FRAME-SLOT'
    );
    expect(slot?.children).toContain(frame);
    return frame.attributes.get('sandbox') ?? '';
  };

  test('the html route allows scripts and nothing else', () => {
    const wrapper = renderSandboxedHtml(
      view('sandboxed-html', '<p>hi</p>'),
      USERCONTENT_ORIGIN
    );
    expect(sandboxAttributeOf(wrapper)).toBe('allow-scripts');
  });

  test('the jsx route allows scripts and nothing else', () => {
    const source = 'export default function App() {\n  return <p>hi</p>;\n}';
    const wrapper = renderSandboxedJsx(
      view('sandboxed-jsx', source, transpileJsx(source, 'Widget.tsx')),
      USERCONTENT_ORIGIN
    );
    expect(sandboxAttributeOf(wrapper)).toBe('allow-scripts');
  });

  test('a jsx view with no compiled module shows source and mounts no frame', () => {
    // Routing could not compile it, so the frame has nothing to run. The view
    // says so and shows the published source instead.
    const wrapper = renderSandboxedJsx(
      view('sandboxed-jsx', 'just some prose here'),
      USERCONTENT_ORIGIN
    );
    expect(created.some((element) => element.tagName === 'IFRAME')).toBe(false);
    const noticeElement = (wrapper as unknown as ElementStub).children[0];
    expect(noticeElement?.className).toBe('notice');
    expect(noticeElement?.children.at(-1)?.textContent).toContain(
      'It is shown as source.'
    );
  });

  test('file-drag readiness survives loads and ends on a second ready', () => {
    let onMessage: ((event: unknown) => void) | undefined;
    const source = {};
    (globalThis as { window?: unknown }).window = {
      addEventListener: (type: string, callback: (event: unknown) => void) => {
        if (type === 'message') onMessage = callback;
      },
      removeEventListener: () => {},
    };
    const payload = { type: 'relic:render', html: '<p>secret</p>' } as const;
    const handle = sandboxFrame(
      view('sandboxed-html', ''),
      USERCONTENT_ORIGIN,
      payload
    );
    Object.assign(handle.frame, { contentWindow: source });
    const frame = handle.frame as unknown as ElementStub;
    let readyEvents = 0;
    let navigationEvents = 0;
    frame.addEventListener('relic:frame-ready', () => readyEvents++);
    frame.addEventListener('relic:frame-navigation', () => navigationEvents++);
    const dragReports: unknown[] = [];
    frame.addEventListener('relic:frame-file-drag', (event) => {
      dragReports.push((event as CustomEvent).detail);
    });
    const port = new PortStub();
    const ready = { type: 'relic:sandbox-ready' };
    onMessage?.({ source: {}, data: ready, origin: 'null', ports: [port] });
    onMessage?.({ source, data: ready, origin: 'null', ports: [] });
    expect(frame.hasAttribute('data-file-drag-ready')).toBe(false);
    expect(port.messages).toEqual([]);
    onMessage?.({ source, data: ready, origin: 'null', ports: [port] });
    expect(port.messages[0]?.[0]).toMatchObject({ type: 'relic:frame-ping' });
    expect(frame.hasAttribute('data-file-drag-ready')).toBe(false);
    expect(readyEvents).toBe(0);
    port.answerPing();
    expect(port.messages[1]).toEqual([payload, []]);
    expect(frame.hasAttribute('data-file-drag-ready')).toBe(true);
    expect(readyEvents).toBe(1);
    const drag = { type: 'relic:file-drag' };
    onMessage?.({ source, data: drag, origin: 'null', ports: [] });
    expect(dragReports).toEqual([]);
    port.send(drag);
    expect(dragReports).toEqual([drag]);
    frame.dispatchEvent(new Event('load'));
    expect(frame.hasAttribute('data-file-drag-ready')).toBe(true);
    expect(navigationEvents).toBe(1);
    expect(frameChannel(handle.frame)?.state).toBe('suspended');
    handle.annotate([]);
    expect(port.messages.at(-1)?.[0]).toMatchObject({
      type: 'relic:annotate',
      marks: [],
    });
    port.answerPing();
    expect(frameChannel(handle.frame)?.state).toBe('bound');
    frame.dispatchEvent(new Event('load'));
    expect(frame.hasAttribute('data-file-drag-ready')).toBe(true);
    expect(navigationEvents).toBe(2);
    const replacement = new PortStub();
    onMessage?.({ source, data: ready, origin: 'null', ports: [replacement] });
    expect(frame.hasAttribute('data-file-drag-ready')).toBe(false);
    expect(frameChannel(handle.frame)?.state).toBe('revoked');
    expect(port.closed).toBe(true);
    expect(replacement.closed).toBe(true);
    expect(readyEvents).toBe(1);
    const count = port.messages.length;
    handle.post({ type: 'relic:annotate', marks: [] });
    expect(port.messages).toHaveLength(count);
    handle.dispose();
  });

  test('an initial load invalidates the earlier ping before the payload is sent', () => {
    let listener: ((event: unknown) => void) | undefined;
    (globalThis as { window?: unknown }).window = {
      addEventListener: (type: string, callback: (event: unknown) => void) => {
        if (type === 'message') listener = callback;
      },
      removeEventListener: () => {},
    };
    const payload = { type: 'relic:render', html: '<p>secret</p>' } as const;
    const handle = sandboxFrame(
      view('sandboxed-html', ''),
      USERCONTENT_ORIGIN,
      payload
    );
    const frame = handle.frame as unknown as ElementStub;
    const source = {};
    const port = new PortStub();
    Object.assign(frame, { contentWindow: source });
    let readyEvents = 0;
    let navigationEvents = 0;
    frame.addEventListener('relic:frame-ready', () => readyEvents++);
    frame.addEventListener('relic:frame-navigation', () => navigationEvents++);
    listener?.({
      source,
      origin: 'null',
      data: { type: 'relic:sandbox-ready' },
      ports: [port],
    });
    const firstPing = port.messages[0]?.[0];
    if (!isFramePing(firstPing)) throw new Error('initial ping missing');
    frame.dispatchEvent(new Event('load'));
    const latestPing = port.messages[1]?.[0];
    if (!isFramePing(latestPing)) throw new Error('load ping missing');
    expect(latestPing.nonce).toBeGreaterThan(firstPing.nonce);
    port.send({ type: 'relic:frame-pong', nonce: firstPing.nonce });
    expect(frameChannel(handle.frame)?.state).toBe('waiting');
    expect(frame.hasAttribute('data-file-drag-ready')).toBe(false);
    expect(readyEvents).toBe(0);
    expect(navigationEvents).toBe(1);
    expect(port.messages).toHaveLength(2);
    port.answerPing();
    expect(port.messages[2]).toEqual([payload, []]);
    expect(frame.hasAttribute('data-file-drag-ready')).toBe(true);
    expect(readyEvents).toBe(1);
    handle.dispose();
  });

  test('renderer roles distinguish authored, document, and comparison frames', () => {
    const payloads = [
      [{ type: 'relic:render', html: '' }, 'author'],
      [{ type: 'relic:render-jsx', code: '' }, 'author'],
      [
        {
          type: 'relic:render-document',
          format: 'docx',
          module: '',
          entries: [],
        },
        'docx',
      ],
      [
        {
          type: 'relic:render-document',
          format: 'epub',
          module: '',
          entries: [],
        },
        'epub',
      ],
      [
        {
          type: 'relic:render-document',
          format: 'docx',
          module: '',
          entries: [],
          compare: true,
        },
        'compare',
      ],
    ] as const;
    for (const [payload, role] of payloads) {
      const handle = sandboxFrame(
        view('sandboxed-html', ''),
        USERCONTENT_ORIGIN,
        payload
      );
      expect(frameChannel(handle.frame)?.role).toBe(role);
      handle.dispose();
    }
  });

  test('document frame accepts one state only after handshake and disposes pending posts', () => {
    let listener: ((event: unknown) => void) | undefined;
    let removed = false;
    const port = new PortStub();
    const states: unknown[] = [];
    const source = {};
    (globalThis as { window?: unknown }).window = {
      addEventListener: (type: string, callback: (event: unknown) => void) => {
        if (type === 'message') listener = callback;
      },
      removeEventListener: (_type: string, callback: unknown) => {
        removed = callback === listener;
      },
    };
    const payload = {
      type: 'relic:render-document',
      format: 'docx',
      module: 'x',
      entries: [['x', new Uint8Array([1])]],
    } as const;
    const handle = sandboxFrame(
      view('sandboxed-html', ''),
      USERCONTENT_ORIGIN,
      payload,
      undefined,
      [payload.entries[0][1].buffer],
      (state) => states.push(state)
    );
    Object.assign(handle.frame, { contentWindow: source });
    const sendWindow = (
      data: unknown,
      sender: unknown = source,
      ports: PortStub[] = []
    ) => listener?.({ source: sender, data, origin: 'null', ports });
    const ready = { type: 'relic:document-state', state: 'ready' };
    sendWindow(ready);
    sendWindow(ready, {});
    expect(states).toEqual([]);
    expect(frameChannel(handle.frame)?.role).toBe('docx');
    sendWindow({ type: 'relic:sandbox-ready' }, source, [port]);
    port.answerPing();
    expect(port.messages[1]).toEqual([payload, [payload.entries[0][1].buffer]]);
    port.send({ ...ready, extra: true });
    port.send(ready);
    port.send({
      type: 'relic:document-state',
      state: 'failed',
      reason: 'corrupt',
    });
    expect(states).toEqual([ready]);
    handle.dispose();
    expect(removed).toBe(true);
    const count = port.messages.length;
    sendWindow({ type: 'relic:sandbox-ready' });
    handle.post({ type: 'another' });
    expect(port.messages).toHaveLength(count);
    const pending = sandboxFrame(
      view('sandboxed-html', ''),
      USERCONTENT_ORIGIN,
      payload,
      undefined,
      [payload.entries[0][1].buffer]
    );
    Object.assign(pending.frame, { contentWindow: source });
    pending.dispose();
    sendWindow({ type: 'relic:sandbox-ready' });
    expect(port.messages).toHaveLength(count);
  });

  test('a frame retains complete bounded trees and reports oversized trees unavailable', () => {
    let listener: ((event: unknown) => void) | undefined;
    const received: unknown[] = [];
    const source = {};
    const port = new PortStub();
    (globalThis as { window?: unknown }).window = {
      addEventListener: (type: string, callback: (event: unknown) => void) => {
        if (type === 'message') listener = callback;
      },
      removeEventListener: () => {},
    };
    const handle = sandboxFrame(
      view('sandboxed-html', '<p>Résumé</p>'),
      USERCONTENT_ORIGIN,
      { type: 'relic:render', html: '<p>Résumé</p>' },
      (tree) => received.push(tree)
    );
    Object.assign(handle.frame, { contentWindow: source });
    listener?.({
      source,
      data: { type: 'relic:sandbox-ready' },
      origin: 'null',
      ports: [port],
    });
    port.answerPing();
    const tree = { tag: 'p', text: 'Résumé', attrs: [], children: [] };
    port.send({ type: 'relic:tree', tree });
    port.send({
      type: 'relic:tree',
      tree: {
        tag: 'p',
        text: 'é'.repeat(MAX_TREE_BYTES / 2),
        attrs: [],
        children: [],
      },
    });
    expect(received).toEqual([tree, null]);
    handle.dispose();
  });

  test('DOCX mount posts only scalar state on success and failure', async () => {
    const messages: unknown[] = [];
    let scheduled = 0;
    let interactions = 0;
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const rafDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      'requestAnimationFrame'
    );
    Object.assign(globalThis.document, { body: { replaceChildren: () => {} } });
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      configurable: true,
      writable: true,
      value: () => {
        scheduled++;
        return 1;
      },
    });
    URL.revokeObjectURL = () => {};
    try {
      for (const [module, expected] of [
        [
          'export function render() { return { state: "ready" }; }',
          { type: 'relic:document-state', state: 'ready' },
        ],
        [
          'export function render() { throw new Error("invalid document"); }',
          { type: 'relic:document-state', state: 'failed', reason: 'corrupt' },
        ],
      ] as const) {
        URL.createObjectURL = () =>
          `data:text/javascript,${encodeURIComponent(module)}`;
        await mountDocument(
          {
            type: 'relic:render-document',
            format: 'docx',
            module,
            entries: [],
          },
          () => {
            interactions++;
            return { requestExternalLink() {} } as unknown as FrameInteraction;
          },
          (message) => messages.push(message)
        );
        expect(messages.pop()).toEqual(expected);
        expect(messages).toEqual([]);
      }
      expect(interactions).toBe(2);
      expect(scheduled).toBe(0);
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      if (rafDescriptor === undefined)
        Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
      else
        Object.defineProperty(
          globalThis,
          'requestAnimationFrame',
          rafDescriptor
        );
    }
  });

  /**
   * Mounts one DOCX render with fake globals. Returns what the frame posted, in
   * order, and each image-control flag it was given.
   */
  async function mountFrame(
    module: string,
    options: {
      readonly compare?: true;
      readonly adopt?: (compared: ComparedDocument) => void;
      readonly entries?: readonly (readonly [string, Uint8Array])[];
    } = {}
  ): Promise<{ readonly messages: unknown[]; readonly controls: boolean[] }> {
    const messages: unknown[] = [];
    const controls: boolean[] = [];
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    Object.assign(globalThis.document, { body: { replaceChildren: () => {} } });
    // Base64, as image-identity.test.ts does: the test runtime loads a
    // percent-encoded module that uses member expressions as CommonJS.
    URL.createObjectURL = () =>
      `data:text/javascript;base64,${Buffer.from(module).toString('base64')}`;
    URL.revokeObjectURL = () => {};
    try {
      await mountDocument(
        {
          type: 'relic:render-document',
          format: 'docx',
          module,
          entries: options.entries ?? [],
          ...(options.compare === undefined
            ? {}
            : { compare: options.compare }),
        },
        (enabled) => {
          controls.push(enabled);
          return { requestExternalLink() {} } as unknown as FrameInteraction;
        },
        (message) => messages.push(message),
        options.adopt
      );
      return { messages, controls };
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  }

  const READY = 'export function render() { return { state: "ready" }; }';
  const ONE_BLOCK =
    'export function blocks() { return { blocks: [{ kind: "paragraph", text: "Hello", part: 0 }], elements: [{}] }; }';

  test('a comparison render posts ready, then exactly one blocks message', async () => {
    const { messages, controls } = await mountFrame(`${READY}\n${ONE_BLOCK}`, {
      compare: true,
    });
    expect(messages).toEqual([
      { type: 'relic:document-state', state: 'ready' },
      {
        type: 'relic:document-blocks',
        blocks: [{ kind: 'paragraph', text: 'Hello', part: 0 }],
      },
    ]);
    // The thread is off the page while versions are compared, so the frame
    // paints no comment badges on images.
    expect(controls).toEqual([false]);
  });

  test('a render that is not a comparison posts no blocks and keeps image controls', async () => {
    const { messages, controls } = await mountFrame(
      `${READY}\nexport function blocks() { throw new Error("not read"); }`
    );
    expect(messages).toEqual([
      { type: 'relic:document-state', state: 'ready' },
    ]);
    expect(controls).toEqual([true]);
  });

  test('a comparison whose blocks() throws or returns nothing posts null blocks', async () => {
    for (const reader of [
      'export function blocks() { throw new Error("boom"); }',
      'export function blocks() { return null; }',
    ]) {
      const { messages } = await mountFrame(`${READY}\n${reader}`, {
        compare: true,
      });
      expect(messages).toEqual([
        { type: 'relic:document-state', state: 'ready' },
        { type: 'relic:document-blocks', blocks: null },
      ]);
    }
  });

  test('blocks the validator refuses post null, never a partial message', async () => {
    const { messages } = await mountFrame(
      `${READY}\nexport function blocks() { return { blocks: [{ kind: "bogus", text: "x", part: 0 }], elements: [{}] }; }`,
      { compare: true }
    );
    expect(messages).toEqual([
      { type: 'relic:document-state', state: 'ready' },
      { type: 'relic:document-blocks', blocks: null },
    ]);
  });

  test('a failed comparison render posts no blocks and reads none', async () => {
    const { messages } = await mountFrame(
      'export function render() { return { state: "failed", reason: "too-large" }; }\nexport function blocks() { throw new Error("must not be read"); }',
      { compare: true }
    );
    expect(messages).toEqual([
      { type: 'relic:document-state', state: 'failed', reason: 'too-large' },
    ]);
  });

  test('annotations after a comparison render reach its module, never the rendered tree', async () => {
    // The module reaches its sink through the entries it renders with. A module
    // that names a global is loaded as CommonJS by the test runtime.
    const received: unknown[] = [];
    const treeMarks: unknown[] = [];
    const annotator = createAnnotator((marks) => {
      treeMarks.push(marks);
    });
    await mountFrame(
      `let sink;
export function render(root, input) {
  sink = input.entries.get('sink');
  return { state: 'ready' };
}
${ONE_BLOCK}
export function annotate(snapshot, marks, anchors) {
  sink.push({ count: snapshot.blocks.length, marks, anchors });
  return 1;
}`,
      {
        compare: true,
        adopt: annotator.adopt,
        entries: [['sink', received as unknown as Uint8Array]],
      }
    );
    annotator.annotate(
      [{ path: [0], kind: 'added' }],
      [{ path: [0], syncId: 'a1' }]
    );
    expect(received).toEqual([
      {
        count: 1,
        marks: [{ path: [0], kind: 'added' }],
        anchors: [{ path: [0], syncId: 'a1' }],
      },
    ]);
    expect(treeMarks).toEqual([]);
  });

  test('a comparison that failed to render still keeps annotations off the rendered tree', async () => {
    const treeMarks: unknown[] = [];
    const annotator = createAnnotator((marks) => {
      treeMarks.push(marks);
    });
    await mountFrame(
      'export function render() { return { state: "failed", reason: "corrupt" }; }',
      { compare: true, adopt: annotator.adopt }
    );
    annotator.annotate([{ path: [0], kind: 'changed' }]);
    expect(treeMarks).toEqual([]);
  });

  test('without a comparison, annotations mark the rendered tree', () => {
    const treeMarks: unknown[] = [];
    const annotator = createAnnotator((marks) => {
      treeMarks.push(marks);
    });
    annotator.annotate([{ path: [0], kind: 'added' }]);
    expect(treeMarks).toEqual([[{ path: [0], kind: 'added' }]]);
  });

  test('a frame link request waits for the reader and opens nothing', () => {
    // Regression: the host used to call window.open for every valid request a
    // frame posted, so one click anywhere in the frame could open a tab. The
    // request now reaches the confirmation bar, which opens nothing until the
    // reader confirms it from host chrome.
    const listeners: Array<(event: unknown) => void> = [];
    const opened: string[] = [];
    (globalThis as { window?: unknown }).window = {
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        if (type === 'message') listeners.push(listener);
      },
      removeEventListener: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
      open: (url: string) => {
        opened.push(url);
        return null;
      },
    };
    const doc = globalThis.document as unknown as {
      addEventListener: () => void;
    };
    doc.addEventListener = () => {};

    const wrapper: unknown = renderSandboxedHtml(
      view('sandboxed-html', '<p>hi</p>'),
      USERCONTENT_ORIGIN
    );
    const frame = created.find((element) => element.tagName === 'IFRAME');
    if (!frame) throw new Error('render frame missing');
    const source = {};
    const port = new PortStub();
    Object.assign(frame, { contentWindow: source });
    for (const listener of listeners) {
      listener({
        source,
        data: { type: 'relic:sandbox-ready' },
        origin: 'null',
        ports: [port],
      });
    }
    port.answerPing();
    port.send({
      type: 'relic:open-link',
      href: 'https://example.com/report',
    });

    expect(opened).toEqual([]);
    const childrenOf = (node: unknown): unknown[] =>
      typeof node === 'object' &&
      node !== null &&
      'children' in node &&
      Array.isArray(node.children)
        ? node.children
        : [];
    const textOf = (node: unknown): string => {
      if (typeof node !== 'object' || node === null) return '';
      const own =
        'textContent' in node && typeof node.textContent === 'string'
          ? node.textContent
          : '';
      return own + childrenOf(node).map(textOf).join('');
    };
    const bar = childrenOf(wrapper).find(
      (node) =>
        typeof node === 'object' &&
        node !== null &&
        'className' in node &&
        node.className === 'link-confirm'
    );
    expect(textOf(bar)).toContain('example.com');
    expect(textOf(bar)).toContain('/report');
    expect(
      typeof bar === 'object' && bar !== null && 'hidden' in bar
        ? bar.hidden
        : undefined
    ).toBe(false);
  });
  test('the marker states what each route actually does with author code', () => {
    // One string for every relic is how a five-second mp4 came to tell its
    // recipient it runs the author's code. Only the two sandboxed routes
    // execute anything an author wrote; the rest are decoded by the browser.
    const executes: RenderRoute[] = ['sandboxed-html', 'sandboxed-jsx'];
    const inert: RenderRoute[] = [
      'markdown',
      'code',
      'image',
      'media',
      'pdf',
      'download',
    ];
    expect(markerLabelFor('sandboxed-document')).toBe(
      'Downloads to your device, no author code'
    );
    expect(markerLabelFor('sandboxed-document', 'docx')).toBe(
      'Rendered as a document, no author code'
    );
    expect(markerLabelFor('sandboxed-document', 'epub')).toBe(
      'Rendered as a document, no author code'
    );

    for (const route of [...executes, ...inert]) {
      const label = markerLabelFor(route);
      expect(label.length).toBeGreaterThan(0);
      if (executes.includes(route)) {
        expect(label).toBe('Runs author code, saves if you agree');
      } else {
        expect(label).not.toContain('Runs author code');
        expect(label).toContain('no author code');
      }
    }

    // And the claim reaches the rendered bar, not just the table: a media
    // relic's marker must not carry the sandboxed sentence.
    buildBar(
      { ...view('sandboxed-html', 'x'), route: 'media', filename: 'clip.mp4' },
      'aaaaaaaaaaaaaaaaaaaaaaaaaa'
    );
    const marker = created.find((element) =>
      element.className.split(' ').includes('marker')
    );
    if (marker === undefined) throw new Error('the bar built no marker');
    const visible = marker.children
      .map((child) => child.textContent)
      .join('')
      .trim();
    expect(visible).toBe('Plays in your browser, no author code');
    expect(marker.attributes.get('aria-label') ?? '').toContain(visible);
  });

  test('the marker says the same thing to the eye and to a screen reader', () => {
    // WCAG 2.5.3 asks the accessible name to contain the visible label, and
    // these were separate strings that drifted the moment they were written:
    // the label read "Runs author code" while the name read "the author's
    // code", which is exactly what breaks voice control, since the user says
    // what they can see.
    buildBar(view('sandboxed-html', '<p>hi</p>'), 'aaaaaaaaaaaaaaaaaaaaaaaaaa');

    const marker = created.find((element) =>
      element.className.split(' ').includes('marker')
    );
    if (marker === undefined) throw new Error('the bar built no marker');

    const name = marker.attributes.get('aria-label') ?? '';
    const visible = marker.children
      .map((child) => child.textContent)
      .join('')
      .trim();

    expect(visible.length).toBeGreaterThan(0);
    expect(name).toContain(visible);
  });

  test('the bar carries the reliks link targeting a new tab with rel="noopener"', () => {
    buildBar(view('sandboxed-html', '<p>hi</p>'), 'aaaaaaaaaaaaaaaaaaaaaaaaaa');

    const relicsLink = created.find((element) =>
      element.className.split(' ').includes('action-relics')
    );
    if (relicsLink === undefined)
      throw new Error('the bar built no reliks link');

    expect(relicsLink.tagName).toBe('A');
    expect(relicsLink.attributes.get('href')).toBe('/dashboard');
    expect(relicsLink.attributes.get('target')).toBe('_blank');
    expect(relicsLink.attributes.get('rel')).toBe('noopener');

    const ariaLabel = relicsLink.attributes.get('aria-label') ?? '';
    const visible = relicsLink.children
      .map((child) => child.textContent)
      .join('')
      .trim();
    expect(visible).toBe('Reliks');
    expect(ariaLabel).toContain(visible);
  });

  test('stylesheet collapses reliks link at narrow widths along with other actions', async () => {
    const css = await Bun.file(
      new URL('../src/styles.css', import.meta.url)
    ).text();

    // Below 34rem, actions collapse labels to icon (span hidden)
    expect(css).toContain('.action span');
    // Below 24rem, action-relics and action-comments leave the row to protect the 320px floor
    expect(css).toMatch(
      /@media\s*\(max-width:\s*24rem\)\s*\{[\s\S]*?\.action-relics[\s\S]*?display:\s*none/
    );
  });
});
