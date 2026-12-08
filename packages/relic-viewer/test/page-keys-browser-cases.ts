import { contentFromBytes } from '../src/content.ts';
import { render as renderDocx } from '../src/frame-docx.ts';
import { render as renderEpub } from '../src/frame-epub.ts';
import type { EpubBook } from '../src/frame-document-protocol.ts';
import { mountPdf } from '../src/pdf.ts';

const params = new URLSearchParams(location.search);
const kind = params.get('kind');
const compare = params.get('compare') === '1';
const root = document.createElement('div');
root.id = 'relic-document';
document.body.append(root);

// Capture real browser-dispatched key events after the reader has handled them.
const keyEvents: { key: string; prevented: boolean; trusted: boolean }[] = [];
document.addEventListener('keydown', (event) => {
  keyEvents.push({
    key: event.key,
    prevented: event.defaultPrevented,
    trusted: event.isTrusted,
  });
});
Object.assign(window, { keyEvents });

function epubFixture(): { entries: Map<string, Uint8Array>; book: EpubBook } {
  const fixed = kind === 'epub-fixed';
  const rtl = kind === 'epub-rtl';
  const paragraphs = [1, 2, 3].map((page) =>
    Array.from(
      {
        length:
          (kind === 'epub-short' && page === 3) ||
          (kind === 'epub-short-first' && page < 3)
            ? 1
            : 45,
      },
      (_, i) =>
        `<p>Page ${page}, paragraph ${i + 1}: the reading surface follows the text.</p>`
    ).join('')
  );
  const paths = fixed
    ? ['one.xhtml', 'two.xhtml', 'three.xhtml']
    : ['book.xhtml'];
  const contents = fixed
    ? paths.map(
        (_, i) =>
          `<html xmlns="http://www.w3.org/1999/xhtml"><head><meta name="viewport" content="width=600,height=800"/></head><body><h1>Page ${i + 1}</h1>${paragraphs[i]}</body></html>`
      )
    : [
        `<html xmlns="http://www.w3.org/1999/xhtml"><body>${[1, 2, 3].map((i) => `<section id="p${i}"><h1>Page ${i}</h1>${paragraphs[i - 1]}</section>`).join('')}</body></html>`,
      ];
  return {
    entries: new Map(
      paths.map((path, i) => [path, new TextEncoder().encode(contents[i]!)])
    ),
    book: {
      title: 'Keyboard navigation',
      progression: rtl ? 'rtl' : 'ltr',
      layout: fixed ? 'pre-paginated' : 'reflowable',
      resources: paths.map((path) => ({
        path,
        mediaType: 'application/xhtml+xml',
      })),
      spine: paths.map((path) => ({ path, linear: true })),
      toc: [],
      pageList:
        fixed || kind === 'epub-unpaginated'
          ? []
          : [1, 2, 3].map((i) => ({
              label: String(i),
              path: 'book.xhtml',
              fragment: `p${i}`,
            })),
    },
  };
}

async function mount(): Promise<void> {
  if (kind === 'pdf') {
    const bytes = new Uint8Array(
      await (await fetch('/fixture.pdf')).arrayBuffer()
    );
    await mountPdf(root, contentFromBytes(bytes), 'keyboard.pdf');
    if (!root.querySelector('canvas[data-page-count="3"]'))
      throw new Error(`PDF did not render: ${root.textContent}`);
  } else if (kind === 'docx') {
    const response = await fetch('/fixture.docx.json');
    const entries = (await response.json()) as [string, number[]][];
    const outcome = await renderDocx(root, {
      entries: new Map(
        entries.map(([name, bytes]) => [name, new Uint8Array(bytes)])
      ),
      compare,
    });
    if (outcome.state !== 'ready') throw new Error(JSON.stringify(outcome));
  } else {
    const fixture = epubFixture();
    const outcome = await renderEpub(root, { ...fixture, compare });
    if (outcome.state !== 'ready') throw new Error(JSON.stringify(outcome));
  }
}

Object.assign(window, { mountPromise: mount() });
