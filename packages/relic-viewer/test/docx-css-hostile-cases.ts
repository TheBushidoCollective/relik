import { sha256Hex } from '../../relic-format/src/sha256.ts';
import { collectBlocks } from '../src/document-blocks.ts';
import { render } from '../src/frame-docx.ts';
import { createDocxSigningLayer } from '../src/signing/docx-layer.ts';

export async function hostileDocxScreenCase(): Promise<void> {
  const values = (await (await fetch('/entries')).json()) as [
    string,
    number[],
  ][];
  const entries = new Map(
    values.map(([name, bytes]) => [name, new Uint8Array(bytes)])
  );
  const root = document.createElement('div');
  document.body.append(root);
  const outcome = await render(root, { entries });
  if (outcome.state !== 'ready') throw new Error(`render: ${outcome.reason}`);
  const fontRule = Array.from(document.styleSheets)
    .flatMap((sheet) => Array.from(sheet.cssRules))
    .find(
      (rule) =>
        rule instanceof CSSFontFaceRule &&
        rule.style.fontFamily.includes('DOCX Fixture')
    );
  if (
    !(fontRule instanceof CSSFontFaceRule) ||
    !fontRule.style.getPropertyValue('src').startsWith('url("data:') ||
    !fontRule.style.getPropertyValue('src').includes(';base64,')
  )
    throw new Error('embedded font data URL was not preserved');
  const loadedFonts = await document.fonts.load('16px "DOCX Fixture"');
  if (
    loadedFonts.length === 0 ||
    loadedFonts.some((font) => font.status !== 'loaded')
  )
    throw new Error('embedded font failed to load');
  const snapshot = collectBlocks(root, 'docx');
  if (!snapshot || snapshot.blocks[0]?.text !== 'Approval line')
    throw new Error('DOCX text did not render');
  const selectors = Array.from(document.styleSheets).flatMap((sheet) =>
    Array.from(sheet.cssRules).flatMap((rule) =>
      rule instanceof CSSStyleRule ? [rule.selectorText] : []
    )
  );
  if (
    !selectors.some((selector) => selector.includes('.docx_normal_x22_')) ||
    !selectors.some((selector) => selector.includes('.docx-num-normal_x22_'))
  )
    throw new Error('hostile style and numbering selectors were not exercised');
  if (
    selectors.some((selector) =>
      /(?:^|[\s>,+~])(?:html|body)(?=$|[\s.#[:>+~])|\.relic-|\[data-relic/i.test(
        selector
      )
    )
  )
    throw new Error(`authored selector escaped DOCX: ${selectors.join(' | ')}`);
  const layer = createDocxSigningLayer({ root, snapshot, post: () => {} });
  try {
    if (
      !layer.handle({
        type: 'relic:signing-layer',
        generation: 0,
        editable: false,
        signer: 0,
        boxes: [
          {
            index: 0,
            signer: 0,
            page: 1,
            rect: { x: 0.55, y: 0.1, w: 0.38, h: 0.14 },
            anchor: {
              block: 0,
              offset: 0,
              sha256: sha256Hex(new TextEncoder().encode('Approval line')),
            },
            state: 'signed',
            mark: { name: 'Alice Example', strokes: null },
            caption: 'alice@example.test · 2026-01-01 00:00 UTC',
          },
        ],
      })
    )
      throw new Error('signature layer rejected');
    const page = root.querySelector<HTMLElement>(
      '.docx-wrapper > section.docx'
    );
    const host = page?.querySelector<HTMLElement>('[data-relic-page-chrome]');
    const box = host?.shadowRoot?.querySelector<HTMLElement>(
      '[data-relic-signing-box="0"]'
    );
    const mark = box?.querySelector('svg');
    if (
      !page ||
      !host ||
      !box ||
      !mark ||
      box.dataset['anchor'] !== 'confirmed'
    )
      throw new Error('confirmed mark did not render');
    const pageRect = page.getBoundingClientRect();
    const rect = box.getBoundingClientRect();
    const markRect = mark.getBoundingClientRect();
    if (
      getComputedStyle(host).display !== 'block' ||
      getComputedStyle(host).opacity !== '1' ||
      getComputedStyle(box).visibility !== 'visible' ||
      markRect.width <= 0 ||
      markRect.height <= 0 ||
      Math.abs(rect.left - pageRect.left - pageRect.width * 0.55) > 2 ||
      Math.abs(rect.width - pageRect.width * 0.38) > 2 ||
      rect.top < pageRect.top ||
      rect.bottom > pageRect.bottom ||
      !box.textContent?.includes('alice@example.test')
    )
      throw new Error('mark hidden or misplaced');
  } finally {
    layer.destroy();
  }
}
