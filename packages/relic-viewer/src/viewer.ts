/**
 * The viewer's core, with no DOM in it, so every rule below is testable.
 *
 * What `spec/format.md` section 5 hands this unit, in order:
 *
 * - The fragment is read once and stripped via `history.replaceState` (2.5),
 *   which obliges a copy-link affordance and a dead-page state after reload.
 * - The viewing origin sends `Referrer-Policy: no-referrer` (section 0).
 * - The renderer class never routes (3.6), and the declared-versus-sniffed
 *   disagreement rule runs against the envelope header's declared mimetype
 *   and filename.
 * - Unknown versions refuse in both places (3.7), and `idlen != 0` refuses
 *   after the fetch (3.4).
 * - A decrypt failure does not mean "wrong key" (3.5).
 */

import {
  ContentTooLargeError,
  contentLengthOf,
  decodeKey,
  DecryptFailedError,
  deriveRendererClass,
  encodeFragment,
  entryOfFragment,
  filenameExtension,
  fragmentWithoutEntry,
  FORMAT_VERSION,
  INSECURE_ADVICE,
  INSECURE_DETAIL,
  INSECURE_TITLE,
  zipContainerKind,
  zipContainerKindSync,
  KeyIdPresentError,
  leastPrivileged,
  LOAD_OPENING,
  MalformedFragmentError,
  modelFormatFromFilename,
  modelFormatFromMime,
  readAnyRelicEnvelope,
  openEnvelope,
  parseFragment,
  parseRelicId,
  PHASE_DECRYPTING,
  PHASE_FETCHING,
  PLAINTEXT_CAP_BYTES,
  plaintextSizeUpperBound,
  privilegeTier,
  type RendererClass,
  Sha256,
  sniffContentClass,
  sniffModelFormat,
  type ModelFormat,
  streamAnyRelicContent,
  StrictParseError,
  UnsupportedEnvelopeVersionError,
  TransferIncompleteError,
  UnknownVersionError,
  VersionMismatchError,
} from '@relic/format';
import {
  ContentStoreError,
  openContentStore,
  DOCUMENT_RENDER_LIMIT_BYTES,
  MAX_CONTENT_READ_BYTES,
  type ContentSink,
  type RelicContent,
} from './content.ts';
import {
  openFolderRelic,
  openRequestedEntry,
  type FolderRelic,
} from './folder-relic.ts';
import type * as JsxModule from './jsx.ts';
import { markJsxCompilerLoaded } from './stale-shell.ts';
import {
  isNbformat4Notebook,
  NOTEBOOK_RENDER_LIMIT_BYTES,
  NOTEBOOK_TOO_LARGE_NOTICE,
} from './structured-view-bridge.ts';
import type { VaultEntry } from './vault.ts';
export type { VaultEntry };

import type { CommentedRelic } from './relic-rows.ts';
import type { CredentialsLike } from './passkey-common.ts';
import type { BrowserKeyStore } from './private/browser-key.ts';
import type { PrivateKeyOps } from './private/ops.ts';

export const LARGE_OPEN_CONFIRM_BYTES = 100 * 1024 * 1024;

export interface LoadContents {
  readonly filename: string;
  readonly length: number;
}

export type LoadProgress =
  | { readonly phase: 'opening' }
  | {
      readonly phase: 'fetching';
      readonly received: number;
      readonly total: number;
      readonly contents?: LoadContents | undefined;
    }
  | {
      readonly phase: 'decrypting';
      readonly opened: number;
      readonly contents: LoadContents;
    };

export interface CachedPrefix {
  readonly prefix: Uint8Array;
  readonly mint: MintResponse;
}

export interface LoadResume {
  readonly fragment: string;
  readonly mint?: MintResponse | undefined;
  readonly requestedVersion?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly onSize?: ((size: number) => void) | undefined;
}

export type ViewerState =
  | { kind: 'ready'; view: ReadyView }
  | {
      kind: 'dead';
      dead: DeadView;
      cachedPrefix?: CachedPrefix | undefined;
      cachedCiphertext?: CachedPrefix | undefined;
      jsxCompilerUnavailable?: true | undefined;
      resume?: LoadResume | undefined;
    };

import type { RelicSettingsJSON } from '@relic/format/private';
import type { UnlockedIdentity } from './private/keys.ts';

export interface ReadyView {
  readonly filename: string;
  readonly folder?: FolderRelic | undefined;
  /** The deep-link file this folder does not hold, so the default opened. */
  readonly missingEntry?: string | undefined;
  readonly declaredMimetype: string;
  readonly content: RelicContent;
  /** Present only when the entire text fits the document rendering limit. */
  readonly document:
    | { readonly bytes: Uint8Array; readonly truncated: boolean }
    | undefined;
  readonly route: RenderRoute;
  readonly documentKind?: 'docx' | 'epub' | undefined;
  /** The format routing validated, which the `model` route mounts as is. */
  readonly modelFormat?: ModelFormat | undefined;
  /**
   * Set when the declared type and the sniffed type disagreed. The recipient
   * is told, because silently downgrading is how a viewer trains people to
   * ignore it.
   */
  readonly downgradeNotice: string | undefined;
  /** Backs the copy-link affordance the fragment strip obliges. */
  readonly shareUrl: string;
  /** The ciphertext revision this view was decrypted from. */
  readonly version: number;
  /** The newest revision available to this link holder. */
  readonly currentVersion: number;
  /**
   * Lowercase hex SHA-256 of the exact ciphertext bytes this view was
   * decrypted from. A decision is bound to this, so the panel can refuse to
   * run a ceremony when the service holds a different file for the version.
   */
  readonly versionDigest: string;
  /** The relic this view was opened from. Absent where no relic id is known, and then the per-relic choices are not offered. */
  readonly relicId?: string;
  /**
   * The transpiled component for the `sandboxed-jsx` route, compiled once by
   * routing. Undefined when the component does not compile, and always
   * undefined on every other route.
   */
  readonly componentModule?: string | undefined;
  /**
   * Present only for a private relic. Its share URL is keyless, and every key
   * use goes through `keyFor`, which fetches that version's wrap for this
   * reader.
   */
  readonly access?: 'private' | 'public_copy';
  readonly settings?: RelicSettingsJSON | null | undefined;
  readonly manage?: boolean;
  /**
   * A temporary invitee's view (D14): the file, view and download only. No
   * comments, decisions, signing or sharing, whatever the relik's settings say.
   */
  readonly viewOnly?: boolean;
  /**
   * A private reader below comment level: no comments, decisions, presence or
   * saving. Saved values are shown read only.
   */
  readonly belowComment?: boolean;
  /**
   * This reader may upload a new version: the owner, or someone with edit
   * access. Their browser also carries saved values onto it.
   */
  readonly canUpload?: boolean;
  /**
   * Set when a sharing link opened the view. `url` carries the link secret and
   * only ever goes to the clipboard or, for a reload, back to the address bar.
   */
  readonly sharingLink?: { readonly url: string };
  /** Available only while a private reader's identity is unlocked in this page. */
  readonly signingIdentity?: UnlockedIdentity;
  /** Resolves the key for one retained version of a private relic. */
  keyFor?(version: number): Promise<Uint8Array>;
  /**
   * Opens one retained version of a private relic, verified end to end. The
   * historical loader calls it instead of reading the link's fragment.
   */
  openVersion?(version: number): Promise<HistoricalVersionState>;
}

/** Size of the decrypted version, not just its selected folder entry. */
export function versionContentSize(view: ReadyView): number {
  return view.folder?.whole.size ?? view.content.size;
}

/** Where content is allowed to render. Never derived from the server. */
export type RenderRoute =
  | 'markdown'
  | 'code'
  | 'image'
  | 'sandboxed-html'
  | 'sandboxed-jsx'
  | 'media'
  | 'otio'
  | 'model'
  | 'pdf'
  | 'notebook'
  | 'spreadsheet'
  | 'sandboxed-document'
  | 'download';

export type DeadAction =
  | 'retry'
  | 'reopen-original-link'
  | 'report'
  | 'retry-report'
  | 'none';

export interface DeadView {
  readonly headline: string;
  readonly detail: string;
  /** Shown only where the recipient can actually act on it. */
  readonly action: DeadAction;
  readonly code: string;
}

export interface MintResponse {
  readonly url: string;
  readonly url_expires_at: string;
  readonly relic_expires_at: string | null;
  readonly object_length: number;
  readonly object_crc32c: string;
  /** Null on a public copy, which has no open limit. */
  readonly mints_remaining: number | null;
  /** Only a public copy's mint carries the key: base64url of 16 bytes. */
  readonly content_key?: string;
  /** The revision this URL signs. */
  readonly version: number;
  /** The newest revision retained for this relic. */
  readonly current_version: number;
  readonly settings?: RelicSettingsJSON;
}

export type HistoricalVersionState =
  | { readonly kind: 'ready'; readonly view: ReadyView }
  | {
      readonly kind: 'unavailable';
      readonly code: string;
      readonly detail: string;
      readonly jsxCompilerUnavailable?: true | undefined;
    };

/**
 * Somewhere to keep a key so a reload does not lose it.
 *
 * The fragment is stripped from the address bar the moment it is read, which
 * is what makes a reload land on a page with no key. That is a real cost paid
 * for a real benefit, and remembering the key on the recipient's own machine
 * buys back the reload without putting the key back in the URL.
 *
 * It does change who can open the relic. Anyone with this browser profile can
 * reopen it for as long as the entry lives, without ever having the link.
 * That is a deliberate trade, it is scoped to the service origin, and it is
 * stated in the disclosure rather than done quietly.
 */
export interface KeyVault {
  /**
   * Remember a key against a relic, until the relic expires.
   *
   * Number.POSITIVE_INFINITY means the relic has no lifetime, so the key is
   * kept until the relic is deleted; the forget-on-dead path evicts it then.
   */
  remember(
    relicId: string,
    fragment: string,
    expiresAt: number,
    meta?: {
      readonly title?: string | undefined;
      readonly renderer?: string | undefined;
    }
  ): void;
  recall(relicId: string): string | undefined;
  forget(relicId: string): void;
  list?(): readonly VaultEntry[];
  exportEntries?(): string;
  importEntries?(json: string): {
    readonly added: number;
    readonly skipped: number;
  };
}

export interface ViewerDeps {
  readonly serviceOrigin: string;
  readonly fetch: typeof globalThis.fetch;
  /** Reads `location.hash` exactly once, then hands it over. */
  readonly takeFragment?: () => string;
  /** Calls `history.replaceState` to drop the fragment from the address bar. */
  /** Set on the deps content search loads with, so its mints draw their own budget. */
  readonly mintPurpose?: 'search';
  /**
   * The shell said this page is a public copy. The key comes from the mint,
   * the link carries none, and nothing about it is ever saved in the vault.
   */
  readonly publicCopy?: true;
  /** The shell found no relik here: removed, expired, or never made. */
  readonly gone?: true;
  readonly stripFragment?: () => void;
  readonly locationHref: string;
  readonly keyVault: KeyVault;
  readonly now?: () => number;
  readonly secureContext?: () => boolean;
  /** Called only after record zero authenticates the exact plaintext length. */
  readonly onLargeOpen?: (
    size: number,
    metadata?: {
      readonly filename: string;
      readonly mimetype: string;
      readonly relicId: string;
      readonly version: number;
    }
  ) => Promise<boolean>;
  /** The WebAuthn seam. Defaults to `navigator.credentials` when absent. */
  readonly credentials?: CredentialsLike;
  /** The private-share key operations. The real modules when absent. */
  readonly privateKeys?: PrivateKeyOps;
  /** An authorized browser's own keys. IndexedDB when absent. */
  readonly browserKeys?: BrowserKeyStore;
}

/**
 * The link to hand somebody else: this page, plus the key.
 *
 * Keeps the origin and path the reader is actually on, so a custom domain or a
 * proxy in front of the service produces a link that works from where they got
 * it rather than one pointing at whatever the service calls itself.
 */
/** A public copy's vault: its key is never saved, recalled or forgotten. */
const NO_VAULT: KeyVault = {
  remember() {},
  recall: () => undefined,
  forget() {},
};

/** A copy is read only: no comments, decisions, signing or sharing. */
const COPY_VIEW = { access: 'public_copy', viewOnly: true } as const;

/** The shell found nothing here and the link carries no key to try. */
const GONE: DeadView = {
  headline: 'This relik is gone',
  detail:
    'It was removed or it has expired. Ask whoever sent you the link for a new one.',
  action: 'none',
  code: '',
};

const COPY_EXPIRED: DeadView = {
  headline: 'This relik has expired',
  detail:
    'It was set to stop opening on a certain date, and that date has passed. Ask whoever sent you the link for a new one.',
  action: 'none',
  code: 'relic_expired',
};

function safeHash(href: string): string {
  try {
    return new URL(href).hash;
  } catch {
    return '';
  }
}

export function shareUrlFor(href: string, fragment: string): string {
  const url = new URL(href);
  url.hash = fragment.startsWith('#') ? fragment.slice(1) : fragment;
  return url.toString();
}

/**
 * The key for one version of the relic a view shows.
 *
 * A public link carries one key for every version, so it resolves from the
 * fragment. A private view resolves each version through that version's own
 * wrap, so the key for a version is never reachable from the link.
 */
export function keyForView(
  view: ReadyView
): (version: number) => Promise<Uint8Array> {
  const keyFor = view.keyFor;
  if (keyFor !== undefined) return (version) => keyFor.call(view, version);
  return async () => parseFragment(new URL(view.shareUrl).hash).key;
}

class DownloadFailure extends Error {
  constructor(
    readonly code:
      | 'service_unreachable'
      | 'removed_after_mint'
      | 'truncated_transfer'
      | 'version_mismatch'
  ) {
    super(code);
  }
}

class LargeOpenCancelled extends Error {}
class ChangedDuringOpen extends Error {}

async function fetchBody(
  url: string,
  deps: ViewerDeps
): Promise<ReadableStream<Uint8Array>> {
  let response: Response;
  try {
    response = await deps.fetch(url);
  } catch {
    throw new DownloadFailure('service_unreachable');
  }
  if (!response.ok) throw new DownloadFailure('removed_after_mint');
  if (!response.body) throw new DownloadFailure('truncated_transfer');
  return response.body;
}

/**
 * A ciphertext size is not a plaintext size. For a potentially large file,
 * authenticate just record zero and cancel before asking about its exact size.
 */
async function confirmLargeOpen(
  relicId: string,
  signed: MintResponse,
  deps: ViewerDeps,
  key: Uint8Array,
  _version: number,
  onPrefix?: (prefix: Uint8Array) => void,
  maxBytes = PLAINTEXT_CAP_BYTES
): Promise<MintResponse> {
  // The ciphertext length itself is the safe upper bound even if an unusual
  // authenticated container uses a different record size or padding.
  if (signed.object_length <= LARGE_OPEN_CONFIRM_BYTES) return signed;
  const body = await fetchBody(signed.url, deps);
  const { envelope } = await readAnyRelicEnvelope(body, key, {
    objectLength: signed.object_length,
    onPrefix: (prefix) => onPrefix?.(prefix),
  });
  const entry =
    'entries' in envelope
      ? envelope.entries[0]!
      : {
          filename: envelope.name,
          mimetype: 'application/octet-stream',
          length: envelope.contentLength,
        };
  const limit = Math.min(maxBytes, PLAINTEXT_CAP_BYTES);
  if (entry.length > limit) throw new ContentTooLargeError(entry.length, limit);
  if (entry.length <= LARGE_OPEN_CONFIRM_BYTES) return signed;
  if (
    !deps.onLargeOpen ||
    !(await deps.onLargeOpen(entry.length, {
      filename: entry.filename,
      mimetype: entry.mimetype,
      relicId,
      version: signed.version,
    }))
  ) {
    throw new LargeOpenCancelled();
  }
  const now = deps.now ? deps.now() : Date.now();
  if (Date.parse(signed.url_expires_at) - now >= 60_000) return signed;
  const refreshed = await mint(relicId, deps, signed.version);
  if ('dead' in refreshed) throw new DownloadFailure('service_unreachable');
  if (refreshed.mint.version !== signed.version)
    throw new DownloadFailure('version_mismatch');
  return refreshed.mint;
}

function digestStream(source: ReadableStream<Uint8Array>) {
  const digest = new Sha256();
  const reader = source.getReader();
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            reader.releaseLock();
          } else if (value) {
            digest.update(value);
            controller.enqueue(value);
          }
        } catch (error) {
          controller.error(error);
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason);
        } finally {
          reader.releaseLock();
        }
      },
    },
    { highWaterMark: 0 }
  );
  return { stream, digest };
}

export async function load(
  rawRelicId: string,
  deps: ViewerDeps,
  onProgress?: (p: LoadProgress) => void,
  resume?: LoadResume
): Promise<ViewerState> {
  let relicId: string;
  try {
    relicId = parseRelicId(rawRelicId);
  } catch {
    return {
      kind: 'dead',
      dead: {
        headline: 'No such relik',
        detail:
          'This link does not point at anything. It may have been mistyped.',
        action: 'none',
        code: 'invalid_relic_id',
      },
    };
  }
  const isSecure =
    deps.secureContext !== undefined
      ? deps.secureContext()
      : (typeof globalThis.isSecureContext === 'undefined' ||
          globalThis.isSecureContext) &&
        globalThis.crypto?.subtle !== undefined;

  if (!isSecure) {
    return {
      kind: 'dead',
      dead: {
        headline: INSECURE_TITLE,
        detail: `${INSECURE_DETAIL}\n\n${INSECURE_ADVICE}`,
        action: 'none',
        code: 'insecure_context',
      },
    };
  }

  let fragment: string;
  let fromVault = false;
  // A copy's key is never saved: after a revoke it would survive in every
  // browser that had opened the link.
  const publicCopy = deps.publicCopy === true;
  const vault = publicCopy ? NO_VAULT : deps.keyVault;

  if (resume !== undefined) {
    fragment = resume.fragment;
  } else if (publicCopy) {
    // The key comes with the mint, so the fragment can only name a file.
    // Anything else is ignored and dropped from the address bar.
    const raw = deps.takeFragment
      ? deps.takeFragment()
      : safeHash(deps.locationHref);
    const namesFile = raw.startsWith('#/') || raw.startsWith('/');
    fragment = namesFile ? raw : '';
    if (!namesFile && raw !== '' && raw !== '#') deps.stripFragment?.();
  } else {
    const raw = deps.takeFragment
      ? deps.takeFragment()
      : (() => {
          try {
            return new URL(deps.locationHref).hash;
          } catch {
            return '';
          }
        })();

    if (raw === undefined || raw === '' || raw === '#') {
      const recalled = vault.recall(relicId);
      if (recalled !== undefined) {
        fragment = recalled;
        fromVault = true;
      } else if (deps.gone) {
        return { kind: 'dead', dead: GONE };
      } else {
        return {
          kind: 'dead',
          dead: {
            headline: 'This link is missing its key',
            detail:
              'The part of the link after the # is the decryption key, and it ' +
              'is not here. This usually means the page was reloaded, which ' +
              'drops it. Open the original link again.',
            action: 'reopen-original-link',
            code: 'fragment_missing',
          },
        };
      }
    } else if (raw.startsWith('#/') || raw.startsWith('/')) {
      // A link copied without its key still says which file it means. It
      // holds nothing secret, so it stays in the address bar and a reload
      // lands on the same file, with the key from the vault.
      const recalled = vault.recall(relicId);
      if (recalled === undefined) {
        if (deps.gone) return { kind: 'dead', dead: GONE };
        return {
          kind: 'dead',
          dead: {
            headline: 'This link is missing its key',
            detail:
              'This link points at a file but does not carry the key. Enter ' +
              'the key phrase or the full link below.',
            action: 'reopen-original-link',
            code: 'fragment_missing',
          },
        };
      }
      fragment = recalled + (raw.startsWith('#') ? raw.slice(1) : raw);
      fromVault = true;
    } else {
      fragment = raw.startsWith('#') ? raw.slice(1) : raw;
      deps.stripFragment?.();
    }
  }

  if (fragment.startsWith('#')) {
    fragment = fragment.slice(1);
  }

  // The key travels with an optional entry path (`spec/format.md` 2.4). The
  // share URL and the vault keep only the key: a retained version or a later
  // visit opens the folder's default, not whichever file this link named. A
  // key typed into the entry form has no path, so the one the page was
  // opened with, still in the address-bar snapshot, applies.
  const requestedEntry =
    entryOfFragment(fragment) ??
    (publicCopy ? undefined : entryOfFragment(safeHash(deps.locationHref)));
  const keyFragment = fragmentWithoutEntry(fragment);
  const shareUrl = shareUrlFor(
    deps.locationHref,
    publicCopy ? '' : keyFragment
  );

  // A copy's key arrives with the mint below and replaces this placeholder.
  let key: Uint8Array = new Uint8Array();
  let version: number = FORMAT_VERSION;
  if (!publicCopy) {
    try {
      ({ key, version } = parseFragment(keyFragment));
    } catch (error) {
      if (error instanceof UnknownVersionError) {
        return dead(
          'This relik uses a newer format',
          'This viewer does not know how to read it. Nothing was fetched.',
          'none',
          'unknown_version'
        );
      }
      if (fromVault) vault.forget(relicId);
      if (error instanceof MalformedFragmentError) {
        return dead(
          'This link looks truncated',
          'The key in the link is not the right length. Links can lose ' +
            'characters when they are pasted or wrapped. Ask the sender to ' +
            'send it again.',
          'reopen-original-link',
          'fragment_malformed'
        );
      }
      throw error;
    }
  }

  let mintResponse: MintResponse;
  const now = deps.now ? deps.now() : Date.now();

  if (resume?.mint && Date.parse(resume.mint.url_expires_at) - now >= 60_000) {
    mintResponse = resume.mint;
  } else {
    onProgress?.({ phase: 'opening' });
    const minted = await mint(relicId, deps, resume?.requestedVersion);
    if ('dead' in minted) {
      if (minted.dead.code !== 'service_unreachable' && fromVault) {
        vault.forget(relicId);
      }
      return {
        kind: 'dead',
        dead:
          publicCopy && minted.dead.code === 'relic_expired'
            ? COPY_EXPIRED
            : minted.dead,
        resume: { fragment },
      };
    }
    mintResponse = minted.mint;
  }
  if (publicCopy) key = decodeKey(mintResponse.content_key ?? '');
  if (
    resume?.requestedVersion !== undefined &&
    mintResponse.version !== resume.requestedVersion
  ) {
    return dead(
      'This relik does not match its link',
      'The service signed a different version.',
      'retry',
      'version_mismatch'
    );
  }
  onProgress?.({
    phase: 'fetching',
    received: 0,
    total: mintResponse.object_length,
  });

  let cachedPrefixData: CachedPrefix | undefined;
  let probedPrefix: Uint8Array | undefined;
  let envelopeFired = false;
  let loadContents: LoadContents | undefined;

  try {
    mintResponse = await confirmLargeOpen(
      relicId,
      mintResponse,
      deps,
      key,
      version,
      (prefix) => {
        probedPrefix = prefix;
        cachedPrefixData = { prefix, mint: mintResponse };
      },
      resume?.maxBytes
    );
    const contentStore = await openContentStore();
    const { stream, digest } = digestStream(
      await fetchBody(mintResponse.url, deps)
    );
    const state: { sink?: ContentSink } = {};
    const envelope = await streamAnyRelicContent(stream, key, {
      objectLength: mintResponse.object_length,
      fragmentVersion: version,
      maxContentBytes: Math.min(
        resume?.maxBytes ?? PLAINTEXT_CAP_BYTES,
        PLAINTEXT_CAP_BYTES
      ),
      onPrefix: (prefix) => {
        if (
          probedPrefix &&
          (prefix.length !== probedPrefix.length ||
            prefix.some((byte, index) => byte !== probedPrefix![index]))
        ) {
          throw new ChangedDuringOpen();
        }
        cachedPrefixData = { prefix, mint: mintResponse };
      },
      onEnvelope: (env) => {
        envelopeFired = true;
        const length = contentLengthOf(env);
        const filename = 'entries' in env ? env.entries[0]!.filename : env.name;
        loadContents = { filename, length };
        state.sink = contentStore.createSink(length);
      },
      onContent: (chunk) => {
        if (!state.sink) throw new Error('Content before envelope');
        state.sink.write(chunk);
      },
      onProgress: (prog) => {
        if (prog.receivedBytes < prog.objectLength) {
          onProgress?.({
            phase: 'fetching',
            received: prog.receivedBytes,
            total: prog.objectLength,
            contents: loadContents,
          });
        } else if (
          loadContents &&
          prog.openedContentBytes < loadContents.length
        ) {
          onProgress?.({
            phase: 'decrypting',
            opened: prog.openedContentBytes,
            contents: loadContents,
          });
        } else {
          onProgress?.({
            phase: 'fetching',
            received: prog.receivedBytes,
            total: prog.objectLength,
            contents: loadContents,
          });
        }
      },
    });
    const entry =
      'entries' in envelope
        ? envelope.entries[0]
        : {
            filename: envelope.name,
            mimetype: 'application/octet-stream',
            length: envelope.contentLength,
          };
    if (!entry || !state.sink) {
      return dead(
        'This relik is empty',
        'Its envelope declares no content.',
        'none',
        'empty_envelope'
      );
    }

    // The decrypt just proved this key. Saving it before routing means a
    // compiler that fails to load cannot cost the reader the key, so a reload
    // recalls it. The label has no renderer yet, and the vault keeps any it holds.
    vault.remember(relicId, keyFragment, keyExpiry(mintResponse), {
      title: entry.filename,
    });

    const content = await state.sink.finish();
    if (!('entries' in envelope)) {
      const folder = await openFolderRelic(envelope, content);
      const base: ReadyView = {
        filename: envelope.name,
        declaredMimetype: '',
        content,
        document: undefined,
        route: 'download',
        downgradeNotice: undefined,
        shareUrl,
        relicId,
        settings: mintResponse.settings,
        version: mintResponse.version,
        currentVersion: mintResponse.current_version,
        versionDigest: digest.hex(),
        folder,
        ...(publicCopy ? COPY_VIEW : {}),
      };
      const view = await openRequestedEntry(base, requestedEntry);
      vault.remember(relicId, keyFragment, keyExpiry(mintResponse), {
        title: envelope.name,
        renderer: view.route,
      });
      return { kind: 'ready', view };
    }
    const route = await routeContent(entry.filename, entry.mimetype, content);

    vault.remember(relicId, keyFragment, keyExpiry(mintResponse), {
      title: entry.filename,
      renderer: route.route,
    });

    return {
      kind: 'ready',
      view: {
        filename: entry.filename,
        declaredMimetype: entry.mimetype,
        content,
        document: route.document,
        route: route.route,
        documentKind: route.documentKind,
        modelFormat: route.modelFormat,
        downgradeNotice: route.notice,
        componentModule: route.componentModule,
        shareUrl,
        relicId,
        settings: mintResponse.settings,
        version: mintResponse.version,
        currentVersion: mintResponse.current_version,
        versionDigest: digest.hex(),
        ...(publicCopy ? COPY_VIEW : {}),
      },
    };
  } catch (error) {
    if (error instanceof ChangedDuringOpen) {
      return dead(
        'This file changed while opening',
        'The stored file changed after its size was checked. Try opening it again.',
        'retry',
        'content_changed',
        undefined,
        { fragment, mint: mintResponse }
      );
    }
    if (error instanceof LargeOpenCancelled) {
      return dead(
        'File not opened',
        'The file was not downloaded.',
        'retry',
        'large_open_cancelled',
        undefined,
        { fragment, mint: mintResponse }
      );
    }
    if (error instanceof ContentStoreError) {
      return dead(
        'This browser could not hold the file',
        'This browser could not hold a file this large. The link is fine. Open it on a computer with more free memory or disk.',
        'none',
        'content_store_failed'
      );
    }
    if (error instanceof DownloadFailure) {
      if (error.code === 'removed_after_mint') {
        return dead(
          'This relik is no longer available',
          'It was removed after this page started loading.',
          'report',
          error.code
        );
      }
      if (error.code === 'truncated_transfer') {
        return dead(
          'The download was cut short',
          'The transfer did not complete. This is a network problem, not a problem with the link.',
          'retry',
          error.code,
          undefined,
          { fragment, mint: mintResponse }
        );
      }
      if (error.code === 'version_mismatch') {
        return dead(
          'This relik does not match its link',
          'The service signed a different version.',
          'retry',
          error.code
        );
      }
      return dead(
        'This relik could not be opened',
        'Something went wrong reaching the service.',
        'retry',
        error.code,
        undefined,
        { fragment, mint: mintResponse }
      );
    }
    if (error instanceof JsxCompilerUnavailableError) {
      return {
        ...dead(
          'This relik could not be opened',
          'Something went wrong reaching the service.',
          'retry',
          'service_unreachable',
          undefined,
          { fragment, mint: mintResponse }
        ),
        jsxCompilerUnavailable: true,
      };
    }
    if (error instanceof TransferIncompleteError) {
      return {
        kind: 'dead',
        dead: {
          headline: 'The download was cut short',
          detail:
            'The transfer did not complete. This is a network problem, not a ' +
            'problem with the link.',
          action: 'retry',
          code: 'truncated_transfer',
        },
        resume: { fragment, mint: mintResponse },
      };
    }

    // A copy has no key to re-enter, so its failure falls through to damaged.
    if (
      !publicCopy &&
      error instanceof DecryptFailedError &&
      error.recordSeq === 0
    ) {
      if (fromVault) vault.forget(relicId);
      return {
        kind: 'dead',
        dead: {
          headline: 'This relik could not be opened',
          detail:
            'The file did not decrypt. That can mean the link was altered or ' +
            'shortened, or that the stored file was changed. There is no way ' +
            'to tell which from here.',
          action: 'reopen-original-link',
          code: 'decrypt_failed',
        },
        cachedPrefix: cachedPrefixData,
        cachedCiphertext: cachedPrefixData,
      };
    }
    if (error instanceof ContentTooLargeError) {
      resume?.onSize?.(error.declaredBytes);
      if (
        resume?.maxBytes !== undefined &&
        error.declaredBytes <= PLAINTEXT_CAP_BYTES
      ) {
        return dead(
          'This version is too large for this operation',
          'Open this version on its own instead.',
          'none',
          'version_too_large'
        );
      }
      return dead(
        'This file is larger than Relik allows',
        'This file is larger than Relik allows. Report this link, because that should not be possible.',
        'report',
        'too_large'
      );
    }

    if (error instanceof KeyIdPresentError) {
      return dead(
        'This relik is malformed',
        'It sets a header field this format forbids.',
        'none',
        'keyid_present'
      );
    }

    if (error instanceof UnsupportedEnvelopeVersionError) {
      vault.remember(relicId, keyFragment, keyExpiry(mintResponse), {});
      return dead(
        'This relik uses a newer format',
        'Reload this page to get the current viewer.',
        'none',
        'unsupported_format'
      );
    }
    if (error instanceof StrictParseError && envelopeFired) {
      return dead(
        'This relik could not be read',
        'Its file list is damaged or names a file in a way Relik does not accept.',
        'none',
        'malformed_container'
      );
    }

    if (error instanceof VersionMismatchError) {
      return dead(
        'This relik does not match its link',
        'The format version inside the file disagrees with the one in the ' +
          'link. The link may have been altered.',
        'none',
        'version_mismatch'
      );
    }

    if (envelopeFired || (publicCopy && error instanceof DecryptFailedError)) {
      return {
        kind: 'dead',
        dead: {
          headline: DAMAGED_TITLE,
          detail: DAMAGED_DETAIL,
          action: 'retry-report',
          code: 'content_damaged',
        },
        resume: { fragment, mint: mintResponse },
      };
    }
    return dead(
      'This relik could not be read',
      'Its contents are not in a shape this viewer understands.',
      'none',
      'malformed_container'
    );
  }
}

export async function mint(
  rawRelicId: string,
  deps: ViewerDeps,
  requestedVersion?: number,
  inviteId?: string
): Promise<{ mint: MintResponse } | { dead: DeadView }> {
  let relicId: string;
  try {
    relicId = parseRelicId(rawRelicId);
  } catch {
    return { dead: deadFromProblem('invalid_relic_id') };
  }
  let response: Response;
  try {
    response = await deps.fetch(
      `${deps.serviceOrigin}/api/relics/${encodeURIComponent(relicId)}/mint${
        deps.mintPurpose === 'search' ? '?purpose=search' : ''
      }`,
      requestedVersion === undefined
        ? { method: 'POST' }
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(
              inviteId === undefined
                ? { version: requestedVersion }
                : { version: requestedVersion, invite_id: inviteId }
            ),
          }
    );
  } catch {
    return {
      dead: {
        headline: 'This relik could not be opened',
        detail: 'Something went wrong reaching the service.',
        action: 'retry',
        code: 'service_unreachable',
      },
    };
  }

  if (response.ok) {
    return { mint: (await response.json()) as MintResponse };
  }

  const problem = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  return { dead: deadFromProblem(String(problem['code'] ?? 'unknown')) };
}

/**
 * Mint, fetch, and decrypt one retained revision without disturbing the
 * current view. The key is recovered from the in-memory share URL that already
 * backs Copy link. Neither plaintext nor a comparison result crosses the
 * service boundary.
 */
export async function loadHistoricalVersion(
  relicId: string,
  requestedVersion: number,
  current: ReadyView,
  deps: ViewerDeps,
  onProgress?: (p: LoadProgress) => void,
  options?: {
    readonly maxBytes?: number;
    readonly onSize?: (upperBound: number) => void;
  }
): Promise<HistoricalVersionState> {
  const unavailable = (
    code: string,
    detail: string
  ): Extract<HistoricalVersionState, { kind: 'unavailable' }> => ({
    kind: 'unavailable',
    code,
    detail: `${detail} Version ${current.version} remains open.`,
  });
  if (
    !Number.isInteger(requestedVersion) ||
    requestedVersion < 1 ||
    requestedVersion > current.currentVersion
  ) {
    return unavailable(
      'version_invalid',
      `Version ${requestedVersion} does not exist.`
    );
  }
  if (current.version === requestedVersion) {
    if (
      options?.maxBytes !== undefined &&
      versionContentSize(current) > options.maxBytes
    ) {
      return unavailable(
        'version_too_large',
        `Version ${requestedVersion} is too large for this operation.`
      );
    }
    return { kind: 'ready', view: current };
  }
  if (current.openVersion !== undefined) {
    const opened = await current.openVersion(requestedVersion);
    if (opened.kind === 'ready')
      options?.onSize?.(versionContentSize(opened.view));
    if (
      opened.kind === 'ready' &&
      options?.maxBytes !== undefined &&
      versionContentSize(opened.view) > options.maxBytes
    ) {
      return unavailable(
        'version_too_large',
        `Version ${requestedVersion} is too large for this operation.`
      );
    }
    return opened;
  }
  let fragment: string;
  try {
    fragment = new URL(current.shareUrl).hash;
    parseFragment(fragment);
  } catch {
    return unavailable(
      'version_key_unavailable',
      'The in-memory key is no longer available. Reopen the original link.'
    );
  }
  onProgress?.({ phase: 'opening' });
  const minted = await mint(relicId, deps, requestedVersion);
  if ('dead' in minted)
    return unavailable(minted.dead.code, minted.dead.detail);
  const signed = minted.mint;
  if (
    signed.version !== requestedVersion ||
    signed.current_version !== current.currentVersion
  ) {
    return unavailable(
      'version_mismatch',
      'The service signed a different version than the viewer requested.'
    );
  }
  const upperBound = plaintextSizeUpperBound(signed.object_length);
  options?.onSize?.(upperBound);
  if (options?.maxBytes !== undefined && upperBound > options.maxBytes) {
    return unavailable(
      'version_too_large',
      `Version ${requestedVersion} is too large for this operation.`
    );
  }

  // Opening a retained version must not replace the boot view's vault metadata.
  const result = await load(
    relicId,
    {
      ...deps,
      locationHref: current.shareUrl,
      keyVault: { remember() {}, recall: () => undefined, forget() {} },
    },
    onProgress,
    {
      fragment,
      mint: signed,
      requestedVersion,
      maxBytes: options?.maxBytes,
      onSize: options?.onSize,
    }
  );
  if (result.kind === 'ready') {
    options?.onSize?.(versionContentSize(result.view));
    return result;
  }
  const code =
    result.dead.code === 'truncated_transfer'
      ? 'version_truncated'
      : result.dead.code === 'service_unreachable' ||
          result.dead.code === 'removed_after_mint'
        ? 'version_fetch_failed'
        : result.dead.code === 'decrypt_failed' ||
            result.dead.code === 'content_damaged'
          ? 'version_decrypt_failed'
          : result.dead.code;
  const failure = unavailable(
    code,
    code === 'version_decrypt_failed'
      ? `Version ${requestedVersion} could not be decrypted.`
      : result.dead.detail
  );
  return result.jsxCompilerUnavailable === true
    ? { ...failure, jsxCompilerUnavailable: true }
    : failure;
}

/** Maps the server's codes onto what a recipient should actually be told. */
export function deadFromProblem(code: string): DeadView {
  switch (code) {
    case 'relic_not_found':
      return view(
        'No such relik',
        'This link does not point at anything. It may have been mistyped.',
        'none'
      );
    case 'relic_expired':
      return view(
        'This relik has expired',
        'Reliks are deleted on a fixed schedule and cannot be extended. Ask ' +
          'the sender to publish it again.',
        'none'
      );
    case 'relic_never_published':
      return view(
        'This relik was never uploaded',
        'The sender started publishing it and it never finished. Ask them ' +
          'to publish it again.',
        'none'
      );
    case 'relic_not_yet_published':
      // Temporary. It must not read as a dead link.
      return view(
        'Still uploading',
        'The sender is still uploading this relik. It will be ready shortly.',
        'retry'
      );
    case 'relic_removed':
      return view(
        'This relik was removed',
        'It is no longer available. If you believe this was a mistake, you ' +
          'can contact us.',
        'report'
      );
    case 'public_key_unavailable':
      return view(
        'This relik could not be opened',
        'Relik could not get this copy’s key just now. The link is fine.',
        'retry'
      );
    case 'download_cap_exhausted':
      return view(
        'This link has been opened too many times',
        'Each relik can be opened a fixed number of times. Waiting will not ' +
          'help. Ask the sender to publish it again.',
        'none'
      );
    case 'mint_rate_limited':
      return view(
        'Too many requests',
        'Give it a moment and try again.',
        'retry'
      );
    case 'service_paused':
      return view(
        'Relik is paused',
        'The service is temporarily not serving reliks. Try again later.',
        'retry'
      );
    case 'invalid_relic_id':
      return view(
        'This link is not valid',
        'The relik id in the link is not a well-formed one.',
        'none'
      );
    default:
      return view(
        'This relik could not be opened',
        'Something went wrong reaching the service.',
        'retry'
      );
  }

  function view(
    headline: string,
    detail: string,
    action: DeadView['action']
  ): DeadView {
    return { headline, detail, action, code };
  }
}

/** The JSX compiler, typed without being loaded. Erased at build. */
type JsxCompiler = typeof JsxModule;

/**
 * The compiler chunk could not be fetched or evaluated. Routing reports it as
 * a service failure. The bytes are not known to be damaged, and a route chosen
 * without the compiler would be a guess.
 */
class JsxCompilerUnavailableError extends Error {
  constructor(cause: unknown) {
    super('The JSX compiler could not be loaded.', { cause });
    this.name = 'JsxCompilerUnavailableError';
  }
}

let jsxCompiler: JsxCompiler | undefined;

/**
 * Loads the JSX compiler on first use, never at startup.
 *
 * It is not a static import, because Sucrase is about 43% of this shell and
 * the shell has a byte ceiling (shell-budget.test.ts). Only routing calls it.
 * It compiles a component once, while deciding the route, and the frame
 * receives that text, so rendering never needs the compiler.
 */
async function loadJsxCompiler(): Promise<JsxCompiler> {
  if (jsxCompiler !== undefined) return jsxCompiler;
  let compiler: JsxCompiler;
  try {
    compiler = await import('./jsx.ts');
  } catch (cause) {
    throw new JsxCompilerUnavailableError(cause);
  }
  // A compiler that loads proves this shell is current, so the one-reload
  // guard can arm again for the next deploy.
  jsxCompiler = compiler;
  markJsxCompilerLoaded();
  return compiler;
}

/**
 * Transpiled component text, or undefined when it does not compile. Only the
 * `sandboxed-jsx` route asks.
 */
async function compileComponent(
  content: Uint8Array,
  filename: string
): Promise<string | undefined> {
  const { transpileJsx } = await loadJsxCompiler();
  try {
    return transpileJsx(
      new TextDecoder('utf-8', { fatal: false }).decode(content),
      filename
    );
  } catch {
    return undefined;
  }
}

export interface RouteDecision {
  readonly route: RenderRoute;
  readonly notice: string | undefined;
  /**
   * The transpiled component, set only on the `sandboxed-jsx` route and only
   * when it compiles. Routing compiles once, so render posts this text as is.
   */
  readonly componentModule?: string | undefined;
  readonly documentKind?: 'docx' | 'epub';
  readonly modelFormat?: ModelFormat;
}

/** Content-derived facts only, never server-supplied renderer metadata. */
export interface RouteSample {
  readonly sniffed: RendererClass;
  readonly model: ModelFormat | undefined;
  readonly component: boolean;
  /** Set when the notebook's whole text parsed as nbformat 4. */
  readonly notebook?: boolean;
  readonly containerKind?: 'docx' | 'xlsx' | 'epub' | undefined;
  /** The transpiled component, when the caller has already compiled it. */
  readonly componentModule?: string | undefined;
}

export interface ContentRouteDecision extends RouteDecision {
  readonly document:
    | { readonly bytes: Uint8Array; readonly truncated: boolean }
    | undefined;
}

export async function routeContent(
  filename: string,
  mimetype: string,
  content: RelicContent,
  signal?: AbortSignal
): Promise<ContentRouteDecision> {
  signal?.throwIfAborted();
  const head = content.head;
  let sniffed = sniffContentClass(head);
  let containerKind: 'docx' | 'xlsx' | 'epub' | undefined;
  const zip =
    head.length >= 4 &&
    head[0] === 0x50 &&
    head[1] === 0x4b &&
    head[2] === 0x03 &&
    head[3] === 0x04;
  if (zip) {
    let failure: ContentStoreError | undefined;
    const kind = await zipContainerKind(
      {
        size: content.size,
        async read(start, end) {
          try {
            return await content.read(start, end);
          } catch (error) {
            if (error instanceof ContentStoreError) failure = error;
            throw error;
          }
        },
      },
      signal
    );
    signal?.throwIfAborted();
    if (failure) throw failure;
    containerKind =
      kind === 'docx' || kind === 'xlsx' || kind === 'epub' ? kind : undefined;
    sniffed =
      kind === 'docx' || kind === 'epub'
        ? 'document'
        : kind === 'xlsx'
          ? 'spreadsheet'
          : kind === '3mf'
            ? 'model'
            : kind;
  }

  // A notebook is decided from its whole text, which is read once here the
  // way a component is. Over the limit it is never read and shows as text.
  const declaredNotebook =
    sniffed === 'code' && classFromMimetype(mimetype, filename) === 'notebook';
  const oversizedNotebook =
    declaredNotebook && content.size > NOTEBOOK_RENDER_LIMIT_BYTES;
  let notebook = false;
  if (declaredNotebook && !oversizedNotebook) {
    const whole = await content.readWhole(NOTEBOOK_RENDER_LIMIT_BYTES);
    signal?.throwIfAborted();
    notebook = whole !== undefined && isNbformat4Notebook(whole);
  }

  // A ZIP is only ever sniffed as a model when its directory is a 3MF's.
  let model: ModelFormat | undefined = sniffed === 'model' ? '3mf' : undefined;
  if (sniffed === 'code' || sniffed === 'binary') {
    const size = Math.min(content.size, MAX_CONTENT_READ_BYTES);
    const prefix =
      size <= head.length
        ? head.subarray(0, size)
        : await content.read(0, size);
    signal?.throwIfAborted();
    model = sniffModelFormat(prefix, content.size);
  }

  let documentBytes: Uint8Array | undefined;
  let component = false;
  let componentModule: string | undefined;
  if (
    classFromMimetype(mimetype, filename) === 'jsx' &&
    sniffed === 'code' &&
    content.size <= DOCUMENT_RENDER_LIMIT_BYTES
  ) {
    documentBytes = await content.readWhole(DOCUMENT_RENDER_LIMIT_BYTES);
    signal?.throwIfAborted();
    if (documentBytes) {
      const { isComponentSource } = await loadJsxCompiler();
      signal?.throwIfAborted();
      component = isComponentSource(
        new TextDecoder('utf-8', { fatal: false }).decode(documentBytes),
        filename
      );
      if (component) {
        componentModule = await compileComponent(documentBytes, filename);
        signal?.throwIfAborted();
      }
    }
  }
  let decision: RouteDecision = oversizedNotebook
    ? { route: 'code', notice: NOTEBOOK_TOO_LARGE_NOTICE }
    : await routeFor(filename, mimetype, {
        sniffed,
        model,
        component,
        componentModule,
        notebook,
        containerKind,
      });
  signal?.throwIfAborted();
  if (
    decision.route === 'sandboxed-document' &&
    content.size > 64 * 1024 * 1024
  ) {
    decision = {
      route: 'download',
      notice: 'This document is too large to show here.',
    };
  } else if (
    decision.route === 'spreadsheet' &&
    content.size > 100 * 1024 * 1024
  ) {
    decision = {
      route: 'download',
      notice: 'This spreadsheet is too large to show here.',
    };
  }
  if (
    !zip &&
    decision.route === 'otio' &&
    content.size > DOCUMENT_RENDER_LIMIT_BYTES
  ) {
    decision = {
      route: 'code',
      notice:
        'This timeline is too large to inspect as a timeline, so its text is shown.',
    };
  }
  if (
    decision.route === 'markdown' ||
    decision.route === 'code' ||
    decision.route === 'sandboxed-html' ||
    decision.route === 'sandboxed-jsx' ||
    decision.route === 'notebook'
  ) {
    documentBytes ??= await content.readWhole(DOCUMENT_RENDER_LIMIT_BYTES);
    signal?.throwIfAborted();
  } else {
    documentBytes = undefined;
  }
  return {
    ...decision,
    document:
      documentBytes === undefined
        ? undefined
        : { bytes: documentBytes, truncated: false },
  };
}

/**
 * Decide where content is allowed to render.
 *
 * The declared type comes from the envelope header, which sits inside the
 * AEAD and is therefore tamper-evident, and the sniffed type comes from the
 * decrypted bytes. When they disagree, route to the least privileged path
 * either type would allow, and say so.
 *
 * The renderer class is emitted into the served head as card metadata, but
 * it is not an input here. This function's parameters are the whole routing
 * surface, so routing on the class would require an explicit signature change
 * rather than a silent edit. A publisher-asserted routing input on the origin
 * holding the fragment secret is exactly the shape that turns a lie into
 * fragment theft in one step. The guard test in card-metadata-guard.test.ts
 * enforces that the built bundles never read the card metadata.
 */
export async function routeFor(
  filename: string,
  declaredMimetype: string,
  content: Uint8Array | RouteSample
): Promise<RouteDecision> {
  const declared = classFromMimetype(declaredMimetype, filename);
  // The sample was derived from authenticated plaintext, not metadata.
  let sniffed =
    content instanceof Uint8Array
      ? sniffContentClass(content)
      : content.sniffed;

  const filenameModel = modelFormatFromFilename(filename);
  const mimeModel = modelFormatFromMime(declaredMimetype);
  const mime = declaredMimetype.toLowerCase().split(';')[0]?.trim() ?? '';
  const genericMime =
    mime === '' || mime === 'application/octet-stream' || mime === 'text/plain';
  const declaredModel = filenameModel ?? mimeModel;
  // A 3MF package under another kind's name stays the archive it says it is.
  if (
    sniffed === 'model' &&
    !declaredModel &&
    deriveRendererClass(new Uint8Array([0]), filename) !== 'binary'
  )
    sniffed = 'archive';
  const candidate =
    sniffed === 'code' || sniffed === 'binary' || sniffed === 'model'
      ? content instanceof Uint8Array
        ? sniffModelFormat(content)
        : content.model
      : undefined;
  if (declaredModel || candidate) {
    const namedClass = deriveRendererClass(new Uint8Array([0]), filename);
    const conflicting =
      (filenameModel && mimeModel && filenameModel !== mimeModel) ||
      (declaredModel && candidate && declaredModel !== candidate) ||
      (filenameModel && !genericMime && !mimeModel) ||
      (candidate && !filenameModel && namedClass !== 'binary') ||
      (candidate && !declaredModel && !genericMime);
    if (
      candidate &&
      !conflicting &&
      (!declaredModel || candidate === declaredModel)
    ) {
      return { route: 'model', notice: undefined, modelFormat: candidate };
    }
    return {
      route: 'download',
      notice:
        'The file name or type does not match its contents. Download it to inspect it.',
    };
  }

  // Office and ebook containers never fall back to text or active HTML.
  if (
    declared === 'document' ||
    declared === 'spreadsheet' ||
    sniffed === 'document' ||
    sniffed === 'spreadsheet'
  ) {
    const namedClass = deriveRendererClass(new Uint8Array([0]), filename);
    const nameSilent =
      (mime === '' || mime === 'application/octet-stream') &&
      namedClass === 'binary';
    if (
      (sniffed === 'document' || sniffed === 'spreadsheet') &&
      (declared === sniffed || nameSilent) &&
      (namedClass === 'binary' || namedClass === sniffed)
    ) {
      const kind =
        content instanceof Uint8Array
          ? zipContainerKindSync(content)
          : content.containerKind;
      const extension = filenameExtension(filename);
      const notice =
        extension === 'epub' && kind === 'docx'
          ? 'This file is named like an ebook but its contents are a Word document.'
          : extension === 'docx' && kind === 'epub'
            ? 'This file is named like a Word document but its contents are an ebook.'
            : undefined;
      return {
        route: routeForClass(sniffed),
        notice,
        ...(kind === 'docx' || kind === 'epub' ? { documentKind: kind } : {}),
      };
    }
    return {
      route: 'download',
      notice:
        'The file name or type does not match its contents. Download it to inspect it.',
    };
  }

  // JSX is the one class the byte sniffer cannot see: telling a component
  // from prose takes a parser, `@relic/format` stays dependency-free, and no
  // cheap prefix separates the two. So the question is asked here, with the
  // compiler, and only when the declared class already says `jsx`.
  //
  // The gate is the declared class rather than content alone, and that is
  // deliberate. Asking it of every textual relic would sniff every valid
  // JavaScript file as `jsx` and downgrade it with a spurious notice, so the
  // parse is spent only where the answer can change the route. The answer
  // itself is content-truth the publisher cannot influence: prose fails to
  // parse and falls back to `code`, and the only route the upgrade can
  // produce is the sandboxed frame, never inline rendering on this origin.
  // A component that does not parse is shown as source, which is the
  // least-privileged telling of a lie.
  if (declared === 'jsx' && sniffed === 'code') {
    const component =
      content instanceof Uint8Array
        ? (await loadJsxCompiler()).isComponentSource(
            new TextDecoder('utf-8', { fatal: false }).decode(content),
            filename
          )
        : content.component;
    if (component) sniffed = 'jsx';
  }

  // A notebook is the declared class only when its whole text parses as
  // nbformat 4. Anything else is text, and the disagreement rule below shows
  // it as text with the notice that says why.
  if (declared === 'notebook' && sniffed === 'code') {
    const isNotebook =
      content instanceof Uint8Array
        ? isNbformat4Notebook(content)
        : content.notebook === true;
    if (isNotebook) sniffed = 'notebook';
  }

  // Tiers, not classes. `markdown` and `code` are both escaped text and
  // carry identical privilege, and the sniffer cannot tell them apart, so
  // comparing classes would downgrade every Markdown relic ever published.
  if (privilegeTier(declared) === privilegeTier(sniffed)) {
    // Routing is the one place a component compiles, so the frame receives
    // exactly the text that was checked here and never recompiles it.
    const route = routeForClass(declared) as RenderRoute | 'folder';
    if (route === 'folder') return { route: 'download', notice: undefined };
    if (route !== 'sandboxed-jsx') return { route, notice: undefined };
    return {
      route,
      notice: undefined,
      componentModule:
        content instanceof Uint8Array
          ? await compileComponent(content, filename)
          : content.componentModule,
    };
  }

  const resolved = leastPrivileged(declared, sniffed);
  const resolvedRoute = routeForClass(resolved) as RenderRoute | 'folder';
  return {
    route: resolvedRoute === 'folder' ? 'download' : resolvedRoute,
    notice:
      `This file is named like ${describe(declared)} but its contents look ` +
      `like ${describe(sniffed)}. It is being shown the safer way.`,
  };
}

export function routeForClass<T extends RendererClass | 'folder'>(
  cls: T
): T extends 'folder' ? 'folder' : RenderRoute;
export function routeForClass(
  cls: RendererClass | 'folder'
): RenderRoute | 'folder' {
  switch (cls) {
    case 'folder':
      return 'folder';
    case 'markdown':
      return 'markdown';
    case 'code':
      return 'code';
    case 'image':
      return 'image';
    case 'media':
      return 'media';
    case 'otio':
      return 'otio';
    case 'model':
      return 'model';
    case 'html':
      return 'sandboxed-html';
    case 'jsx':
      // Same frame as HTML, different payload: transpiled text posted in
      // rather than markup. Never inline on this origin.
      return 'sandboxed-jsx';
    case 'pdf':
      return 'pdf';
    case 'notebook':
      return 'notebook';
    case 'document':
      return 'sandboxed-document';
    case 'spreadsheet':
      return 'spreadsheet';
    default:
      // Archives and arbitrary binaries are download-only in the
      // first release. The framing keeps range decryption available so this
      // can change without a new container.
      return 'download';
  }
}

function classFromMimetype(mimetype: string, filename: string): RendererClass {
  const type = mimetype.toLowerCase().split(';')[0]?.trim() ?? '';

  if (type === 'text/markdown') return 'markdown';
  if (type === 'text/html' || type === 'application/xhtml+xml') return 'html';
  if (type === 'image/svg+xml') return 'html'; // SVG carries script
  if (type === 'text/jsx' || type === 'text/tsx') return 'jsx';
  if (modelFormatFromMime(type) !== undefined) return 'model';
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/') || type.startsWith('audio/')) return 'media';
  if (type === 'application/pdf') return 'pdf';
  if (type === 'application/x-ipynb+json') return 'notebook';
  if (
    type === 'application/epub+zip' ||
    type ===
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  )
    return 'document';
  if (
    type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  )
    return 'spreadsheet';
  if (type === 'application/x-subrip') return 'code';
  // relic-mcp before the notebook class declared a notebook as text/plain.
  if (
    (type === 'text/plain' || type === 'application/json') &&
    filenameExtension(filename) === 'ipynb'
  )
    return 'notebook';
  if (type === 'application/x-otio' || type === 'application/x-otioz')
    return 'otio';
  if (
    type === 'application/zip' ||
    type === 'application/gzip' ||
    type === 'application/x-tar'
  ) {
    return 'archive';
  }
  if (type.startsWith('text/') || type === 'application/json') return 'code';
  if (type === 'application/octet-stream') {
    // Uninformative, so fall back to the name, which is the only other
    // declared signal. An SVG name is an SVG document, which runs in the
    // frame just as image/svg+xml does, so it takes that class rather than
    // the raster class the extension table gives it.
    if (/.+\.svg$/i.test(filename.slice(filename.lastIndexOf('/') + 1)))
      return 'html';
    return deriveRendererClass(new Uint8Array([0x20]), filename);
  }
  return 'binary';
}

function describe(cls: RendererClass | 'folder'): string {
  switch (cls) {
    case 'folder':
      return 'a folder';
    case 'markdown':
      return 'a Markdown document';
    case 'code':
      return 'a text or code file';
    case 'html':
      return 'a web page';
    case 'jsx':
      return 'a React component';
    case 'pdf':
      return 'a PDF document';
    case 'notebook':
      return 'a Jupyter notebook';
    case 'document':
      return 'a document';
    case 'spreadsheet':
      return 'a spreadsheet';
    case 'image':
      return 'an image';
    case 'media':
      return 'audio or video';
    case 'otio':
      return 'an OpenTimelineIO timeline';
    case 'model':
      return 'a 3D model';
    case 'archive':
      return 'an archive';
    default:
      return 'a binary file';
  }
}

export const DAMAGED_TITLE = 'The stored file is damaged';
export const DAMAGED_DETAIL =
  'The start of the file decrypted with this link, so the link is fine. A later part did not, which means the stored file was changed or damaged.';

/** When the vault should forget a key: the relic's own expiry, or never. */
function keyExpiry(mint: MintResponse): number {
  return mint.relic_expires_at === null
    ? Number.POSITIVE_INFINITY
    : Date.parse(mint.relic_expires_at);
}

function dead(
  headline: string,
  detail: string,
  action: DeadView['action'] = 'none',
  code = 'error',
  cachedPrefix?: CachedPrefix,
  resume?: LoadResume
): Extract<ViewerState, { kind: 'dead' }> {
  return {
    kind: 'dead',
    dead: { headline, detail, action, code },
    cachedPrefix,
    cachedCiphertext: cachedPrefix,
    resume,
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${Math.round(bytes)} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} KB`;
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
}

export function formatTransfer(received: number, total: number): string {
  if (total < 1000) {
    return `${Math.round(received)} of ${Math.round(total)} B`;
  }
  if (total < 1_000_000) {
    return `${(received / 1000).toFixed(1)} of ${(total / 1000).toFixed(1)} KB`;
  }
  if (total < 1_000_000_000) {
    return `${(received / 1_000_000).toFixed(1)} of ${(total / 1_000_000).toFixed(1)} MB`;
  }
  return `${(received / 1_000_000_000).toFixed(1)} of ${(total / 1_000_000_000).toFixed(1)} GB`;
}

export function progressLine(p: LoadProgress): string {
  switch (p.phase) {
    case 'opening':
      return LOAD_OPENING;
    case 'fetching':
      return `${PHASE_FETCHING} ${formatTransfer(p.received, p.total)}`;
    case 'decrypting':
      return `${PHASE_DECRYPTING} ${formatTransfer(p.opened, p.contents.length)}`;
  }
}

export function isKeyEntryRecoverable(code: string): boolean {
  return (
    code === 'fragment_missing' ||
    code === 'fragment_malformed' ||
    code === 'decrypt_failed'
  );
}

export interface ResolvedKey {
  readonly key: Uint8Array;
  readonly version: number;
  readonly fragment: string;
}

export type KeyResolutionResult =
  | { readonly kind: 'key'; readonly resolved: ResolvedKey }
  | { readonly kind: 'invalid'; readonly message: string };

/**
 * Resolves user-entered text into a relic key and fragment.
 * Accepts a bare fragment (#r1... or r1...), a full share URL,
 * or a spoken mnemonic phrase. Dynamically imports the mnemonic
 * module to keep the wordlist out of the eager shell bundle.
 */
export async function resolveEnteredKey(
  input: string
): Promise<KeyResolutionResult> {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return { kind: 'invalid', message: 'That is not a key.' };
  }

  let fragmentCandidate: string | undefined;
  if (trimmed.startsWith('r1')) {
    fragmentCandidate = trimmed;
  } else if (trimmed.startsWith('#r1')) {
    fragmentCandidate = trimmed.slice(1);
  } else if (trimmed.includes('#r1')) {
    fragmentCandidate = trimmed.slice(trimmed.indexOf('#r1') + 1);
  }

  if (fragmentCandidate !== undefined) {
    try {
      const parsed = parseFragment(fragmentCandidate);
      return {
        kind: 'key',
        resolved: {
          key: parsed.key,
          version: parsed.version,
          fragment: fragmentCandidate,
        },
      };
    } catch {
      return { kind: 'invalid', message: 'That is not a key.' };
    }
  }

  // Dynamic import of mnemonic module so the wordlist stays out of the eager bundle.
  const { isMnemonicLike, mnemonicToKey } = await import(
    '@relic/format/mnemonic'
  );

  const mnemonicCandidate = trimmed.startsWith('#')
    ? trimmed.slice(1).trim()
    : trimmed;

  if (isMnemonicLike(mnemonicCandidate)) {
    try {
      const key = mnemonicToKey(mnemonicCandidate);
      return {
        kind: 'key',
        resolved: {
          key,
          version: FORMAT_VERSION,
          fragment: encodeFragment(key),
        },
      };
    } catch {
      return { kind: 'invalid', message: 'That is not a key.' };
    }
  }

  return { kind: 'invalid', message: 'That is not a key.' };
}

export type KeyEntryAttemptResult =
  | { readonly kind: 'ready'; readonly view: ReadyView }
  | { readonly kind: 'invalid'; readonly message: string }
  | {
      readonly kind: 'wrong_key';
      readonly message: string;
      readonly cachedPrefix?: CachedPrefix | undefined;
    }
  | {
      readonly kind: 'dead';
      readonly dead: DeadView;
      readonly jsxCompilerUnavailable?: true | undefined;
    };

/**
 * Attempts to open a relic using manually entered key material.
 * Performs decryption locally: the key material is never sent in any network request.
 */
export async function openRelicWithKey(
  relicId: string,
  input: string,
  deps: ViewerDeps,
  cachedPrefix?: CachedPrefix,
  onProgress?: (p: LoadProgress) => void
): Promise<KeyEntryAttemptResult> {
  const resolution = await resolveEnteredKey(input);
  if (resolution.kind === 'invalid') return resolution;
  const { key, version, fragment } = resolution.resolved;

  if (cachedPrefix !== undefined) {
    try {
      await openEnvelope(cachedPrefix.prefix, key, version);
    } catch (error) {
      if (error instanceof DecryptFailedError) {
        return {
          kind: 'wrong_key',
          message: 'That key does not open this relik.',
          cachedPrefix,
        };
      }
    }
  }

  const state = await load(relicId, deps, onProgress, {
    fragment,
    mint: cachedPrefix?.mint,
  });
  if (state.kind === 'ready') return state;
  if (state.dead.code === 'decrypt_failed') {
    return {
      kind: 'wrong_key',
      message: 'That key does not open this relik.',
      cachedPrefix: state.cachedPrefix ?? cachedPrefix,
    };
  }
  return {
    kind: 'dead',
    dead: state.dead,
    ...(state.jsxCompilerUnavailable === true
      ? { jsxCompilerUnavailable: true as const }
      : {}),
  };
}

export async function loadCommentedRelics(
  deps: ViewerDeps
): Promise<readonly CommentedRelic[] | null> {
  try {
    const response = await deps.fetch(`${deps.serviceOrigin}/api/auth/relics`, {
      method: 'GET',
    });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (typeof body !== 'object' || body === null || !('relics' in body)) {
      return null;
    }
    const rawRelics = body.relics;
    if (!Array.isArray(rawRelics)) {
      return null;
    }
    const result: CommentedRelic[] = [];
    for (const r of rawRelics) {
      if (typeof r !== 'object' || r === null) continue;
      if (!('relic_id' in r) || typeof r.relic_id !== 'string') continue;
      const title =
        'title' in r && typeof r.title === 'string' ? r.title : r.relic_id;
      const rendererClass =
        'renderer_class' in r && typeof r.renderer_class === 'string'
          ? r.renderer_class
          : 'generic';
      const version =
        'version' in r && typeof r.version === 'number' ? r.version : 1;
      const publishedAt =
        'published_at' in r && typeof r.published_at === 'string'
          ? r.published_at
          : '';
      const expiresAt =
        'expires_at' in r && typeof r.expires_at === 'string'
          ? r.expires_at
          : null;
      const lastCommentAt =
        'last_comment_at' in r && typeof r.last_comment_at === 'string'
          ? r.last_comment_at
          : '';
      result.push({
        relic_id: r.relic_id,
        title,
        renderer_class: rendererClass,
        version,
        published_at: publishedAt,
        expires_at: expiresAt,
        last_comment_at: lastCommentAt,
      });
    }
    return result;
  } catch {
    return null;
  }
}

export const AUDIO_EXTENSIONS: Record<string, true> = {
  mp3: true,
  wav: true,
  aac: true,
  ogg: true,
  flac: true,
  m4a: true,
  weba: true,
  opus: true,
};

export function isAudioMedia(mimetype: string, filename: string): boolean {
  const mime = mimetype.toLowerCase().split(';')[0]?.trim() ?? '';
  if (mime.startsWith('audio/')) return true;
  const ext = filename.toLowerCase().split('.').pop() ?? '';
  return AUDIO_EXTENSIONS[ext] === true;
}
