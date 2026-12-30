import { describe, expect, test } from 'bun:test';
import { contentFromBytes } from '../src/content.ts';
import {
  FOLDER_HTML_MAX_FILE_BYTES,
  inlineFolderReferences,
} from '../src/folder-html.ts';
import type { FolderRelic } from '../src/folder-relic.ts';

const encoder = new TextEncoder();
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 5, 6]);

function makeFolder(
  files: Record<string, Uint8Array | string>,
  current = 'index.html'
): FolderRelic {
  const entries: { path: string; offset: number; length: number }[] = [];
  const chunks: Uint8Array[] = [];
  let offset = 0;
  for (const [path, body] of Object.entries(files)) {
    const bytes = typeof body === 'string' ? encoder.encode(body) : body;
    entries.push({ path, offset, length: bytes.length });
    chunks.push(bytes);
    offset += bytes.length;
  }
  const whole = new Uint8Array(offset);
  let at = 0;
  for (const chunk of chunks) {
    whole.set(chunk, at);
    at += chunk.length;
  }
  return {
    index: entries.findIndex((entry) => entry.path === current),
    manifest: { entries },
    whole: contentFromBytes(whole),
  } as unknown as FolderRelic;
}

const dataOf = (bytes: Uint8Array, type: string): string =>
  `data:${type};base64,${Buffer.from(bytes).toString('base64')}`;

describe('folder HTML references', () => {
  test('writes a relative picture into the page', async () => {
    const folder = makeFolder({
      'index.html': '',
      'img/a.png': png,
    });
    const result = await inlineFolderReferences(
      '<h1>x</h1><img alt="a" src="img/a.png">',
      folder
    );
    expect(result.html).toBe(
      `<h1>x</h1><img alt="a" src="${dataOf(png, 'image/png')}">`
    );
    expect(result.unresolved).toBe(0);
  });

  test('resolves from the page directory and the folder root, never the host', async () => {
    const folder = makeFolder(
      { 'docs/index.html': '', 'docs/a.jpg': jpg, 'top.png': png },
      'docs/index.html'
    );
    const result = await inlineFolderReferences(
      '<img src="a.jpg"><img src="../top.png"><img src="/top.png"><img src="../../x.png">',
      folder
    );
    expect(result.html).toContain(`src="${dataOf(jpg, 'image/jpeg')}"`);
    expect(
      result.html.match(new RegExp(dataOf(png, 'image/png'), 'g'))
    ).toHaveLength(2);
    expect(result.html).toContain('src="../../x.png"');
    expect(result.unresolved).toBe(1);
  });

  test('inlines a stylesheet and the pictures it names, relative to the stylesheet', async () => {
    const folder = makeFolder({
      'index.html': '',
      'css/site.css': 'body{background:url(../img/bg.png)} h1{color:red}',
      'img/bg.png': png,
    });
    const result = await inlineFolderReferences(
      '<link rel="stylesheet" href="css/site.css" media="screen">',
      folder
    );
    expect(result.html).toBe(
      `<style media="screen">body{background:url("${dataOf(png, 'image/png')}")} h1{color:red}</style>`
    );
    expect(result.unresolved).toBe(0);
  });

  test('a stylesheet cannot close the style element it is put into', async () => {
    const folder = makeFolder({
      'index.html': '',
      's.css': 'a{} </style><script>alert(1)</script>',
    });
    const result = await inlineFolderReferences(
      '<link rel=stylesheet href=s.css>',
      folder
    );
    expect(result.html.match(/<\/style/gi)).toHaveLength(1);
  });

  test('handles style blocks, style attributes and srcset', async () => {
    const folder = makeFolder({
      'index.html': '',
      'a.png': png,
      'b.jpg': jpg,
    });
    const result = await inlineFolderReferences(
      '<style>.x{background:url(a.png)}</style><div style="background:url(\'b.jpg\')"></div><img srcset="a.png 1x, b.jpg 2x" src="a.png">',
      folder
    );
    const a = dataOf(png, 'image/png');
    const b = dataOf(jpg, 'image/jpeg');
    expect(result.html).toContain(`<style>.x{background:url("${a}")}</style>`);
    expect(result.html).toContain(`style="background:url("${b}")"`);
    expect(result.html).toContain(`srcset="${a} 1x, ${b} 2x"`);
    expect(result.unresolved).toBe(0);
  });

  test('leaves what it cannot hold as written and counts it', async () => {
    const folder = makeFolder({
      'index.html': '',
      'v.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
      'app.js': 'x',
      'other.html': '',
      'big.png': new Uint8Array(FOLDER_HTML_MAX_FILE_BYTES + 1).fill(0x89),
    });
    const page =
      '<img src="v.svg"><img src="missing.png"><script src="app.js"></script><a href="other.html">o</a><img src="big.png">';
    const result = await inlineFolderReferences(page, folder);
    expect(result.html).toBe(page);
    // The link is not counted: the viewer opens it.
    expect(result.unresolved).toBe(4);
  });

  test('does not touch comments, scripts, external or in-page references', async () => {
    const folder = makeFolder({ 'index.html': '', 'a.png': png });
    const page =
      '<!-- <img src="a.png"> --><script>const s = \'<img src="a.png">\';</script><img src="https://example.com/a.png"><img src="//cdn.example/a.png"><img src="data:image/png;base64,AAAA"><a href="#top">t</a>';
    const result = await inlineFolderReferences(page, folder);
    expect(result.html).toBe(page);
    expect(result.unresolved).toBe(0);
  });

  test('points a script at the frame stand-in for location, and nothing else', async () => {
    const folder = makeFolder({ 'index.html': '' });
    const script = (body: string): string => `<script>${body}</script>`;
    const result = await inlineFolderReferences(
      script(
        'location.href="a"; window.location = "b"; document.location.replace("c"); const o = {location}; f(location.search); o.location = "location.href"; // location'
      ) +
        script('function f(location) { return location; }') +
        '<script type="application/json">{"a": location}</script>',
      folder
    );
    expect(result.html).toBe(
      script(
        '__relikLocation.href="a"; __relikLocation = "b"; __relikLocation.replace("c"); const o = {location:__relikLocation}; f(__relikLocation.search); o.location = "location.href"; // location'
      ) +
        script('function f(location) { return location; }') +
        '<script type="application/json">{"a": location}</script>'
    );
  });

  test('reads script and style elements whatever the case of their tags', async () => {
    const folder = makeFolder({ 'index.html': '', 'a.png': png });
    const page =
      '<SCRIPT>f(1)</SCRIPT><Script>location.href="a"</scRipt ><STYLE>p{}</Style >';
    const result = await inlineFolderReferences(page, folder);
    expect(result.html).toBe(
      '<SCRIPT>f(1)</SCRIPT><Script>__relikLocation.href="a"</scRipt ><STYLE>p{}</Style >'
    );
  });

  test('leaves an element that is never closed as written', async () => {
    const folder = makeFolder({ 'index.html': '', 'a.png': png });
    for (const page of [
      '<SCRIPT>location.href="a"',
      '<script>f("<img src=\'a.png\'>")',
      '<style>p { background: url(a.png) }',
    ]) {
      expect((await inlineFolderReferences(page, folder)).html).toBe(page);
    }
  });

  test('a global bound by one classic script is left alone in the others', async () => {
    const folder = makeFolder({ 'index.html': '' });
    const page =
      '<script>var self = { location: 1 };</script><script>f(self.location)</script>';
    expect((await inlineFolderReferences(page, folder)).html).toBe(page);
  });

  test('disarms a meta refresh for the frame to follow', async () => {
    const result = await inlineFolderReferences(
      '<meta http-equiv="refresh" content="2; url=docs/a.html">',
      makeFolder({ 'index.html': '' })
    );
    expect(result.html).toBe(
      '<meta data-relik-refresh="docs/a.html" data-relik-delay="2">'
    );
  });

  test('reads a picture once however often a page names it', async () => {
    const folder = makeFolder({ 'index.html': '', 'a.png': png });
    let reads = 0;
    const read = folder.whole.read.bind(folder.whole);
    (folder.whole as { read: typeof read }).read = (start, end) => {
      reads++;
      return read(start, end);
    };
    await inlineFolderReferences(
      '<img src="a.png"><img src="./a.png"><div style="background:url(a.png)"></div>',
      folder
    );
    expect(reads).toBe(1);
  });
});
