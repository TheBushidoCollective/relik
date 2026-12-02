import { openSigningLayout } from '@relic/format/signing';
import { contentFromBytes } from '../src/content.ts';
import { collectBlocks } from '../src/document-blocks.ts';
import { openSigningComposer } from '../src/signing/composer.ts';
import { createDocxSigningLayer } from '../src/signing/docx-layer.ts';
import { mountDocxSigningHost } from '../src/signing/docx-host.ts';
import {
  isSigningParentEvent,
  type SigningFrameBox,
  type SigningParentMessage,
} from '../src/signing/frame-protocol.ts';
import type { ViewerDeps } from '../src/viewer.ts';

function assert(value: unknown, detail: string): asserts value {
  if (!value) throw new Error(detail);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Runs in an opaque sandbox frame. The fixture has real measured DOCX page blocks. */
export function runDocxBridgeFrame(): void {
  const root = document.createElement('div');
  const wrapper = document.createElement('div');
  wrapper.className = 'docx-wrapper';
  for (const text of ['abc', 'page two content']) {
    const page = document.createElement('section');
    page.className = 'docx';
    page.style.cssText =
      'position:relative;box-sizing:border-box;width:600px;height:800px;border:2px solid black;margin:0 0 20px;';
    const article = document.createElement('article');
    const paragraph = document.createElement('p');
    paragraph.style.cssText =
      'position:absolute;top:80px;left:60px;width:240px;height:30px;margin:0;';
    paragraph.textContent = text;
    article.appendChild(paragraph);
    page.appendChild(article);
    wrapper.appendChild(page);
  }
  root.appendChild(wrapper);
  document.body.appendChild(root);
  const snapshot = collectBlocks(root, 'docx');
  assert(
    snapshot?.blocks.length === 2,
    'frame fixture did not collect both blocks'
  );
  const layer = createDocxSigningLayer({
    root,
    snapshot,
    post: (message) => window.parent.postMessage(message, '*'),
  });
  let lastLayer:
    | Extract<SigningParentMessage, { type: 'relic:signing-layer' }>
    | undefined;
  window.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (event.source !== window.parent) return;
    if (isSigningParentEvent(event, window.parent, true)) {
      if (event.data.type === 'relic:signing-layer') lastLayer = event.data;
      layer.handle(event.data);
      return;
    }
    if (!record(event.data) || typeof event.data['id'] !== 'number') return;
    const id = event.data['id'];
    if (event.data['type'] === 'test:state') {
      const box = root.querySelector<HTMLButtonElement>(
        '[data-relic-signing-box="0"]'
      );
      window.parent.postMessage(
        {
          type: 'test:reply',
          id,
          lastLayer,
          armed: layer.isArmed(),
          rendered: box
            ? { text: box.textContent, anchor: box.dataset['anchor'] }
            : null,
        },
        '*'
      );
    } else if (event.data['type'] === 'test:activate') {
      const box = root.querySelector<HTMLButtonElement>(
        '[data-relic-signing-box="0"]'
      );
      box?.click();
      window.parent.postMessage(
        { type: 'test:reply', id, found: box !== null },
        '*'
      );
    }
  });
  window.parent.postMessage({ type: 'test:frame-ready' }, '*');
}

async function waitFor(
  predicate: () => boolean,
  detail: string
): Promise<void> {
  for (let attempts = 0; attempts < 300; attempts++) {
    if (predicate()) return;
    const next = Promise.withResolvers<void>();
    requestAnimationFrame(() => next.resolve());
    await next.promise;
  }
  throw new Error(detail);
}

function findButton(root: ParentNode, text: string): HTMLButtonElement {
  const button = [...root.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.textContent === text
  );
  assert(button, `button missing: ${text}`);
  return button;
}

/** Runs in the shell. The frame below is genuinely opaque and communicates only by postMessage. */
export async function runDocxBridgeCase(): Promise<void> {
  const stage = document.createElement('main');
  const documentRoot = document.createElement('div');
  documentRoot.className = 'doc-document';
  documentRoot.dataset['renderState'] = 'loading';
  const frame = document.createElement('iframe');
  frame.sandbox.add('allow-scripts');
  frame.src = '/frame';
  frame.style.cssText = 'width:700px;height:600px;';
  documentRoot.appendChild(frame);
  stage.appendChild(documentRoot);
  document.body.appendChild(stage);

  let frameReady = false;
  const onReady = (event: MessageEvent<unknown>) => {
    if (
      event.source === frame.contentWindow &&
      record(event.data) &&
      event.data['type'] === 'test:frame-ready'
    )
      frameReady = true;
  };
  window.addEventListener('message', onReady);

  const existing: SigningFrameBox = {
    index: 0,
    signer: 0,
    page: 1,
    state: 'mine',
    rect: { x: 0.1, y: 0.65, w: 0.3, h: 0.06 },
    anchor: {
      block: 0,
      offset: 0.548,
      sha256:
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    },
  };
  let activations = 0;
  const readonly = mountDocxSigningHost({
    stage,
    editable: false,
    signer: () => 0,
    boxes: () => [existing],
    onMessage: (message) => {
      if (message.type === 'relic:signing-box-activate' && message.index === 0)
        activations++;
    },
  });
  let requestId = 0;
  const askFrame = (type: string): Promise<Record<string, unknown>> => {
    const result = Promise.withResolvers<Record<string, unknown>>();
    const id = ++requestId;
    const timer = window.setTimeout(() => {
      window.removeEventListener('message', receive);
      result.reject(new Error(`frame did not answer ${type}`));
    }, 5000);
    const receive = (event: MessageEvent<unknown>) => {
      if (
        event.source !== frame.contentWindow ||
        !record(event.data) ||
        event.data['type'] !== 'test:reply' ||
        event.data['id'] !== id
      )
        return;
      clearTimeout(timer);
      window.removeEventListener('message', receive);
      result.resolve(event.data);
    };
    window.addEventListener('message', receive);
    frame.contentWindow?.postMessage({ type, id }, '*');
    return result.promise;
  };
  const expectLayer = async (
    editable: boolean,
    count: number
  ): Promise<Record<string, unknown>> => {
    for (let attempts = 0; attempts < 100; attempts++) {
      const current = await askFrame('test:state');
      const last = current['lastLayer'];
      if (
        record(last) &&
        last['editable'] === editable &&
        Array.isArray(last['boxes']) &&
        last['boxes'].length === count
      )
        return current;
      const next = Promise.withResolvers<void>();
      requestAnimationFrame(() => next.resolve());
      await next.promise;
    }
    throw new Error(
      `frame never received ${editable ? 'editable' : 'read-only'} layer with ${count} boxes`
    );
  };
  try {
    await waitFor(() => frameReady, 'opaque frame did not report DOM ready');
    documentRoot.dataset['renderState'] = 'ready';
    stage.dispatchEvent(
      new CustomEvent('relic:render-state', { detail: 'ready' })
    );
    const initial = await expectLayer(false, 1);
    assert(
      record(initial['rendered']) &&
        initial['rendered']['anchor'] === 'confirmed',
      'existing box was not confirmed in the frame'
    );
    assert(
      (await askFrame('test:activate'))['found'] === true,
      'existing box not found'
    );
    await waitFor(
      () => activations === 1,
      'click on assigned box did not reach the readonly host'
    );

    const signingKey = new Uint8Array(32).fill(9);
    const relicId = 'aaaaaaaaaaaaaaaaaaaaaaaaaa';
    let captured: Record<string, unknown> | undefined;
    let attested: unknown;
    let sent = 0;
    const deps = {
      serviceOrigin: location.origin,
      locationHref: location.href,
      fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
        assert(
          String(url).endsWith('/signing/requests'),
          'unexpected external request'
        );
        captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({});
      },
      privateKeys: {
        attest: async (
          _deps: unknown,
          request: { build: (identity: string) => unknown }
        ) => {
          attested = request.build('a'.repeat(64));
          return {
            identity: {
              identityId: 'a'.repeat(64),
              sign: async () => new Uint8Array(64),
            },
            bundle: {},
          };
        },
      },
      keyVault: {},
    } as unknown as ViewerDeps;
    const createComposer = () =>
      openSigningComposer({
        deps,
        relicId,
        version: 1,
        digest: '0'.repeat(64),
        content: contentFromBytes(
          new TextEncoder().encode('fixture DOCX bytes')
        ),
        signingKey,
        private: false,
        grants: [],
        pdf: false,
        docx: true,
        stage,
        shareUrl: `${location.origin}/${relicId}`,
        onSent: () => {
          sent++;
        },
      });
    const addBox = async (
      panel: HTMLElement
    ): Promise<Record<string, unknown>> => {
      const select = panel.querySelector<HTMLSelectElement>(
        'select[aria-label="Page"]'
      );
      assert(select, 'composer page selector missing');
      await waitFor(
        () => select.options.length === 2,
        'composer never received frame page count'
      );
      select.value = '2';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      findButton(panel, 'Add box on this page').click();
      await waitFor(
        () => panel.textContent?.includes('1 box') === true,
        'drawn box never reached composer'
      );
      const painted = await expectLayer(true, 1);
      const last = painted['lastLayer'];
      assert(
        record(last) &&
          Array.isArray(last['boxes']) &&
          record(last['boxes'][0]),
        'composer did not return its box to the frame'
      );
      const box = last['boxes'][0];
      assert(
        box['page'] === 2 &&
          record(box['anchor']) &&
          box['anchor']['block'] === 1 &&
          typeof box['anchor']['sha256'] === 'string',
        'composer lost DOCX page or anchor'
      );
      return box;
    };

    const panel = createComposer();
    await addBox(panel);
    readonly.update();
    const competing = await askFrame('test:state');
    assert(
      record(competing['lastLayer']) &&
        competing['lastLayer']['editable'] === true,
      'concurrent readonly host overwrote the editable composer layer'
    );
    const close = panel.querySelector<HTMLButtonElement>(
      'button[aria-label="Close signing"]'
    );
    assert(close, 'composer close button missing');
    close.click();
    const restored = await expectLayer(false, 1);
    assert(
      record(restored['lastLayer']) &&
        Array.isArray(restored['lastLayer']['boxes']) &&
        record(restored['lastLayer']['boxes'][0]) &&
        restored['lastLayer']['boxes'][0]['state'] === 'mine',
      'closing composer did not restore existing readonly box'
    );
    assert(
      record(restored['rendered']) &&
        restored['rendered']['anchor'] === 'confirmed',
      'restored readonly box was not confirmed'
    );
    await askFrame('test:activate');
    await waitFor(
      () => activations === 2,
      'restored readonly box no longer activates'
    );

    const sendPanel = createComposer();
    const expected = await addBox(sendPanel);
    const email = sendPanel.querySelector<HTMLInputElement>(
      'input[type="email"]'
    );
    assert(email, 'composer signer field missing');
    email.value = 'signer@example.test';
    email.dispatchEvent(new Event('input', { bubbles: true }));
    const send = findButton(sendPanel, 'Review and send');
    send.click();
    await waitFor(
      () => send.textContent === 'Send with passkey',
      'composer review did not complete'
    );
    send.click();
    await waitFor(
      () =>
        captured !== undefined ||
        sendPanel.textContent?.includes('Could not send the request.') === true,
      'composer did not reach its local request sink'
    );
    const submitted = captured as Record<string, unknown> | undefined;
    assert(
      typeof submitted?.['layout_ciphertext'] === 'string',
      `composer failed before sealing layout: ${sendPanel.textContent ?? ''}`
    );
    assert(attested !== undefined, 'composer did not attest the request');
    const layout = await openSigningLayout({
      signingKey,
      relicId,
      version: 1,
      ciphertext: submitted['layout_ciphertext'],
      signerCount: 1,
    });
    assert(
      layout.v === 2 && layout.boxes.length === 1,
      'sealed layout is not v2 with one box'
    );
    assert(
      layout.boxes[0]?.page === 2 &&
        JSON.stringify(layout.boxes[0]?.anchor) ===
          JSON.stringify(expected['anchor']),
      'sealed v2 layout lost the frame anchor'
    );
    await waitFor(
      () => sent === 1,
      'composer did not finish after local request'
    );
    sendPanel
      .querySelector<HTMLButtonElement>('button[aria-label="Close signing"]')
      ?.click();
  } finally {
    readonly.dispose();
    window.removeEventListener('message', onReady);
    stage.remove();
  }
}
