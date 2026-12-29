import {
  layoutCiphertextSha256,
  openSigningLayout,
  sealSigningLayout,
  SIGN_CONSENT_TEXT,
  signingRequestSha256,
  type SigningCertificate,
  type SigningRequestJSON,
} from '@relic/format/signing';
import {
  attestationChallenge,
  encodeBase64url,
  parseStatement,
  signStatement,
  SIGN_CONSENT_ID,
  statementBytes,
} from '@relic/format/private';
import {
  buildCertificate,
  RELIC_ID,
  VERSION,
} from '../../relic-format/test/support/signing-builder.ts';
import {
  toBuffer,
  virtualPasskey,
} from '../../relic-format/test/support/virtual-passkey.ts';
import { contentFromBytes } from '../src/content.ts';
import { collectBlocks } from '../src/document-blocks.ts';
import {
  bindFrameChannel,
  createFrameSlot,
  frameChannel,
} from '../src/frame-channel.ts';
import { openParentChannel } from '../src/frame-port.ts';
import { openSigningComposer } from '../src/signing/composer.ts';
import { mountSigning } from '../src/signing/controller.ts';
import { createDocxSigningLayer } from '../src/signing/docx-layer.ts';
import {
  mountDocxSigningHost,
  type DocxSigningHost,
} from '../src/signing/docx-host.ts';
import {
  isSigningParentMessage,
  type SigningFrameBox,
  type SigningFrameMessage,
  type SigningParentMessage,
} from '../src/signing/frame-protocol.ts';
import type { ReadyView, ViewerDeps } from '../src/viewer.ts';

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
  const channel = openParentChannel('relic:sandbox-ready');
  const windowRelicMessages: string[] = [];
  let hold: 'relic:signing-box-drawn' | 'relic:signing-box-changed' | undefined;
  let held: SigningFrameMessage | undefined;
  let holdPlacementReports = false;
  let heldPlacement:
    | Extract<SigningFrameMessage, { type: 'relic:signing-placed' }>
    | undefined;
  let queuedPlacement: object | undefined;
  let lastDrawn:
    | Extract<SigningFrameMessage, { type: 'relic:signing-box-drawn' }>
    | undefined;
  const layer = createDocxSigningLayer({
    root,
    snapshot,
    post: (message) => {
      if (message.type === 'relic:signing-placed' && holdPlacementReports) {
        heldPlacement = message;
        return;
      }
      if (message.type === 'relic:signing-box-drawn') lastDrawn = message;
      if (message.type === hold) {
        held = message;
        hold = undefined;
      } else {
        channel.post(message);
      }
    },
  });
  let lastLayer:
    | Extract<SigningParentMessage, { type: 'relic:signing-layer' }>
    | undefined;
  let layerUpdates = 0;
  const findBox = (index = 0): HTMLButtonElement | null => {
    for (const host of root.querySelectorAll<HTMLElement>(
      '.relic-docx-signing-layer'
    )) {
      const button = host.shadowRoot?.querySelector<HTMLButtonElement>(
        `[data-relic-signing-box="${index}"]`
      );
      if (button) return button;
    }
    return null;
  };
  channel.onMessage((data: unknown) => {
    if (!isSigningParentMessage(data)) return;
    if (data.type === 'relic:signing-layer') {
      lastLayer = data;
      layerUpdates++;
    }
    layer.handle(data);
  });
  window.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (event.source !== window.parent) return;
    if (
      record(event.data) &&
      typeof event.data['type'] === 'string' &&
      event.data['type'].startsWith('relic:')
    )
      windowRelicMessages.push(event.data['type']);
    if (!record(event.data) || typeof event.data['id'] !== 'number') return;
    const id = event.data['id'];
    if (event.data['type'] === 'test:state') {
      const box = findBox();
      window.parent.postMessage(
        {
          type: 'test:reply',
          id,
          lastLayer,
          windowRelicMessages,
          layerUpdates,
          held: held?.type ?? null,
          heldPlacementEpoch: heldPlacement?.placementEpoch ?? null,
          armed: layer.isArmed(),
          rendered: box
            ? { text: box.textContent, anchor: box.dataset['anchor'] }
            : null,
        },
        '*'
      );
    } else if (event.data['type'] === 'test:activate') {
      const box = findBox();
      box?.click();
      window.parent.postMessage(
        { type: 'test:reply', id, found: box !== null },
        '*'
      );
    } else if (event.data['type'] === 'test:placement') {
      channel.post({
        type: 'relic:signing-placed',
        placementEpoch:
          event.data['placementEpoch'] ?? lastLayer?.placementEpoch,
        results: event.data['results'],
      });
      window.parent.postMessage({ type: 'test:reply', id }, '*');
    } else if (event.data['type'] === 'test:hold-placements') {
      holdPlacementReports = true;
      heldPlacement = undefined;
      window.parent.postMessage({ type: 'test:reply', id }, '*');
    } else if (event.data['type'] === 'test:queue-placement') {
      assert(
        lastLayer?.placementEpoch !== undefined,
        'placement epoch missing'
      );
      queuedPlacement = {
        type: 'relic:signing-placed',
        placementEpoch: lastLayer.placementEpoch,
        results: event.data['results'],
      };
      window.parent.postMessage({ type: 'test:reply', id }, '*');
    } else if (event.data['type'] === 'test:release-queued-placement') {
      assert(queuedPlacement, 'no queued placement report');
      channel.post(queuedPlacement);
      queuedPlacement = undefined;
      window.parent.postMessage({ type: 'test:reply', id }, '*');
    } else if (event.data['type'] === 'test:unhold-placements') {
      holdPlacementReports = false;
      heldPlacement = undefined;
      window.parent.postMessage({ type: 'test:reply', id }, '*');
    } else if (event.data['type'] === 'test:hold-drawn') {
      hold = 'relic:signing-box-drawn';
      held = undefined;
      window.parent.postMessage({ type: 'test:reply', id }, '*');
    } else if (event.data['type'] === 'test:hold-changed') {
      hold = 'relic:signing-box-changed';
      held = undefined;
      window.parent.postMessage({ type: 'test:reply', id }, '*');
    } else if (event.data['type'] === 'test:release') {
      assert(held, 'no held authoring event to release');
      channel.post(held);
      held = undefined;
      window.parent.postMessage({ type: 'test:reply', id }, '*');
    } else if (event.data['type'] === 'test:repeat-drawn') {
      assert(lastDrawn && lastLayer, 'no drawing available to replay');
      channel.post({
        ...lastDrawn,
        generation: lastLayer.generation,
        signer: lastLayer.signer,
      });
      window.parent.postMessage({ type: 'test:reply', id }, '*');
    } else if (event.data['type'] === 'test:wrong-signer') {
      assert(lastDrawn && lastLayer, 'no drawing available to replay');
      channel.post({
        ...lastDrawn,
        generation: lastLayer.generation,
        signer: lastLayer.signer === 0 ? 1 : 0,
      });
      window.parent.postMessage({ type: 'test:reply', id }, '*');
    } else if (event.data['type'] === 'test:draw-pointer') {
      const page = root.querySelectorAll<HTMLElement>('section.docx')[1];
      const host = page?.querySelector<HTMLElement>(
        '.relic-docx-signing-layer'
      );
      assert(page && host, 'second page signing layer missing');
      const bounds = page.getBoundingClientRect();
      host.setPointerCapture = () => {};
      const pointer = (type: string, x: number, y: number) =>
        new PointerEvent(type, {
          bubbles: true,
          button: 0,
          pointerId: 7,
          clientX: bounds.left + bounds.width * x,
          clientY: bounds.top + bounds.height * y,
        });
      host.dispatchEvent(pointer('pointerdown', 0.2, 0.5));
      host.dispatchEvent(pointer('pointermove', 0.5, 0.56));
      host.dispatchEvent(pointer('pointerup', 0.5, 0.56));
      window.parent.postMessage({ type: 'test:reply', id }, '*');
    } else if (event.data['type'] === 'test:key') {
      const index = event.data['index'];
      assert(
        index === undefined || typeof index === 'number',
        'invalid box index'
      );
      const box = findBox(index);
      assert(typeof event.data['key'] === 'string', 'key is missing');
      box?.dispatchEvent(
        new KeyboardEvent('keydown', { key: event.data['key'], bubbles: true })
      );
      window.parent.postMessage(
        { type: 'test:reply', id, found: box !== null },
        '*'
      );
    }
  });
  window.parent.postMessage({ type: 'test:frame-ready' }, '*');
  channel.announce();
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

/** A replaced opaque frame must not gain signing access when mounted later. */
export async function runDocxEarlyNavigationCase(): Promise<void> {
  const stage = document.createElement('main');
  const documentRoot = document.createElement('div');
  documentRoot.className = 'doc-document';
  documentRoot.dataset['renderState'] = 'loading';
  const frame = document.createElement('iframe');
  frame.sandbox.add('allow-scripts');
  frame.src = '/frame';
  const slot = createFrameSlot(frame);
  const channel = bindFrameChannel({
    frame,
    role: 'docx',
    readyType: 'relic:sandbox-ready',
    onBound: () => {},
  });
  documentRoot.appendChild(slot);
  const loaded = Promise.withResolvers<void>();
  frame.addEventListener('load', () => loaded.resolve());
  let announcements = 0;
  const onReady = (event: MessageEvent<unknown>): void => {
    if (
      event.source === frame.contentWindow &&
      record(event.data) &&
      event.data['type'] === 'test:frame-ready'
    )
      announcements++;
  };
  window.addEventListener('message', onReady);
  stage.appendChild(documentRoot);
  document.body.appendChild(stage);
  let readonly: DocxSigningHost | undefined;
  try {
    await waitFor(() => announcements === 1, 'original frame did not announce');
    await waitFor(
      () => channel.state === 'bound',
      'original channel did not bind'
    );
    documentRoot.dataset['renderState'] = 'ready';
    const original = frame.contentWindow;
    frame.src = '/frame?replacement';
    await waitFor(
      () => announcements === 2,
      'replacement frame did not announce'
    );
    await waitFor(
      () => channel.state === 'revoked',
      'replacement did not revoke the channel'
    );
    const release = await fetch('/release-frame-load', { method: 'POST' });
    assert(release.ok, 'frame load barrier could not be released');
    await loaded.promise;
    assert(
      frame.contentWindow === original,
      'test replacement changed the iframe WindowProxy'
    );
    readonly = mountDocxSigningHost({
      stage,
      editable: false,
      signer: () => 0,
      generation: () => 0,
      boxes: () => [
        {
          index: 0,
          signer: 0,
          page: 1,
          state: 'mine',
          rect: { x: 0.1, y: 0.65, w: 0.3, h: 0.06 },
        },
      ],
      onMessage: () => {},
    });
    const response = Promise.withResolvers<Record<string, unknown>>();
    const receive = (event: MessageEvent<unknown>): void => {
      if (
        event.source !== frame.contentWindow ||
        !record(event.data) ||
        event.data['type'] !== 'test:reply' ||
        event.data['id'] !== 1
      )
        return;
      window.removeEventListener('message', receive);
      response.resolve(event.data);
    };
    window.addEventListener('message', receive);
    frame.contentWindow?.postMessage({ type: 'test:state', id: 1 }, '*');
    const state = await response.promise;
    assert(
      state['lastLayer'] === undefined &&
        Array.isArray(state['windowRelicMessages']) &&
        state['windowRelicMessages'].length === 0 &&
        !readonly.canUse(frame) &&
        channel.state === 'revoked',
      'replacement frame received a signing layer after early navigation'
    );
  } finally {
    readonly?.dispose();
    channel.dispose();
    window.removeEventListener('message', onReady);
    stage.remove();
  }
}

/** An inert replacement cannot answer the original document's liveness probe. */
export async function runDocxBlankNavigationCase(): Promise<void> {
  const stage = document.createElement('main');
  const root = document.createElement('div');
  root.className = 'doc-document';
  root.dataset['renderState'] = 'loading';
  const frame = document.createElement('iframe');
  frame.sandbox.add('allow-scripts');
  frame.src = '/frame';
  const slot = createFrameSlot(frame);
  const bound = Promise.withResolvers<void>();
  const channel = bindFrameChannel({
    frame,
    role: 'docx',
    readyType: 'relic:sandbox-ready',
    onBound: () => bound.resolve(),
  });
  root.appendChild(slot);
  const loaded = Promise.withResolvers<void>();
  frame.addEventListener('load', () => loaded.resolve(), { once: true });
  stage.appendChild(root);
  document.body.appendChild(stage);
  let navigations = 0;
  const host = mountDocxSigningHost({
    stage,
    editable: false,
    signer: () => 0,
    generation: () => 0,
    boxes: () => [],
    onNavigation: () => navigations++,
    onMessage: () => {},
  });
  try {
    await bound.promise;
    root.dataset['renderState'] = 'ready';
    stage.dispatchEvent(
      new CustomEvent('relic:render-state', { detail: 'ready' })
    );
    assert(host.canUse(frame), 'bound DOCX was not usable');
    const release = await fetch('/release-frame-load', { method: 'POST' });
    assert(release.ok, 'frame load barrier could not be released');
    await loaded.promise;
    await waitFor(
      () => channel.state === 'bound',
      'initial load did not resume'
    );
    const replaced = Promise.withResolvers<void>();
    frame.addEventListener('load', () => replaced.resolve(), { once: true });
    frame.src = 'about:blank';
    await Promise.resolve();
    const afterMutation = { state: channel.state, canUse: host.canUse(frame) };
    assert(
      afterMutation.state === 'revoked' && !afterMutation.canUse,
      `blank source mutation did not revoke: ${JSON.stringify(afterMutation)}`
    );
    await replaced.promise;
    const tick = Promise.withResolvers<void>();
    requestAnimationFrame(() => requestAnimationFrame(() => tick.resolve()));
    await tick.promise;
    const afterLoad = { state: channel.state, canUse: host.canUse(frame) };
    assert(
      afterLoad.state === 'revoked' && !afterLoad.canUse,
      `blank replacement restored signing access: ${JSON.stringify(afterLoad)}`
    );
    assert(
      navigations === 1,
      `expected one navigation notification, got ${navigations}`
    );
  } finally {
    host.dispose();
    channel.dispose();
    stage.remove();
  }
}

/** A pending source change must close signing before any replacement load. */
export async function runDocxPendingNavigationCase(): Promise<void> {
  const stage = document.createElement('main');
  const root = document.createElement('div');
  root.className = 'doc-document';
  root.dataset['renderState'] = 'loading';
  const frame = document.createElement('iframe');
  frame.sandbox.add('allow-scripts');
  frame.src = '/frame';
  const slot = createFrameSlot(frame);
  const bound = Promise.withResolvers<void>();
  const channel = bindFrameChannel({
    frame,
    role: 'docx',
    readyType: 'relic:sandbox-ready',
    onBound: () => bound.resolve(),
  });
  root.appendChild(slot);
  const loaded = Promise.withResolvers<void>();
  frame.addEventListener('load', () => loaded.resolve(), { once: true });
  stage.appendChild(root);
  document.body.appendChild(stage);
  let navigations = 0;
  const host = mountDocxSigningHost({
    stage,
    editable: false,
    signer: () => 0,
    generation: () => 0,
    boxes: () => [],
    onNavigation: () => navigations++,
    onMessage: () => {},
  });
  try {
    await bound.promise;
    root.dataset['renderState'] = 'ready';
    stage.dispatchEvent(
      new CustomEvent('relic:render-state', { detail: 'ready' })
    );
    const release = await fetch('/release-frame-load', { method: 'POST' });
    assert(release.ok, 'frame load barrier could not be released');
    await loaded.promise;
    await waitFor(
      () => channel.state === 'bound',
      'initial frame did not resume'
    );
    assert(host.canUse(frame), 'initial DOCX was not usable');
    frame.src = '/pending-navigation';
    assert(
      !channel.post({ type: 'test:marker' }),
      'source navigation allowed a synchronous channel post'
    );
    const started = await fetch('/navigation-started');
    assert(started.ok, 'replacement navigation did not start');
    assert(
      !host.canUse(frame),
      'pending source navigation retained signing access'
    );
    assert(
      !channel.post({ type: 'test:marker' }),
      'pending source navigation retained the channel'
    );
    assert(
      navigations === 1,
      'pending source navigation did not notify the signing host'
    );
  } finally {
    host.dispose();
    channel.dispose();
    stage.remove();
    await fetch('/release-navigation', { method: 'POST' });
  }
}

/** Attribute changes and synchronous reparenting end an established channel. */
export async function runDocxMutationRevocationCase(): Promise<void> {
  const release = await fetch('/release-frame-load', { method: 'POST' });
  assert(release.ok, 'frame load barrier could not be released');
  for (const mutation of [
    'srcdoc',
    'sandbox',
    'frame-reinsert',
    'ancestor-reinsert',
    'dispose',
  ] as const) {
    const stage = document.createElement('main');
    const root = document.createElement('div');
    root.className = 'doc-document';
    root.dataset['renderState'] = 'ready';
    const frame = document.createElement('iframe');
    frame.sandbox.add('allow-scripts');
    frame.src = '/frame';
    const slot = createFrameSlot(frame);
    const bound = Promise.withResolvers<void>();
    const NativeObserver = window.MutationObserver;
    let disconnected = 0;
    class TrackingObserver extends NativeObserver {
      override disconnect(): void {
        disconnected++;
        super.disconnect();
      }
    }
    window.MutationObserver = TrackingObserver;
    let channel: ReturnType<typeof bindFrameChannel>;
    try {
      channel = bindFrameChannel({
        frame,
        role: 'docx',
        readyType: 'relic:sandbox-ready',
        onBound: () => bound.resolve(),
      });
    } finally {
      window.MutationObserver = NativeObserver;
    }
    root.appendChild(slot);
    const loaded = Promise.withResolvers<void>();
    frame.addEventListener('load', () => loaded.resolve(), { once: true });
    stage.appendChild(root);
    document.body.appendChild(stage);
    let navigations = 0;
    const host = mountDocxSigningHost({
      stage,
      editable: false,
      signer: () => 0,
      generation: () => 0,
      boxes: () => [],
      onNavigation: () => navigations++,
      onMessage: () => {},
    });
    try {
      await Promise.all([bound.promise, loaded.promise]);
      await waitFor(
        () => channel.state === 'bound',
        'initial frame did not resume'
      );
      assert(host.canUse(frame), `${mutation}: initial frame was not usable`);
      switch (mutation) {
        case 'srcdoc':
          frame.srcdoc = '<p>replacement</p>';
          break;
        case 'sandbox':
          frame.setAttribute('sandbox', '');
          break;
        case 'frame-reinsert':
          frame.remove();
          root.appendChild(frame);
          break;
        case 'ancestor-reinsert':
          stage.remove();
          document.body.appendChild(stage);
          break;
        case 'dispose':
          channel.dispose();
          break;
      }
      assert(
        !host.canUse(frame),
        `${mutation} retained signing access before the observer callback`
      );
      await Promise.resolve();
      const result = {
        state: channel.state,
        canUse: host.canUse(frame),
        navigations,
      };
      assert(
        result.state === 'revoked' &&
          !result.canUse &&
          result.navigations === 1,
        `${mutation} did not revoke the signing channel: ${JSON.stringify(result)}`
      );
      assert(
        disconnected === 1,
        `${mutation} left the channel observer connected`
      );
      assert(
        !channel.post({ type: 'test:marker' }),
        `${mutation} retained the channel`
      );
    } finally {
      host.dispose();
      channel.dispose();
      stage.remove();
    }
  }
}

/** A provisional port cannot survive mutation while its initial pong is held. */
export async function runDocxProvisionalMutationCase(): Promise<void> {
  for (const mutate of [true, false]) {
    const frame = document.createElement('iframe');
    frame.sandbox.add('allow-scripts');
    const challenged = Promise.withResolvers<void>();
    const released = Promise.withResolvers<number>();
    const barrierSeen = Promise.withResolvers<number>();
    const deadline = Promise.withResolvers<never>();
    const timer = window.setTimeout(
      () => deadline.reject(new Error('provisional channel control timed out')),
      5000
    );
    const receive = (event: MessageEvent<unknown>): void => {
      if (
        event.source !== frame.contentWindow ||
        event.origin !== 'null' ||
        !record(event.data)
      )
        return;
      if (event.data['type'] === 'test:challenge') challenged.resolve();
      if (
        event.data['type'] === 'test:pong-released' &&
        typeof event.data['payloads'] === 'number'
      )
        released.resolve(event.data['payloads']);
      if (
        event.data['type'] === 'test:barrier-seen' &&
        typeof event.data['payloads'] === 'number'
      )
        barrierSeen.resolve(event.data['payloads']);
    };
    window.addEventListener('message', receive);
    frame.src = '/provisional-frame';
    const slot = createFrameSlot(frame);
    let bindings = 0;
    let revocations = 0;
    const channel = bindFrameChannel({
      frame,
      role: 'docx',
      readyType: 'relic:sandbox-ready',
      onBound(bound) {
        bindings++;
        bound.post({ type: 'test:payload' });
        bound.post({ type: 'test:barrier' });
      },
    });
    channel.onState((state) => {
      if (state === 'revoked') revocations++;
    });
    document.body.appendChild(slot);
    const snapshot = () => ({ state: channel.state, bindings, revocations });
    try {
      await Promise.race([challenged.promise, deadline.promise]);
      const initial = snapshot();
      assert(
        initial.state === 'waiting' && initial.bindings === 0,
        'held challenge bound early'
      );
      assert(
        !channel.post({ type: 'test:payload' }),
        'provisional channel accepted a payload'
      );
      if (mutate) {
        frame.setAttribute('sandbox', 'allow-scripts allow-modals');
        const changed = snapshot();
        assert(
          changed.state === 'revoked' && changed.revocations === 1,
          'provisional mutation did not revoke'
        );
      }
      frame.contentWindow?.postMessage({ type: 'test:release-pong' }, '*');
      const beforeReply = await Promise.race([
        released.promise,
        deadline.promise,
      ]);
      const afterRelease = snapshot();
      if (mutate) {
        assert(
          beforeReply === 0 &&
            afterRelease.bindings === 0 &&
            afterRelease.revocations === 1 &&
            afterRelease.state === 'revoked',
          'revoked provisional channel bound or released a payload'
        );
      } else {
        const count = await Promise.race([
          barrierSeen.promise,
          deadline.promise,
        ]);
        const delivered = snapshot();
        assert(
          count === 1 &&
            delivered.bindings === 1 &&
            delivered.revocations === 0 &&
            delivered.state === 'bound',
          'live initial setup did not bind and deliver its payload'
        );
      }
    } finally {
      clearTimeout(timer);
      channel.dispose();
      window.removeEventListener('message', receive);
      frame.remove();
    }
  }
}

/** Freeze configuration at bind and track the first connection synchronously. */
export async function runDocxPreReadyMutationCase(): Promise<void> {
  for (const scenario of [
    'source',
    'sandbox',
    'frame-move',
    'ancestor-move',
    'remount',
  ] as const) {
    const frame = document.createElement('iframe');
    frame.sandbox.add('allow-scripts');
    frame.src = '/provisional-frame';
    const slot = createFrameSlot(frame);
    let bindings = 0;
    let revocations = 0;
    const channel = bindFrameChannel({
      frame,
      role: 'docx',
      readyType: 'relic:sandbox-ready',
      onBound(bound) {
        bindings++;
        bound.post({ type: 'test:payload' });
      },
    });
    channel.onState((state) => {
      if (state === 'revoked') revocations++;
    });
    const root = document.createElement('div');
    const first = document.createElement('div');
    const second = document.createElement('div');
    first.appendChild(slot);
    document.body.appendChild(root);
    try {
      if (scenario === 'source') {
        frame.src = '/frame?replacement';
      } else if (scenario === 'sandbox') {
        frame.setAttribute('sandbox', 'allow-scripts allow-modals');
      } else {
        root.replaceChildren(first);
        if (scenario === 'frame-move') {
          second.appendChild(frame);
        } else if (scenario === 'ancestor-move') {
          first.remove();
          second.appendChild(slot);
          root.appendChild(second);
        } else {
          root.replaceChildren(first);
        }
      }
      assert(
        channel.state === 'revoked' && bindings === 0 && revocations === 1,
        `${scenario} did not synchronously revoke before ready`
      );
      assert(
        !channel.post({ type: 'test:payload' }),
        `${scenario} allowed a payload`
      );
    } finally {
      channel.dispose();
      root.remove();
    }
  }
}

/** Runs in the shell with a genuinely opaque fixture frame. */
export async function runDocxBridgeCase(): Promise<void> {
  const stage = document.createElement('main');
  const documentRoot = document.createElement('div');
  documentRoot.className = 'doc-document';
  documentRoot.dataset['renderState'] = 'loading';
  const frame = document.createElement('iframe');
  frame.sandbox.add('allow-scripts');
  frame.src = '/frame';
  const slot = createFrameSlot(frame);
  const channel = bindFrameChannel({
    frame,
    role: 'docx',
    readyType: 'relic:sandbox-ready',
    onBound: () => {},
  });
  documentRoot.appendChild(slot);
  let frameLoaded = false;
  frame.addEventListener('load', () => {
    frameLoaded = true;
  });
  frame.style.cssText = 'width:700px;height:600px;';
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
  let navigations = 0;
  const readonly = mountDocxSigningHost({
    stage,
    editable: false,
    signer: () => 0,
    generation: () => 0,
    boxes: () => [existing],
    onNavigation: () => navigations++,
    onMessage: (message) => {
      if (message.type === 'relic:signing-box-activate' && message.index === 0)
        activations++;
    },
  });
  let requestId = 0;
  const askFrame = (
    type: string,
    data: Record<string, unknown> = {}
  ): Promise<Record<string, unknown>> => {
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
    frame.contentWindow?.postMessage({ ...data, type, id }, '*');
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
  const waitFrame = async (
    predicate: (state: Record<string, unknown>) => boolean,
    detail: string
  ): Promise<Record<string, unknown>> => {
    for (let attempts = 0; attempts < 100; attempts++) {
      const state = await askFrame('test:state');
      if (predicate(state)) return state;
      const next = Promise.withResolvers<void>();
      requestAnimationFrame(() => next.resolve());
      await next.promise;
    }
    throw new Error(detail);
  };
  try {
    await waitFor(
      () => frameReady && channel.state === 'bound',
      'opaque frame did not bind'
    );
    assert(!frameLoaded, 'frame load barrier did not hold');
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
    const release = await fetch('/release-frame-load', { method: 'POST' });
    assert(release.ok, 'frame load barrier could not be released');
    await waitFor(
      () => frameLoaded && channel.state === 'bound',
      'opaque frame did not finish initial load'
    );
    assert(
      navigations === 0 && readonly.canUse(frame),
      'initial frame load revoked a ready signing host'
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
    let attestationGate: Promise<void> | undefined;
    let attestStarted = 0;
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
          attestStarted++;
          if (attestationGate) await attestationGate;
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
    const createComposer = (
      paged: 'pdf' | 'docx' | null = 'docx',
      member: string | null = null
    ) =>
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
        paged,
        member,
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

    const racePanel = createComposer();
    await addBox(racePanel);
    const firstEmail = racePanel.querySelector<HTMLInputElement>(
      'input[type="email"]'
    );
    assert(firstEmail, 'first signer is missing');
    findButton(racePanel, 'Add signer').click();
    const secondEmail = racePanel.querySelector<HTMLInputElement>(
      'input[aria-label="Signer 2 email"]'
    );
    assert(secondEmail, 'second signer is missing');
    const layerOf = (
      state: Record<string, unknown>
    ): Record<string, unknown> => {
      const layer = state['lastLayer'];
      assert(record(layer), 'frame layer missing');
      return layer;
    };
    const afterMutation = async (action: () => void, detail: string) => {
      const before = await askFrame('test:state');
      const generation = layerOf(before)['generation'];
      assert(typeof generation === 'number', 'frame generation missing');
      action();
      return waitFrame(
        (state) =>
          record(state['lastLayer']) &&
          typeof state['lastLayer']['generation'] === 'number' &&
          state['lastLayer']['generation'] > generation,
        detail
      );
    };
    const expectHeld = async (type: string) =>
      waitFrame((state) => state['held'] === type, `${type} was not held`);
    const expectResync = async (
      action: () => Promise<unknown>,
      detail: string
    ) => {
      const before = await askFrame('test:state');
      const count = before['layerUpdates'];
      const boxes = JSON.stringify(layerOf(before)['boxes']);
      assert(typeof count === 'number', 'frame update count missing');
      await action();
      const after = await waitFrame(
        (state) =>
          typeof state['layerUpdates'] === 'number' &&
          state['layerUpdates'] > count,
        `${detail}: frame did not receive a fresh layer`
      );
      assert(
        JSON.stringify(layerOf(after)['boxes']) === boxes,
        `${detail}: stale event changed the composer boxes`
      );
    };

    await afterMutation(
      () => secondEmail.focus(),
      'signer selection did not advance generation'
    );
    await askFrame('test:hold-changed');
    assert(
      (await askFrame('test:key', { key: 'ArrowRight' }))['found'],
      'box to move missing'
    );
    await expectHeld('relic:signing-box-changed');
    await afterMutation(() => {
      secondEmail.value = 'second@example.test';
      secondEmail.dispatchEvent(new Event('input', { bubbles: true }));
    }, 'editing email did not advance generation');
    await expectResync(() => askFrame('test:release'), 'stale moved box');

    await askFrame('test:hold-changed');
    assert(
      (await askFrame('test:key', { key: 'Delete' }))['found'],
      'box to remove missing'
    );
    await expectHeld('relic:signing-box-changed');
    await afterMutation(
      () => firstEmail.focus(),
      'signer selection did not advance generation'
    );
    await expectResync(() => askFrame('test:release'), 'stale removed box');

    await afterMutation(
      () => secondEmail.focus(),
      'second signer was not selected'
    );
    await askFrame('test:hold-drawn');
    findButton(racePanel, 'Add box on this page').click();
    await expectHeld('relic:signing-box-drawn');
    await afterMutation(
      () => firstEmail.focus(),
      'first signer was not selected'
    );
    await expectResync(
      () => askFrame('test:release'),
      'drawn box after signer change'
    );

    await afterMutation(
      () => secondEmail.focus(),
      'second signer was not selected'
    );
    await askFrame('test:hold-drawn');
    findButton(racePanel, 'Add box on this page').click();
    await expectHeld('relic:signing-box-drawn');
    const removeSecond =
      secondEmail.parentElement?.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove signer"]'
      );
    assert(removeSecond, 'second signer remove button missing');
    await afterMutation(
      () => removeSecond.click(),
      'removing signer did not advance generation'
    );
    await expectResync(
      () => askFrame('test:release'),
      'drawn box after signer removal'
    );
    await expectResync(
      () => askFrame('test:wrong-signer'),
      'wrong-signer drawn box'
    );

    const beforeMove = await askFrame('test:state');
    const previousBoxes = JSON.stringify(layerOf(beforeMove)['boxes']);
    assert(
      (await askFrame('test:key', { key: 'ArrowRight' }))['found'],
      'normal move box missing'
    );
    await waitFrame(
      (state) =>
        record(state['lastLayer']) &&
        JSON.stringify(state['lastLayer']['boxes']) !== previousBoxes,
      'normal keyboard move did not reach composer'
    );
    assert(
      (await askFrame('test:key', { key: 'Delete' }))['found'],
      'normal remove box missing'
    );
    await expectLayer(true, 0);
    await askFrame('test:draw-pointer');
    await expectLayer(true, 1);
    assert(
      (await askFrame('test:key', { key: 'Delete' }))['found'],
      'pointer-drawn box missing'
    );
    await expectLayer(true, 0);
    await addBox(racePanel);
    racePanel
      .querySelector<HTMLButtonElement>('button[aria-label="Close signing"]')
      ?.click();
    await expectLayer(false, 1);

    const remapPanel = createComposer();
    await addBox(remapPanel);
    const removedFirst = remapPanel.querySelector<HTMLInputElement>(
      'input[aria-label="Signer 1 email"]'
    );
    findButton(remapPanel, 'Add signer').click();
    const remainingSecond = remapPanel.querySelector<HTMLInputElement>(
      'input[aria-label="Signer 2 email"]'
    );
    assert(removedFirst && remainingSecond, 'remap signer fields missing');
    await afterMutation(
      () => remainingSecond.focus(),
      'remap signer was not selected'
    );
    findButton(remapPanel, 'Add box on this page').click();
    const twoBoxes = await expectLayer(true, 2);
    const authoredBoxes = layerOf(twoBoxes)['boxes'];
    assert(
      Array.isArray(authoredBoxes) && record(authoredBoxes[1]),
      'second signer box missing'
    );
    const secondBox = authoredBoxes[1];
    assert(secondBox['signer'] === 1, 'second box belongs to the wrong signer');
    await askFrame('test:hold-changed');
    assert(
      (await askFrame('test:key', { key: 'ArrowRight', index: 1 }))['found'],
      'second signer box to move missing'
    );
    await expectHeld('relic:signing-box-changed');
    const removeFirst =
      removedFirst.parentElement?.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove signer"]'
      );
    assert(removeFirst, 'first signer remove button missing');
    const remapped = await afterMutation(
      () => removeFirst.click(),
      'removing the first signer did not advance generation'
    );
    const remappedLayer = layerOf(remapped);
    const remappedBoxes = remappedLayer['boxes'];
    assert(
      remappedLayer['signer'] === 0 &&
        Array.isArray(remappedBoxes) &&
        remappedBoxes.length === 1 &&
        record(remappedBoxes[0]) &&
        remappedBoxes[0]['signer'] === 0 &&
        JSON.stringify(remappedBoxes[0]['anchor']) ===
          JSON.stringify(secondBox['anchor']),
      'removing an earlier signer did not preserve the selected signer and their box'
    );
    await expectResync(
      () => askFrame('test:release'),
      'changed box after signer renumbering'
    );
    const removeLast =
      remainingSecond.parentElement?.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove signer"]'
      );
    assert(removeLast, 'last signer remove button missing');
    await afterMutation(
      () => removeLast.click(),
      'removing the last signer did not advance generation'
    );
    await expectResync(
      () => askFrame('test:wrong-signer'),
      'drawn box without a signer'
    );
    findButton(remapPanel, 'Add signer').click();
    await expectLayer(true, 0);
    remapPanel
      .querySelector<HTMLButtonElement>('button[aria-label="Close signing"]')
      ?.click();
    await expectLayer(false, 1);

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
    const gate = Promise.withResolvers<void>();
    attestationGate = gate.promise;
    send.click();
    await waitFor(() => attestStarted === 1, 'attestation did not start');
    assert(
      findButton(sendPanel, 'Add box on this page').disabled,
      'keyboard placement stayed enabled while sealing'
    );
    await expectResync(
      () => askFrame('test:repeat-drawn'),
      'drawing while sending'
    );
    gate.resolve();
    attestationGate = undefined;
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
      layout.v === 2 && layout.member === null && layout.boxes.length === 1,
      'sealed layout is not v2 with one box'
    );
    const sealedBox = layout.boxes[0];
    assert(
      sealedBox &&
        'anchor' in sealedBox &&
        sealedBox.page === 2 &&
        JSON.stringify(sealedBox.anchor) === JSON.stringify(expected['anchor']),
      'sealed v2 layout lost the frame anchor'
    );
    await waitFor(
      () => sent === 1,
      'composer did not finish after local request'
    );
    sendPanel
      .querySelector<HTMLButtonElement>('button[aria-label="Close signing"]')
      ?.click();

    const cases = [
      { paged: 'docx', member: 'contracts/agreement.docx', boxes: true },
      { paged: 'pdf', member: null, boxes: true },
      { paged: 'pdf', member: 'contracts/agreement.pdf', boxes: true },
      { paged: 'docx', member: 'contracts/agreement.docx', boxes: false },
      { paged: 'pdf', member: null, boxes: false },
      { paged: null, member: null, boxes: false },
    ] as const;
    for (const testCase of cases) {
      let pdfRoot: HTMLElement | undefined;
      if (testCase.paged === 'pdf') {
        pdfRoot = document.createElement('div');
        pdfRoot.className = 'doc-pdf';
        const canvas = document.createElement('canvas');
        canvas.className = 'relic-page';
        canvas.dataset['pageNumber'] = '2';
        canvas.dataset['pageCount'] = '2';
        canvas.style.cssText = 'width:600px;height:800px';
        pdfRoot.appendChild(canvas);
        stage.appendChild(pdfRoot);
      }
      const casePanel = createComposer(testCase.paged, testCase.member);
      let expectedBox: Record<string, unknown> | undefined;
      if (testCase.boxes) {
        if (testCase.paged === 'docx') expectedBox = await addBox(casePanel);
        else {
          findButton(casePanel, 'Add box on this page').click();
          await waitFor(
            () => casePanel.textContent?.includes('1 box') === true,
            'PDF keyboard box was not placed'
          );
        }
      }
      const field = casePanel.querySelector<HTMLInputElement>(
        'input[type="email"]'
      );
      assert(field, 'matrix signer field missing');
      field.value = 'signer@example.test';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      const button = findButton(casePanel, 'Review and send');
      button.click();
      await waitFor(
        () => button.textContent === 'Send with passkey',
        'matrix composer review did not complete'
      );
      captured = undefined;
      const previousSent = sent;
      button.click();
      await waitFor(
        () => captured !== undefined || !button.disabled,
        'matrix composer did not reach its local request sink'
      );
      const response = captured as Record<string, unknown> | undefined;
      assert(
        typeof response?.['layout_ciphertext'] === 'string',
        `matrix composer failed before sealing: ${casePanel.textContent ?? ''}`
      );
      const openedLayout = await openSigningLayout({
        signingKey,
        relicId,
        version: 1,
        ciphertext: response['layout_ciphertext'],
        signerCount: 1,
      });
      const v2 =
        testCase.boxes &&
        (testCase.paged !== 'pdf' || testCase.member !== null);
      assert(
        openedLayout.v === (v2 ? 2 : 1) &&
          openedLayout.boxes.length === (testCase.boxes ? 1 : 0),
        `wrong layout version or box count for ${JSON.stringify(testCase)}`
      );
      if (openedLayout.v === 2)
        assert(
          openedLayout.member === testCase.member,
          'sealed member was not bound'
        );
      const box = openedLayout.boxes[0];
      if (testCase.boxes) {
        assert(
          box && box.signer === 0 && box.page === 2,
          'sealed box lost its signer or page'
        );
        assert(
          'anchor' in box === (testCase.paged === 'docx'),
          'sealed box has the wrong anchor shape'
        );
        if (expectedBox && 'anchor' in box)
          assert(
            JSON.stringify(box.anchor) ===
              JSON.stringify(expectedBox['anchor']),
            'folder DOCX layout lost its anchor'
          );
      }
      await waitFor(
        () => sent === previousSent + 1,
        'matrix composer did not finish'
      );
      casePanel
        .querySelector<HTMLButtonElement>('button[aria-label="Close signing"]')
        ?.click();
      pdfRoot?.remove();
    }
    readonly.dispose();
    await controllerPlacementCase(stage, documentRoot, frame, askFrame);
    await controllerComposerCases(stage, documentRoot);
  } finally {
    readonly.dispose();
    channel.dispose();
    window.removeEventListener('message', onReady);
    stage.remove();
  }
}

async function controllerPlacementCase(
  stage: HTMLElement,
  documentRoot: HTMLElement,
  frame: HTMLIFrameElement,
  askFrame: (
    type: string,
    data?: Record<string, unknown>
  ) => Promise<Record<string, unknown>>
): Promise<void> {
  const bytes = new TextEncoder().encode('folder with two signed members');
  const built = await buildCertificate({
    access: 'public',
    signers: 1,
    content: bytes,
  });
  const cert = built.cert as unknown as SigningCertificate;
  const layout = {
    v: 2,
    member: 'contracts/lease.docx',
    boxes: [
      {
        signer: 0,
        page: 1,
        rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.1 },
        anchor: { block: 1, offset: 0.1, sha256: 'a'.repeat(64) },
      },
    ],
  };
  const ciphertext = await sealSigningLayout({
    signingKey: built.signingKey,
    relicId: RELIC_ID,
    version: VERSION,
    signerCount: 1,
    layout,
    paged: 'docx',
    member: layout.member,
  });
  const statement = {
    ...parseStatement('signing_request', cert.request.statement),
    layout_sha256: layoutCiphertextSha256(ciphertext),
  };
  const bytesToSign = statementBytes('signing_request', statement);
  const signature = await signStatement(
    async (data) =>
      new Uint8Array(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          built.owner.sig.privateKey,
          toBuffer(data)
        )
      ),
    bytesToSign
  );
  const passkey = await virtualPasskey();
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const credential = await passkey.assert({
    challenge: encodeBase64url(
      await attestationChallenge(nonce, [bytesToSign])
    ),
    origin: built.origin,
    rpId: built.rpId,
  });
  const request = {
    request_id: statement.request_id,
    version: VERSION,
    status: 'open',
    owner: cert.owner,
    request: {
      ...cert.request,
      statement,
      signature,
      layout_ciphertext: ciphertext,
      attestation: {
        nonce: encodeBase64url(nonce),
        credential,
        credential_id: passkey.credentialId,
        public_key_jwk: passkey.publicKeyJwk,
        alg: -7,
        passkey_registered_at: null,
      },
    },
    signers: [
      {
        index: 0,
        email: statement.signers[0]!.email,
        identity: null,
        status: 'ready',
        signature: null,
      },
    ],
  } as unknown as SigningRequestJSON;
  const pendingPasskey = Promise.withResolvers<Credential | null>();
  let signatureSubmissions = 0;
  let passkeyRequests = 0;
  const deps = {
    serviceOrigin: built.origin,
    credentials: {
      get: () => {
        passkeyRequests++;
        return pendingPasskey.promise;
      },
    },
    fetch: async (url: RequestInfo | URL) => {
      if (String(url).endsWith('/signatures')) signatureSubmissions++;
      if (String(url).endsWith('/signing/options'))
        return Response.json({
          nonce: encodeBase64url(new Uint8Array(32)),
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          public_key: {
            rpId: built.rpId,
            timeout: 300_000,
            userVerification: 'required',
            allowCredentials: [],
          },
          request_id: statement.request_id,
          version: VERSION,
          version_digest: statement.ciphertext_sha256,
          content_mac: statement.content_mac,
          request_sha256: signingRequestSha256(statement),
          signer_index: 0,
          signer_identity_id: null,
          opened_receipt_sha256: null,
          consent: { id: SIGN_CONSENT_ID, text: SIGN_CONSENT_TEXT },
        });
      return Response.json(
        String(url).includes('/signing/read')
          ? {
              requests: [request],
              me: { signer_index: 0 },
              locked_versions: [],
            }
          : { email: statement.signers[0]!.email }
      );
    },
  } as unknown as ViewerDeps;
  const view = {
    content: contentFromBytes(bytes),
    folder: {
      whole: contentFromBytes(bytes),
      header: { name: 'Lease packet' },
      manifest: { entries: [{ path: layout.member }, { path: 'terms.pdf' }] },
      index: 0,
    },
    route: 'sandboxed-document',
    documentKind: 'docx',
    version: VERSION,
    versionDigest: cert.ciphertext_sha256,
    keyFor: async () => Uint8Array.from({ length: 16 }, (_, i) => i + 1),
  } as unknown as ReadyView;
  const previousState = await askFrame('test:state');
  const previousLayer = previousState['lastLayer'];
  const previousEpoch = record(previousLayer)
    ? previousLayer['placementEpoch']
    : undefined;
  const waitForLayerEpoch = async (
    previous: unknown,
    requireHeld: boolean
  ): Promise<number> => {
    for (let attempts = 0; attempts < 100; attempts++) {
      const state = await askFrame('test:state');
      const layer = state['lastLayer'];
      if (
        record(layer) &&
        typeof layer['placementEpoch'] === 'number' &&
        layer['placementEpoch'] !== previous &&
        (!requireHeld ||
          state['heldPlacementEpoch'] === layer['placementEpoch'])
      )
        return layer['placementEpoch'];
      const tick = Promise.withResolvers<void>();
      requestAnimationFrame(() => tick.resolve());
      await tick.promise;
    }
    throw new Error('frame did not report a fresh placement epoch');
  };
  const available = Promise.withResolvers<() => void>();
  const dispose = mountSigning({
    view,
    deps,
    relicId: RELIC_ID,
    usercontentOrigin: location.origin,
    stage,
    onAvailable: (open) => {
      if (open) available.resolve(open);
    },
    onOpenVersion: () => {},
    onSignIn: () => {},
  });
  try {
    const open = await available.promise;
    const signButton = findButton(stage, 'Sign here');
    assert(signButton.disabled, 'unconfirmed DOCX placement allowed signing');
    open();
    const blocked = document.querySelector<HTMLElement>(
      'aside[aria-label="Signing"]'
    );
    assert(blocked !== null, 'signing status missing');
    assert(
      blocked?.textContent?.includes('could not be confirmed'),
      'status did not explain the blocked position'
    );
    const statusSign = findButton(blocked, 'Sign');
    statusSign.click();
    assert(
      blocked.isConnected &&
        blocked
          .querySelector('[role="status"]')
          ?.textContent?.includes('could not be confirmed') &&
        !document.querySelector('aside[aria-label="Sign"]'),
      'status opened approval before placement'
    );
    await askFrame('test:activate');
    assert(
      !document.querySelector('aside[aria-label="Sign"]'),
      'unconfirmed frame box opened approval'
    );
    const confirmedEpoch = await waitForLayerEpoch(previousEpoch, false);

    await askFrame('test:placement', {
      results: [{ index: 0, page: 2, anchored: true }],
    });
    await waitFor(
      () => !signButton.disabled,
      'confirmed reflowed box did not enable signing'
    );
    await askFrame('test:hold-placements');
    await askFrame('test:queue-placement', {
      results: [{ index: 0, page: 2, anchored: true }],
    });
    const activeChannel = frameChannel(frame);
    assert(activeChannel, 'DOCX channel was not registered');
    const channelState = () => activeChannel.state;
    assert(channelState() === 'bound', 'DOCX channel was not bound');
    frame.dispatchEvent(new Event('load'));
    assert(
      channelState() === 'suspended' && signButton.disabled,
      'suspension retained placement permission'
    );
    await waitFor(
      () => channelState() === 'bound',
      'DOCX channel did not rebound'
    );
    const reboundEpoch = await waitForLayerEpoch(confirmedEpoch, true);
    assert(signButton.disabled, 'rebound reused the previous placement');
    const staleDelivered = Promise.withResolvers<void>();
    const staleTimer = window.setTimeout(
      () =>
        staleDelivered.reject(
          new Error('stale placement did not arrive on the port')
        ),
      5000
    );
    const unsubscribeStale = activeChannel.subscribe((data) => {
      if (
        record(data) &&
        data['type'] === 'relic:signing-placed' &&
        data['placementEpoch'] === confirmedEpoch &&
        JSON.stringify(data['results']) ===
          JSON.stringify([{ index: 0, page: 2, anchored: true }])
      )
        staleDelivered.resolve();
    });
    try {
      await Promise.all([
        askFrame('test:release-queued-placement'),
        staleDelivered.promise,
      ]);
    } finally {
      clearTimeout(staleTimer);
      unsubscribeStale();
    }
    assert(signButton.disabled, 'a stale queued placement restored signing');
    statusSign.click();
    assert(
      !document.querySelector('aside[aria-label="Sign"]'),
      'a stale queued placement opened approval'
    );
    await askFrame('test:placement', {
      placementEpoch: reboundEpoch,
      results: [{ index: 0, page: 2, anchored: true }],
    });
    await waitFor(
      () => !signButton.disabled,
      'fresh rebound placement did not enable signing'
    );
    await askFrame('test:unhold-placements');
    statusSign.click();
    const panel = document.querySelector<HTMLElement>(
      'aside[aria-label="Sign"]'
    );
    assert(panel !== null, 'signer panel missing');
    assert(
      panel
        ?.querySelector('.signing-summary')
        ?.textContent?.includes('pages 2'),
      'approval omitted the resolved page'
    );
    assert(
      panel.textContent?.includes('complete folder "Lease packet"') &&
        panel.textContent.includes('including all 2 files'),
      'folder consent omitted scope'
    );
    await askFrame('test:placement', {
      results: [{ index: 0, page: 1, anchored: false }],
    });
    await waitFor(
      () => signButton.disabled,
      'unconfirmed updated placement did not block signing'
    );
    await askFrame('test:placement', {
      results: [{ index: 0, page: 2, anchored: true }],
    });
    await waitFor(() => !signButton.disabled, 'placement did not recover');
    const name = panel.querySelector<HTMLInputElement>(
      'input[autocomplete="name"]'
    )!;
    const consent = panel.querySelector<HTMLInputElement>(
      'input[type="checkbox"]'
    )!;
    name.value = 'Signer';
    name.dispatchEvent(new Event('input'));
    consent.checked = true;
    consent.dispatchEvent(new Event('change'));
    assert(
      panel.textContent?.includes(
        'positions changed or could not be confirmed'
      ),
      'open panel did not reject changed placement'
    );
    panel.remove();

    await askFrame('test:placement', {
      results: [{ index: 0, page: 2, anchored: true }],
    });
    await waitFor(() => !signButton.disabled, 'placement did not recover');
    signButton.click();
    const navigating = document.querySelector<HTMLElement>(
      'aside[aria-label="Sign"]'
    );
    assert(navigating, 'confirmed placement did not open navigation test');
    const navigationName = navigating.querySelector<HTMLInputElement>(
      'input[autocomplete="name"]'
    )!;
    const navigationConsent = navigating.querySelector<HTMLInputElement>(
      'input[type="checkbox"]'
    )!;
    const navigationSign =
      navigating.querySelector<HTMLButtonElement>('button.btn.primary')!;
    navigationName.value = 'Signer';
    navigationName.dispatchEvent(new Event('input'));
    navigationConsent.checked = true;
    navigationConsent.dispatchEvent(new Event('change'));
    await waitFor(
      () => !navigationSign.disabled,
      'navigation test approval did not prepare'
    );
    navigationSign.click();
    assert(passkeyRequests === 1, 'navigation test did not begin passkey');
    const oldWindow = frame.contentWindow;
    const loaded = Promise.withResolvers<void>();
    frame.addEventListener('load', () => loaded.resolve(), { once: true });
    frame.src = `/frame?reload=${crypto.randomUUID()}`;
    await loaded.promise;
    assert(
      frame.contentWindow === oldWindow,
      'iframe WindowProxy changed during reload'
    );
    assert(
      documentRoot.dataset['renderState'] === 'ready',
      'test changed the shell readiness marker'
    );
    assert(signButton.disabled, 'reload preserved stale signing permission');
    pendingPasskey.resolve({} as Credential);
    await waitFor(
      () =>
        navigating.textContent?.includes(
          'positions changed or could not be confirmed'
        ) === true,
      'pending passkey did not reject the navigated frame'
    );
    assert(signatureSubmissions === 0, 'navigated frame submitted a signature');
    navigating.remove();
    signButton.click();
    assert(
      !document.querySelector('aside[aria-label="Sign"]'),
      'navigated frame reopened approval'
    );
    frame.contentWindow?.postMessage(
      {
        type: 'test:placement',
        id: 999,
        results: [{ index: 0, page: 2, anchored: true }],
      },
      '*'
    );
    const tick = Promise.withResolvers<void>();
    setTimeout(tick.resolve, 0);
    await tick.promise;
    assert(signButton.disabled, 'navigated document restored stale placement');
    const remounted = Promise.withResolvers<() => void>();
    const disposeRemounted = mountSigning({
      view,
      deps,
      relicId: RELIC_ID,
      usercontentOrigin: location.origin,
      stage,
      onAvailable: (open) => {
        if (open) remounted.resolve(open);
      },
      onOpenVersion: () => {},
      onSignIn: () => {},
    });
    try {
      await remounted.promise;
      const state = await askFrame('test:state');
      assert(
        state['lastLayer'] === undefined,
        'remounted host posted a layer into a navigated document'
      );
      await askFrame('test:placement', {
        results: [{ index: 0, page: 2, anchored: true }],
      });
      assert(
        [...stage.querySelectorAll<HTMLButtonElement>('button')]
          .filter((button) => button.textContent === 'Sign here')
          .every((button) => button.disabled),
        'navigated frame restored placement after signing remounted'
      );
    } finally {
      disposeRemounted();
    }
  } finally {
    dispose();
    document.querySelectorAll('aside.signing-panel').forEach((panel) => {
      panel.remove();
    });
  }
}

async function controllerComposerCases(
  stage: HTMLElement,
  documentRoot: HTMLElement
): Promise<void> {
  const content = contentFromBytes(new TextEncoder().encode('fixture'));
  const available = Promise.withResolvers<() => void>();
  let openCurrent: (() => void) | undefined;
  const view = {
    content,
    route: 'sandboxed-document',
    documentKind: 'docx',
    version: 1,
    versionDigest: '0'.repeat(64),
    keyFor: async () => new Uint8Array(16),
    manage: true,
    settings: { signing: true },
    shareUrl: `${location.origin}/fixture`,
  } as unknown as ReadyView;
  let sentRequest = Promise.withResolvers<Response>();
  let sentStarted = Promise.withResolvers<void>();
  let sends = 0;
  let reads = 0;
  let accepted = false;
  const acceptedRequest = {
    status: 'open',
    version: 1,
    owner: { identity: { identity_id: 'owner', email: 'owner@example.test' } },
    request: { statement: null },
    signers: [],
  };
  const deps = {
    serviceOrigin: location.origin,
    privateKeys: {
      attest: async (
        _deps: unknown,
        request: { build: (identity: string) => unknown }
      ) => {
        request.build('a'.repeat(64));
        return {
          identity: {
            identityId: 'a'.repeat(64),
            sign: async () => new Uint8Array(64),
          },
          bundle: {},
        };
      },
    },
    fetch: async (url: RequestInfo | URL) => {
      if (String(url).endsWith('/signing/requests')) {
        sends++;
        sentStarted.resolve();
        return sentRequest.promise;
      }
      if (String(url).includes('/signing/read')) {
        reads++;
        return Response.json({
          requests: accepted ? [acceptedRequest] : [],
          me: null,
          locked_versions: [],
        });
      }
      return Response.json({ email: null });
    },
  } as unknown as ViewerDeps;
  const mount = (
    value: ReadyView,
    options: ViewerDeps,
    ready: typeof available,
    target: HTMLElement = stage,
    relicId: string = RELIC_ID
  ) =>
    mountSigning({
      view: value,
      deps: options,
      relicId,
      usercontentOrigin: location.origin,
      stage: target,
      onAvailable: (open) => {
        openCurrent = open;
        if (open) ready.resolve(open);
      },
      onOpenVersion: () => {},
      onSignIn: () => {},
    });
  const startSend = async (open: () => void): Promise<HTMLElement> => {
    open();
    const panel = document.querySelector<HTMLElement>(
      'aside[aria-label="Request signatures"]'
    );
    assert(panel, 'signing request editor did not open');
    const email = panel.querySelector<HTMLInputElement>('input[type="email"]');
    assert(email, 'composer signer field missing');
    email.value = 'old@example.test';
    email.dispatchEvent(new Event('input', { bubbles: true }));
    const send = findButton(panel, 'Review and send');
    send.click();
    await waitFor(
      () => send.textContent === 'Send with passkey',
      'composer review did not complete'
    );
    send.click();
    await sentStarted.promise;
    return panel;
  };
  const dispose = mount(view, deps, available);
  try {
    const open = await available.promise;
    open();
    open();
    assert(
      document.querySelectorAll('aside[aria-label="Request signatures"]')
        .length === 1,
      'multiple composers opened'
    );
    document
      .querySelector<HTMLButtonElement>(
        'aside[aria-label="Request signatures"] button[aria-label="Close signing"]'
      )!
      .click();
    open();
    assert(
      document.querySelectorAll('aside[aria-label="Request signatures"]')
        .length === 1,
      'closed composer could not be reopened'
    );
    const oldPanel = document.querySelector<HTMLElement>(
      'aside[aria-label="Request signatures"]'
    )!;
    const email = oldPanel.querySelector<HTMLInputElement>(
      'input[type="email"]'
    )!;
    email.value = 'old@example.test';
    email.dispatchEvent(new Event('input', { bubbles: true }));
    const send = findButton(oldPanel, 'Review and send');
    send.click();
    await waitFor(
      () => send.textContent === 'Send with passkey',
      'old editor review did not complete'
    );
    send.click();
    await sentStarted.promise;
    const close = oldPanel.querySelector<HTMLButtonElement>(
      'button[aria-label="Close signing"]'
    )!;
    assert(close.disabled, 'submitted request did not visibly block close');
    close.click();
    open();
    assert(
      oldPanel.isConnected &&
        document.querySelectorAll('aside[aria-label="Request signatures"]')
          .length === 1,
      'a pending request allowed another editor'
    );
    const readsBefore = reads;
    accepted = true;
    sentRequest.resolve(Response.json(acceptedRequest));
    await waitFor(
      () => reads > readsBefore,
      'accepted request was not reconciled'
    );
    await waitFor(
      () => openCurrent !== undefined && openCurrent !== open,
      'accepted request did not update the signing action'
    );
    openCurrent!();
    const status = document.querySelector<HTMLElement>(
      'aside.signing-panel[aria-label="Signing request refused"]'
    );
    assert(status, 'accepted request refusal panel is missing');
    assert(
      status?.textContent?.includes(
        'This signing request could not be verified'
      ),
      'accepted signing request was not exposed'
    );
    status.remove();
    oldPanel
      .querySelector<HTMLButtonElement>('button[aria-label="Close signing"]')!
      .click();
  } finally {
    dispose();
  }
  assert(
    !document.querySelector('aside[aria-label="Request signatures"]'),
    'disposed composer remained open'
  );
  assert(documentRoot.isConnected, 'test document was removed');
  accepted = false;

  sentRequest = Promise.withResolvers<Response>();
  sentStarted = Promise.withResolvers<void>();
  const nextReady = Promise.withResolvers<() => void>();
  const disposeSending = mount(view, deps, nextReady);
  try {
    const open = await nextReady.promise;
    const panel = await startSend(open);
    assert(sends === 2, 'second send was not started');
    const readsBefore = reads;
    disposeSending();
    sentRequest.resolve(Response.json({}));
    const settled = Promise.withResolvers<void>();
    setTimeout(settled.resolve, 0);
    await settled.promise;
    assert(
      !panel.isConnected &&
        !document.querySelector('aside[aria-label="Request signatures"]') &&
        reads === readsBefore,
      'send completion remounted a disposed signing view'
    );
  } finally {
    sentRequest.resolve(Response.json({}));
    disposeSending();
  }

  accepted = false;
  sentRequest = Promise.withResolvers<Response>();
  sentStarted = Promise.withResolvers<void>();
  const siblingStage = document.createElement('main');
  document.body.appendChild(siblingStage);
  const folder = {
    whole: content,
    header: { name: 'Lease packet' },
    manifest: { entries: [{ path: 'a.docx' }, { path: 'b.docx' }] },
    index: 0,
  };
  const folderA = { ...view, folder } as unknown as ReadyView;
  const folderB = {
    ...view,
    folder: { ...folder, index: 1 },
  } as unknown as ReadyView;
  const oldReady = Promise.withResolvers<() => void>();
  const disposeOld = mount(folderA, deps, oldReady);
  const oldOpen = await oldReady.promise;
  const oldSubmitting = await startSend(oldOpen);
  disposeOld();
  const otherStage = document.createElement('main');
  document.body.appendChild(otherStage);
  const otherReady = Promise.withResolvers<() => void>();
  const otherView = { ...view, version: 2 } as ReadyView;
  const disposeOther = mount(otherView, deps, otherReady, otherStage);
  (await otherReady.promise)();
  const otherEditor = document.querySelector<HTMLElement>(
    'aside[aria-label="Request signatures"]'
  );
  assert(otherEditor, 'another version was blocked by a pending request');
  const otherEmail = otherEditor.querySelector<HTMLInputElement>(
    'input[type="email"]'
  )!;
  otherEmail.value = 'other@example.test';
  otherEmail.dispatchEvent(new Event('input', { bubbles: true }));
  const unrelatedStage = document.createElement('main');
  document.body.appendChild(unrelatedStage);
  const unrelatedReady = Promise.withResolvers<() => void>();
  const disposeUnrelated = mount(
    view,
    deps,
    unrelatedReady,
    unrelatedStage,
    'aaaaaaaaaaaaaaaaaaaaaaaaaa'
  );
  (await unrelatedReady.promise)();
  const unrelatedEditor = [
    ...document.querySelectorAll<HTMLElement>(
      'aside[aria-label="Request signatures"]'
    ),
  ].find((editor) => editor !== otherEditor);
  assert(unrelatedEditor, 'another relik was blocked by a pending request');
  const unrelatedEmail = unrelatedEditor.querySelector<HTMLInputElement>(
    'input[type="email"]'
  )!;
  unrelatedEmail.value = 'unrelated@example.test';
  unrelatedEmail.dispatchEvent(new Event('input', { bubbles: true }));
  const replacementReady = Promise.withResolvers<() => void>();
  const disposeReplacement = mount(
    folderB,
    deps,
    replacementReady,
    siblingStage
  );
  try {
    const replacementOpen = await replacementReady.promise;
    assert(
      siblingStage.textContent?.includes(
        'A signing request for this version is being sent.'
      ),
      'sibling view did not disclose the pending request'
    );
    replacementOpen();
    assert(
      !oldSubmitting.isConnected &&
        document.querySelectorAll('aside[aria-label="Request signatures"]')
          .length === 2 &&
        otherEditor.isConnected &&
        unrelatedEditor.isConnected,
      'replaced view opened another editor while a request was pending'
    );
    const readsBefore = reads;
    accepted = true;
    sentRequest.resolve(Response.json(acceptedRequest));
    await waitFor(
      () => reads > readsBefore,
      'replacement view did not reconcile accepted request'
    );
    await waitFor(
      () => openCurrent !== undefined && openCurrent !== replacementOpen,
      'replacement action was not updated'
    );
    openCurrent!();
    const status = document.querySelector<HTMLElement>(
      'aside.signing-panel[aria-label="Signing request refused"]'
    );
    assert(status, 'replacement view hid the accepted request');
    assert(
      otherEditor.isConnected &&
        otherEmail.value === 'other@example.test' &&
        unrelatedEditor.isConnected &&
        unrelatedEmail.value === 'unrelated@example.test',
      'settlement changed an editor for another version'
    );
    status.remove();
  } finally {
    sentRequest.resolve(Response.json({}));
    disposeReplacement();
    disposeOld();
    otherEditor
      .querySelector<HTMLButtonElement>('button[aria-label="Close signing"]')!
      .click();
    disposeOther();
    unrelatedEditor
      .querySelector<HTMLButtonElement>('button[aria-label="Close signing"]')!
      .click();
    disposeUnrelated();
    unrelatedStage.remove();
    otherStage.remove();
    siblingStage.remove();
  }
  accepted = false;

  sentRequest = Promise.withResolvers<Response>();
  sentStarted = Promise.withResolvers<void>();
  const concurrentStage = document.createElement('main');
  document.body.appendChild(concurrentStage);
  const firstReady = Promise.withResolvers<() => void>();
  const secondReady = Promise.withResolvers<() => void>();
  const disposeFirst = mount(folderA, deps, firstReady);
  const firstOpen = await firstReady.promise;
  firstOpen();
  const firstEditor = document.querySelector<HTMLElement>(
    'aside[aria-label="Request signatures"]'
  );
  assert(firstEditor, 'first concurrent editor missing');
  const disposeSecond = mount(folderB, deps, secondReady, concurrentStage);
  try {
    const secondOpen = await secondReady.promise;
    secondOpen();
    const editors = [
      ...document.querySelectorAll<HTMLElement>(
        'aside[aria-label="Request signatures"]'
      ),
    ];
    const secondEditor = editors.find((editor) => editor !== firstEditor);
    assert(secondEditor, 'second concurrent editor missing');
    const secondEmail = secondEditor.querySelector<HTMLInputElement>(
      'input[type="email"]'
    )!;
    secondEmail.value = 'saved-draft@example.test';
    secondEmail.dispatchEvent(new Event('input', { bubbles: true }));
    await startSend(firstOpen);
    assert(
      concurrentStage.textContent?.includes(
        'A signing request for this version is being sent.'
      ),
      'preexisting sibling editor did not receive the pending notice'
    );
    const secondSend = findButton(secondEditor, 'Review and send');
    secondSend.click();
    await waitFor(
      () => secondSend.textContent === 'Send with passkey',
      'second editor review did not complete'
    );
    const sendsBefore = sends;
    secondSend.click();
    await waitFor(
      () => secondEditor.textContent?.includes('already being sent') === true,
      'second editor was not blocked at submission'
    );
    assert(
      sends === sendsBefore,
      'two sibling editors issued signing requests'
    );
    accepted = true;
    const readsBefore = reads;
    sentRequest.resolve(Response.json(acceptedRequest));
    await waitFor(() => reads > readsBefore, 'first view did not reconcile');
    assert(
      secondEditor.isConnected &&
        secondEmail.value === 'saved-draft@example.test' &&
        secondEditor.textContent?.includes('The signing state changed') &&
        secondEditor.querySelector<HTMLButtonElement>('button.btn.primary')
          ?.disabled,
      'accepted request discarded or left a stale sibling draft enabled'
    );
    const readsAfter = reads;
    secondEditor
      .querySelector<HTMLButtonElement>('button[aria-label="Close signing"]')!
      .click();
    await waitFor(
      () => reads > readsAfter,
      'closing the preserved draft did not reconcile'
    );
    await waitFor(
      () => openCurrent !== secondOpen && openCurrent !== undefined,
      'sibling signing action did not update'
    );
    openCurrent!();
    const status = document.querySelector<HTMLElement>(
      'aside.signing-panel[aria-label="Signing request refused"]'
    );
    assert(
      status,
      'sibling did not expose the accepted request after draft closed'
    );
    status.remove();
    firstEditor
      .querySelector<HTMLButtonElement>('button[aria-label="Close signing"]')!
      .click();
  } finally {
    sentRequest.resolve(Response.json({}));
    disposeSecond();
    disposeFirst();
    concurrentStage.remove();
  }
  accepted = false;

  const privateReady = Promise.withResolvers<() => void>();
  const recipients = Promise.withResolvers<Response>();
  let recipientCalls = 0;
  const privateView = {
    ...view,
    access: 'private',
    signingIdentity: {
      identityId: 'a'.repeat(64),
      sigPublicKey: new Uint8Array(65),
    },
  } as unknown as ReadyView;
  const privateDeps = {
    ...deps,
    fetch: async (url: RequestInfo | URL) => {
      if (String(url).endsWith('/recipients')) {
        recipientCalls++;
        return recipients.promise;
      }
      return Response.json(
        String(url).includes('/signing/read')
          ? { requests: [], me: null, locked_versions: [] }
          : { email: null }
      );
    },
  } as unknown as ViewerDeps;
  const disposePrivate = mount(privateView, privateDeps, privateReady);
  try {
    const open = await privateReady.promise;
    open();
    open();
    assert(
      recipientCalls === 1,
      'pending composer made duplicate recipient requests'
    );
    disposePrivate();
    recipients.resolve(Response.json({ grants: [] }));
    const tick = Promise.withResolvers<void>();
    setTimeout(tick.resolve, 0);
    await tick.promise;
    assert(
      !document.querySelector('aside[aria-label="Request signatures"]'),
      'disposed pending composer opened'
    );
  } finally {
    recipients.resolve(Response.json({ grants: [] }));
    disposePrivate();
  }
  await failedDetachedEditorCase();
}

async function failedDetachedEditorCase(): Promise<void> {
  const stage = document.createElement('main');
  const root = document.createElement('div');
  root.className = 'doc-document';
  root.dataset['renderState'] = 'loading';
  const frame = document.createElement('iframe');
  frame.sandbox.add('allow-scripts');
  frame.src = '/frame';
  const slot = createFrameSlot(frame);
  const frameReady = Promise.withResolvers<void>();
  const channel = bindFrameChannel({
    frame,
    role: 'docx',
    readyType: 'relic:sandbox-ready',
    onBound: () => frameReady.resolve(),
  });
  root.appendChild(slot);
  const loaded = Promise.withResolvers<void>();
  frame.addEventListener('load', () => loaded.resolve(), { once: true });
  stage.appendChild(root);
  document.body.appendChild(stage);
  await Promise.all([loaded.promise, frameReady.promise]);
  await waitFor(
    () => channel.state === 'bound',
    'fixture channel did not resume after load'
  );
  root.dataset['renderState'] = 'ready';
  let id = 0;
  const ask = (type: string): Promise<Record<string, unknown>> => {
    const result = Promise.withResolvers<Record<string, unknown>>();
    const requestId = ++id;
    const receive = (event: MessageEvent<unknown>): void => {
      if (
        event.source !== frame.contentWindow ||
        !record(event.data) ||
        event.data['type'] !== 'test:reply' ||
        event.data['id'] !== requestId
      )
        return;
      window.removeEventListener('message', receive);
      result.resolve(event.data);
    };
    window.addEventListener('message', receive);
    frame.contentWindow?.postMessage({ type, id: requestId }, '*');
    return result.promise;
  };
  const waitLayer = async (editable: boolean): Promise<void> => {
    for (let attempts = 0; attempts < 100; attempts++) {
      const state = await ask('test:state');
      if (
        record(state['lastLayer']) &&
        state['lastLayer']['editable'] === editable
      )
        return;
      const next = Promise.withResolvers<void>();
      requestAnimationFrame(() => next.resolve());
      await next.promise;
    }
    throw new Error(
      `replacement ${editable ? 'editor' : 'reader'} layer was not mounted`
    );
  };
  const readonly = mountDocxSigningHost({
    stage,
    editable: false,
    generation: () => 0,
    signer: () => 0,
    boxes: () => [],
    onMessage: () => {},
  });
  const pending = Promise.withResolvers<Response>();
  const posted = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<() => void>();
  let reads = 0;
  const content = contentFromBytes(new TextEncoder().encode('fixture'));
  const view = {
    content,
    route: 'sandboxed-document',
    documentKind: 'docx',
    version: 1,
    versionDigest: '0'.repeat(64),
    keyFor: async () => new Uint8Array(16),
    manage: true,
    settings: { signing: true },
    shareUrl: `${location.origin}/fixture`,
  } as unknown as ReadyView;
  const deps = {
    serviceOrigin: location.origin,
    privateKeys: {
      attest: async (
        _deps: unknown,
        request: { build: (identity: string) => unknown }
      ) => {
        request.build('a'.repeat(64));
        return {
          identity: {
            identityId: 'a'.repeat(64),
            sign: async () => new Uint8Array(64),
          },
          bundle: {},
        };
      },
    },
    fetch: async (url: RequestInfo | URL) => {
      if (String(url).endsWith('/signing/requests')) {
        posted.resolve();
        return pending.promise;
      }
      if (String(url).includes('/signing/read')) reads++;
      return Response.json(
        String(url).includes('/signing/read')
          ? { requests: [], me: null, locked_versions: [] }
          : { email: null }
      );
    },
  } as unknown as ViewerDeps;
  const mount = (available: typeof ready) =>
    mountSigning({
      view,
      deps,
      relicId: RELIC_ID,
      usercontentOrigin: location.origin,
      stage,
      onAvailable: (open) => {
        if (open) available.resolve(open);
      },
      onOpenVersion: () => {},
      onSignIn: () => {},
    });
  const disposeOld = mount(ready);
  let disposeNext: (() => void) | undefined;
  try {
    await waitLayer(false);
    (await ready.promise)();
    const panel = document.querySelector<HTMLElement>(
      'aside[aria-label="Request signatures"]'
    );
    assert(panel, 'editor did not open for failed-send case');
    const email = panel.querySelector<HTMLInputElement>('input[type="email"]')!;
    email.value = 'signer@example.test';
    email.dispatchEvent(new Event('input', { bubbles: true }));
    const send = findButton(panel, 'Review and send');
    send.click();
    await waitFor(
      () => send.textContent === 'Send with passkey',
      'failed-send review did not complete'
    );
    send.click();
    await posted.promise;
    await waitLayer(true);
    disposeOld();
    assert(!panel.isConnected, 'disposed submitting editor remained visible');
    await waitLayer(false);
    const nextReady = Promise.withResolvers<() => void>();
    disposeNext = mount(nextReady);
    (await nextReady.promise)();
    assert(
      !document.querySelector('aside[aria-label="Request signatures"]'),
      'pending failed request permitted a second editor'
    );
    const readsBefore = reads;
    pending.resolve(Response.json({ error: 'refused' }, { status: 500 }));
    await waitFor(
      () => reads > readsBefore,
      'failed request did not reconcile the replacement view'
    );
    await waitLayer(false);
  } finally {
    pending.resolve(Response.json({ error: 'refused' }, { status: 500 }));
    disposeNext?.();
    disposeOld();
    readonly.dispose();
    channel.dispose();
    stage.remove();
  }
}
