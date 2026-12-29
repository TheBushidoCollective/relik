/**
 * Runs inside the browser under the viewer's shell policy. Bundled by
 * publish-cover-html-browser.test.ts. Every failed expectation throws.
 */
import { COVER_CAP_BYTES } from '@relic/format/cover';
import { Document as WordDocument, Packer, Paragraph } from 'docx';
import JSZip from 'jszip';
import { contentFromBlob } from '../src/content.ts';
import { renderPublicCopyCover } from '../src/public-copy-cover.ts';
import {
  type CoverPreviewResult,
  type CoverPreviewSource,
  generateCoverPreview,
} from '../src/publish-cover.ts';
import type { ReadyView } from '../src/viewer.ts';

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function source(
  name: string,
  content: BlobPart | Blob,
  mimetype: string,
  folderEntry = false
): CoverPreviewSource {
  const blob =
    content instanceof Blob ? content : new Blob([content], { type: mimetype });
  return {
    name,
    mimetype,
    size: blob.size,
    folderEntry,
    async read(maxBytes) {
      return blob.size <= maxBytes ? blob : undefined;
    },
  };
}

const rich = (input: CoverPreviewSource) =>
  generateCoverPreview(input, { rich: true });

/** The accepted image, decoded: 1200x630 and within the upload cap. */
async function decoded(
  label: string,
  result: CoverPreviewResult
): Promise<CanvasRenderingContext2D> {
  if (result.status !== 'ready')
    throw new Error(`${label}: ${result.status}: ${result.reason}`);
  const { blob } = result.preview;
  check(blob.size > 0 && blob.size <= COVER_CAP_BYTES, `${label}: size`);
  const bitmap = await createImageBitmap(blob);
  check(bitmap.width === 1200 && bitmap.height === 630, `${label}: dimensions`);
  const canvas = document.createElement('canvas');
  canvas.width = 1200;
  canvas.height = 630;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bitmap, 0, 0);
  return ctx;
}

/** Sample one point, given in the page's 600x315 layout pixels. */
function colour(
  label: string,
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  expected: string
): void {
  const data = ctx.getImageData(x * 2, y * 2, 1, 1).data;
  const want = [1, 3, 5].map((at) => parseInt(expected.slice(at, at + 2), 16));
  check(
    want.every((value, index) => Math.abs(value - data[index]!) <= 8),
    `${label} at ${x},${y}: expected ${expected}, got ${Array.from(data)}`
  );
}

async function bytesOf(result: CoverPreviewResult): Promise<string> {
  if (result.status !== 'ready') throw new Error(result.reason);
  return Array.from(
    new Uint8Array(await result.preview.blob.arrayBuffer())
  ).join(',');
}

function hostilePage(origin: string): string {
  const leak = `${origin}/leak`;
  return `<!DOCTYPE html>
<!-- a -- comment --- full of dashes -->
<html lang="en" xml:lang="en" xmlns:o="urn:office">
<head>
<meta charset="utf-8"><base href="${leak}/base/">
<link rel="stylesheet" href="${leak}/link.css">
<style>
@import url("${leak}/import.css");
:root { --bg: #102030; --box: #ff0000 }
body { background: var(--bg); color: #eeeeee; font-family: sans-serif }
.box, .mq, .vh, .fade { position: absolute; top: 100px; width: 50px; height: 50px }
.box { left: 100px; width: 100px; background: var(--box) }
.mq { left: 300px; background: #0000ff }
@media (max-width: 600px) { .mq { background: #00ff00 } }
.vh { left: 400px; top: 0; height: 50vh; background: #ffff00 }
.fade { left: 500px; background: #ff00ff; opacity: 0; animation: appear 2s 1s forwards }
@keyframes appear { to { opacity: 1 } }
.remote { width: 10px; height: 10px; background-image: url("${leak}/background.png") }
</style>
<script src="${leak}/script.js"></script>
</head>
<body onload="document.body.style.background='red'">
<!-- body -- comment -->
<div class="box" @click="x" :class="y" v-on:foo="1" a"b="2" data-x="\u0001\u000c\ufffe"></div>
<o:p>a paragraph from a word processor</o:p>
<div class="mq"></div><div class="vh"></div><div class="fade"></div><div class="remote"></div>
<p>Text with \u000b control \u0000 characters &amp; a lone \ud800 surrogate</p>
<template><img src="${leak}/template.png"></template>
<noscript><img src="${leak}/noscript.png"></noscript>
<img src="${leak}/image.png" onerror="fetch('${leak}/onerror')">
<img src="leak/relative.png" srcset="${leak}/srcset.png 2x">
<iframe src="${leak}/frame"></iframe>
<object data="${leak}/object"></object><embed src="${leak}/embed">
<video poster="${leak}/poster.png" src="${leak}/video.webm" autoplay></video>
<audio src="${leak}/audio.mp3" autoplay></audio>
<input type="image" src="${leak}/input.png">
<svg width="10" height="10"><!-- svg -- comment --><image href="${leak}/svg.png" width="10" height="10"/><use xlink:href="${leak}/use.svg#a"/><script>fetch('${leak}/svg-script')</script></svg>
<script>document.body.style.background='red'; fetch('${leak}/inline')</script>
</body></html>`;
}

function wav(): Blob {
  const rate = 8000;
  const view = new DataView(new ArrayBuffer(44 + rate * 2));
  const text = (at: number, value: string) => {
    for (let i = 0; i < value.length; i++)
      view.setUint8(at + i, value.charCodeAt(i));
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + rate * 2, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, rate * 2, true);
  for (let i = 0; i < rate; i++)
    view.setInt16(44 + i * 2, Math.sin(i / 3) * (i % 4000) * 8, true);
  return new Blob([view.buffer], { type: 'audio/wav' });
}

async function webm(): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 180;
  // Opaque: VP8 alpha needs a blob worker the shell policy refuses.
  const ctx = canvas.getContext('2d', { alpha: false })!;
  const recorder = new MediaRecorder(canvas.captureStream(30), {
    mimeType: 'video/webm;codecs=vp8',
  });
  const parts: Blob[] = [];
  recorder.ondataavailable = (event) => parts.push(event.data);
  const stopped = Promise.withResolvers<void>();
  recorder.onstop = () => stopped.resolve();
  let frame = 0;
  const timer = setInterval(() => {
    ctx.fillStyle = frame++ % 2 ? '#aa3300' : '#0033aa';
    ctx.fillRect(0, 0, 320, 180);
  }, 30);
  recorder.start();
  // MediaRecorder records in real time; no event marks "enough frames".
  const recorded = Promise.withResolvers<void>();
  setTimeout(() => recorded.resolve(), 500);
  await recorded.promise;
  recorder.stop();
  await stopped.promise;
  clearInterval(timer);
  return new Blob(parts, { type: 'video/webm' });
}

async function png(): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = 400;
  canvas.height = 300;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#226655';
  ctx.fillRect(0, 0, 400, 300);
  const { promise, resolve } = Promise.withResolvers<Blob | null>();
  canvas.toBlob(resolve, 'image/png');
  return (await promise)!;
}

const PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 210]/Contents 4 0 R>>endobj
4 0 obj<</Length 27>>stream
1 0 0 rg 50 50 200 100 re f
endstream endobj
trailer<</Root 1 0 R>>
%%EOF`;

async function zip(entries: Record<string, string>): Promise<Blob> {
  const archive = new JSZip();
  for (const [name, content] of Object.entries(entries))
    archive.file(name, content);
  return archive.generateAsync({ type: 'blob' });
}

async function htmlCases(origin: string): Promise<void> {
  const hostile = await decoded(
    'hostile page',
    await rich(source('page.html', hostilePage(origin), 'text/html'))
  );
  colour('body background fills the canvas', hostile, 5, 310, '#102030');
  colour('right of the content', hostile, 590, 300, '#102030');
  colour(':root variable', hostile, 180, 130, '#ff0000');
  colour('media query at 600px', hostile, 325, 125, '#00ff00');
  colour('vh is half of 315', hostile, 410, 150, '#ffff00');
  colour('vh ends at 157px', hostile, 410, 165, '#102030');
  colour('entrance animation is finished', hostile, 525, 125, '#ff00ff');

  const framed = await decoded(
    'root background',
    await rich(
      source(
        'card.html',
        '<style>html{background:#004400}body{background:#ffffff;width:200px;height:100px;margin:50px auto}</style><p>card</p>',
        'text/html'
      )
    )
  );
  colour('root colour around the card', framed, 20, 20, '#004400');
  colour('root colour below the card', framed, 300, 300, '#004400');
  colour('body keeps its own box', framed, 390, 140, '#ffffff');

  const plain = await decoded(
    'unstyled page',
    await rich(source('plain.html', '<h1>Hello</h1>', 'text/html'))
  );
  colour('default canvas is white', plain, 590, 300, '#ffffff');

  for (const [label, content] of [
    [
      'script only',
      '<!doctype html><body><div id="app"></div><script>document.getElementById("app").textContent="drawn"</script>',
    ],
    [
      'scroll reveal',
      '<style>body{background:#000}.r{opacity:0;color:#fff}</style><h1 class="r">Hidden until scrolled</h1>',
    ],
  ] as const) {
    const result = await rich(source('app.html', content, 'text/html'));
    check(result.status === 'failed', `${label}: ${result.status}`);
  }
  // The publish page keeps the standard card.
  const publish = await generateCoverPreview(
    source('page.html', '<h1>Hello</h1>', 'text/html')
  );
  check(publish.status === 'unsupported', 'publish page HTML');

  for (const needs of [
    '<img src="img/a.png">',
    '<link rel="stylesheet" href="./style.css">',
    '<style>body{background:url(bg.png)}</style>',
    '<div style="background-image:url(\'bg.png\')"></div>',
    '<img srcset="data:image/png;base64,AA== 1x, big.png 2x">',
    '<svg><use href="sprite.svg#a"/></svg>',
  ]) {
    const result = await rich(
      source('index.html', `<h1>Site</h1>${needs}`, 'text/html', true)
    );
    check(
      result.status === 'unsupported',
      `sibling ${needs}: ${result.status}`
    );
  }
  await decoded(
    'self-contained folder page',
    await rich(
      source(
        'index.html',
        `<style>body{background:url(data:image/gif;base64,AA==) #eee}</style><h1>Site</h1><a href="about.html">About</a><a href="#top">Top</a><img srcset="data:image/png;base64,AA== 1x" src="https://example.invalid/a.png"><svg><use href="#a"/></svg>`,
        'text/html',
        true
      )
    )
  );
}

async function textCases(): Promise<void> {
  for (const [name, mimetype, content] of [
    ['notes.md', 'text/markdown', '# Title\n\n- one\n- two\n\n`code`'],
    ['main.py', 'text/plain', 'def main():\n    return "value"  # note\n'],
  ] as const) {
    const input = source(name, content, mimetype);
    const lines = await generateCoverPreview(input);
    const view = await rich(input);
    await decoded(name, view);
    check(
      (await bytesOf(view)) !== (await bytesOf(lines)),
      `${name}: the viewer view was not drawn`
    );
    const fetcher = window.fetch;
    window.fetch = (async () =>
      new Response('', { status: 404 })) as unknown as typeof fetch;
    try {
      check(
        (await bytesOf(await rich(input))) === (await bytesOf(lines)),
        `${name}: no fallback to plain lines`
      );
    } finally {
      window.fetch = fetcher;
    }
  }
}

async function otherClasses(): Promise<void> {
  for (const [kind, input] of [
    ['image', source('photo.png', await png(), 'image/png')],
    ['pdf', source('doc.pdf', PDF, 'application/pdf')],
    ['video', source('clip.webm', await webm(), 'video/webm')],
    ['audio-waveform', source('tone.wav', wav(), 'audio/wav')],
    [
      'archive',
      source(
        'files.zip',
        await zip({ 'a.txt': 'a', 'dir/b.txt': 'b' }),
        'application/zip'
      ),
    ],
  ] as const) {
    const result = await rich(input);
    await decoded(kind, result);
    check(
      result.status === 'ready' && result.preview.kind === kind,
      `${kind}: wrong kind`
    );
  }

  const word = await Packer.toBlob(
    new WordDocument({
      sections: [{ children: [new Paragraph('private words')] }],
    })
  );
  const sheet = await zip({
    '[Content_Types].xml':
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>',
    'xl/workbook.xml': '<workbook/>',
  });
  for (const input of [
    source('component.jsx', 'export default () => <p>hi</p>', 'text/jsx'),
    source('book.ipynb', '{"nbformat":4,"cells":[]}', 'application/json'),
    source('letter.docx', word, 'application/octet-stream'),
    source('budget.xlsx', sheet, 'application/octet-stream'),
    source('mesh.obj', 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n', 'model/obj'),
    source('cut.otio', '{"OTIO_SCHEMA":"Timeline.1"}', 'application/json'),
    source('logo.svg', '<svg xmlns="x"><rect/></svg>', 'image/svg+xml'),
    source('logo', '<?xml version="1.0"?>\n<svg><rect/></svg>', ''),
  ]) {
    const result = await rich(input);
    check(
      result.status === 'unsupported',
      `${input.name}: expected the standard card, got ${result.status}`
    );
  }
}

async function adapterCases(): Promise<void> {
  const script = 'export default () => null';
  const index = '<style>body{background:#330066}</style><h1>Home</h1>';
  const whole = await contentFromBlob(new Blob([script, index]));
  const base = {
    filename: 'app.jsx',
    declaredMimetype: 'text/jsx',
    content: await contentFromBlob(new Blob([script])),
  };
  const folder = {
    ...base,
    folder: {
      whole,
      index: 0,
      header: {},
      manifest: {
        defaultIndex: 1,
        entries: [
          {
            path: 'app.jsx',
            mimetype: 'text/jsx',
            offset: 0,
            length: script.length,
          },
          {
            path: 'site/index.html',
            mimetype: 'text/html',
            offset: script.length,
            length: index.length,
          },
        ],
      },
    },
  } as unknown as ReadyView;
  const home = await renderPublicCopyCover(folder, null);
  colour(
    'folder draws its default entry',
    await decoded('folder', home),
    590,
    300,
    '#330066'
  );
  const single = await renderPublicCopyCover(
    base as unknown as ReadyView,
    null
  );
  check(single.status === 'unsupported', 'single JSX file');

  const stored = await bytesOf(home);
  const image = home.status === 'ready' ? home.preview.blob : new Blob();
  const fetcher = window.fetch;
  window.fetch = (async (input: RequestInfo | URL) =>
    String(input) === '/cover/stored'
      ? new Response(image)
      : new Response('', { status: 404 })) as unknown as typeof fetch;
  try {
    const reused = await renderPublicCopyCover(base as unknown as ReadyView, {
      path: '/cover/stored',
      kind: 'jsx',
    });
    check(
      reused.status === 'ready' &&
        reused.preview.kind === 'jsx' &&
        (await bytesOf(reused)) === stored,
      'stored cover is reused byte for byte'
    );
    const missing = await renderPublicCopyCover(folder, {
      path: '/cover/missing',
      kind: 'html',
    });
    check((await bytesOf(missing)) === stored, 'missing stored cover redraws');
  } finally {
    window.fetch = fetcher;
  }
}

export async function publishCoverCases(origin: string): Promise<void> {
  const violations: string[] = [];
  document.addEventListener('securitypolicyviolation', (event) => {
    // Newer Chromium reports `<base href>` and inline handlers when a page is
    // merely parsed. Both are refused there, and both are removed before drawing.
    if (!/^(?:base-uri|script-src-attr)$/.test(event.violatedDirective))
      violations.push(`${event.violatedDirective} ${event.blockedURI}`);
  });
  const before = document.documentElement.outerHTML;
  await htmlCases(origin);
  await textCases();
  check(
    document.documentElement.outerHTML === before,
    'the viewer document was changed'
  );
  await otherClasses();
  await adapterCases();
  check(violations.length === 0, `policy violations: ${violations.join('; ')}`);

  const control = new Image();
  const settled = Promise.withResolvers<void>();
  control.onload = control.onerror = () => settled.resolve();
  control.src = `${origin}/control.png`;
  await settled.promise;
}
