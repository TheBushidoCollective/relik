import { describe, expect, test } from 'bun:test';
import type { FolderRelic } from '../src/folder-relic.ts';
import {
  FRAME_OPEN_LIMIT,
  folderHistoryAddress,
  folderMarkdown,
  frameOpenBudget,
  resolveFolderReference,
  ownEntryReference,
} from '../src/folder-links.ts';
import { renderMarkdown } from '../src/markdown.ts';

const folder = {
  index: 0,
  manifest: {
    entries: [
      { path: 'docs/readme.md', length: 0 },
      { path: 'docs/a.md', length: 0 },
      { path: 'img/p.png', length: 1 },
      { path: 'img/large.png', length: 24 * 1024 * 1024 },
      { path: 'img/v.svg', length: 1 },
    ],
  },
} as unknown as FolderRelic;

describe('links to the relik’s own address', () => {
  const own = (href: string): string | undefined =>
    ownEntryReference(href, 'https://relik.link', 'abc');

  test('name the entry, with or without the key', () => {
    expect([
      own('https://relik.link/abc#/docs/a.md'),
      own('https://relik.link/abc#r1AAAAAAAAAAAAAAAAAAAAAA/docs/a.md'),
    ]).toEqual(['/docs/a.md', '/docs/a.md']);
  });

  test('leave every other address to the confirmation', () => {
    for (const href of [
      'https://relik.link/abd#/docs/a.md',
      'https://evil.example/abc#/docs/a.md',
      'https://relik.link/abc?access=share#/docs/a.md',
      'https://relik.link/abc#section/a',
      'https://relik.link/abc#r1AAAAAAAAAAAAAAAAAAAAAA',
      'https://relik.link/abc',
    ])
      expect(own(href)).toBeUndefined();
  });
});

describe('page-driven opens', () => {
  test('run out however far apart, until the reader acts', () => {
    const budget = frameOpenBudget();
    for (let at = 0; at < FRAME_OPEN_LIMIT; at++)
      expect(budget.take(false)).toBe(true);
    expect(budget.take(false)).toBe(false);
    expect(budget.take(false)).toBe(false);
    budget.reset();
    expect(budget.take(false)).toBe(true);
    for (let at = 0; at < FRAME_OPEN_LIMIT * 2; at++) budget.take(false);
    expect(budget.take(true)).toBe(true);
    expect(budget.take(false)).toBe(true);
  });

  test('a history entry carries the whole address, empty where there is none', () => {
    const entries = [{ path: 'a.html' }];
    const folder = {
      index: 0,
      manifest: { entries },
    } as unknown as FolderRelic;
    expect(folderHistoryAddress({ folder })).toEqual({
      relicEntry: 'a.html',
      relicSearch: '',
      relicFragment: '',
    });
  });
});

describe('folder Markdown references', () => {
  test('resolves from the current directory or the relik root, never the host', () => {
    expect(resolveFolderReference(folder, './a.md?x=1#section')).toEqual({
      index: 1,
      fragment: 'section',
      search: '?x=1',
    });
    expect(resolveFolderReference(folder, '/docs/a.md')).toMatchObject({
      index: 1,
    });
    expect(resolveFolderReference(folder, '/img/p.png')).toMatchObject({
      index: 2,
    });
    expect(resolveFolderReference(folder, '../img/p.png')).toMatchObject({
      index: 2,
    });
    for (const path of [
      '../../outside.md',
      '/missing.md',
      '//evil.example/x',
      '%2F%2Fevil.example/x',
      'a%5cmd',
      'javascript%3Afoo',
      'a%ZZ',
      'A.md',
      'https://example.com/x',
    ])
      expect(resolveFolderReference(folder, path)).toBeUndefined();
  });
  test('a directory opens its index page or README, and the root its default', () => {
    const site = {
      index: 3,
      manifest: {
        defaultIndex: 0,
        entries: [
          { path: 'first.txt' },
          { path: 'docs/README.md' },
          { path: 'docs/Index.HTML' },
          { path: 'docs/deep/page.html' },
          { path: 'notes/readme.md' },
          { path: 'bare/x.txt' },
        ],
      },
    } as unknown as FolderRelic;
    const at = (target: string): number | undefined =>
      resolveFolderReference(site, target)?.index;
    expect([at('../'), at('..'), at('/docs'), at('/docs/')]).toEqual([
      2, 2, 2, 2,
    ]);
    expect(at('/notes/')).toBe(4);
    expect(at('/bare/')).toBeUndefined();
    // The root with no index page or README is the publisher's default.
    expect(at('/')).toBe(0);
    // `./` is the directory of the file on screen, not the file itself.
    expect(at('./')).toBeUndefined();
    expect(at('?q=1')).toBe(3);
  });
  test('preserves inert targets and limits images to 64 MiB', () => {
    const { resolver } = folderMarkdown(folder);
    const html = renderMarkdown(
      '[bad](../../outside.md) [web](https://example.com/) ![v](/img/v.svg) ![one](/img/large.png) ![two](/img/large.png) ![three](/img/large.png)',
      resolver
    );
    expect(html).toContain('[bad](../../outside.md)');
    expect(html).toContain('target="_blank"');
    expect(html.match(/class="md-entry-image"/g)).toHaveLength(2);
    expect(html).toContain('<span class="md-image">v</span>');
    expect(html).toContain('<span class="md-image">three</span>');
  });
});
