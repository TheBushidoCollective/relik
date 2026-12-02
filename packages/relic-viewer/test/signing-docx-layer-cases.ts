import { collectBlocks } from '../src/document-blocks.ts';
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
      'position:relative;box-sizing:border-box;width:600px;height:800px;border:2px solid black;margin:0 0 20px;padding:0;';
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
  const snapshot = collectBlocks(root, 'docx');
  assert(
    snapshot !== null && snapshot.blocks.length === 2,
    'fixture blocks missing'
  );
  const posts: SigningFrameMessage[] = [];
  const layer = createDocxSigningLayer({
    root,
    snapshot,
    post: (message) => posts.push(message),
  });
  const setLayer = (editable: boolean, boxes: unknown[]) =>
    layer.handle({ type: 'relic:signing-layer', editable, signer: 0, boxes });
  assert(setLayer(true, []), 'initial layer rejected');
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
    pages[2]!.textContent?.includes('could not be anchored'),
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
    drawn.page === 2 && drawn.anchor.block === 1,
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
  let button = root.querySelector<HTMLButtonElement>(
    '[data-relic-signing-box="0"]'
  );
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
      changed.rect.x > drawn.rect.x &&
      changed.anchor.sha256 === drawn.anchor.sha256,
    'keyboard move did not re-anchor'
  );
  button = root.querySelector<HTMLButtonElement>(
    '[data-relic-signing-box="0"]'
  );
  assert(
    button && document.activeElement === button,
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
      'removed' in removed &&
      removed.removed,
    'delete was not reported'
  );

  assert(setLayer(false, [entry]), 'signable box rejected');
  button = root.querySelector<HTMLButtonElement>(
    '[data-relic-signing-box="0"]'
  );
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
  button = root.querySelector<HTMLButtonElement>(
    '[data-relic-signing-box="0"]'
  );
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
  button = root.querySelector<HTMLButtonElement>(
    '[data-relic-signing-box="0"]'
  );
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
    !root.querySelector('[data-relic-signing-box="0"]'),
    'unresolved box painted on an unrelated page'
  );
  layer.destroy();
  assert(
    !root.querySelector('.relic-docx-signing-layer'),
    'destroy left overlay in document'
  );
  root.remove();
}
