/** A folder relik of pages that link to each other in every way a page can. */
import {
  chooseDefaultEntry,
  encodeFragment,
  encryptFolder,
  generateRelicId,
} from '@relic/format';
import { load, type ViewerDeps } from '../../../relic-viewer/src/viewer.ts';
import { renderReady } from '../../../relic-viewer/src/main.ts';

const usercontent = document.body.dataset.usercontent ?? location.origin;
const encoder = new TextEncoder();
const tall = '<div style="height:3000px">tall</div>';
const state =
  '<p id="state"></p><script>document.getElementById("state").textContent = location.search + "|" + location.hash;</script>';

/** A button whose listener runs `body`, the way a page script would. */
const button = (id: string, body: string): string =>
  `<button type="button" id="${id}">${id}</button><script>document.getElementById("${id}").addEventListener("click", () => { ${body} });</script>`;

const home = [
  '<h1>index.html</h1>',
  '<p><a id="dot" href="./a.html">dot</a> <a id="down" href="docs/b.html">down</a>',
  '<a id="root" href="/docs/b.html?x=1#s2">root</a> <a id="dir" href="docs/">dir</a>',
  '<a id="bare" href="docs">bare</a> <a id="hash" href="#bottom">hash</a>',
  '<a id="blank" href="a.html" target="_blank">blank</a> <a id="gone" href="missing.html">gone</a>',
  '<a id="ext" href="https://example.com/x">ext</a> <a id="kept" href="a.html">kept</a>',
  '<a id="stopped" href="a.html">stopped</a> <a id="meta" href="refresh.html">meta</a></p>',
  '<script>document.getElementById("kept").addEventListener("click", (e) => { e.preventDefault(); e.target.textContent = "handled"; });',
  'document.getElementById("stopped").addEventListener("click", (e) => e.stopPropagation());',
  'const added = document.createElement("a"); added.id = "added"; added.href = "a.html"; added.textContent = "added"; document.body.prepend(added);</script>',
  button('href', 'location.href = "a.html";'),
  button('assignWindow', 'window.location = "a.html";'),
  button('windowHref', 'window.location.href = "docs/b.html?w=1";'),
  button('replace', 'location.replace("a.html");'),
  button('assign', 'document.location.assign("./docs/b.html?y=2#s2");'),
  button('hashScript', 'location.href = "#bottom";'),
  button('opened', 'window.open("a.html", "_blank");'),
  button(
    'clicked',
    'const a = document.createElement("a"); a.href = "a.html"; document.body.append(a); a.click();'
  ),
  '<form action="a.html"><input name="q" value="one two"><input type="hidden" name="n" value="2"><button id="go">go</button></form>',
  '<form action="docs/b.html"><input id="enter" name="s" value="typed"></form>',
  '<form action="a.html" id="scripted"><input name="z" value="9"></form>',
  button('formSubmit', 'document.getElementById("scripted").submit();'),
  '<form id="handled"><button id="handledGo">handled</button></form>',
  '<script>document.getElementById("handled").addEventListener("submit", (e) => { e.preventDefault(); document.title = "submitted"; document.getElementById("handledGo").textContent = "ran"; });</script>',
  '<button id="inline" onclick="location.href=\'a.html\'">inline</button>',
  button('away', 'location.href = "https://example.com/away";'),
  // Every way a handler can cancel, and one that moves the link elsewhere.
  '<p><a id="byProto" href="a.html">proto</a> <a id="byValue" href="a.html">value</a> <a id="byReturn" href="a.html">return</a>',
  '<a id="moved" href="a.html">moved</a> <a id="movedOut" href="a.html">moved out</a> <a id="dl" href="a.html" download>dl</a></p>',
  '<script>const on = (id, run) => document.getElementById(id).addEventListener("click", run);',
  'on("byProto", (e) => { Event.prototype.preventDefault.call(e); e.stopPropagation(); e.target.textContent = "handled"; });',
  'on("byValue", (e) => { e.returnValue = false; e.target.textContent = "handled"; });',
  'document.getElementById("byReturn").onclick = function () { this.textContent = "handled"; return false; };',
  'on("moved", (e) => { e.target.href = "docs/b.html?m=1"; });',
  'on("movedOut", (e) => { e.target.href = "https://example.com/moved"; });</script>',
  tall,
  '<h2 id="bottom">bottom</h2>',
].join('');

const files: Record<string, [string, string]> = {
  'README.md': [
    'text/markdown',
    `# Readme\n\n[sibling](a.html) [folder](docs/) [down](docs/b.html?x=2#s2) [anchor](#end) [up](./)\n\n${'filler\n\n'.repeat(80)}## End\n`,
  ],
  'a.html': [
    'text/html',
    `<h1>a.html</h1>${state}<a id="back" href="/">home</a>`,
  ],
  'docs/b.html': [
    'text/html',
    `<h1>docs/b.html</h1>${state}<a id="up" href="../a.html">up</a> <a id="top" href="../">top</a>${button('again', 'location.reload();')}${button('path', 'location.pathname = "/a.html";')}${button('search', 'location.search = "n=2";')}${tall}<h2 id="s2">s2</h2>${tall}`,
  ],
  'docs/index.html': ['text/html', '<h1>docs/index.html</h1>'],
  'index.html': ['text/html', home],
  'page.jsx': [
    'text/jsx',
    `export default function Page() {
  return <div>
    <h1>page.jsx</h1>
    <a id="jsxLink" href="a.html">a</a>
    <button id="jsxScript" onClick={() => { window.location.href = "docs/b.html?j=1"; }}>go</button>
    <a id="jsxKept" href="a.html" onClick={(e) => { e.preventDefault(); e.currentTarget.textContent = "handled"; }}>kept</a>
    <a id="jsxDeep" href="tall.jsx#s2">deep</a>
  </div>;
}`,
  ],
  'tall.jsx': [
    'text/jsx',
    `const opened = window.location.hash;
export default function Page() {
  return <div>
    <h1>tall.jsx</h1>
    <p id="state">{opened}</p>
    <div style={{ height: 3000 }}>tall</div>
    <h2 id="s2">s2</h2>
    <div style={{ height: 3000 }}>tall</div>
  </div>;
}`,
  ],
  'slow.html': [
    'text/html',
    '<meta http-equiv="refresh" content="1; url=slow.html"><h1>slow.html</h1>',
  ],
  'loop.html': [
    'text/html',
    '<meta http-equiv="refresh" content="0; url=pool.html"><h1>loop.html</h1>',
  ],
  'pool.html': [
    'text/html',
    '<meta http-equiv="refresh" content="0; url=loop.html"><h1>pool.html</h1>',
  ],
  'refresh.html': [
    'text/html',
    '<meta http-equiv="refresh" content="0; url=a.html"><h1>refresh.html</h1>',
  ],
};
// A folder manifest lists its entries in byte order.
const entries = Object.entries(files)
  .sort(([left], [right]) => (left < right ? -1 : 1))
  .map(([path, [mimetype, text]]) => ({
    path,
    mimetype,
    bytes: encoder.encode(text),
  }));
const chosen = chooseDefaultEntry(
  entries.map((entry) => ({ path: entry.path, renderable: true }))
);
const key = new Uint8Array(16).fill(23);
const encrypted = await encryptFolder({
  key,
  name: 'site',
  defaultIndex: chosen.ok ? chosen.index : 0,
  entries,
});
const id = generateRelicId();
const fragment = encodeFragment(key);
const deps: ViewerDeps = {
  serviceOrigin: location.origin,
  locationHref: `${location.origin}/${id}#${fragment}`,
  takeFragment: () => fragment,
  stripFragment() {},
  keyVault: {
    remember() {},
    recall() {
      return undefined;
    },
    forget() {},
  },
  fetch: (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/object'))
      return new Response(encrypted as unknown as BodyInit);
    // A second version with the same files, for switching to.
    if (url.includes('/mint')) return Response.json(minted(2));
    return new Response('{}', {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch,
};
const minted = (version: number) => ({
  url: `${location.origin}/object`,
  url_expires_at: '2999-01-01T00:00:00Z',
  relic_expires_at: null,
  object_length: encrypted.length,
  object_crc32c: '',
  mints_remaining: 1,
  version,
  current_version: 2,
});
const loaded = await load(id, deps, undefined, {
  fragment,
  mint: minted(1),
});
if (loaded.kind !== 'ready')
  throw new Error(`open failed: ${loaded.dead.code}`);
renderReady(loaded.view, id, usercontent, deps);
document.body.dataset.fixtureReady = 'yes';
