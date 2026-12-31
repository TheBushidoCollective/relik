/**
 * The URL fragment: `#<version-marker><key>` (`spec/format.md` 2.1).
 *
 * A fixed-width marker followed immediately by the encoded key, no
 * separator. The marker is a prefix and never a suffix, and there is no
 * trailing checksum, because either would put a different character class in
 * the terminal position and reopen the rule in 2.3.
 *
 * The fragment carries the key and, optionally, which document of a folder
 * relik to open (`spec/format.md` 2.4): `#<version-marker><key>/<entry path>`.
 * The entry path is introduced by `/`, which base64url cannot emit, so the
 * key's own length and terminal-character rules are untouched. A third field
 * takes a version bump.
 */

import { MalformedFragmentError, UnknownVersionError } from './errors.ts';

/** The only format version this build speaks. */
export const FORMAT_VERSION = 1;

/** Fixed-width, two characters, and it is a prefix. */
export const VERSION_MARKER = 'r1';

/** RFC 8188 `aes128gcm` derives a 128-bit CEK regardless of IKM length. */
export const KEY_BYTES = 16;

/** 16 bytes is 22 unpadded base64url characters. */
export const KEY_CHARS = 22;

const B64URL =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/**
 * GFM's autolink extension drops these from the end of a bare URL. The
 * `fragment-terminal-charset` rule (`spec/format.md` 2.3) is that the
 * terminal characters our encoding can emit must not intersect this set.
 */
export const GFM_TRAILING_PUNCTUATION: readonly string[] = [
  '?',
  '!',
  '.',
  ',',
  ':',
  '*',
  '_',
  '~',
];

/** Unpadded base64url (RFC 4648 section 5). Padding adds no entropy. */
export function encodeKey(key: Uint8Array): string {
  let out = '';
  let accumulator = 0;
  let bitsHeld = 0;

  for (const byte of key) {
    accumulator = (accumulator << 8) | byte;
    bitsHeld += 8;
    while (bitsHeld >= 6) {
      bitsHeld -= 6;
      out += B64URL[(accumulator >>> bitsHeld) & 0x3f];
    }
  }

  if (bitsHeld > 0) {
    out += B64URL[(accumulator << (6 - bitsHeld)) & 0x3f];
  }

  return out;
}

export function decodeKey(encoded: string): Uint8Array {
  const bytes: number[] = [];
  let accumulator = 0;
  let bitsHeld = 0;

  for (const ch of encoded) {
    const index = B64URL.indexOf(ch);
    if (index < 0) {
      throw new MalformedFragmentError(
        `key contains ${JSON.stringify(ch)}, outside base64url`
      );
    }
    accumulator = (accumulator << 6) | index;
    bitsHeld += 6;
    if (bitsHeld >= 8) {
      bitsHeld -= 8;
      bytes.push((accumulator >>> bitsHeld) & 0xff);
    }
  }

  return new Uint8Array(bytes);
}

/**
 * The set of characters the encoder can place in the final position, derived
 * from key length modulo three.
 *
 * This is the static half of the `fragment-terminal-charset` check. 16 is not
 * a multiple of three, so the final character carries 2 significant bits and
 * its index is a multiple of 16, which excludes index 62 (`-`) and 63 (`_`).
 * A 24-byte key would break it, which is what rules out AES-192 on encoding
 * grounds alone.
 */
export function terminalCharset(keyBytes: number = KEY_BYTES): string[] {
  const leftoverBits = (keyBytes * 8) % 6;
  if (leftoverBits === 0) return [...B64URL];
  const stride = 1 << (6 - leftoverBits);
  const chars: string[] = [];
  for (let index = 0; index < 64; index += stride) {
    chars.push(B64URL[index] as string);
  }
  return chars;
}

/** Draw a fresh content-encryption key from the platform CSPRNG. */
export function generateKey(): Uint8Array {
  const key = new Uint8Array(KEY_BYTES);
  crypto.getRandomValues(key);
  return key;
}

/** Introduces the entry path. Outside base64url, so it never occurs in a key. */
export const ENTRY_SEPARATOR = '/';

/**
 * `encodeURIComponent` leaves `! * . _ ~ ' ( )` alone, and GFM drops
 * `! * . _ ~` from the end of a bare URL. `!` and `*` are always encoded, the
 * quote and parentheses too because linkifiers balance them, and `. _ ~` only
 * where they would end the URL.
 */
const GFM_UNESCAPED = /[!*]/g;
const GFM_TERMINAL_UNESCAPED = /[._~]$/;

function percentEncode(ch: string): string {
  return `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;
}

/**
 * Encode a manifest entry path as `/seg/seg`, safe to end a pasted URL.
 *
 * Each segment is percent-encoded, `!` and `*` are encoded everywhere, and a
 * final `.`, `_` or `~` is encoded too, so the GFM trailing-punctuation rule
 * (`spec/format.md` 2.3) holds for the path as it does for the key.
 */
export function encodeEntryPath(path: string): string {
  const segments = path.split('/');
  if (segments.some((segment) => segment === '')) {
    throw new MalformedFragmentError('entry path has an empty segment');
  }
  let encoded = segments
    .map((segment) =>
      encodeURIComponent(segment)
        .replace(GFM_UNESCAPED, percentEncode)
        .replace(/['()]/g, percentEncode)
    )
    .join('/');
  encoded = encoded.replace(GFM_TERMINAL_UNESCAPED, percentEncode);
  return ENTRY_SEPARATOR + encoded;
}

/** Inverse of `encodeEntryPath`. Takes the text from the `/` onward. */
export function decodeEntryPath(encoded: string): string {
  if (!encoded.startsWith(ENTRY_SEPARATOR) || encoded.length === 1) {
    throw new MalformedFragmentError('entry path is empty');
  }
  const segments = encoded.slice(1).split('/');
  const decoded: string[] = [];
  for (const segment of segments) {
    if (segment === '') {
      throw new MalformedFragmentError('entry path has an empty segment');
    }
    let text: string;
    try {
      text = decodeURIComponent(segment);
    } catch {
      throw new MalformedFragmentError(
        'entry path is not valid percent-encoding'
      );
    }
    // A decoded slash would turn one segment into two.
    if (text.includes('/')) {
      throw new MalformedFragmentError('entry path hides a separator');
    }
    decoded.push(text);
  }
  return decoded.join('/');
}

/** Split a fragment, with or without its `#`, at the entry separator. */
function splitEntry(fragment: string): {
  readonly head: string;
  readonly tail: string | undefined;
} {
  const body = fragment.startsWith('#') ? fragment.slice(1) : fragment;
  const at = body.indexOf(ENTRY_SEPARATOR);
  return at === -1
    ? { head: body, tail: undefined }
    : { head: body.slice(0, at), tail: body.slice(at) };
}

/**
 * The entry path a fragment names, or undefined when it names none or names
 * one that cannot be decoded. Works on a keyless `#/docs/a.md` as well, which
 * is what a link copied without its key carries. Never throws: a bad entry
 * means "open the default", not "refuse the relik".
 */
export function entryOfFragment(fragment: string): string | undefined {
  const { tail } = splitEntry(fragment);
  if (tail === undefined) return undefined;
  try {
    return decodeEntryPath(tail);
  } catch {
    return undefined;
  }
}

/** The fragment with its entry path removed, keeping a leading `#` if given. */
export function fragmentWithoutEntry(fragment: string): string {
  const { head } = splitEntry(fragment);
  return fragment.startsWith('#') ? `#${head}` : head;
}

/**
 * The same URL pointing at one entry of a folder, or at none when `entry` is
 * undefined. Replaces any entry the URL already names, and works for a link
 * with a key, without one, and for a private relik's link.
 */
export function withEntry(url: string, entry: string | undefined): string {
  const parsed = new URL(url);
  const { head } = splitEntry(parsed.hash);
  parsed.hash = entry === undefined ? head : head + encodeEntryPath(entry);
  return parsed.toString();
}

/** Build the fragment, without the leading `#`. */
export function encodeFragment(key: Uint8Array, entry?: string): string {
  if (key.length !== KEY_BYTES) {
    throw new MalformedFragmentError(`key must be ${KEY_BYTES} bytes`);
  }
  return (
    VERSION_MARKER +
    encodeKey(key) +
    (entry === undefined ? '' : encodeEntryPath(entry))
  );
}

export interface ParsedFragment {
  readonly version: number;
  readonly key: Uint8Array;
  /** The folder entry the link points at, when it names one. */
  readonly entry?: string;
}

/**
 * Parse a fragment, accepting a leading `#`.
 *
 * An unknown marker throws `UnknownVersionError`, and the viewer refuses
 * before fetching anything (`spec/format.md` 3.7): no mint, no consumed
 * download cap, no egress.
 */
export function parseFragment(fragment: string): ParsedFragment {
  const { head: body, tail } = splitEntry(fragment);

  if (body.length === 0) {
    throw new MalformedFragmentError('fragment is empty');
  }

  // The marker is checked before the length, and the order is load-bearing.
  // Key length is a property of a specific version, so a future version with
  // a different key length would otherwise be reported as a malformed
  // fragment rather than as the unknown version it is. That would send the
  // recipient to "ask the sender to resend the link" for a link that is
  // perfectly intact.
  if (body.length < VERSION_MARKER.length) {
    throw new MalformedFragmentError('fragment is shorter than its marker');
  }

  const marker = body.slice(0, VERSION_MARKER.length);
  if (marker !== VERSION_MARKER) {
    throw new UnknownVersionError(marker);
  }

  if (body.length !== VERSION_MARKER.length + KEY_CHARS) {
    throw new MalformedFragmentError(
      `fragment must be ${VERSION_MARKER.length + KEY_CHARS} characters, ` +
        `got ${body.length}`
    );
  }

  const key = decodeKey(body.slice(VERSION_MARKER.length));
  if (key.length !== KEY_BYTES) {
    throw new MalformedFragmentError(`key decoded to ${key.length} bytes`);
  }

  return {
    version: FORMAT_VERSION,
    key,
    ...(tail === undefined ? {} : { entry: decodeEntryPath(tail) }),
  };
}

/** Assemble the full shareable URL, optionally pointing at one folder entry. */
export function relicUrl(
  origin: string,
  relicId: string,
  key: Uint8Array,
  entry?: string
): string {
  const base = origin.endsWith('/') ? origin.slice(0, -1) : origin;
  return `${base}/${relicId}#${encodeFragment(key, entry)}`;
}

/**
 * The marker of a share link (`docs/plans/sharing-links` D1):
 * `#s1<22 chars>[/<entry>]`. It carries a link secret, never a content key, so
 * `parseFragment` refuses it.
 */
export const LINK_MARKER = 's1';

/** Whether a fragment, with or without its `#`, is a share link. */
export function isLinkFragment(fragment: string): boolean {
  return splitEntry(fragment).head.startsWith(LINK_MARKER);
}

/** Build a share link's fragment, without the leading `#`. */
export function encodeLinkFragment(secret: Uint8Array, entry?: string): string {
  if (secret.length !== KEY_BYTES) {
    throw new MalformedFragmentError(`secret must be ${KEY_BYTES} bytes`);
  }
  return (
    LINK_MARKER +
    encodeKey(secret) +
    (entry === undefined ? '' : encodeEntryPath(entry))
  );
}

export interface ParsedLinkFragment {
  readonly secret: Uint8Array;
  /** The folder entry the link points at, when it names one. */
  readonly entry?: string;
}

/**
 * Parse a share link's fragment. Refuses as `parseFragment` does: any other
 * marker is an `UnknownVersionError`, a bad `s1` body a
 * `MalformedFragmentError`.
 */
export function parseLinkFragment(fragment: string): ParsedLinkFragment {
  const { head, tail } = splitEntry(fragment);
  if (head.length < LINK_MARKER.length) {
    throw new MalformedFragmentError('fragment is shorter than its marker');
  }
  const marker = head.slice(0, LINK_MARKER.length);
  if (marker !== LINK_MARKER) throw new UnknownVersionError(marker);
  if (head.length !== LINK_MARKER.length + KEY_CHARS) {
    throw new MalformedFragmentError(
      `fragment must be ${LINK_MARKER.length + KEY_CHARS} characters, ` +
        `got ${head.length}`
    );
  }
  return {
    secret: decodeKey(head.slice(LINK_MARKER.length)),
    ...(tail === undefined ? {} : { entry: decodeEntryPath(tail) }),
  };
}

/** The full share-link URL, optionally pointing at one folder entry. */
export function linkUrl(
  origin: string,
  relicId: string,
  secret: Uint8Array,
  entry?: string
): string {
  const base = origin.endsWith('/') ? origin.slice(0, -1) : origin;
  return `${base}/${relicId}#${encodeLinkFragment(secret, entry)}`;
}
