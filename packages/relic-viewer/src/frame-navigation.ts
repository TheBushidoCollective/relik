/**
 * Links between the pages of a folder relik, caught inside the frame.
 *
 * The frame cannot fetch and the reader's page refuses to let it navigate
 * anywhere but its own shim, so a relative link would go nowhere (or leave the
 * frame blank). Instead every way a page asks for a sibling file is turned into
 * one `relic:open-entry` message, and the viewer, which holds the folder, opens
 * that file. The message carries the target as the page wrote it; the viewer
 * resolves it against the file on screen and refuses anything outside the
 * folder. Author script shares this realm and can post the message itself,
 * which only ever opens a file of the same relik.
 *
 * Caught: link and area clicks (scripted ones too, and `target=_blank`), form
 * GET submits, `window.open`, meta refresh, and `location` writes in scripts
 * the viewer rewrote (see `location-rewrite.ts`). Left to the browser:
 * `#fragment` links, which scroll and keep their own history. External links
 * keep the confirmation the frame already asks for.
 */

/** Where the page on screen sits in its folder. */
export interface FramePageAddress {
  /** Entry path, `docs/a.html`. */
  readonly path: string;
  /** Query the link that opened this page carried, with its `?`, or empty. */
  readonly search: string;
  /** Fragment that link carried, decoded, without `#`, or empty. */
  readonly fragment: string;
}

export const FRAME_ENTRY_TARGET_LIMIT = 8 * 1024;

export interface FrameOpenEntryMessage {
  readonly type: 'relic:open-entry';
  /** A relative or folder-root reference, as the page wrote it. */
  readonly target: string;
  /** Take this page's place in history rather than adding to it. */
  readonly replace: boolean;
}

export function isFramePageAddress(data: unknown): data is FramePageAddress {
  return (
    typeof data === 'object' &&
    data !== null &&
    'path' in data &&
    'search' in data &&
    'fragment' in data &&
    typeof data.path === 'string' &&
    typeof data.search === 'string' &&
    typeof data.fragment === 'string'
  );
}

export function isFrameOpenEntryMessage(
  data: unknown
): data is FrameOpenEntryMessage {
  return (
    typeof data === 'object' &&
    data !== null &&
    'type' in data &&
    data.type === 'relic:open-entry' &&
    'target' in data &&
    typeof data.target === 'string' &&
    data.target.length <= FRAME_ENTRY_TARGET_LIMIT &&
    'replace' in data &&
    typeof data.replace === 'boolean'
  );
}

/** Link clicks handled here, which the external-link listener must skip. */
export const claimedLinkClicks = new WeakSet<Event>();

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

export interface FrameNavigationHost {
  readonly post: (message: object) => void;
  /** Ask for the external-link confirmation; refuses what may not be opened. */
  readonly openExternal: (href: string) => void;
  /** The reader is pointing at things, so clicks are not activations. */
  readonly armed: () => boolean;
}

type Submitter = HTMLButtonElement | HTMLInputElement;

/**
 * Put the fragment in the address before any author code can read it, and
 * scroll to what it names once that exists: parsed markup by `load`, a
 * component's elements whenever it renders them.
 */
function revealFragment(
  win: Window & typeof globalThis,
  fragment: string
): void {
  const doc = win.document;
  const url = new URL(win.location.href);
  url.hash = fragment.replaceAll('%', '%25');
  win.location.replace(url.hash);
  const opened = win.location.hash;

  /** Done once scrolled, or once the page has moved to another fragment. */
  const reveal = (): boolean => {
    if (win.location.hash !== opened) return true;
    const target =
      doc.getElementById(fragment) ?? doc.getElementsByName(fragment)[0];
    target?.scrollIntoView();
    return target !== undefined && target !== null;
  };
  const watch = (): void => {
    if (reveal()) return;
    const observer = new win.MutationObserver(() => {
      if (reveal()) observer.disconnect();
    });
    observer.observe(doc, { childList: true, subtree: true });
  };
  if (doc.readyState === 'complete') watch();
  else win.addEventListener('load', watch, { once: true });
}

/**
 * Install before author markup is written, and after `document.open`, which
 * drops window listeners.
 */
export function installFrameNavigation(
  win: Window & typeof globalThis,
  page: FramePageAddress,
  host: FrameNavigationHost
): void {
  const doc = win.document;
  const origin = new URL(win.location.href).origin;
  const base = `${origin}/${page.path.split('/').map(encodeURIComponent).join('/')}${page.search}`;

  /** The target as a folder reference, or nothing when it leaves the folder. */
  const internal = (target: string): string | undefined => {
    const value = target.trim();
    if (value.startsWith(`${origin}/`)) return value.slice(origin.length);
    return value.startsWith('//') || SCHEME.test(value) ? undefined : value;
  };

  /** `load` always opens the file again, even at this page's own address. */
  const open = (raw: string, replace: boolean, load = false): void => {
    const target = internal(raw);
    if (target === undefined) {
      host.openExternal(raw);
      return;
    }
    const hash = target.indexOf('#');
    if (hash >= 0 && !load) {
      // A fragment of this very page scrolls; it does not open the page again.
      const next = new URL(target, base);
      const here = new URL(base);
      if (
        target.startsWith('#') ||
        (next.pathname === here.pathname && next.search === here.search)
      ) {
        if (replace) win.location.replace(target.slice(hash));
        else win.location.hash = target.slice(hash);
        return;
      }
    }
    host.post({
      type: 'relic:open-entry',
      target: target.slice(0, FRAME_ENTRY_TARGET_LIMIT),
      replace,
    } satisfies FrameOpenEntryMessage);
  };

  // What rewritten scripts see in place of `location`, whose own members the
  // browser does not let a page replace.
  const current = (): URL => new URL(`${base}${win.location.hash}`);
  /** A component setter keeps the rest of the address, and always loads. */
  const change = (part: 'pathname' | 'search', value: unknown): void => {
    const url = current();
    url[part] = String(value);
    open(url.href, false, true);
  };
  const address = Object.freeze({
    get href() {
      return current().href;
    },
    set href(value: string) {
      open(String(value), false);
    },
    get pathname() {
      return current().pathname;
    },
    set pathname(value: string) {
      change('pathname', value);
    },
    get search() {
      return current().search;
    },
    set search(value: string) {
      change('search', value);
    },
    get hash() {
      return win.location.hash;
    },
    set hash(value: string) {
      win.location.hash = value;
    },
    get origin() {
      return origin;
    },
    get protocol() {
      return current().protocol;
    },
    get host() {
      return current().host;
    },
    get hostname() {
      return current().hostname;
    },
    get port() {
      return current().port;
    },
    assign(url: string) {
      open(String(url), false);
    },
    replace(url: string) {
      open(String(url), true);
    },
    reload() {
      open(current().href, true, true);
    },
    toString() {
      return current().href;
    },
  });
  Object.defineProperty(win, '__relikLocation', {
    configurable: true,
    get: () => address,
    set: (value: unknown) => open(String(value), false),
  });

  const element = (
    event: Event,
    match: (node: Element) => boolean
  ): Element | undefined =>
    event
      .composedPath()
      .find(
        (node): node is Element =>
          (node as Node).nodeType === 1 && match(node as Element)
      );

  const hrefOf = (node: Element): string | null =>
    node.getAttribute('href') ?? node.getAttribute('xlink:href');

  /** What each link held back from the browser had before it was held. */
  const held = new WeakMap<Element, (string | null)[]>();

  // First in the capture phase, so an author's stopPropagation cannot leave the
  // browser to follow the link into the policy that blocks it.
  win.addEventListener(
    'click',
    (event) => {
      if (host.armed()) return;
      const link = element(
        event,
        (node) =>
          (node.localName === 'a' || node.localName === 'area') &&
          hrefOf(node) !== null
      );
      if (link === undefined) return;
      const href = hrefOf(link);
      if (href === null) return;
      const target = internal(href);
      if (target === undefined || target.startsWith('#')) return;
      claimedLinkClicks.add(event);
      // The browser must not navigate, yet the author's handlers must be able
      // to cancel by any means and to change where the link goes. So the event
      // is left alone and the navigation is spent on a new window, which this
      // frame's sandbox refuses. A download link drops that first: a browser
      // may follow one in place.
      if (!held.has(link))
        held.set(link, [
          link.getAttribute('target'),
          link.getAttribute('download'),
        ]);
      link.setAttribute('target', '_blank');
      link.removeAttribute('download');
      win.setTimeout(() => {
        const before = held.get(link);
        if (before) {
          held.delete(link);
          ['target', 'download'].forEach((name, at) => {
            const value = before[at];
            if (typeof value === 'string') link.setAttribute(name, value);
            else link.removeAttribute(name);
          });
        }
        const final = hrefOf(link);
        if (!event.defaultPrevented && final !== null) open(final, false);
      }, 0);
    },
    true
  );

  // Forms. The sandbox has no `allow-forms`, so the browser neither submits
  // nor fires `submit`; both are done here for the GET forms a folder can
  // answer.
  const submit = (
    form: HTMLFormElement,
    submitter: Submitter | undefined,
    fire: boolean
  ): void => {
    const attribute = (name: string, override: string): string =>
      submitter?.getAttribute(override) ?? form.getAttribute(name) ?? '';
    const method = attribute('method', 'formmethod').toLowerCase();
    if (method === 'dialog') return;
    if (fire) {
      if (
        !form.noValidate &&
        !submitter?.formNoValidate &&
        !form.reportValidity()
      )
        return;
      const event = new win.SubmitEvent('submit', {
        bubbles: true,
        cancelable: true,
        ...(submitter === undefined ? {} : { submitter }),
      });
      if (!form.dispatchEvent(event)) return;
    }
    const action = attribute('action', 'formaction');
    if (method === 'post' || internal(action) === undefined) return;
    const query = new win.URLSearchParams();
    for (const [name, value] of new win.FormData(form, submitter))
      query.append(name, typeof value === 'string' ? value : value.name);
    const hash = action.indexOf('#');
    const fragment = hash < 0 ? '' : action.slice(hash);
    const path = action.slice(0, hash < 0 ? undefined : hash).split('?')[0];
    open(`${path}?${query}${fragment}`, false);
  };

  const isSubmitter = (node: Element): node is Submitter => {
    const type = (node as Submitter).type;
    return (
      (node.localName === 'button' && type === 'submit') ||
      (node.localName === 'input' && (type === 'submit' || type === 'image'))
    );
  };

  win.addEventListener(
    'click',
    (event) => {
      if (host.armed()) return;
      const button = element(event, isSubmitter) as Submitter | undefined;
      const form = button?.form;
      if (!button || !form || button.disabled) return;
      win.setTimeout(() => {
        if (!event.defaultPrevented) submit(form, button, true);
      }, 0);
    },
    true
  );

  // Enter in the only text field of a form with no submit button. With a
  // button, the browser clicks it and the listener above answers.
  win.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Enter' || event.isComposing) return;
      const field = event.composedPath()[0] as HTMLInputElement | undefined;
      const form = field?.localName === 'input' ? field.form : null;
      if (!form) return;
      const controls = Array.from(form.elements);
      if (controls.some(isSubmitter)) return;
      const text = controls.filter(
        (node) =>
          node.localName === 'input' &&
          /^(text|search|url|tel|email|password|number|date|time)$/.test(
            (node as HTMLInputElement).type
          )
      );
      if (text.length !== 1 || text[0] !== field) return;
      win.setTimeout(() => {
        if (!event.defaultPrevented) submit(form, undefined, true);
      }, 0);
    },
    true
  );

  const forms = win.HTMLFormElement.prototype;
  forms.submit = function submitNow(this: HTMLFormElement) {
    submit(this, undefined, false);
  };
  forms.requestSubmit = function requestSubmit(
    this: HTMLFormElement,
    submitter?: HTMLElement | null
  ) {
    submit(this, (submitter ?? undefined) as Submitter | undefined, true);
  };

  const nativeOpen = win.open;
  win.open = (url?: string | URL, ...rest) => {
    const value = url === undefined ? '' : String(url);
    if (value !== '' && internal(value) !== undefined) {
      open(value, false);
      return null;
    }
    return nativeOpen.call(win, url, ...rest);
  };

  if (page.fragment !== '') revealFragment(win, page.fragment);

  win.addEventListener(
    'load',
    () => {
      // The viewer disarmed any meta refresh, which the browser would have
      // followed out of the frame.
      const refresh = doc.querySelector('meta[data-relik-refresh]');
      if (refresh === null) return;
      win.setTimeout(
        () => open(refresh.getAttribute('data-relik-refresh') ?? '', true),
        Number(refresh.getAttribute('data-relik-delay')) * 1000 || 0
      );
    },
    { once: true }
  );
}
