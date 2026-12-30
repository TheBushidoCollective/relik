import { rasterType, resolveFolderReference } from './folder-links.ts';
import type { FolderRelic } from './folder-relic.ts';
import { isExecutableScript } from './frame-scripts.ts';
import { rewriteLocation, sharedBindings } from './location-rewrite.ts';

/**
 * An HTML page inside a folder relik is shown in a frame that cannot fetch
 * anything, so a relative `<img src="img/a.png">` would be a broken picture.
 * This turns the references the frame cannot make into text it can hold: the
 * viewer reads the sibling entries it is already holding, checks them, and
 * writes them into the page as `data:` URLs and inline `<style>` blocks. The
 * frame's policy does not change; it still allows only `data:` and `blob:`
 * for pictures and has no network. Nothing leaves the folder.
 *
 * Handled: raster images (`img`, `picture > source`, `video poster`, `srcset`),
 * `<link rel="stylesheet">`, `<style>` blocks and `style` attributes with
 * `url(...)`. Links and form actions are left as written for the frame to
 * catch (`frame-navigation.ts`); inline scripts have their `location`
 * references pointed at the frame's stand-in, and a meta refresh is disarmed
 * for the frame to perform. Everything else relative (script files, fonts,
 * media) is left as written and counted, so the viewer can say so.
 */

export const FOLDER_HTML_MAX_COUNT = 200;
export const FOLDER_HTML_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const FOLDER_HTML_TOTAL_BYTES = 24 * 1024 * 1024;
export const FOLDER_HTML_CSS_MAX_BYTES = 1024 * 1024;

export interface FolderHtmlResult {
  readonly html: string;
  /** Relative references left as written: missing, too large, or a kind not handled. */
  readonly unresolved: number;
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function isRelative(target: string): boolean {
  const value = target.trim();
  return (
    value !== '' &&
    !value.startsWith('#') &&
    !value.startsWith('//') &&
    !SCHEME.test(value)
  );
}

function base64(bytes: Uint8Array): string {
  let out = '';
  for (let at = 0; at < bytes.length; at += 0x8000)
    out += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(out);
}

async function replaceAsync(
  input: string,
  pattern: RegExp,
  replacer: (match: RegExpMatchArray) => Promise<string>
): Promise<string> {
  const matches = Array.from(input.matchAll(pattern));
  if (!matches.length) return input;
  const parts = await Promise.all(matches.map(replacer));
  let out = '';
  let last = 0;
  matches.forEach((match, i) => {
    const at = match.index ?? 0;
    out += input.slice(last, at) + (parts[i] ?? match[0]);
    last = at + match[0].length;
  });
  return out + input.slice(last);
}

// A script or style element is one token in any case of its name; one that is
// never closed runs to the end and is left as written.
const TOKEN =
  /<!--[\s\S]*?-->|<(script|style)(?=[\s/>])[\s\S]*?(?:<\/\1(?=[\s/>])[^>]*>|$)|<[a-zA-Z][a-zA-Z0-9:-]*(?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*\s*\/?>/gi;
const END_TAG = /<\/(?:script|style)(?=[\s/>])[^>]*>$/i;
const SCRIPT_START = /^<script(?=[\s/>])(?:"[^"]*"|'[^']*'|[^'">])*>/i;
const SCRIPT_SRC =
  /^<script\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
const MODULE_TYPE = /\btype\s*=\s*["']?module\b/i;

/** A whole inline script that runs, split at its tags. */
function inlineScript(
  raw: string
): { open: string; body: string; close: string } | undefined {
  const open = SCRIPT_START.exec(raw)?.[0];
  const close = END_TAG.exec(raw);
  if (
    open === undefined ||
    close === null ||
    SCRIPT_SRC.test(open) ||
    !isExecutableScript(open)
  )
    return undefined;
  return { open, body: raw.slice(open.length, close.index), close: close[0] };
}
const ATTRIBUTE =
  /(\s)(src|srcset|poster|href|style|data|action)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"']+))\s*\)/gi;

export async function inlineFolderReferences(
  html: string,
  folder: FolderRelic,
  signal?: AbortSignal
): Promise<FolderHtmlResult> {
  let count = 0;
  let total = 0;
  let unresolved = 0;
  const pictures = new Map<number, Promise<string | undefined>>();
  const sheets = new Map<number, Promise<string | undefined>>();

  const lookup = (base: number, target: string): number | undefined =>
    resolveFolderReference({ ...folder, index: base }, target)?.index;

  function picture(index: number): Promise<string | undefined> {
    const known = pictures.get(index);
    if (known) return known;
    const entry = folder.manifest.entries[index];
    const task = (async (): Promise<string | undefined> => {
      if (
        !entry ||
        entry.length > FOLDER_HTML_MAX_FILE_BYTES ||
        count >= FOLDER_HTML_MAX_COUNT ||
        total + entry.length > FOLDER_HTML_TOTAL_BYTES
      )
        return undefined;
      count++;
      total += entry.length;
      signal?.throwIfAborted();
      const bytes = await folder.whole.read(
        entry.offset,
        entry.offset + entry.length
      );
      const type = rasterType(bytes);
      return type === undefined
        ? undefined
        : `data:${type};base64,${base64(bytes)}`;
    })();
    pictures.set(index, task);
    return task;
  }

  /** One reference to a picture; the original text when it cannot be held. */
  async function pictureTarget(base: number, target: string): Promise<string> {
    if (!isRelative(target)) return target;
    const index = lookup(base, target);
    const uri = index === undefined ? undefined : await picture(index);
    if (uri === undefined) {
      unresolved++;
      return target;
    }
    return uri;
  }

  async function css(text: string, base: number): Promise<string> {
    return replaceAsync(text, CSS_URL, async (match) => {
      const target = match[1] ?? match[2] ?? match[3] ?? '';
      const next = await pictureTarget(base, target);
      return next === target ? match[0] : `url("${next}")`;
    });
  }

  function stylesheet(index: number): Promise<string | undefined> {
    const known = sheets.get(index);
    if (known) return known;
    const entry = folder.manifest.entries[index];
    const task = (async (): Promise<string | undefined> => {
      if (!entry || entry.length > FOLDER_HTML_CSS_MAX_BYTES) return undefined;
      signal?.throwIfAborted();
      const bytes = await folder.whole.read(
        entry.offset,
        entry.offset + entry.length
      );
      const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      // A stylesheet cannot be allowed to close the style element it is put in.
      return (await css(text, index)).replace(/<\/(style)/gi, '<\\/$1');
    })();
    sheets.set(index, task);
    return task;
  }

  const here = folder.index;

  async function srcset(value: string): Promise<string> {
    const items = value.split(',');
    const out = await Promise.all(
      items.map(async (item) => {
        const [url, ...rest] = item.trim().split(/\s+/);
        if (!url) return item;
        return [await pictureTarget(here, url), ...rest].join(' ');
      })
    );
    return out.join(', ');
  }

  async function tag(raw: string): Promise<string> {
    const name = /^<([a-zA-Z][a-zA-Z0-9:-]*)/.exec(raw)?.[1]?.toLowerCase();
    if (!name) return raw;
    if (name === 'link') {
      const rel = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(raw);
      const relValue = (rel?.[1] ?? rel?.[2] ?? rel?.[3] ?? '').toLowerCase();
      const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(
        raw
      );
      const target = href?.[1] ?? href?.[2] ?? href?.[3];
      if (
        relValue.split(/\s+/).includes('stylesheet') &&
        target !== undefined &&
        isRelative(target)
      ) {
        const index = lookup(here, target);
        const text = index === undefined ? undefined : await stylesheet(index);
        if (text === undefined) {
          unresolved++;
          return raw;
        }
        const media = /\bmedia\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(raw);
        const value = media?.[1] ?? media?.[2];
        const attr = value === undefined ? '' : ` media="${value}"`;
        return `<style${attr}>${text}</style>`;
      }
    }
    if (name === 'meta' && /\bhttp-equiv\s*=\s*["']?refresh\b/i.test(raw)) {
      const content = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(raw);
      const refresh =
        /^\s*([\d.]+)\s*[;,]\s*(?:url\s*=\s*)?['"]?([^'"]+)/i.exec(
          content?.[1] ?? content?.[2] ?? ''
        );
      // One with no destination reloads the frame's own page.
      if (!refresh) return '';
      return `<meta data-relik-refresh="${refresh[2]?.replace(/"/g, '&quot;')}" data-relik-delay="${refresh[1]}">`;
    }
    const pictureTag = ['img', 'source', 'input', 'image'].includes(name);
    return replaceAsync(raw, ATTRIBUTE, async (match) => {
      const lead = match[1] ?? ' ';
      const attribute = (match[2] ?? '').toLowerCase();
      const value = match[3] ?? match[4] ?? match[5] ?? '';
      const quote =
        match[3] !== undefined ? '"' : match[4] !== undefined ? "'" : '"';
      if (attribute === 'style') {
        const next = await css(value, here);
        return `${lead}style=${quote}${next}${quote}`;
      }
      if (attribute === 'srcset' && pictureTag) {
        return `${lead}srcset=${quote}${await srcset(value)}${quote}`;
      }
      if (
        (attribute === 'src' && pictureTag) ||
        (attribute === 'poster' && name === 'video')
      ) {
        const next = await pictureTarget(here, value);
        return `${lead}${attribute}=${quote}${next}${quote}`;
      }
      const followed =
        (attribute === 'href' && (name === 'a' || name === 'area')) ||
        (attribute === 'action' && name === 'form');
      if (!followed && isRelative(value)) unresolved++;
      return match[0];
    });
  }

  // Classic scripts share one global scope, so a name one of them binds is
  // ambiguous in all of them.
  const shared = new Set<string>();
  if (html.includes('location'))
    for (const [raw] of html.matchAll(TOKEN)) {
      const script = inlineScript(raw);
      if (script && !MODULE_TYPE.test(script.open))
        for (const name of sharedBindings(script.body)) shared.add(name);
    }

  const out = await replaceAsync(html, TOKEN, async (match) => {
    const raw = match[0];
    if (raw.startsWith('<!--')) return raw;
    if (/^<script(?=[\s/>])/i.test(raw)) {
      const src = SCRIPT_SRC.exec(raw);
      const target = src?.[1] ?? src?.[2] ?? src?.[3];
      if (target !== undefined) {
        if (isRelative(target)) unresolved++;
        return raw;
      }
      const script = inlineScript(raw);
      return script
        ? `${script.open}${rewriteLocation(script.body, shared)}${script.close}`
        : raw;
    }
    if (/^<style(?=[\s/>])/i.test(raw)) {
      const open = /^<style[^>]*>/i.exec(raw)?.[0];
      const close = END_TAG.exec(raw);
      if (open === undefined || close === null) return raw;
      const body = raw.slice(open.length, close.index);
      return `${open}${await css(body, here)}${close[0]}`;
    }
    return tag(raw);
  });
  return { html: out, unresolved };
}
