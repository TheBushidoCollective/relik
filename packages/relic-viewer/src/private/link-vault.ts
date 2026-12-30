/**
 * The sharing links this browser has opened, so a reload of the keyless
 * address still reads. Each is kept under its own storage prefix, apart from
 * the key vault: what is here is a link secret, not a content key, and it
 * stops working when the owner turns the link off.
 *
 * Storage is best effort. A browser that refuses it asks for the link again.
 */

import { decodeKey, encodeKey } from '@relic/format';

const PREFIX = 'relic:link:';

export interface RememberedLink {
  readonly secret: Uint8Array;
  /** When the link stops working, in milliseconds, for the card that says so. */
  readonly linkExpiresAt: number | null;
}

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

export function rememberLink(relicId: string, link: RememberedLink): void {
  try {
    storage()?.setItem(
      `${PREFIX}${relicId}`,
      JSON.stringify({ s: encodeKey(link.secret), x: link.linkExpiresAt })
    );
  } catch {
    // Quota or storage disabled: the link still opened in this page.
  }
}

export function recallLink(relicId: string): RememberedLink | undefined {
  let raw: string | null | undefined;
  try {
    raw = storage()?.getItem(`${PREFIX}${relicId}`);
  } catch {
    return undefined;
  }
  if (raw === null || raw === undefined) return undefined;
  try {
    const entry = JSON.parse(raw) as { s?: unknown; x?: unknown };
    if (typeof entry.s !== 'string') throw new TypeError('link entry');
    return {
      secret: decodeKey(entry.s),
      linkExpiresAt: typeof entry.x === 'number' ? entry.x : null,
    };
  } catch {
    forgetLink(relicId);
    return undefined;
  }
}

export function forgetLink(relicId: string): void {
  try {
    storage()?.removeItem(`${PREFIX}${relicId}`);
  } catch {
    // Nothing to do: the service refuses a link that is off.
  }
}
