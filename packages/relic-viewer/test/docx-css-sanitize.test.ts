import { expect, test } from 'bun:test';
import { renderDocument, type HElement } from 'docx-preview';

const hostile = 'x"; } body { opacity: 0 !important; } /*';

type Captured = { tagName?: string; children?: unknown[]; style?: unknown };

async function renderFixture(doc: Record<string, unknown>) {
  const captured: Captured[] = [];
  const h = (element: HElement | Node | string): Node => {
    if (element && typeof element === 'object' && 'tagName' in element)
      captured.push(element as Captured);
    return {
      appendChild() {},
      setAttribute() {},
      classList: { add() {} },
      style: {},
    } as unknown as Node;
  };
  await renderDocument(
    {
      documentPart: { body: { children: [], props: {}, cssStyle: {} } },
      ...doc,
    },
    { h }
  );
  return captured;
}

function styles(captured: Captured[]): string[] {
  return captured
    .filter((element) => element.tagName === 'style')
    .map((element) => (element.children ?? []).join(''));
}

function style(id: string, values: Record<string, string> = {}) {
  return {
    id,
    target: 'p',
    paragraphProps: {},
    runProps: {},
    styles: [{ target: 'p', values }],
  };
}

test('style identifiers are unique even when normalization and escape spellings collide', async () => {
  const ids = [
    'a.b',
    'a b',
    'a-b',
    'and',
    '&',
    'A',
    'a',
    'a_x0_41',
    'a"b',
    'a_x22_b',
    '',
    '\u0000',
  ];
  const captured = await renderFixture({
    stylesPart: { styles: ids.map((id) => style(id, { color: 'red' })) },
  });
  const css = styles(captured).at(-1)!;
  const selectors = Array.from(
    css.matchAll(/^p\.(\S+) \{/gm),
    (match) => match[1]
  );
  expect(selectors).toHaveLength(ids.length);
  expect(new Set(selectors).size).toBe(ids.length);
  expect(selectors.every((name) => /^[a-z0-9_-]+$/.test(name!))).toBe(true);
});

test('drops unsafe selectors, declaration names and values without losing safe declarations', async () => {
  const badValues = [
    'red; } body { opacity: 0',
    'red !important',
    'red\\3b body',
    'red /* comment */',
    'red */',
    'rgb(1, 2, 3',
    'red)',
    '"unterminated',
    '"raw\nnewline"',
    'red @import',
    'red <style',
    'url("https://example.invalid/image")',
    'image-set("https://example.invalid/image")',
  ];
  const cases = badValues.map((value, i) =>
    style(`case${i}`, {
      color: value,
      'font-weight': 'bold',
      'bad; } body { opacity': '0',
    })
  );
  cases.push({ ...style('selector', { color: 'red' }), target: 'p} body' });
  const css = styles(await renderFixture({ stylesPart: { styles: cases } })).at(
    -1
  )!;
  expect(css.match(/font-weight: bold;/g)).toHaveLength(badValues.length);
  expect(css).not.toContain('color:');
  expect(css).not.toContain('body');
  expect(css).not.toContain('!important');
  expect(css).not.toContain('example.invalid');
});

test('quotes theme and embedded fonts, validates colors, and rejects unsafe URLs', async () => {
  const captured = await renderFixture({
    themePart: {
      theme: {
        fontScheme: { majorFont: { latinTypeface: hostile } },
        colorScheme: {
          colors: { good: 'A1b2C3', bad: '000000; } body { display:none' },
        },
      },
    },
    fontTablePart: {
      fonts: [
        {
          name: hostile,
          embedFontRefs: [{ id: 'good', key: '', type: 'regular' }],
        },
        {
          name: 'Bad URL',
          embedFontRefs: [{ id: 'bad', key: '', type: 'regular' }],
        },
      ],
    },
    loadFont: async (id: string) =>
      id === 'good' ? 'blob:fixture-font' : 'https://example.invalid/font',
  });
  const output = styles(captured).slice(1).join('\n');
  expect(output).toContain('#A1b2C3');
  expect(output).not.toContain('#000000');
  expect(output).not.toContain('body {');
  expect(output).not.toContain('!important');
  expect(output).not.toContain('example.invalid');
  expect(output).toContain('url("blob:fixture-font")');
  expect(output).toContain('\\"');
});

test('rejects hostile embedded-font URLs while retaining a valid data URL', async () => {
  const urls = [
    'data:font/ttf;base64,AQIDBA==',
    'https://example.invalid/font.woff',
    'javascript:alert(1)',
    'data:font/ttf;base64,AQID");}body{opacity:0!important}',
    'blob:fake");}body{opacity:0!important}',
    'data:font/ttf;base64,AQID\\");}body{opacity:0!important}',
  ];
  const fonts = urls.map((_, index) => ({
    name: `fixture-${index}`,
    embedFontRefs: [{ id: String(index), key: '', type: 'regular' }],
  }));
  const output = styles(
    await renderFixture({
      fontTablePart: { fonts },
      loadFont: async (id: string) => urls[Number(id)],
    })
  )
    .slice(1)
    .join('\n');
  expect(output.match(/@font-face/g)).toHaveLength(1);
  expect(output).toContain('src: url("data:font/ttf;base64,AQIDBA==");');
  expect(output).not.toContain('body');
  expect(output).not.toContain('example.invalid');
});

test('numbering text and identifiers cannot create selectors, declarations or counter styles', async () => {
  const captured = await renderFixture({
    numberingPart: {
      domNumberings: [
        {
          id: hostile,
          level: 0,
          start: 1,
          levelText: `${hostile}%1.`,
          format: hostile,
          suff: 'tab',
          pStyle: {},
          rStyle: {},
        },
        {
          id: 'normal',
          level: 0,
          start: 1,
          format: hostile,
          pStyle: {},
          rStyle: {},
        },
        {
          id: 'image',
          level: 0,
          bullet: {
            src: hostile,
            style:
              'width:12px;height: 2pt;z-index:999;visibility:hidden;opacity:0',
          },
        },
      ],
    },
    loadNumberingImage: async () => 'blob:fixture-image',
  });
  const css = styles(captured).at(-1)!;
  expect(css).toContain('decimal');
  expect(css).toContain('width: 12px;');
  expect(css).toContain('height: 2pt;');
  expect(css).toContain('url("blob:fixture-image")');
  expect(css).not.toContain('!important');
  expect(css).not.toContain('body {');
  expect(css).not.toContain('z-index');
  expect(css).not.toContain('visibility');
  expect(css).not.toMatch(/^\s*opacity:/m);
});

test('charges expanded numbering text against the CSS limit', async () => {
  const doc = {
    documentPart: { body: { children: [], props: {}, cssStyle: {} } },
    numberingPart: {
      domNumberings: [
        {
          id: '1',
          level: 0,
          start: 1,
          format: 'decimal',
          levelText: '%1'.repeat(2_000),
          pStyle: {},
          rStyle: {},
        },
      ],
    },
  };
  const options = {
    h: () => ({ appendChild() {} }) as unknown as Node,
    relicCssLimit: 12_000,
  };
  await expect(renderDocument(doc, options)).rejects.toMatchObject({
    code: 'RELIC_DOCX_TOO_LARGE',
  });
});

test('shape VML retains permitted geometry but drops overlay-targeting styles', async () => {
  const previous = Object.getOwnPropertyDescriptor(
    globalThis,
    'requestAnimationFrame'
  );
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: () => 0,
  });
  try {
    const captured = await renderFixture({
      documentPart: {
        body: {
          children: [
            {
              type: 'vmlElement',
              tagName: 'rect',
              attrs: {},
              children: [],
              cssStyleText:
                'position:absolute;left:10pt;top:-1px;width:2in;height:40%;margin-left:3pt;z-index:999;visibility:hidden;display:none;opacity:0;transform:scale(0)',
            },
          ],
          props: {},
          cssStyle: {},
        },
      },
    });
    const shape = captured.find((element) => element.tagName === 'svg');
    expect(shape?.style).toBe(
      'position: absolute; left: 10pt; top: -1px; width: 2in; height: 40%; margin-left: 3pt;'
    );
  } finally {
    if (previous)
      Object.defineProperty(globalThis, 'requestAnimationFrame', previous);
    else Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
  }
});
