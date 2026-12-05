import { collectBlocks } from '../src/document-blocks.ts';
import {
  bindFrameChannel,
  createFrameSlot,
  type FrameChannel,
} from '../src/frame-channel.ts';
import { isFramePing } from '../src/frame-channel-protocol.ts';
import { mountDocxSigningHost } from '../src/signing/docx-host.ts';
import { createDocxSigningLayer } from '../src/signing/docx-layer.ts';
import type { SigningFrameMessage } from '../src/signing/frame-protocol.ts';

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

/** Runs in the isolated headless browser; all documents and signatures are local fixtures. */
export async function docxSigningCases(): Promise<void> {
  const root = document.createElement('div');
  const wrapper = document.createElement('div');
  wrapper.className = 'docx-wrapper';
  const page = (text?: string): HTMLElement => {
    const section = document.createElement('section');
    section.className = 'docx';
    section.style.cssText =
      'position:fixed!important;display:flex!important;all:initial!important;box-sizing:border-box!important;width:600px!important;height:800px!important;border:2px solid black!important;margin:0 0 20px!important;padding:0!important;';
    const article = document.createElement('article');
    article.style.cssText = 'position:absolute;inset:0;';
    if (text !== undefined) {
      const block = document.createElement('p');
      block.style.cssText =
        'position:absolute;top:80px;left:60px;width:240px;height:30px;margin:0;';
      block.textContent = text;
      article.appendChild(block);
    }
    section.appendChild(article);
    return section;
  };
  const pages = [page('opening'), page('abc'), page()];
  wrapper.append(...pages);
  root.appendChild(wrapper);
  document.body.appendChild(root);
  wrapper.style.cssText = 'opacity:.7;filter:contrast(.8);';
  root.style.cssText = 'transform:translateX(3px);';
  const hostile = document.createElement('style');
  hostile.textContent = `
    html, body, .docx-wrapper, section.docx {
      opacity:0 !important; visibility:hidden !important;
      transform:translateX(30px) !important; clip-path:inset(45%) !important;
      filter:blur(5px) !important; content-visibility:hidden !important;
    }
    section.docx { display:flex !important; position:fixed !important; }
    .relic-docx-signing-layer, [data-relic-page-chrome], div[data-relic-page-chrome] {
      display:none !important; opacity:0 !important; position:fixed !important;
      z-index:-5 !important; visibility:hidden !important; transform:scale(.1) !important;
    }
    div, button, svg, span {
      font-family:serif !important; direction:rtl !important;
      text-transform:uppercase !important;
    }
    button, svg, span { display:none !important; opacity:0 !important; }
  `;
  document.head.appendChild(hostile);
  const previousStyles = new Map<HTMLElement, string | null>();
  for (const item of pages) {
    for (
      let element: HTMLElement | null = item;
      element;
      element = element.parentElement
    )
      previousStyles.set(element, element.getAttribute('style'));
  }
  const snapshot = collectBlocks(root, 'docx');
  assert(
    snapshot !== null && snapshot.blocks.length === 2,
    'fixture blocks missing'
  );
  assert(
    document.body.getAttribute('style') === previousStyles.get(document.body),
    `fixture changed body styles before layer: ${JSON.stringify({
      before: previousStyles.get(document.body),
      current: document.body.getAttribute('style'),
    })}`
  );
  const posts: SigningFrameMessage[] = [];
  const layer = createDocxSigningLayer({
    root,
    snapshot,
    post: (message) => posts.push(message),
  });
  let generation = 7;
  let signer = 0;
  const setLayer = (
    editable: boolean,
    boxes: unknown[],
    nextGeneration = generation,
    nextSigner = signer
  ) => {
    const handled = layer.handle({
      type: 'relic:signing-layer',
      generation: nextGeneration,
      editable,
      signer: nextSigner,
      boxes,
    });
    if (handled) {
      generation = nextGeneration;
      signer = nextSigner;
    }
    return handled;
  };
  const shadowFor = (item: HTMLElement): ShadowRoot => {
    const shadow = item.lastElementChild?.shadowRoot;
    assert(shadow, 'page overlay shadow missing');
    return shadow;
  };
  const boxOn = (item: HTMLElement) =>
    shadowFor(item).querySelector<HTMLButtonElement>(
      '[data-relic-signing-box="0"]'
    );
  const hostileAfter = hostile.cloneNode(true);
  document.head.appendChild(hostileAfter);
  assert(setLayer(true, []), 'initial layer rejected');
  const emptyLayer = {
    type: 'relic:signing-layer',
    generation,
    editable: true,
    signer,
    boxes: [],
  };
  assert(
    layer.handle({ ...emptyLayer, placementEpoch: 41 }),
    'first epoch rejected'
  );
  assert(
    layer.handle({ ...emptyLayer, placementEpoch: 41 }),
    'repeated epoch rejected'
  );
  assert(
    layer.handle({ ...emptyLayer, placementEpoch: 42 }),
    'new epoch rejected'
  );
  const epochs = posts.flatMap((message) =>
    message.type === 'relic:signing-placed' &&
    message.placementEpoch !== undefined
      ? [message.placementEpoch]
      : []
  );
  assert(
    JSON.stringify(epochs) === JSON.stringify([41, 42]),
    'unchanged placement was not reissued exactly once per lifecycle epoch'
  );
  assert(
    posts.some(
      (message) =>
        message.type === 'relic:document-pages' &&
        message.count === 3 &&
        message.current === 1
    ),
    'late host never received page count'
  );
  for (const item of pages) {
    const overlay = item.lastElementChild;
    assert(overlay !== null, 'overlay missing');
    assert(
      overlay?.classList.contains('relic-docx-signing-layer'),
      'overlay is not the last page child'
    );
    assert(
      overlay.hasAttribute('data-relic-page-chrome'),
      'overlay is not excluded chrome'
    );
  }

  // Keyboard insertion on an empty page must refuse rather than creating an unanchored box.
  assert(
    layer.handle({ type: 'relic:signing-add', signer: 0, page: 3 }),
    'empty-page add not handled'
  );
  assert(
    !posts.some((message) => message.type === 'relic:signing-box-drawn'),
    'empty page accepted an unanchored box'
  );
  assert(
    shadowFor(pages[2]!).textContent?.includes('could not be anchored'),
    'empty-page refusal was not visible'
  );

  assert(
    layer.handle({ type: 'relic:signing-arm', armed: true }),
    'arming failed'
  );
  let commentEvents = 0;
  const commentHandler = () => {
    commentEvents++;
  };
  document.addEventListener('mousedown', commentHandler);
  pages[0]!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  assert(commentEvents === 0, 'armed signing let a comment pointer through');

  // Synthetic pointer events let this case exercise the actual frame handlers.
  // The browser does not grant pointer capture to untrusted synthetic events.
  const overlay = pages[1]!.lastElementChild as HTMLElement;
  Object.defineProperty(overlay, 'setPointerCapture', { value: () => {} });
  const bounds = pages[1]!.getBoundingClientRect();
  const pointer = (type: string, x: number, y: number) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 7,
      button: 0,
      clientX: bounds.left + bounds.width * x,
      clientY: bounds.top + bounds.height * y,
    });
  overlay.dispatchEvent(pointer('pointerdown', 0.2, 0.55));
  overlay.dispatchEvent(pointer('pointermove', 0.5, 0.65));
  overlay.dispatchEvent(pointer('pointerup', 0.5, 0.65));
  const drawings = posts.filter(
    (message) => message.type === 'relic:signing-box-drawn'
  );
  assert(drawings.length === 1, 'drag did not create exactly one box');
  const drawn = drawings[0];
  assert(drawn?.type === 'relic:signing-box-drawn', 'draw message missing');
  assert(
    drawn.page === 2 &&
      drawn.anchor.block === 1 &&
      drawn.generation === 7 &&
      drawn.signer === 0,
    'box anchored to the wrong page/block'
  );
  assert(
    drawn.anchor.sha256 ===
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    'anchor did not hash the exact block text'
  );
  assert(
    drawn.rect.x > 0.19 &&
      drawn.rect.x < 0.21 &&
      drawn.rect.y > 0.54 &&
      drawn.rect.y < 0.56,
    'drag geometry is not in page units'
  );

  // A gesture begun under one signer cannot complete under a new generation.
  overlay.dispatchEvent(pointer('pointerdown', 0.2, 0.55));
  assert(setLayer(true, [], 8, 1), 'new signer generation rejected');
  overlay.dispatchEvent(pointer('pointerup', 0.5, 0.65));
  assert(
    posts.filter((message) => message.type === 'relic:signing-box-drawn')
      .length === 1,
    'stale pointer gesture created a box for a different signer'
  );
  assert(setLayer(true, [], 9, 0), 'restored signer generation rejected');
  assert(
    layer.handle({ type: 'relic:signing-arm', armed: false }),
    'disarming failed'
  );
  pages[0]!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  assert(
    Number(commentEvents) === 1,
    'disarming did not restore comment pointing'
  );
  document.removeEventListener('mousedown', commentHandler);

  const entry = {
    index: 0,
    signer: 0,
    page: drawn.page,
    rect: drawn.rect,
    anchor: drawn.anchor,
    state: 'mine',
  };
  assert(setLayer(true, [entry]), 'editable box rejected');
  let button = boxOn(pages[1]!);
  assert(button, 'editable box missing');
  button.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      bubbles: true,
      cancelable: true,
    })
  );
  const changed = posts
    .filter((message) => message.type === 'relic:signing-box-changed')
    .at(-1);
  assert(
    changed?.type === 'relic:signing-box-changed' &&
      'rect' in changed &&
      changed.generation === 9 &&
      changed.rect.x > drawn.rect.x &&
      changed.anchor.sha256 === drawn.anchor.sha256,
    'keyboard move did not re-anchor'
  );
  button = boxOn(pages[1]!);
  assert(
    button && shadowFor(pages[1]!).activeElement === button,
    'keyboard move lost focus'
  );
  button.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'Delete',
      bubbles: true,
      cancelable: true,
    })
  );
  const removed = posts
    .filter((message) => message.type === 'relic:signing-box-changed')
    .at(-1);
  assert(
    removed?.type === 'relic:signing-box-changed' &&
      removed.generation === 9 &&
      'removed' in removed &&
      removed.removed,
    'delete was not reported'
  );

  assert(setLayer(false, [entry]), 'signable box rejected');
  button = boxOn(pages[1]!);
  assert(button, 'signable box missing');
  button.click();
  assert(
    posts.some(
      (message) =>
        message.type === 'relic:signing-box-activate' && message.index === 0
    ),
    'signable box did not activate'
  );

  const mark = { name: '<img src=x>', strokes: null };
  const signed = {
    ...entry,
    state: 'signed',
    mark,
    caption: 'alice@example.com · 2026-12-02 10:00 UTC',
  };
  assert(setLayer(false, [signed]), 'verified mark rejected');
  button = boxOn(pages[1]!);
  assert(button, 'verified signature button missing');
  assert(
    button?.querySelector('svg text')?.textContent === mark.name,
    'verified mark missing or name interpreted as markup'
  );
  assert(!button.querySelector('img'), 'mark name became HTML');
  assert(
    button.textContent?.includes(signed.caption),
    'verified caption missing'
  );

  for (const item of pages) {
    const host = item.lastElementChild as HTMLElement;
    const hostStyle = getComputedStyle(host);
    const pageStyle = getComputedStyle(item);
    assert(
      hostStyle.display === 'block' &&
        hostStyle.position === 'absolute' &&
        hostStyle.opacity === '1' &&
        hostStyle.visibility === 'visible' &&
        hostStyle.zIndex === '2147483647',
      `host lost isolation under ${matchMedia('print').matches ? 'print' : 'screen'} CSS`
    );
    assert(
      pageStyle.display === 'block' &&
        pageStyle.position === 'relative' &&
        pageStyle.opacity === '1' &&
        pageStyle.transform === 'none' &&
        pageStyle.clipPath === 'none' &&
        pageStyle.filter === 'none',
      'page effects moved or hid the overlay'
    );
  }
  for (
    let ancestor = pages[1]!.parentElement;
    ancestor;
    ancestor = ancestor.parentElement
  ) {
    const style = getComputedStyle(ancestor);
    assert(
      style.opacity === '1' &&
        style.visibility === 'visible' &&
        style.transform === 'none' &&
        style.clipPath === 'none' &&
        style.filter === 'none' &&
        style.contentVisibility === 'visible',
      `ancestor effects hid the overlay: ${ancestor.tagName}`
    );
  }
  const pageRect = pages[1]!.getBoundingClientRect();
  const buttonRect = button.getBoundingClientRect();
  const expected = {
    left: pageRect.left + drawn.rect.x * pageRect.width,
    top: pageRect.top + drawn.rect.y * pageRect.height,
    width: drawn.rect.w * pageRect.width,
    height: drawn.rect.h * pageRect.height,
  };
  assert(
    Math.abs(buttonRect.left - expected.left) <= 1 &&
      Math.abs(buttonRect.top - expected.top) <= 1 &&
      Math.abs(buttonRect.width - expected.width) <= 1 &&
      Math.abs(buttonRect.height - expected.height) <= 1,
    `signature box moved: ${JSON.stringify({ buttonRect: buttonRect.toJSON(), expected })}`
  );
  const markElement = button.querySelector('svg');
  const captionElement = button.querySelector('span');
  assert(markElement && captionElement, 'verified mark or caption missing');
  const markRect = markElement.getBoundingClientRect();
  assert(
    markRect.width > 0 &&
      markRect.height > 0 &&
      markRect.left >= buttonRect.left - 1 &&
      markRect.right <= buttonRect.right + 1 &&
      markRect.top >= buttonRect.top - 1 &&
      markRect.bottom <= buttonRect.bottom + 1,
    'signature mark is empty or outside its box'
  );
  const captionStyle = getComputedStyle(captionElement);
  assert(
    captionElement.textContent === signed.caption &&
      captionStyle.direction === 'ltr' &&
      captionStyle.textTransform === 'none',
    'signature caption was restyled'
  );
  assert(
    root.querySelectorAll('[data-relic-signing-box]').length === 0 &&
      pages.reduce(
        (count, item) =>
          count +
          shadowFor(item).querySelectorAll('[data-relic-signing-box]').length,
        0
      ) === 1,
    'signature boxes are not isolated in shadow roots'
  );
  assert(
    JSON.stringify(collectBlocks(root, 'docx')?.blocks) ===
      JSON.stringify(snapshot.blocks),
    'signing chrome entered document block text'
  );

  assert(
    setLayer(false, [
      { ...signed, anchor: { ...entry.anchor, sha256: 'f'.repeat(64) } },
    ]),
    'approximate fallback rejected'
  );
  button = boxOn(pages[1]!);
  assert(button, 'approximate signature button missing');
  assert(
    button?.dataset['anchor'] === 'approximate' && !button.querySelector('svg'),
    'unconfirmed placement looked verified'
  );
  assert(
    button.textContent?.includes('Unconfirmed position'),
    'approximate position not visible'
  );
  const approximate = posts
    .filter((message) => message.type === 'relic:signing-placed')
    .at(-1);
  assert(
    approximate?.type === 'relic:signing-placed' &&
      approximate.results[0]?.page === 2 &&
      !approximate.results[0]?.anchored,
    'approximate placement not reported'
  );

  assert(
    setLayer(false, [{ ...signed, anchor: { ...entry.anchor, offset: 1 } }]),
    'out-of-bounds matching anchor rejected'
  );
  button = boxOn(pages[1]!);
  assert(
    button?.dataset['anchor'] === 'approximate' && !button.querySelector('svg'),
    'out-of-bounds matching anchor displayed a verified mark'
  );
  const outOfBounds = posts
    .filter((message) => message.type === 'relic:signing-placed')
    .at(-1);
  assert(
    outOfBounds?.type === 'relic:signing-placed' &&
      !outOfBounds.results[0]?.anchored,
    'out-of-bounds matching anchor was reported confirmed'
  );

  assert(
    setLayer(false, [
      {
        ...signed,
        page: 4,
        anchor: { ...entry.anchor, sha256: 'f'.repeat(64) },
      },
    ]),
    'unresolved box rejected'
  );
  const unresolved = posts
    .filter((message) => message.type === 'relic:signing-placed')
    .at(-1);
  assert(
    unresolved?.type === 'relic:signing-placed' &&
      unresolved.results[0]?.page === null &&
      !unresolved.results[0]?.anchored,
    'missing recorded page not reported unresolved'
  );
  assert(
    pages.every((item) => !boxOn(item)),
    'unresolved box painted on an unrelated page'
  );
  layer.destroy();
  assert(
    !root.querySelector('.relic-docx-signing-layer'),
    'destroy left overlay in document'
  );
  for (const [element, previous] of previousStyles)
    assert(
      element.getAttribute('style') === previous,
      `destroy changed ${element.tagName} inline styles`
    );
  const resizedPage = pages[0]!;
  const originalPosition = getComputedStyle(resizedPage).position;
  const originalPageStyle = resizedPage.getAttribute('style');
  const resized = createDocxSigningLayer({ root, snapshot, post: () => {} });
  resizedPage.style.setProperty('--relic-page-zoom', '0.9');
  resized.destroy();
  assert(
    resizedPage.style.getPropertyValue('--relic-page-zoom') === '0.9',
    'destroy lost a concurrent page update'
  );
  assert(
    getComputedStyle(resizedPage).position === originalPosition,
    'destroy changed the original inline cascade during a concurrent update'
  );
  if (originalPageStyle === null) resizedPage.removeAttribute('style');
  else resizedPage.setAttribute('style', originalPageStyle);

  const missingBlocks: SigningFrameMessage[] = [];
  const withoutSnapshot = createDocxSigningLayer({
    root,
    snapshot: null,
    post: (message) => missingBlocks.push(message),
  });
  assert(
    withoutSnapshot.handle({
      type: 'relic:signing-layer',
      generation: 0,
      signer: 0,
      editable: false,
      boxes: [signed],
    }),
    'missing block snapshot rejected the layer'
  );
  const fallback = boxOn(pages[1]!);
  assert(
    fallback?.dataset['anchor'] === 'approximate' &&
      !fallback.querySelector('svg'),
    'missing block snapshot displayed a verified mark'
  );
  assert(
    missingBlocks.some(
      (message) =>
        message.type === 'relic:signing-placed' &&
        message.results[0]?.anchored === false
    ),
    'missing block snapshot did not report an unconfirmed placement'
  );
  withoutSnapshot.destroy();

  // A replacement frame can install before the preceding frame is destroyed.
  const otherRoot = document.createElement('div');
  const otherWrapper = document.createElement('div');
  otherWrapper.className = 'docx-wrapper';
  otherWrapper.appendChild(page('independent'));
  otherRoot.appendChild(otherWrapper);
  document.body.appendChild(otherRoot);
  const otherSnapshot = collectBlocks(otherRoot, 'docx');
  assert(otherSnapshot, 'replacement snapshot missing');
  const first = createDocxSigningLayer({ root, snapshot, post: () => {} });
  const second = createDocxSigningLayer({
    root: otherRoot,
    snapshot: otherSnapshot,
    post: () => {},
  });
  first.destroy();
  for (const ancestor of [document.body, document.documentElement]) {
    const style = getComputedStyle(ancestor);
    assert(
      style.opacity === '1' &&
        style.visibility === 'visible' &&
        style.transform === 'none',
      'destroying the previous frame unlocked the replacement'
    );
  }
  second.destroy();
  for (const ancestor of [document.body, document.documentElement])
    assert(
      ancestor.getAttribute('style') === previousStyles.get(ancestor),
      'replacement did not restore ancestor styles'
    );
  otherRoot.remove();
  hostile.remove();
  hostileAfter.parentNode?.removeChild(hostileAfter);
  await staleHostCase();
  root.remove();
}

async function staleHostCase(): Promise<void> {
  const stage = document.createElement('div');
  const documentRoot = document.createElement('div');
  documentRoot.className = 'doc-document';
  documentRoot.dataset['renderState'] = 'ready';
  const frame = document.createElement('iframe');
  frame.sandbox.add('allow-scripts');
  frame.src = 'about:blank';
  const slot = createFrameSlot(frame);
  const bound = Promise.withResolvers<void>();
  const channel = bindFrameChannel({
    frame,
    role: 'docx',
    readyType: 'relic:sandbox-ready',
    onBound: () => bound.resolve(),
  });
  const loaded = Promise.withResolvers<void>();
  frame.addEventListener('load', () => loaded.resolve(), { once: true });
  documentRoot.appendChild(slot);
  stage.appendChild(documentRoot);
  document.body.appendChild(stage);
  await loaded.promise;
  const frameWindow = frame.contentWindow;
  assert(frameWindow, 'host test frame missing');
  const ports = new MessageChannel();
  let updates = 0;
  const sources: FrameChannel[] = [];
  let nextUpdate = Promise.withResolvers<void>();
  const received = Promise.withResolvers<void>();
  const observed: {
    epoch?: number;
    onEpoch?: (epoch: number) => void;
  } = {};
  ports.port2.onmessage = (event: MessageEvent<unknown>) => {
    if (isFramePing(event.data)) {
      ports.port2.postMessage({
        type: 'relic:frame-pong',
        nonce: event.data.nonce,
      });
      return;
    }
    if (
      typeof event.data === 'object' &&
      event.data !== null &&
      'type' in event.data &&
      event.data.type === 'relic:signing-layer'
    ) {
      if (
        'placementEpoch' in event.data &&
        typeof event.data.placementEpoch === 'number'
      ) {
        observed.epoch = event.data.placementEpoch;
        observed.onEpoch?.(event.data.placementEpoch);
      }
      updates++;
      nextUpdate.resolve();
    }
  };
  window.dispatchEvent(
    new MessageEvent('message', {
      source: frameWindow,
      origin: 'null',
      ports: [ports.port1],
      data: { type: 'relic:sandbox-ready' },
    })
  );
  await bound.promise;
  assert(channel.state === 'bound', 'fixture channel did not bind');
  const host = mountDocxSigningHost({
    stage,
    editable: true,
    generation: () => 9,
    signer: () => 0,
    boxes: () => [],
    onMessage: (_message, source) => {
      sources.push(source);
      received.resolve();
    },
  });
  await nextUpdate.promise;
  nextUpdate = Promise.withResolvers<void>();
  ports.port2.postMessage({
    type: 'relic:document-pages',
    count: 1,
    current: 1,
  });
  await received.promise;
  assert(
    sources.length === 1 && sources[0] === channel,
    'validated channel was not forwarded'
  );
  window.dispatchEvent(
    new MessageEvent('message', {
      source: frameWindow,
      data: { type: 'relic:document-pages', count: 1, current: 1 },
    })
  );
  assert(sources.length === 1, 'a window message reached the host callback');
  const before = updates;
  ports.port2.postMessage({
    type: 'relic:signing-box-changed',
    generation: 8,
    index: 0,
    removed: true,
  });
  await nextUpdate.promise;
  assert(updates > before, 'out-of-range stale reply did not resync the host');
  const after = updates;
  nextUpdate = Promise.withResolvers<void>();
  window.dispatchEvent(
    new MessageEvent('message', {
      source: frameWindow,
      data: {
        type: 'relic:signing-box-changed',
        generation: 8,
        index: 0,
        removed: true,
      },
    })
  );
  host.update();
  await nextUpdate.promise;
  assert(updates === after + 1, 'a window message triggered a signing resync');

  const editorEpoch = observed.epoch;
  assert(editorEpoch !== undefined, 'editor placement epoch missing');
  const reports: SigningFrameMessage[] = [];
  const freshReport = Promise.withResolvers<void>();
  const reader = mountDocxSigningHost({
    stage,
    editable: false,
    generation: () => 0,
    signer: () => 0,
    boxes: () => [],
    onMessage: (message) => {
      reports.push(message);
      if (message.type === 'relic:signing-placed') freshReport.resolve();
    },
  });
  assert(!reader.canUse(frame), 'reader became usable during editing');
  host.dispose();
  const nextEpoch = Promise.withResolvers<number>();
  observed.onEpoch = (epoch) => {
    if (epoch !== editorEpoch) nextEpoch.resolve(epoch);
  };
  reader.update();
  const readerEpoch = await nextEpoch.promise;
  const staleArrived = Promise.withResolvers<void>();
  const unsubscribe = channel.subscribe((data) => {
    if (
      typeof data === 'object' &&
      data !== null &&
      'type' in data &&
      data.type === 'relic:signing-placed' &&
      'placementEpoch' in data &&
      data.placementEpoch === editorEpoch
    )
      staleArrived.resolve();
  });
  ports.port2.postMessage({
    type: 'relic:document-pages',
    count: 1,
    current: 1,
  });
  ports.port2.postMessage({
    type: 'relic:signing-placed',
    placementEpoch: editorEpoch,
    results: [],
  });
  await staleArrived.promise;
  unsubscribe();
  assert(
    !reports.some((message) => message.type === 'relic:signing-placed'),
    'reader accepted an editor placement after handoff'
  );
  ports.port2.postMessage({
    type: 'relic:signing-placed',
    placementEpoch: readerEpoch,
    results: [],
  });
  await freshReport.promise;
  assert(reader.canUse(frame), 'reader did not accept its own placement');

  const authorFrame = document.createElement('iframe');
  authorFrame.sandbox.add('allow-scripts');
  authorFrame.src = 'about:blank';
  const authorSlot = createFrameSlot(authorFrame);
  const authorBound = Promise.withResolvers<void>();
  const authorChannel = bindFrameChannel({
    frame: authorFrame,
    role: 'author',
    readyType: 'relic:sandbox-ready',
    onBound: () => authorBound.resolve(),
  });
  const authorLoaded = Promise.withResolvers<void>();
  authorFrame.addEventListener('load', () => authorLoaded.resolve(), {
    once: true,
  });
  documentRoot.replaceChildren(authorSlot);
  await authorLoaded.promise;
  const authorWindow = authorFrame.contentWindow;
  assert(authorWindow, 'author frame missing');
  const authorPorts = new MessageChannel();
  let authorMessages = 0;
  authorPorts.port2.onmessage = (event: MessageEvent<unknown>) => {
    if (isFramePing(event.data)) {
      authorPorts.port2.postMessage({
        type: 'relic:frame-pong',
        nonce: event.data.nonce,
      });
    } else {
      authorMessages++;
    }
  };
  window.dispatchEvent(
    new MessageEvent('message', {
      source: authorWindow,
      origin: 'null',
      ports: [authorPorts.port1],
      data: { type: 'relic:sandbox-ready' },
    })
  );
  await authorBound.promise;
  reader.update();
  authorPorts.port2.postMessage({
    type: 'relic:document-pages',
    count: 1,
    current: 1,
  });
  const tick = Promise.withResolvers<void>();
  requestAnimationFrame(() => tick.resolve());
  await tick.promise;
  assert(
    authorChannel.state === 'bound' &&
      !reader.canUse(authorFrame) &&
      sources.length === 1 &&
      authorMessages === 0,
    'author frame gained DOCX signing access'
  );
  authorChannel.dispose();
  authorPorts.port2.close();
  reader.dispose();
  channel.dispose();
  ports.port2.close();
  stage.remove();
}
