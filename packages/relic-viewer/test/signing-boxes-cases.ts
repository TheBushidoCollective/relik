import type { SigningBox } from '@relic/format/signing';
import {
  mountSigningBoxes,
  type SigningBoxAppearance,
} from '../src/signing/boxes.ts';
import { createSignatureMarkSvg } from '../src/signing/mark-svg.ts';

const check = (ok: unknown, message: string): void => {
  if (!ok) throw new Error(message);
};

export async function signingBoxCases(): Promise<void> {
  const hostile = '<img src=x onerror=alert(1)> Jane';
  const typed = createSignatureMarkSvg({ name: hostile, strokes: null });
  check(typed.getAttribute('viewBox') === '0 0 1000 300', 'wrong viewBox');
  check(
    typed.getAttribute('preserveAspectRatio') === 'xMidYMid meet',
    'mark aspect ratio changed'
  );
  check(
    typed.querySelector('text')?.textContent === hostile,
    'name was altered'
  );
  check(
    !typed.querySelector('img, script, foreignObject'),
    'name became markup'
  );
  const drawn = createSignatureMarkSvg({
    name: 'Jane',
    strokes: [
      [0.1, 0.2, 0.7, 0.8],
      [0.5, 0.5],
    ],
  });
  const paths = drawn.querySelectorAll('path');
  check(paths.length === 2, 'stroke paths missing');
  check(
    paths[0]?.getAttribute('d') === 'M 100 60 L 700 240',
    'wrong point mapping'
  );
  check(
    paths[1]?.getAttribute('d') === 'M 500 150 L 500 150',
    'tap is not a dot'
  );
  check(
    paths[1]?.getAttribute('stroke-linecap') === 'round',
    'dot has no round cap'
  );

  const style = document.createElement('style');
  style.textContent = `.signing-box-overlay {position:absolute;inset:0;pointer-events:none}
    .signing-box-overlay.is-editable {pointer-events:auto}
    .signing-box {position:absolute;box-sizing:border-box;overflow:hidden;pointer-events:auto}`;
  document.head.appendChild(style);
  const stage = document.createElement('div');
  const page = document.createElement('div');
  page.style.cssText = 'position:relative;width:800px;height:1000px';
  const canvas = document.createElement('canvas');
  canvas.className = 'relic-page';
  canvas.style.cssText = 'display:block;width:800px;height:1000px';
  canvas.dataset['pageNumber'] = '1';
  page.appendChild(canvas);
  stage.appendChild(page);
  document.body.appendChild(stage);
  let boxes: readonly SigningBox[] = [
    { signer: 0, page: 1, rect: { x: 0.1, y: 0.1, w: 0.3, h: 0.1 } },
    { signer: 1, page: 1, rect: { x: 0.1, y: 0.3, w: 0.3, h: 0.1 } },
    { signer: 2, page: 1, rect: { x: 0.1, y: 0.5, w: 0.3, h: 0.1 } },
    { signer: 3, page: 2, rect: { x: 0.4, y: 0.6, w: 0.4, h: 0.12 } },
  ];
  const caption = 'jane@example.com · 2026-12-02 12:34 UTC';
  const appearances: Record<number, SigningBoxAppearance | undefined> = {
    0: { state: 'signed', mark: { name: hostile, strokes: null }, caption },
    // Even an unexpected mark attached to a withheld state must stay hidden.
    1: {
      state: 'withheld',
      mark: { name: 'SECRET MARK', strokes: null },
    } as unknown as SigningBoxAppearance,
    3: {
      state: 'signed',
      mark: { name: 'Jane', strokes: [[0.1, 0.2, 0.7, 0.8]] },
      caption,
    },
  };
  let clicks = 0;
  const remove = mountSigningBoxes({
    stage,
    boxes: () => boxes,
    signer: () => 2,
    editable: false,
    onChange: (next) => {
      boxes = next;
    },
    onSign: () => {
      clicks++;
    },
    appearance: (signer) => appearances[signer],
  });
  const box = (index: number): HTMLElement => {
    const result = stage.querySelector<HTMLElement>(
      `[data-box-index="${index}"]`
    );
    if (!result) throw new Error(`box ${index} missing`);
    return result;
  };
  const signed = box(0);
  check(signed.tagName === 'DIV', 'signed box is interactive');
  check(
    signed.getAttribute('aria-label')?.includes(caption),
    'caption is inaccessible'
  );
  check(
    signed.querySelector('svg text')?.textContent === hostile,
    'typed mark missing'
  );
  check(
    signed.querySelector('span')?.textContent === caption,
    'caption missing'
  );
  check(
    !signed.querySelector('img,script,foreignObject'),
    'signed mark executed markup'
  );
  check(!box(1).querySelector('svg'), 'withheld mark exposed');
  check(
    box(1).textContent?.includes('receipt withheld'),
    'withheld state hidden'
  );
  check(
    !box(1).textContent?.includes('SECRET MARK'),
    'withheld secret exposed'
  );
  const own = box(2);
  check(
    own.tagName === 'BUTTON' && own.tabIndex === 0,
    'unsigned box is not keyboard reachable'
  );
  check(own.textContent === 'Sign here', 'unsigned signer lost sign action');
  own.click();
  signed.click();
  box(1).click();
  check(clicks === 1, 'signed or withheld box triggered signing');
  check(
    !stage.querySelector('[data-box-index="3"]'),
    'mark shown on wrong page'
  );
  const expectedLeft =
    canvas.getBoundingClientRect().left -
    page.getBoundingClientRect().left +
    80;
  check(
    Math.abs(signed.offsetLeft - expectedLeft) < 0.1,
    'wrong PDF box position'
  );
  const bounds = signed.getBoundingClientRect();
  const svgBounds = signed.querySelector('svg')!.getBoundingClientRect();
  check(
    svgBounds.width > 0 && svgBounds.height > 0,
    'typed mark is not visible'
  );
  check(
    svgBounds.left >= bounds.left && svgBounds.right <= bounds.right,
    'mark escapes its box'
  );
  check(
    svgBounds.top >= bounds.top && svgBounds.bottom <= bounds.bottom,
    'mark exceeds box height'
  );
  const glyphBounds = signed
    .querySelector<SVGTextElement>('svg text')!
    .getBoundingClientRect();
  check(
    glyphBounds.width > 0 &&
      glyphBounds.height > 0 &&
      glyphBounds.left >= bounds.left &&
      glyphBounds.right <= bounds.right &&
      glyphBounds.top >= bounds.top &&
      glyphBounds.bottom <= bounds.bottom,
    'typed glyphs are missing or outside the box'
  );

  appearances[1] = { state: 'unverified' };
  stage.dispatchEvent(new Event('relic:page-changed'));
  check(
    box(1).textContent === 'Signature unverified',
    'unverified state hidden'
  );
  check(!box(1).querySelector('svg'), 'unverified mark exposed');
  canvas.dataset['pageNumber'] = '2';
  stage.dispatchEvent(new Event('relic:page-changed'));
  check(!stage.querySelector('[data-box-index="0"]'), 'old page mark remains');
  check(
    box(3).querySelector('svg path')?.getAttribute('d') ===
      'M 100 60 L 700 240',
    'drawn mark not shown'
  );
  const pathBox = box(3).querySelector<SVGPathElement>('svg path')!.getBBox();
  check(pathBox.width > 0 && pathBox.height > 0, 'drawn mark is not visible');
  canvas.style.width = '400px';
  canvas.style.height = '500px';
  stage.dispatchEvent(new Event('relic:page-changed'));
  check(
    Math.abs(box(3).offsetLeft - 160) < 0.1,
    'box did not scale with PDF canvas'
  );
  remove();
  check(
    !stage.querySelector('.signing-box-overlay'),
    'overlay was not removed'
  );

  canvas.dataset['pageNumber'] = '1';
  const original = boxes[0]!;
  const removeEditor = mountSigningBoxes({
    stage,
    boxes: () => boxes,
    signer: () => 0,
    editable: true,
    onChange: (next) => {
      boxes = next;
    },
    appearance: () => appearances[0],
  });
  const editable = box(0);
  check(editable.tagName === 'BUTTON', 'editable box lost keyboard control');
  check(
    !editable.querySelector('svg'),
    'editing was replaced by signed appearance'
  );
  (editable as HTMLButtonElement).click();
  box(0).dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })
  );
  check(
    Math.abs(boxes[0]!.rect.x - original.rect.x - 0.005) < 0.00001,
    'keyboard move failed'
  );
  check(document.activeElement === box(0), 'keyboard move lost focus');
  box(0).dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      shiftKey: true,
      bubbles: true,
    })
  );
  check(
    Math.abs(boxes[0]!.rect.h - original.rect.h - 0.005) < 0.00001,
    'keyboard resize failed'
  );
  box(0).dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })
  );
  check(boxes.length === 3 && boxes[0]!.signer === 1, 'keyboard delete failed');
  removeEditor();
  stage.remove();
  style.remove();
}
