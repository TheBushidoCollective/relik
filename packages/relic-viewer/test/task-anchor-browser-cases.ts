/**
 * The page side of task-anchor-browser.test.ts: render Markdown, anchor a
 * plain-text quote the way an old comment does, and say where the mark landed.
 */

import { wrapTextQuote } from '../src/comments.ts';
import { renderMarkdown } from '../src/markdown.ts';

function anchorQuote(source: string, quote: string) {
  const root = document.createElement('div');
  root.innerHTML = renderMarkdown(source);
  document.body.replaceChildren(root);
  const found = wrapTextQuote(root, quote, 'c1');
  const marks = [...root.querySelectorAll('mark.relic-text-mark')];
  return {
    found,
    text: marks.map((mark) => mark.textContent).join(''),
    /** The element each marked slice sits in, by tag. */
    in: [...new Set(marks.map((mark) => mark.closest('li, p')?.tagName))],
  };
}

Object.assign(window, { anchorQuote });
