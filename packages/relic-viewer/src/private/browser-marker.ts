/**
 * What every page may know about authorized browsers without loading any key
 * code: whether this profile has a browser key, and how to send somebody to
 * get one. No imports, so the public shell can carry it.
 */

export type BrowserKeyState = 'pending' | 'active';

export const BROWSER_MARKER_KEY = 'relik:authorized-browser';
export const AUTHORIZE_BROWSER_PATH = '/authorize-browser';
const RETURN_KEY = 'relik:authorize-return';

/** The `localStorage` marker, or undefined where there is none or no storage. */
export function browserMarker(): BrowserKeyState | undefined {
  try {
    const value = globalThis.localStorage?.getItem(BROWSER_MARKER_KEY);
    return value === 'pending' || value === 'active' ? value : undefined;
  } catch {
    return undefined;
  }
}

export function setBrowserMarker(state: BrowserKeyState | undefined): void {
  if (state === undefined) {
    globalThis.localStorage?.removeItem(BROWSER_MARKER_KEY);
  } else {
    globalThis.localStorage?.setItem(BROWSER_MARKER_KEY, state);
  }
}

/**
 * A path on this origin to come back to, or undefined. Refuses anything a
 * browser could resolve to another origin, and the authorize page itself.
 */
export function safeReturnPath(
  value: unknown,
  origin: string
): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  // A backslash reads as a slash, and browsers strip tab and newline, so
  // either could turn a path into `//another.host`.
  if (!value.startsWith('/') || /[\\\p{Cc}]/u.test(value)) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value, origin);
  } catch {
    return undefined;
  }
  if (url.origin !== new URL(origin).origin) return undefined;
  const path = `${url.pathname}${url.search}${url.hash}`;
  // `/.//host` normalizes to `//host`, which is another origin as a link.
  if (path.startsWith('//')) return undefined;
  if (url.pathname === AUTHORIZE_BROWSER_PATH) return undefined;
  return path;
}

/**
 * Remember where this tab was. It stays in `sessionStorage`, never in the
 * authorize page's URL, because a relik's path may carry its key.
 */
export function rememberAuthorizeReturn(path: string): void {
  try {
    globalThis.sessionStorage?.setItem(RETURN_KEY, path);
  } catch {
    // Without it the authorized screen offers the dashboard only.
  }
}

export function authorizeReturn(origin: string): string | undefined {
  try {
    return safeReturnPath(
      globalThis.sessionStorage?.getItem(RETURN_KEY),
      origin
    );
  } catch {
    return undefined;
  }
}

export function clearAuthorizeReturn(): void {
  try {
    globalThis.sessionStorage?.removeItem(RETURN_KEY);
  } catch {
    // Nothing was stored.
  }
}

/**
 * The "No passkey in this browser?" line for a sign-in or unlock card.
 * `returnTo` defaults to the page it is shown on.
 */
export function authorizeBrowserOffer(returnTo?: string): HTMLElement {
  const offer = document.createElement('div');
  offer.className = 'passkey-fallback';
  const lead = document.createElement('span');
  lead.className = 'passkey-fallback-lead';
  lead.textContent = 'No passkey in this browser?';
  const link = document.createElement('a');
  link.className = 'passkey-link';
  link.href = AUTHORIZE_BROWSER_PATH;
  link.textContent = 'Authorize this browser';
  link.addEventListener('click', () => {
    rememberAuthorizeReturn(
      returnTo ?? `${location.pathname}${location.search}${location.hash}`
    );
  });
  offer.append(lead, link);
  return offer;
}
