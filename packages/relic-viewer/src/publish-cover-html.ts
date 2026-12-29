/// <reference path="./cover-css.d.ts" />
/**
 * Draws a page into a cover without running it.
 *
 * The page is parsed by `DOMParser`, stripped, serialised into an SVG
 * `foreignObject` and loaded as an image. An SVG loaded as an image runs no
 * script and fetches nothing. Neither the parsed page nor the SVG is ever
 * inserted into the viewer's own document, which holds keys and sessions.
 */
import { COVER_HEIGHT, COVER_WIDTH } from '@relic/format/cover';
import coverCss from './cover/cover.css' with { type: 'text' };
import { buildCodeTable, buildProse } from './text-views.ts';

// The page is laid out at half the cover's size, so the cover is drawn at 2x.
const PAGE_WIDTH = COVER_WIDTH / 2;
const PAGE_HEIGHT = COVER_HEIGHT / 2;

const REMOVED =
  /^(?:script|noscript|template|iframe|object|embed|base|link|meta)$/i;
const XMLNS = 'http://www.w3.org/2000/xmlns/';
/** An XML name without a colon: anything else makes the SVG unparseable. */
const XML_NAME =
  /^[A-Z_a-z\u{C0}-\u{D6}\u{D8}-\u{F6}\u{F8}-\u{2FF}\u{370}-\u{37D}\u{37F}-\u{1FFF}\u{200C}-\u{200D}\u{2070}-\u{218F}\u{2C00}-\u{2FEF}\u{3001}-\u{D7FF}\u{F900}-\u{FDCF}\u{FDF0}-\u{FFFD}\u{10000}-\u{EFFFF}][-.0-9A-Z_a-z\u{B7}\u{C0}-\u{D6}\u{D8}-\u{F6}\u{F8}-\u{37D}\u{37F}-\u{1FFF}\u{200C}-\u{200D}\u{203F}\u{2040}\u{2070}-\u{218F}\u{2C00}-\u{2FEF}\u{3001}-\u{D7FF}\u{F900}-\u{FDCF}\u{FDF0}-\u{FFFD}\u{10000}-\u{EFFFF}]*$/u;
const XML_ILLEGAL =
  /[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu;

/** A still image is taken at time zero, so entrance effects are finished first. */
const STILL_CSS =
  '*,*::before,*::after{animation-duration:0s!important;animation-delay:0s!important;' +
  'transition:none!important;scrollbar-width:none!important}';
const BACKDROP_CSS =
  '[data-relic-backdrop]::before,[data-relic-backdrop]::after{content:none!important}';
const BACKDROP_BOX: ReadonlyArray<readonly [string, string]> = [
  ['display', 'block'],
  ['visibility', 'visible'],
  ['opacity', '1'],
  ['position', 'absolute'],
  ['left', '0'],
  ['top', '0'],
  ['box-sizing', 'border-box'],
  ['width', `${PAGE_WIDTH}px`],
  ['height', `${PAGE_HEIGHT}px`],
  ['min-width', '0'],
  ['min-height', '0'],
  ['max-width', 'none'],
  ['max-height', 'none'],
  ['margin', '0'],
  ['border', '0'],
  ['border-radius', '0'],
  ['outline', '0'],
  ['box-shadow', 'none'],
  ['transform', 'none'],
  ['filter', 'none'],
];

/** A reference that only resolves against the folder the page came from. */
function beside(target: string | null): boolean {
  const value = target?.trim() ?? '';
  return (
    value !== '' &&
    !value.startsWith('#') &&
    !value.startsWith('//') &&
    !/^[a-z][a-z0-9+.-]*:/i.test(value)
  );
}

function cssBeside(css: string): boolean {
  const references =
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"']+))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi;
  for (const match of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(references))
    if (beside(match.slice(1).find((group) => group !== undefined) ?? null))
      return true;
  return false;
}

/** Whether the page's appearance depends on other files in its folder. */
export function needsSiblingFiles(page: Document): boolean {
  const attributes: ReadonlyArray<readonly [string, string]> = [
    ['link[rel~="stylesheet" i]', 'href'],
    ['img, picture source, input[type="image" i]', 'src'],
    ['video', 'poster'],
    ['image, use', 'href'],
    ['image, use', 'xlink:href'],
  ];
  for (const [selector, attribute] of attributes)
    for (const element of page.querySelectorAll(selector))
      if (beside(element.getAttribute(attribute))) return true;
  for (const element of page.querySelectorAll('img[srcset], source[srcset]')) {
    // A data URL holds commas and no spaces, so it goes before the list splits.
    const candidates = (element.getAttribute('srcset') ?? '')
      .replace(/data:\S+/gi, '')
      .split(/[\s,]+/);
    if (candidates.some((url) => !/^[\d.]+[wx]$/.test(url) && beside(url)))
      return true;
  }
  for (const element of page.querySelectorAll('style'))
    if (cssBeside(element.textContent ?? '')) return true;
  for (const element of page.querySelectorAll('[style]'))
    if (cssBeside(element.getAttribute('style') ?? '')) return true;
  return false;
}

/** Remove what would run, load, or not survive XML serialisation. */
function sanitize(page: Document): void {
  for (const element of page.querySelectorAll('*')) {
    if (REMOVED.test(element.localName)) {
      element.remove();
      continue;
    }
    for (const attribute of Array.from(element.attributes)) {
      const { namespaceURI, name, localName } = attribute;
      if (
        /^on/i.test(localName) ||
        namespaceURI === XMLNS ||
        (namespaceURI === null && (name === 'xmlns' || !XML_NAME.test(name)))
      )
        element.removeAttributeNode(attribute);
    }
    // Word's `<o:p>` and the like: keep the content, drop the unusable tag.
    if (!XML_NAME.test(element.localName))
      element.replaceWith(...element.childNodes);
  }
  const walker = page.createTreeWalker(page, NodeFilter.SHOW_COMMENT);
  const comments: ChildNode[] = [];
  while (walker.nextNode()) comments.push(walker.currentNode as ChildNode);
  for (const comment of comments) comment.remove();
}

async function rasterize(
  ctx: CanvasRenderingContext2D,
  root: Element
): Promise<void> {
  const xml = new XMLSerializer()
    .serializeToString(root)
    .replace(XML_ILLEGAL, '');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${PAGE_WIDTH}" height="${PAGE_HEIGHT}">` +
    `<foreignObject width="${PAGE_WIDTH}" height="${PAGE_HEIGHT}">${xml}</foreignObject></svg>`;
  const image = new Image();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  image.onload = () => resolve();
  image.onerror = () => reject(new Error('The page could not be drawn.'));
  // Only a data URL leaves the canvas readable; a blob URL taints it.
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await promise;
  ctx.drawImage(image, 0, 0, COVER_WIDTH, COVER_HEIGHT);
}

/** An empty copy of the root, or of the root and body, stretched over the page. */
function backdrop(page: Document, body: HTMLElement | null): Element {
  const root = page.documentElement.cloneNode(false) as HTMLElement;
  const head = page.createElement('head');
  for (const style of page.querySelectorAll('style'))
    head.append(style.cloneNode(true));
  const quiet = page.createElement('style');
  quiet.textContent = BACKDROP_CSS;
  head.append(quiet);
  root.append(head);
  const surfaces = [root];
  if (body) {
    const copy = body.cloneNode(false) as HTMLElement;
    root.append(copy);
    surfaces.push(copy);
  }
  for (const surface of surfaces) {
    surface.setAttribute('data-relic-backdrop', '');
    for (const [property, value] of BACKDROP_BOX)
      surface.style.setProperty(property, value, 'important');
  }
  return root;
}

function pixels(ctx: CanvasRenderingContext2D): Uint32Array {
  return new Uint32Array(
    ctx.getImageData(0, 0, COVER_WIDTH, COVER_HEIGHT).data.buffer
  );
}

/**
 * Paint a parsed page onto a cover canvas. The page is modified. Returns false
 * when the result is one flat colour, which is what a page that draws itself
 * with script looks like.
 */
export async function drawPublishPage(
  page: Document,
  target: HTMLCanvasElement
): Promise<boolean> {
  const ctx = target.getContext('2d');
  if (!ctx) throw new Error('Canvas is unavailable in this browser.');
  sanitize(page);
  const still = page.createElement('style');
  still.textContent = STILL_CSS;
  page.documentElement.append(still);

  // A browser paints the whole window with the root's background, or with the
  // body's when the root has none. Inside an SVG neither happens by itself.
  ctx.clearRect(0, 0, COVER_WIDTH, COVER_HEIGHT);
  await rasterize(ctx, backdrop(page, null));
  if (pixels(ctx).every((pixel) => pixel === 0) && page.body) {
    await rasterize(ctx, backdrop(page, page.body));
    page.body.style.setProperty('background', 'transparent', 'important');
  }
  ctx.globalCompositeOperation = 'destination-over';
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, COVER_WIDTH, COVER_HEIGHT);
  ctx.globalCompositeOperation = 'source-over';
  await rasterize(ctx, page.documentElement);

  const drawn = pixels(ctx);
  return drawn.some((pixel) => pixel !== drawn[0]);
}

/** The viewer's own Markdown or code view, drawn with the viewer's styles. */
export async function drawPublishText(
  text: string,
  kind: 'markdown' | 'code',
  target: HTMLCanvasElement
): Promise<boolean> {
  const response = await fetch('/assets/styles.css');
  if (!response.ok) throw new Error('The viewer stylesheet is unavailable.');
  const page = document.implementation.createHTMLDocument('');
  for (const css of [await response.text(), coverCss]) {
    const style = page.createElement('style');
    style.textContent = css;
    page.head.append(style);
  }
  const cover = page.createElement('div');
  cover.className = `cv cv-${kind}`;
  const stage = page.createElement('main');
  stage.className = `stage stage-${kind}`;
  const doc = page.createElement('div');
  doc.className = 'doc';
  // Only the first screen is visible; do not highlight megabytes below it.
  const head = text.split(/\r\n|\r|\n/, kind === 'code' ? 40 : 200).join('\n');
  doc.append(kind === 'code' ? buildCodeTable(head) : buildProse(head));
  stage.append(doc);
  cover.append(stage);
  page.body.append(cover);
  return drawPublishPage(page, target);
}
