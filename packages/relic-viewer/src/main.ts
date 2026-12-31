/**
 * The DOM layer.
 *
 * Everything that decides anything lives in `viewer.ts`, which has no DOM in
 * it and is tested directly. This file only draws what that decided, so the
 * rules cannot quietly diverge from their tests.
 *
 * Two things here are security, not presentation:
 *
 * 1. **Content reaches the DOM through `textContent` or through the escaping
 *    renderer, never through `innerHTML` on raw bytes.**
 * 2. **HTML content is never rendered on this origin.** It goes to the
 *    usercontent origin through an iframe that gets the markup and never the
 *    key.
 */

import {
  type CommentAnchor,
  CONTENTS_LABEL,
  deriveCommentKey,
  LOAD_EXPLANATION,
  LOAD_EXPLANATION_PUBLIC,
  LOAD_OPENING,
  parseFragment,
  withEntry,
  PHASE_DECRYPTING,
  PHASE_FETCHING,
  PHASE_RENDERING,
  POLICY_LINK_LABEL,
  REPORT_LINK_LABEL,
  shareMailtoUrl,
  TRANSFER_LABEL,
} from '@relic/format';
import type {
  PublicAccessJSON,
  RelicSettingsJSON,
} from '@relic/format/private';
import { openSettingsPanel } from './private/settings-panel.ts';
import { isSignableView } from './signing/signable.ts';

import { registerBuiltInAnchorAdapters } from './anchor-adapters.ts';
import {
  drawnStructuredView,
  mountStructuredView,
  type StructuredKind,
  structuredKindFor,
  structuredViewFor,
} from './structured-view-bridge.ts';
import {
  type AnchorSurface,
  adapterFor,
  anchorLabel,
  boxFromUnit,
  MARK_UNPLACEABLE_NOTE,
  MIN_REGION_PX,
  rectFromCorners,
  UNSUPPORTED_ANCHOR_LABEL,
  unitFromPointer,
  unitMinimumForPixels,
} from './anchoring.ts';
import { captureSelectionQuote, drawnTextView } from './annotate-quote.ts';
import { isImageElement } from './annotate-region.ts';
import { formatTimecode, formatTimecodeTenths } from './annotate-time.ts';
import {
  COPY_KEYLESS_LABEL,
  COPY_LINK_LABEL,
  COPY_PANEL_TITLE,
  COPY_PHRASE_LABEL,
  KEY_ENTRY_LABEL,
  KEY_ENTRY_PLACEHOLDER,
  KEY_ENTRY_PROMPT,
  KEYLESS_COPIED_NOTE,
  LINK_COPIED_NOTE,
  FILE_TOGGLE_LABEL,
  LINK_LABEL,
  LINK_NOTE,
  LINK_NOTE_FILE,
  PHRASE_COPIED_NOTE,
  PHRASE_FAILED_NOTE,
  PHRASE_LABEL,
  PHRASE_LOADING_NOTE,
  PHRASE_NOTE,
  SPLIT_NOTE,
  keylessLink,
  keyPhraseWords,
} from './copy-link.ts';
import type { LinkRequestOutcome } from './passkey-common.ts';
import type { DecisionPanelHandle } from './decision-panel.ts';
import type { SuggestController } from './suggest-controller.ts';
import { suggestionIssueFor } from './suggestion-gate.ts';
import {
  guardSurfaceSwap,
  suggestionSurfaceFor,
} from './suggestion-surface.ts';
import type { PresenceController } from './presence-controller.ts';
import {
  type DecisionAccess,
  type DecisionTally,
  decisionAccess,
  decorateDecisionControl,
  tallyFromList,
} from './decisions.ts';
import {
  type DocumentBlock,
  type DocumentStateMessage,
  isDocumentBlocksMessage,
  isDocumentStateMessage,
  type RenderDocumentMessage,
} from './frame-document-protocol.ts';
import type {
  ChangeNav,
  ChangeReport,
  CompareStage,
  CompareStageOptions,
  CompareUi,
  ComparisonPane,
  PairedComparisonSpec,
} from './compare-ui.ts';
import { isFrameScrollMessage } from './frame-scroll.ts';
import {
  type Concealment,
  concealMarks,
  isRendered,
  createScrollportWatch,
  type ScrollportWatch,
} from './mark-visibility.ts';
import { createMediaPlayer, type TimeAimDetail } from './media-player.ts';
import type { mountModelView } from './model-view.ts';
import {
  disposeOtioViews,
  type OtioAimDetail,
  otioControllerFor,
  type OtioUiController,
} from './otio-bridge.ts';
import {
  landmarkScrollDelta,
  nearestScrollLandmark,
  type ScrollPosition,
} from './scroll-landmark.ts';
import { syncFrameScrollers, syncScrollers } from './scroll-sync.ts';
import { localStorageKeyVault } from './vault.ts';
import { browserMarker } from './private/browser-marker.ts';
import { DOCUMENT_RENDER_LIMIT_BYTES } from './content.ts';
import { mountTextWindow, textWindowFor } from './text-window-bridge.ts';
import {
  AUTO_PROJECTION_MAX_BYTES,
  createVersionStore,
  type VersionStore,
} from './version-store.ts';

// The adapter table is installed once, from the one module that knows the
// complete built-in set. See `anchor-adapters.ts` for why registration is not
// done by each adapter module at its own top level.
registerBuiltInAnchorAdapters();

import {
  type FrameImageMessage,
  type FrameImagePlacementMessage,
  type FrameMarkClickMessage,
  type FrameMarkHoverMessage,
  type FrameMarkRectMessage,
  type FramePointMessage,
  type FrameRect,
  type FrameRegionMessage,
  type FrameSelectionMessage,
  invalidateImageMarkRequests,
  isCurrentImageMarkRequest,
  isFrameImageMessage,
  isFrameImagePlacementMessage,
  isFrameMarkClickMessage,
  isFrameMarkHoverMessage,
  isFrameMarkRectMessage,
  isFrameOpenLinkMessage,
  isFramePointMessage,
  isFrameRegionMessage,
  isFrameSelectionClearedMessage,
  isFrameSelectionMessage,
} from './annotate-frame.ts';
import {
  bindFrameChannel,
  createFrameSlot,
  frameChannel,
} from './frame-channel.ts';
import { isFrameFileDragMessage } from './frame-file-drag.ts';
import { createLinkConfirmBar } from './link-confirm-bar.ts';
import { type ConfirmPrefs, createConfirmPrefs } from './confirm-prefs.ts';
import { deleteRememberedStrip, rememberControl } from './confirmation-ui.ts';
import { installSkippedConfirmations } from './skipped-confirmations.ts';
import type { FrameStateHost } from './state/frame-host.ts';
import { createSharedState, type SharedState } from './state/ui.ts';
import { describeLinkRequest, LinkConfirmGate } from './open-link-confirm.ts';
import { armFileDrop } from './drop-anywhere.ts';
import { openPublisher } from './publish-entry.ts';
import { installErrorReporter, reportViewerError } from './error-report.ts';
import {
  armUploadButtons,
  ensureUploadButton,
  uploadLink,
} from './upload-button.ts';
import {
  type AddressedBy,
  addressedBadgeLabel,
  type CommentCipher,
  type CommentEntry,
  type CommentNode,
  canDeleteComment,
  canEditComment,
  canResolveComment,
  collectDisplayedEntries,
  commentCipher,
  commentTime,
  DELIVERY_DISCLOSURE,
  deleteComment,
  DISPLAY_NAME_NOTE,
  EDITED_LABEL,
  editComment,
  IDENTITY_DISCLOSURE,
  KEY_AT_RISK_NOTE,
  keySurvivesNavigation,
  loadThread,
  MAX_BODY_BYTES,
  MAX_DISPLAY_NAME_BYTES,
  PUBLISHER_AUTHOR,
  plainLabel,
  postComment,
  quotedTargetLabel,
  type Refusal,
  readSession,
  requestMagicLink,
  resolveAddressedMap,
  resolvedLabel,
  type SessionState,
  setCommentResolved,
  threadCountLabel,
  threadEntries,
  unwrapTextQuotes,
  utf8Bytes,
  wrapTextQuote,
  takePasskeyOfferMarker,
  takeFreshPasskeyOfferMarker,
} from './comments.ts';
import {
  announceVerified,
  signedInCopy,
  signInCodeEntry,
} from './sign-in-code.ts';
import {
  type AnchorBox,
  anchorFromClientRect,
  chooseTargetBox,
  COPY_FAILED_NOTE,
  copyText,
  inlineComposer,
  type PopoverAction,
  type PopoverLayer,
  placePopover,
  popoverCard,
  popoverLayer,
  selectionOffer,
} from './popover.ts';

export { quotedTargetLabel } from './comments.ts';

import {
  MAX_DIFF_BYTES,
  DIFF_LIMIT_LABEL,
  FOLDER_COMPARE_MAX_BYTES,
  FOLDER_COMPARE_LIMIT_COPY,
  IDENTICAL_CONTENT_COPY,
  bytesEqual,
  comparisonAvailability,
  createImageDiff,
  createTextDiff,
  diffModeForView,
  diffModeForViews,
  type DiffSegment,
  type TextDiffPart,
  uncomparableClassNoun,
  unpromptedComparisonNotice,
  versionHistoryAvailability,
} from './diff.ts';
import { type ChangeJump, diffTrees, type RenderedChange } from './domdiff.ts';
import { visibleText } from './json-tree-rows.ts';
import { renderMarkdown } from './markdown.ts';
import { visibleLabel } from './visible-label.ts';
import type { DashboardSearch, RowMatch } from './dashboard-search.ts';
import { loadCovers } from './dashboard-covers.ts';
import {
  buildCommentedDashboardRows,
  buildLocalDashboardRows,
  type CommentedRelic,
  type DashboardRelicRow,
  expiryPhrase,
} from './relic-rows.ts';
import { createForgetControl } from './forget-confirm.ts';
import {
  type Anchor,
  applyAnchors,
  applyMarks,
  captureTree,
  isTreeMessage,
  type Mark,
  type TreeNode,
} from './rendered-tree.ts';
import {
  addressCount,
  addressProblem,
  type ParsedAddresses,
  parseAddresses,
  readerShareEmail,
  refusalEndsSharing,
  requestShare,
  SHARE_CHECKING_NOTE,
  SHARE_COPIED_NOTE,
  SHARE_FACT_SENDING,
  SHARE_FACT_STORING,
  SHARE_KEY_WARNING,
  SHARE_MAX_PER_CALL,
  SHARE_PROVING_NOTE,
  SHARE_SIGN_IN_REASON,
  type Shared,
  sharedSummary,
  shareRefusal,
} from './share.ts';
import { folderTreeView } from './folder-tree-view.ts';
import { entryView } from './folder-relic.ts';
import { compareFolderFiles } from './folder-compare.ts';
import { inlineFolderReferences } from './folder-html.ts';
import {
  folderHistoryAddress,
  folderMarkdown,
  frameOpenBudget,
  resolveFolderReference,
  ownEntryReference,
  scrollToFolderFragment,
} from './folder-links.ts';
import type { FolderAddress, FolderRelic } from './folder-relic.ts';
import {
  type FrameOpenEntryMessage,
  type FramePageAddress,
  isFrameOpenEntryMessage,
} from './frame-navigation.ts';
import { rewriteLocation } from './location-rewrite.ts';
import { createLifecycle, healStaleShell } from './stale-shell.ts';
import { buildCodeTable, buildProse } from './text-views.ts';
import {
  type CachedPrefix,
  type DeadView,
  formatBytes,
  formatTransfer,
  type HistoricalVersionState,
  isAudioMedia,
  isKeyEntryRecoverable,
  keyForView,
  load,
  type LoadProgress,
  type LoadResume,
  loadCommentedRelics,
  openRelicWithKey,
  progressLine,
  type ReadyView,
  type RenderRoute,
  type ViewerDeps,
  type ViewerState,
} from './viewer.ts';

const SERVICE_ORIGIN =
  typeof window === 'undefined' ? '' : window.location.origin;

/**
 * The wordmark in the accession band.
 *
 * The recipient is deciding whether to trust an unfamiliar domain, so the
 * wordmark is the domain itself rather than a product name they have no way to
 * connect to the address bar. It is a brand fact and belongs in code: deriving
 * it from the serving origin would print whatever host the deployment happens
 * to answer on.
 */
const WORDMARK = 'relik.link';

/**
 * What the marker beside the actions says, per route.
 *
 * It is the visible label, the accessible name, and the stem of the tooltip,
 * and it was three separate strings until two of them disagreed. It was then
 * one string for every relic, which is how a five-second mp4 came to tell its
 * recipient it runs the author's code. Nothing an author wrote executes for a
 * video, an image, a markdown file or a PDF: the browser decodes it, and
 * `sandbox.html` is never reached.
 *
 * The route is the key rather than the renderer class, because the route is
 * what executes. `spec/format.md` 3.6 lets a declared class and a sniffed
 * class disagree, and the viewer has already resolved that to the least
 * privileged of the two by the time this is read, so this states the decision
 * rather than the claim the envelope made.
 *
 * Each line names the mechanism, then what the reader is owed about author
 * code, so the sentences stay parallel and the one route that really does run
 * code reads as the exception it is.
 */
const MARKER_LABELS: Record<RenderRoute, string> = {
  markdown: 'Rendered as text, no author code',
  code: 'Rendered as text, no author code',
  image: 'Shown as an image, no author code',
  media: 'Plays in your browser, no author code',
  otio: 'Plays its timeline in your browser, no author code',
  model: 'Shown as a 3D model, no author code',
  pdf: 'Rendered as a document, no author code',
  notebook: 'Rendered as a notebook, no author code',
  'sandboxed-document': 'Downloads to your device, no author code',
  spreadsheet: 'Shown as a table, no author code',
  'sandboxed-html': 'Runs author code, saves if you agree',
  'sandboxed-jsx': 'Runs author code, saves if you agree',
  download: 'Downloads to your device, no author code',
};

export function markerLabelFor(
  route: RenderRoute,
  documentKind?: 'docx' | 'epub'
): string {
  if (
    route === 'sandboxed-document' &&
    (documentKind === 'docx' || documentKind === 'epub')
  )
    return 'Rendered as a document, no author code';
  return MARKER_LABELS[route];
}

const ICONS = {
  copy: 'M5 2h7a1 1 0 0 1 1 1v8h-1V3H5V2zM3 4h7a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zm0 1v8h7V5H3z',
  compare:
    'M2 4h9L9 2l.7-.7L13 4.5 9.7 8 9 7.3l2-2H2V4zm12 8H5l2 2-.7.7L3 11.5 6.3 8l.7.7-2 2h9V12z',
  download:
    'M7.5 1h1v7.3l2.6-2.6.7.7L8 10.2 4.2 6.4l.7-.7 2.6 2.6V1zM2 12h12v1H2v-1z',
  source:
    'M5.7 3.3 2 7l3.7 3.7.7-.7L3.4 7l3-3-.7-.7zm4.6 0-.7.7 3 3-3 3 .7.7L14 7l-3.7-3.7z',
  rendered: 'M2 3h12v1H2V3zm0 3h12v1H2V6zm0 3h8v1H2V9zm0 3h10v1H2v-1z',
  print:
    'M4 1h8v4H4V1zm1 1v2h6V2H5zM2 6h12a1 1 0 0 1 1 1v5h-3v-2H4v2H1V7a1 1 0 0 1 1-1zm2 5h8v4H4v-4zm1 1v2h6v-2H5z',
  flag: 'M3 1h1v14H3V1zm2 1h8l-2 3 2 3H5V2z',
  chevron: 'M3.4 5.7 8 10.3l4.6-4.6-.7-.7L8 8.9 4.1 5l-.7.7z',
  swipe: 'M7.5 1h1v14h-1V1zM2 7.5h3.5v1H2v-1zm8.5 0H14v1h-3.5v-1z',
  columns: 'M2 2h5v12H2V2zm1 1v10h3V3H3zm6-1h5v12H9V2zm1 1v10h3V3h-3z',
  // A speech rectangle with a tail, drawn on the same 16-unit grid and with
  // the same single-path construction as the rest of the set.
  comment: 'M2 2h12v9H7.5L4 14v-3H2V2zm1 1v7h2v2.1L7.1 10H13V3H3z',
  // Four 3x3 tiles on a 16-unit grid representing a collection/catalogue of relics.
  grid: 'M2 2h4.5v4.5H2V2zm7.5 0H14v4.5H9.5V2zM2 9.5h4.5V14H2V9.5zm7.5 0H14V14H9.5V9.5z',
  // An envelope, outline drawn with two holes like `copy`, because sharing
  // here ends in an email the reader sends.
  share: 'M1.5 3h13v10h-13zm1.3 1L8 7.6 13.2 4zM2.5 5.2V12h11V5.2L8 9z',
  close:
    'M4.2 3.5 8 7.3l3.8-3.8.7.7L8.7 8l3.8 3.8-.7.7L8 8.7l-3.8 3.8-.7-.7L7.3 8 3.5 4.2z',
  // A rubber stamp seen side on, handle and foot, because a decision here is
  // an impression pressed onto one exact version.
  stamp: 'M5.5 1h5v4L9 6.5V8h4.5v3h-11V8H7V6.5L5.5 5V1zM2 12.5h12V14H2v-1.5z',
  more: 'M2.5 7h2.2v2.2H2.5zm4.4 0h2.2v2.2H6.9zm4.4 0h2.2v2.2h-2.2z',
} as const;

function icon(path: string): SVGSVGElement {
  // Inline SVG rather than an emoji or a webfont: the CSP blocks external
  // anything, and an emoji is not an icon system.
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.classList.add('icon');
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  node.setAttribute('d', path);
  svg.appendChild(node);
  return svg;
}

function button(
  label: string,
  iconPath: string,
  onClick: () => void
): HTMLButtonElement {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = 'action';
  element.appendChild(icon(iconPath));
  const text = document.createElement('span');
  text.textContent = label;
  element.appendChild(text);
  element.addEventListener('click', onClick);
  return element;
}

/**
 * The filename is untrusted and is used here as a lookup key, which is the
 * same defect class as archive entry names. Path separators and leading dots
 * are stripped rather than trusted.
 */
export function safeDownloadName(filename: string): string {
  const base = filename.split(/[/\\]/).pop() ?? '';
  const cleaned = base.replace(/^\.+/, '').trim();
  return cleaned.length > 0 ? cleaned.slice(0, 200) : 'relic';
}

/**
 * The mimetype handed to a Blob is derived from magic bytes, never from the
 * declared type. A declared `image/svg+xml` would otherwise be a route into
 * script execution, which is why SVG is classified as a web page instead.
 */
export function sniffImageType(content: Uint8Array): string {
  const starts = (...bytes: number[]): boolean =>
    bytes.every((byte, index) => content[index] === byte);

  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (starts(0x42, 0x4d)) return 'image/bmp';
  if (
    starts(0x52, 0x49, 0x46, 0x46) &&
    content[8] === 0x57 &&
    content[9] === 0x45
  ) {
    return 'image/webp';
  }
  return 'application/octet-stream';
}

/**
 * The mimetype a media element's Blob is given, derived from the bytes and
 * never from the declaration (`viewer.md` 1.6). An unrecognized signature gets
 * `application/octet-stream`, which the element sniffs on its own. Every value
 * returned is a fixed media type, so no declared type reaches the blob and no
 * document type can come out of this function.
 */
export function sniffMediaType(content: Uint8Array): string {
  const at = (offset: number, text: string): boolean =>
    [...text].every(
      (char, index) => content[offset + index] === char.charCodeAt(0)
    );

  if (at(4, 'ftyp')) {
    if (at(8, 'M4A ') || at(8, 'M4B ')) return 'audio/mp4';
    if (at(8, 'qt  ')) return 'video/quicktime';
    return 'video/mp4';
  }
  if (
    content[0] === 0x1a &&
    content[1] === 0x45 &&
    content[2] === 0xdf &&
    content[3] === 0xa3
  ) {
    return 'video/webm';
  }
  if (at(0, 'OggS')) return 'audio/ogg';
  if (at(0, 'RIFF') && at(8, 'WAVE')) return 'audio/wav';
  if (at(0, 'fLaC')) return 'audio/flac';
  if (at(0, 'ID3')) return 'audio/mpeg';
  // An MPEG-1 Layer III frame: eleven sync bits, then layer bits 01.
  const second = content[1] ?? 0;
  const layerIII = ((second >> 1) & 3) === 1;
  if (content[0] === 0xff && (second & 0xe0) === 0xe0 && layerIII) {
    return 'audio/mpeg';
  }
  return 'application/octet-stream';
}

/**
 * Counts opens in this page. A result from an earlier open may not act once a
 * newer one has started.
 */
let openGeneration = 0;

/**
 * Reloads the page once when a JSX compile failed because this page is a
 * stale deploy. True when a reload started, so the caller leaves the page
 * alone. The key is recalled from the vault, so the reloaded page reopens the
 * relic by itself. Only the initial open and a submitted key entry call this:
 * both are pages with no established view and no unsent work. Everywhere else
 * a compiler failure is shown with a manual reload instruction instead.
 */
function healForRelic(
  relicId: string,
  deps: ViewerDeps,
  isCurrent: () => boolean
): Promise<boolean> {
  return healStaleShell({
    serviceOrigin: deps.serviceOrigin,
    // A copy needs no key to reload: its mint sends it again.
    recallKey: () =>
      deps.publicCopy === true ? '' : deps.keyVault.recall(relicId),
    isCurrent,
    fetch: deps.fetch,
  });
}

/** The reload instruction, shown when this browser still holds the key. */
const MANUAL_RELOAD_HINT = 'Reload this page to try again.';

/** The instruction shown instead when the vault cannot reopen the relic. */
const REOPEN_LINK_HINT = 'Reopen the original link to try again.';

/**
 * Whether this browser still holds the relic's key, so a reload can reopen it.
 * A vault that fails to read counts as not holding it.
 */
function vaultHoldsKey(relicId: string, deps: ViewerDeps): boolean {
  try {
    return deps.keyVault.recall(relicId) !== undefined;
  } catch {
    return false;
  }
}

/**
 * What a reader is shown when a historical version or comparison cannot load.
 * A compiler failure is named with the way out: a reload when the vault holds
 * the key, otherwise reopening the original link, because a reload would not
 * reopen the relic.
 */
function failureText(
  res: {
    readonly detail: string;
    readonly jsxCompilerUnavailable?: true | undefined;
  },
  keyKept: boolean
): string {
  if (res.jsxCompilerUnavailable !== true) return res.detail;
  return `${res.detail} ${keyKept ? MANUAL_RELOAD_HINT : REOPEN_LINK_HINT}`;
}

function decodeText(content: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(content);
}

function documentBytes(view: ReadyView): Uint8Array {
  if (view.document === undefined)
    throw new Error('Document exceeds render limit');
  return view.document.bytes;
}

const pageStores = new WeakMap<ViewerDeps, Map<string, VersionStore>>();
function versionsFor(
  relicId: string,
  boot: ReadyView,
  deps: ViewerDeps
): VersionStore {
  let stores = pageStores.get(deps);
  if (!stores) {
    stores = new Map();
    pageStores.set(deps, stores);
  }
  let store = stores.get(relicId);
  if (!store) {
    store = createVersionStore(relicId, boot, deps);
    stores.set(relicId, store);
  }
  return store;
}

/** Authenticated metadata only; full-body fetching waits for Open. */
export function confirmLargeOpen(
  size: number,
  metadata?: {
    filename: string;
    mimetype: string;
    relicId?: string;
    version?: number;
  }
): Promise<boolean> {
  if (
    metadata?.relicId !== undefined &&
    metadata.version !== undefined &&
    confirmPrefs().has('large-open', metadata.relicId, metadata.version)
  )
    return Promise.resolve(true);
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const opener = document.activeElement as HTMLElement | null;
  const dialog = document.createElement('dialog');
  dialog.className = 'large-open';
  dialog.dataset['largeOpen'] = '';
  dialog.dataset['largeOpenBytes'] = String(size);
  const heading = document.createElement('h1');
  heading.id = 'large-open-heading';
  heading.textContent = metadata?.filename || 'Open';
  const detail = document.createElement('p');
  detail.id = 'large-open-detail';
  detail.textContent = `${metadata?.mimetype ? `${metadata.mimetype} · ` : ''}${formatBytes(size)}`;
  dialog.setAttribute('aria-labelledby', heading.id);
  dialog.setAttribute('aria-describedby', detail.id);
  const actions = document.createElement('div');
  actions.className = 'large-open-actions';
  // Nothing beyond record zero has been fetched while the reader decides, so
  // the card behind the dialog says Opening and drops the transfer size; the
  // dialog alone states the size being asked about. The marker keeps a late
  // progress frame from putting Fetching back.
  const plate = document.querySelector<HTMLElement>(
    'main.stage-loading[data-load-plate]'
  );
  const phase = plate?.querySelector<HTMLElement>('.load-phase');
  const transfer = plate?.querySelector<HTMLElement>('[data-load-transfer]');
  const heldTransfer = transfer?.hidden ?? false;
  if (plate) plate.dataset['largeOpenPending'] = '';
  if (phase) phase.textContent = LOAD_OPENING;
  if (transfer) transfer.hidden = true;
  let settled = false;
  const finish = (accepted: boolean) => {
    if (settled) return;
    settled = true;
    if (plate) delete plate.dataset['largeOpenPending'];
    if (transfer) transfer.hidden = heldTransfer;
    if (accepted && phase) phase.textContent = PHASE_FETCHING;
    dialog.remove();
    opener?.focus?.();
    resolve(accepted);
  };
  const open = button('Open', ICONS.rendered, () => finish(true));
  open.classList.add('primary');
  open.dataset['largeOpenAccept'] = '';
  const cancel = button('Cancel', ICONS.close, () => finish(false));
  cancel.dataset['largeOpenDecline'] = '';
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    finish(false);
  });
  if (metadata?.relicId !== undefined && metadata.version !== undefined)
    actions.append(
      rememberControl(
        confirmPrefs(),
        {
          kind: 'large-open',
          relicId: metadata.relicId,
          version: metadata.version,
        },
        open,
        "Don't ask again for this relik"
      )
    );
  actions.append(cancel, open);
  dialog.append(heading, detail, actions);
  document.body.appendChild(dialog);
  dialog.showModal();
  cancel.focus();
  return promise;
}

function toast(message: string): void {
  document.querySelector('.toast')?.remove();
  const element = document.createElement('div');
  element.className = 'toast';
  element.setAttribute('role', 'status');
  element.textContent = message;
  document.body.appendChild(element);
  window.setTimeout(() => element.remove(), 4000);
}

/**
 * A one-off statement above the content.
 *
 * The pre-render statement that used to greet every sandboxed relic is gone,
 * demoted to a marker in the bar, because the risk it described was removed.
 * This remains for the cases that are genuinely about this file: a downgrade,
 * or a component that would not compile. Those are conditions of the content
 * in front of the reader, not a standing warning.
 */
function notice(text: string): HTMLElement {
  const element = document.createElement('div');
  element.className = 'notice';
  element.appendChild(icon(ICONS.flag));
  const span = document.createElement('span');
  span.textContent = text;
  element.appendChild(span);
  return element;
}

function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function downloadContent(view: ReadyView): void {
  saveBlob(
    view.content.blob('application/octet-stream'),
    safeDownloadName(view.filename)
  );
}

export interface BarOptions {
  readonly onCompare?: () => void;
  readonly comparisonOpen?: boolean;
  /**
   * Which version the reader is looking at, when that is not the current
   * one. Set while a comparison is open so the taskbar names the version
   * being compared rather than the one behind it.
   */
  readonly selectedVersion?: number;
  /**
   * Takes the reader to the thread. Present on every renderable relic, and
   * absent while a comparison is open, where the thread is not on the page.
   */
  readonly onComments?: () => void;
  /**
   * How many comments the thread is showing, once it knows. `undefined` is
   * the loading state rather than zero: a badge reading `0` before the fetch
   * lands is a claim, and it is wrong about a third of the time.
   */
  readonly commentCount?: number;
  /** Offered only when there is more than one historical version to pick. */
  readonly onSelectVersion?: (version: number) => void;
  readonly versionShape?: (version: number) => 'file' | 'folder' | undefined;
  /**
   * Opens the share panel, handed the control that opened it so focus can go
   * back there when the panel closes. Offered on every view that holds the
   * key, including a download-only relic and an open comparison: sharing
   * needs the key, never a rendered page.
   */
  readonly onShare?: (opener: HTMLElement) => void;
  /**
   * Opens the decisions sheet, handed the control that opened it. A decision
   * is a separate act from a comment, so it gets its own entry on the band.
   */
  readonly onDecide?: (opener: HTMLElement) => void;
  /**
   * The counts on the version shown. The Decisions control is drawn only
   * once they are known: `null` (the author did not ask for decisions on
   * this relic) and absent (still loading) both leave it off the band.
   */
  readonly decisionTally?: DecisionTally | null;
  readonly onSigning?: () => void;
}

/**
 * The version, as the taskbar shows it.
 *
 * Two strings rather than one, because the row has already overflowed once at
 * narrow width and the long form does not fit at 320 CSS pixels. The
 * stylesheet swaps them, so neither form is built by measuring anything.
 */
function versionLabels(
  shown: number,
  current: number
): { readonly long: string; readonly short: string } {
  return {
    long: `Version ${shown} of ${current}`,
    short: `v${shown}/${current}`,
  };
}

/**
 * The version control on the taskbar.
 *
 * Offers a dropdown of all versions when onSelectVersion is provided. Selecting
 * an earlier version displays that version on its own at full height with its
 * comment thread. Compare mode is entered deliberately through the compare button.
 */
/** The "Public" mark on a copy's bar, and what it means, on request. */
function buildPublicMark(): readonly [HTMLElement, HTMLElement] {
  const mark = document.createElement('button');
  mark.type = 'button';
  mark.className = 'public-mark';
  mark.textContent = 'Public';
  mark.setAttribute('aria-expanded', 'false');
  mark.setAttribute('aria-controls', 'public-about');

  const about = document.createElement('div');
  about.className = 'public-about';
  about.id = 'public-about';
  about.setAttribute('role', 'note');
  about.hidden = true;
  const lead = document.createElement('p');
  const strong = document.createElement('strong');
  strong.textContent = 'This is a public copy.';
  lead.append(strong, ' Anyone with this link can read it.');
  const held = document.createElement('p');
  held.textContent =
    'Relik holds the key to this copy, so Relik can read it too.';
  const more = document.createElement('p');
  const policy = document.createElement('a');
  policy.href = `${SERVICE_ORIGIN}/policy`;
  policy.target = '_blank';
  policy.rel = 'noopener';
  policy.textContent = 'What Relik knows';
  more.appendChild(policy);
  about.append(lead, held, more);

  const onPointer = (event: Event): void => {
    const target = event.target as Node;
    if (!about.contains(target) && target !== mark) setOpen(false);
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    setOpen(false);
    mark.focus();
  };
  const setOpen = (open: boolean): void => {
    about.hidden = !open;
    mark.setAttribute('aria-expanded', String(open));
    const change = open ? 'addEventListener' : 'removeEventListener';
    document[change]('pointerdown', onPointer);
    document[change]('keydown', onKey as EventListener);
  };
  mark.addEventListener('click', () => setOpen(about.hidden === true));
  return [mark, about];
}

function buildVersionControl(
  view: ReadyView,
  options: BarOptions
): HTMLElement | undefined {
  if (!Number.isInteger(view.currentVersion) || view.currentVersion <= 1) {
    return undefined;
  }

  const shown = options.selectedVersion ?? view.version;
  const labels = versionLabels(shown, view.currentVersion);
  const wrap = document.createElement('div');
  wrap.className = 'version';

  const text = (parent: HTMLElement): void => {
    const long = document.createElement('span');
    long.className = 'version-long';
    long.textContent = labels.long;
    const short = document.createElement('span');
    short.className = 'version-short';
    short.setAttribute('aria-hidden', 'true');
    short.textContent = labels.short;
    parent.append(long, short);
  };

  const onSelect = options.onSelectVersion;
  if (onSelect === undefined) {
    const label = document.createElement('div');
    label.className = 'version-label';
    text(label);
    wrap.appendChild(label);
    return wrap;
  }

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'version-label version-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute(
    'aria-label',
    `${labels.long}. Choose a version to view`
  );
  text(trigger);
  trigger.appendChild(icon(ICONS.chevron));

  const list = document.createElement('div');
  list.className = 'version-list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', 'Version to view');
  list.hidden = true;

  const optionElements: HTMLElement[] = [];
  for (let version = view.currentVersion; version >= 1; version--) {
    const option = document.createElement('div');
    option.className = 'version-option';
    option.dataset['version'] = String(version);
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', version === shown ? 'true' : 'false');
    option.tabIndex = -1;
    option.textContent =
      version === view.currentVersion
        ? `Version ${version}, current`
        : `Version ${version}`;
    const shape = options.versionShape?.(version);
    if (shape) option.textContent += `, ${shape}`;
    option.addEventListener('click', () => {
      close();
      onSelect(version);
    });
    list.appendChild(option);
    optionElements.push(option);
  }

  let open = false;
  function close(focusTrigger = false): void {
    if (!open) return;
    open = false;
    list.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (focusTrigger) trigger.focus();
  }

  const move = (from: number, delta: number): void => {
    const last = optionElements.length - 1;
    const next = Math.min(last, Math.max(0, from + delta));
    optionElements[next]?.focus();
  };

  function show(index: number): void {
    open = true;
    list.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    optionElements[index]?.focus();
  }

  trigger.addEventListener('click', () => {
    if (open) close();
    else {
      const currentIndex = optionElements.findIndex(
        (el) => Number(el.dataset['version']) === shown
      );
      show(currentIndex >= 0 ? currentIndex : 0);
    }
  });

  trigger.addEventListener('keydown', (event: KeyboardEvent) => {
    if (
      event.key === 'ArrowDown' ||
      event.key === 'Enter' ||
      event.key === ' '
    ) {
      const currentIndex = optionElements.findIndex(
        (el) => Number(el.dataset['version']) === shown
      );
      show(currentIndex >= 0 ? currentIndex : 0);
    } else if (event.key === 'ArrowUp') {
      show(optionElements.length - 1);
    } else {
      return;
    }
    event.preventDefault();
  });

  list.addEventListener('keydown', (event: KeyboardEvent) => {
    const index = optionElements.indexOf(event.target as HTMLElement);
    if (index < 0) return;
    if (event.key === 'ArrowDown') move(index, 1);
    else if (event.key === 'ArrowUp') move(index, -1);
    else if (event.key === 'Home') move(index, -optionElements.length);
    else if (event.key === 'End') move(index, optionElements.length);
    else if (event.key === 'Escape' || event.key === 'Tab') close(true);
    else if (event.key === 'Enter' || event.key === ' ') {
      optionElements[index]?.click();
    } else {
      return;
    }
    event.preventDefault();
  });

  document.addEventListener('click', (event: Event) => {
    if (!wrap.contains(event.target as Node)) close();
  });

  wrap.append(trigger, list);
  return wrap;
}

/**
 * The taskbar, built as an accession label rather than app chrome.
 *
 * The relic ID is a catalog number and reads as one: monospace, letterspaced,
 * selectable. The filename is untrusted display text and goes in through
 * `textContent`.
 */
export function buildBar(
  view: ReadyView,
  relicId: string,
  options: BarOptions = {}
): HTMLElement {
  const bar = document.createElement('header');
  bar.className = 'bar';

  const mark = document.createElement('div');
  mark.className = 'mark';
  mark.textContent = WORDMARK;
  bar.appendChild(mark);

  const identity = document.createElement('div');
  identity.className = 'identity';

  const name = document.createElement('div');
  name.className = 'filename';
  name.textContent = view.filename.length > 0 ? view.filename : 'Untitled';
  name.title = view.filename;

  // The relic id and the version sit on one metadata line, because a version
  // number is artifact metadata of exactly the same kind as a catalog number.
  // They share the identity zone rather than joining the actions, and that is
  // load bearing: identity is the only flexible column on the row, so the
  // pressure a new element adds lands on an ellipsis that already exists
  // instead of pushing a control off the end.
  const meta = document.createElement('div');
  meta.className = 'identity-meta';

  const accession = document.createElement('div');
  accession.className = 'accession';
  accession.textContent = relicId;
  meta.appendChild(accession);

  const publicCopy = view.access === 'public_copy';
  const version = buildVersionControl(view, options);
  if (version !== undefined) meta.appendChild(version);

  identity.append(name, meta);
  if (publicCopy) {
    const [publicMark, about] = buildPublicMark();
    meta.appendChild(publicMark);
    identity.appendChild(about);
  }
  bar.appendChild(identity);

  const actions = document.createElement('div');
  actions.className = 'actions';

  // A statement of fact, sitting with the actions rather than above the
  // content. It used to be a banner, and the risk it warned about, content
  // reaching the network, no longer exists.
  //
  // It collapses to its icon at narrow widths exactly like the buttons beside
  // it. Keeping this label while hiding theirs put a fact ahead of the
  // actions and pushed Report off the row, so the accessible name carries the
  // meaning once the text is gone.
  const marker = document.createElement('a');
  marker.className = 'action marker';
  marker.href = `${SERVICE_ORIGIN}/policy`;
  marker.rel = 'noopener noreferrer';
  // One string for the label and the accessible name, because WCAG 2.5.3
  // wants the name to contain the visible text and these had drifted: the
  // label read "Runs author code" while the name read "the author's code",
  // which is exactly the mismatch that breaks speech control.
  // Keyed on the route the viewer resolved, so the sentence describes what
  // this relic does rather than what the riskiest relic would.
  // A public copy saves nothing, so its pages can send nothing at all.
  const markerLabel =
    view.access === 'public_copy' &&
    (view.route === 'sandboxed-html' || view.route === 'sandboxed-jsx')
      ? 'Runs author code, isolated'
      : markerLabelFor(view.route, view.documentKind);
  marker.setAttribute('aria-label', markerLabel);
  marker.title = `${markerLabel}. What Relik knows.`;
  marker.appendChild(icon(ICONS.source));
  const markerText = document.createElement('span');
  markerText.textContent = markerLabel;
  marker.appendChild(markerText);
  actions.appendChild(marker);

  // Relics dashboard affordance in the taskbar. Opens in a new tab with noopener
  // because navigating the current tab risks landing back on a page with no key
  // in the URL (the viewer strips the fragment from the address bar upon load).
  const relicsLink = document.createElement('a');
  relicsLink.className = 'action action-relics';
  relicsLink.href = `${SERVICE_ORIGIN}/dashboard`;
  relicsLink.target = '_blank';
  relicsLink.rel = 'noopener';
  relicsLink.setAttribute('aria-label', 'Reliks list');
  relicsLink.title =
    'Reliks list. Open your saved and commented reliks in a new tab.';
  relicsLink.appendChild(icon(ICONS.grid));
  const relicsText = document.createElement('span');
  relicsText.textContent = 'Reliks';
  relicsLink.appendChild(relicsText);
  actions.appendChild(relicsLink);

  // Comments is the eleventh element on the row and the sixth action, and it
  // is the first addition whose absence costs nothing, which is why it is the
  // one that leaves at the floor. The thread overlays the relic, and a handle
  // on the stage remains after the button leaves, so a reader who loses the
  // control still reaches the same thread. `viewer.md` 6.5 carries the arithmetic.
  //
  // A button rather than a link to a document fragment. A `#thread` href
  // would write a fragment into the address bar of the one page in this
  // product whose entire security model is about what lives there, and the
  // key had already been stripped out of it.
  if (options.onComments !== undefined) {
    const comments = button('Comments', ICONS.comment, options.onComments);
    // Named so the stylesheet can drop this one control at the 320px floor
    // without reaching for a positional selector that the next addition to
    // the row would silently repoint.
    comments.classList.add('action-comments');
    if (options.commentCount !== undefined) {
      const count = document.createElement('span');
      // Survives the narrow collapse that hides the label beside it, because
      // the number is the part a reader cannot get anywhere else on the row.
      count.className = 'action-count';
      count.textContent = String(options.commentCount);
      comments.appendChild(count);
      comments.title = threadCountLabel(options.commentCount);
    } else {
      comments.title = 'Comments on this relik';
    }
    actions.appendChild(comments);
  }

  // Beside Comments and on the narrow must-survive list: the tally is the one
  // thing on the band that says whether this version has been signed off.
  const onDecide = options.onDecide;
  const tally = options.decisionTally;
  if (onDecide !== undefined && tally !== undefined && tally !== null) {
    const decide = button('Decisions', ICONS.stamp, () => onDecide(decide));
    decorateDecisionControl(decide, view.version, tally);
    actions.appendChild(decide);
  }
  if (options.onSigning !== undefined) {
    const signing = button('Signing', ICONS.stamp, options.onSigning);
    signing.dataset['action'] = 'open-signing';
    actions.appendChild(signing);
  }

  // Gated on there being history, not on the history being comparable. Those
  // were the same condition, which is why a download-only or oversize relic
  // offered no way into its own earlier versions while a notice on the page
  // said earlier versions existed.
  const history = versionHistoryAvailability(view);
  const canCompare = comparisonAvailability(view).kind === 'available';
  if (history.kind === 'available' && options.onCompare !== undefined) {
    // The label says what the control does on this relic. "Compare versions"
    // on something that cannot be compared is the kind of promise that reads
    // to a reader as their own failure when it does not happen.
    const closed = canCompare ? 'Compare versions' : 'Earlier versions';
    const exitLabel =
      view.version === view.currentVersion
        ? 'View current'
        : `View version ${view.version}`;
    const label = options.comparisonOpen === true ? exitLabel : closed;
    const compare = button(label, ICONS.compare, options.onCompare);
    compare.setAttribute(
      'aria-pressed',
      options.comparisonOpen === true ? 'true' : 'false'
    );
    compare.setAttribute(
      'aria-label',
      options.comparisonOpen === true
        ? `Return to viewing version ${view.version}`
        : canCompare
          ? `Compare version ${view.version} with its history`
          : 'Open an earlier version of this relik'
    );
    compare.title =
      options.comparisonOpen === true
        ? `Return to viewing version ${view.version}`
        : canCompare
          ? `Compare version ${view.version} with its history`
          : 'Open an earlier version of this relik';
    compare.classList.add('action-history');
    actions.appendChild(compare);
  }

  // The fragment was stripped from the address bar, so re-sharing has to come
  // from somewhere. This is that affordance, backed by the in-memory key. A
  // private relik's owner has it in Access, with everything else about who can
  // open the relik.
  const copyBtn = button('Copy link', ICONS.copy, () => {
    // In a folder the link opens the file on screen, not the folder's default.
    const entryPath = view.folder?.manifest.entries[view.folder.index]?.path;
    // A private link and a public copy's link hold no key to show, so the copy
    // is the URL itself.
    if (view.access !== undefined) {
      // A link reader passes on the link they came by.
      const done = publicCopy
        ? 'Link copied.'
        : view.sharingLink !== undefined
          ? 'Link copied. Anyone you send it to can do what you can.'
          : 'Link copied. It opens for people the owner has let in.';
      const url = view.sharingLink?.url ?? view.shareUrl;
      void copyText(withEntry(url, entryPath)).then((copied) => {
        toast(copied ? done : COPY_FAILED_NOTE);
      });
      return;
    }
    toggleCopyLinkPanel(view.shareUrl, copyBtn, entryPath);
  });
  if (copyBtn.dataset) {
    copyBtn.dataset.action = 'copy-link';
  }
  copyBtn.setAttribute('data-action', 'copy-link');
  if (!publicCopy) copyBtn.setAttribute('aria-haspopup', 'dialog');
  const panelOpen =
    typeof document.getElementById === 'function' &&
    document.getElementById(COPY_LINK_PANEL_ID) !== null;
  copyBtn.setAttribute('aria-expanded', panelOpen ? 'true' : 'false');
  if (panelOpen) {
    copyBtn.setAttribute('aria-controls', COPY_LINK_PANEL_ID);
  }
  copyBtn.title = 'Copy link';
  if (view.access !== 'private' || view.manage !== true) {
    actions.appendChild(copyBtn);
  }

  // Beside Copy link because it is the same errand done for somebody else:
  // the link still goes out in the reader's own mail, and Relic only learns
  // the addresses it should tell when a new version lands.
  const onShare = options.onShare;
  if (onShare !== undefined) {
    const share = button('Share', ICONS.share, () => onShare(share));
    share.classList.add('action-share');
    share.setAttribute('aria-haspopup', 'dialog');
    share.title = 'Share this relik with people by email';
    actions.appendChild(share);
  }

  const downloadBtn = button('Download', ICONS.download, () =>
    downloadContent(view)
  );
  downloadBtn.classList.add('action-download');
  downloadBtn.title = 'Download';
  actions.appendChild(downloadBtn);

  const report = document.createElement('a');
  report.className = 'action action-report';
  report.href = `${SERVICE_ORIGIN}/abuse`;
  report.rel = 'noopener noreferrer';
  report.title = 'Report';
  report.appendChild(icon(ICONS.flag));
  const reportText = document.createElement('span');
  reportText.textContent = 'Report';
  report.appendChild(reportText);
  actions.appendChild(report);

  const moreWrap = document.createElement('div');
  moreWrap.className = 'band-more-wrap';

  let moreOpen = false;

  const setMoreOpen = (open: boolean): void => {
    if (moreOpen === open) return;
    moreOpen = open;
    moreList.hidden = !open;
    moreBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      document.addEventListener('keydown', onMoreDocKeyDown);
      document.addEventListener('pointerdown', onMoreDocPointerDown);
    } else {
      document.removeEventListener('keydown', onMoreDocKeyDown);
      document.removeEventListener('pointerdown', onMoreDocPointerDown);
    }
  };

  const moreBtn = button('More', ICONS.more, () => {
    setMoreOpen(!moreOpen);
  });
  moreBtn.className = 'action action-more';
  moreBtn.setAttribute('aria-expanded', 'false');
  moreBtn.setAttribute('aria-controls', 'band-more');
  moreBtn.title = 'More';

  const moreList = document.createElement('div');
  moreList.id = 'band-more';
  moreList.className = 'band-more-list';
  moreList.hidden = true;

  const moreMarker = document.createElement('a');
  moreMarker.className = 'action';
  moreMarker.href = `${SERVICE_ORIGIN}/policy`;
  moreMarker.rel = 'noopener noreferrer';
  moreMarker.setAttribute('aria-label', markerLabel);
  moreMarker.title = `${markerLabel}. What Relik knows.`;
  moreMarker.appendChild(icon(ICONS.source));
  const moreMarkerText = document.createElement('span');
  moreMarkerText.textContent = markerLabel;
  moreMarker.appendChild(moreMarkerText);

  const moreRelics = document.createElement('a');
  moreRelics.className = 'action';
  moreRelics.href = `${SERVICE_ORIGIN}/dashboard`;
  moreRelics.target = '_blank';
  moreRelics.rel = 'noopener';
  moreRelics.title =
    'Reliks list. Open your saved and commented reliks in a new tab.';
  moreRelics.appendChild(icon(ICONS.grid));
  const moreRelicsText = document.createElement('span');
  moreRelicsText.textContent = 'Reliks';
  moreRelics.appendChild(moreRelicsText);

  const moreDownload = button('Download', ICONS.download, () => {
    setMoreOpen(false);
    downloadContent(view);
    if (typeof moreBtn.focus === 'function') moreBtn.focus();
  });
  moreDownload.title = 'Download';

  const moreReport = document.createElement('a');
  moreReport.className = 'action';
  moreReport.href = `${SERVICE_ORIGIN}/abuse`;
  moreReport.rel = 'noopener noreferrer';
  moreReport.title = 'Report';
  moreReport.appendChild(icon(ICONS.flag));
  const moreReportText = document.createElement('span');
  moreReportText.textContent = 'Report';
  moreReport.appendChild(moreReportText);

  moreList.append(moreMarker, moreRelics, moreDownload, moreReport);

  const onMoreDocKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      setMoreOpen(false);
      if (typeof moreBtn.focus === 'function') moreBtn.focus();
    }
  };

  const onMoreDocPointerDown = (e: MouseEvent | PointerEvent): void => {
    const target = e.target as Node | null;
    if (target && !moreWrap.contains(target)) {
      setMoreOpen(false);
    }
  };

  moreWrap.addEventListener('focusout', (e: FocusEvent) => {
    const nextTarget = e.relatedTarget as Node | null;
    if (nextTarget !== null && !moreWrap.contains(nextTarget)) {
      setMoreOpen(false);
    }
  });

  if (typeof MutationObserver === 'function' && document.body) {
    const observer = new MutationObserver(() => {
      if (!document.body.contains(moreWrap)) {
        setMoreOpen(false);
        observer.disconnect();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  moreWrap.append(moreBtn, moreList);
  actions.appendChild(moreWrap);
  // Last in the row, so it is the rightmost control on the bar.
  actions.appendChild(uploadLink());

  bar.appendChild(actions);
  return bar;
}

/** The file name without its markdown extension, for an export's name. */
function exportStem(filename: string): string {
  return safeDownloadName(filename).replace(
    /\.(md|markdown|mdown|mkd|txt)$/i,
    ''
  );
}

/** Ends the print in progress, so a second never stacks on a stale root. */
let endPrint: (() => void) | undefined;

/**
 * Opens the browser's print dialog for one document, not the page around it.
 *
 * The prose is rebuilt from the source into a root of its own, and the print
 * stylesheet hides everything else in the body. Printing the live page would
 * drag in the taskbar, the comments, and the shell's scroll container, and it
 * would print only the part of a long document that is currently laid out.
 * Rebuilding also keeps comment highlights and selection marks off the paper.
 *
 * The document title becomes the default file name in the dialog, so it is
 * the filename for the duration and is put back afterwards.
 */
function printProse(source: string, filename: string): void {
  endPrint?.();
  const root = document.createElement('div');
  root.className = 'print-root';
  root.appendChild(buildProse(source));

  const title = document.title;
  document.title = exportStem(filename);
  document.body.appendChild(root);
  document.documentElement.classList.add('printing');

  const finish = (): void => {
    window.removeEventListener('afterprint', finish);
    root.remove();
    document.documentElement.classList.remove('printing');
    document.title = title;
    if (endPrint === finish) endPrint = undefined;
  };
  endPrint = finish;
  window.addEventListener('afterprint', finish);
  window.print();
}

/**
 * Builds the Word file here and hands it to the browser as a download.
 *
 * The converter is its own chunk, fetched on the first click, so readers who
 * never export never download it. The source is the decrypted document and
 * stays in this page: nothing is sent anywhere to be converted.
 */
async function downloadDocx(
  source: string,
  filename: string,
  trigger: HTMLButtonElement
): Promise<void> {
  trigger.disabled = true;
  try {
    // Dynamic on purpose: a static import would put the Word library in the
    // app shell every reader downloads. test/shell-budget.test.ts enforces it.
    const { markdownToDocx } = await import('./docx-export.ts');
    const stem = exportStem(filename);
    saveBlob(await markdownToDocx(source, stem), `${stem}.docx`);
  } catch {
    toast('Could not build the Word file. Try again, or download the source.');
  } finally {
    trigger.disabled = false;
  }
}

/** The markdown player: rendered prose with a toggle to the source. */
function renderMarkdownSource(
  source: string,
  filename: string,
  folder?: FolderRelic
): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'doc';

  const links = folder ? folderMarkdown(folder) : undefined;
  const prose = buildProse(source, links?.resolver);
  links?.mount(prose, (index, fragment, search) => {
    wrapper.dispatchEvent(
      new CustomEvent('relic:open-entry', {
        bubbles: true,
        detail: { index, fragment, search },
      })
    );
  });

  const raw = document.createElement('pre');
  raw.className = 'raw';
  raw.hidden = true;
  raw.textContent = source;

  let showingSource = false;
  const toggle = button('View source', ICONS.source, () => {
    showingSource = !showingSource;
    prose.hidden = showingSource;
    raw.hidden = !showingSource;
    toggle.replaceChildren();
    toggle.appendChild(icon(showingSource ? ICONS.rendered : ICONS.source));
    const label = document.createElement('span');
    label.textContent = showingSource ? 'View rendered' : 'View source';
    toggle.appendChild(label);
  });

  const pdf = button('Save as PDF', ICONS.print, () =>
    printProse(source, filename)
  );
  pdf.title = 'Opens your print dialog. Choose Save as PDF as the destination.';
  // The label collapses to its icon on a phone, so the name is stated outright.
  pdf.setAttribute('aria-label', 'Save as PDF');

  const docx = button('Download .docx', ICONS.download, () => {
    void downloadDocx(source, filename, docx);
  });
  docx.title = 'A Word document built in this page. Nothing is uploaded.';
  docx.setAttribute('aria-label', 'Download .docx');

  const toggleRow = document.createElement('div');
  toggleRow.className = 'toggle-row';
  toggleRow.append(toggle, pdf, docx);

  wrapper.append(toggleRow, prose, raw);
  return wrapper;
}

function renderCodeView(view: ReadyView): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'doc';

  const source = decodeText(documentBytes(view));
  const table = buildCodeTable(source);
  wrapper.appendChild(table);
  return wrapper;
}

/** What the toggle offers when the reader is looking at the source. */
const STRUCTURED_NAMES: Readonly<Record<StructuredKind, string>> = {
  table: 'View table',
  tree: 'View tree',
  cues: 'View subtitles',
  notebook: 'View notebook',
};

/**
 * A file the structured views can show: a table, a tree or cues on the code
 * route, and a notebook on the notebook route. The source view stands in the
 * root until the view draws, and stays whenever the view cannot show the file.
 * The "View source" toggle switches between the two, and back, so a reader can
 * compare them without losing a comment's mark.
 */
function renderStructuredView(
  view: ReadyView,
  kind: StructuredKind
): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'structured-wrap';
  const root = document.createElement('section');
  const handle = mountStructuredView(root, kind, {
    filename: view.filename,
    mimetype: view.declaredMimetype,
    source: decodeText(documentBytes(view)),
    sourceView: () => renderCodeView(view),
  });

  const toggle = button('View source', ICONS.source, () => {
    if (handle.showingSource) handle.showStructured();
    else handle.showSource();
  });
  const setToggle = (text: string, path: string): void => {
    toggle.replaceChildren(icon(path));
    const label = document.createElement('span');
    label.textContent = text;
    toggle.append(label);
  };
  const toggleRow = document.createElement('div');
  toggleRow.className = 'toggle-row';
  toggleRow.hidden = true;
  toggleRow.append(toggle);
  // The row offers a switch only where there is one: a drawn view, or the
  // source the reader chose. A file the view refused has nothing to return to.
  const sync = (): void => {
    const showing = handle.showingSource;
    toggleRow.hidden = !showing && !handle.structuredAvailable;
    if (showing) setToggle(STRUCTURED_NAMES[kind], ICONS.rendered);
    else setToggle('View source', ICONS.source);
  };
  root.addEventListener('relic:structured-state', sync);
  void handle.ready.then(sync);

  wrapper.append(toggleRow, root);
  return wrapper;
}

function renderImageView(view: ReadyView): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'doc doc-image';

  const blob = view.content.blob(sniffImageType(view.content.head));
  const url = URL.createObjectURL(blob);

  const image = document.createElement('img');
  image.className = 'relic-image';
  image.src = url;
  image.alt = view.filename;
  image.addEventListener('load', () => URL.revokeObjectURL(url));
  image.addEventListener('error', () => {
    URL.revokeObjectURL(url);
    wrapper.replaceChildren(
      notice('This image could not be decoded by the browser.')
    );
  });

  wrapper.appendChild(image);
  return wrapper;
}

/**
 * What a render frame is told to render. HTML crosses as markup, a component
 * crosses as JavaScript this origin transpiled without running.
 */
type RenderPayload =
  | {
      readonly type: 'relic:render';
      readonly html: string;
      readonly page?: FramePageAddress | undefined;
    }
  | {
      readonly type: 'relic:render-jsx';
      readonly code: string;
      readonly page?: FramePageAddress | undefined;
    }
  | RenderDocumentMessage;

/** Where a folder's page on screen sits, for the frame's link handling. */
function framePage(folder: FolderRelic): FramePageAddress | undefined {
  const path = folder.manifest.entries[folder.index]?.path;
  return path === undefined
    ? undefined
    : {
        path,
        search: folder.address?.search ?? '',
        fragment: folder.address?.fragment ?? '',
      };
}
interface FrameHandle {
  readonly frame: HTMLIFrameElement;
  readonly mount: HTMLElement;
  /** The confirmation bar for this frame's link requests. Place it above the frame. */
  readonly linkConfirm: HTMLElement;
  readonly linkRemembered: HTMLElement;
  post(message: object, transfer?: Transferable[]): void;
  dispose(): void;
  /**
   * Mark this frame's own rendered nodes, once the parent holds a diff.
   *
   * The marks carry a child-index path and a kind, and nothing else. That is
   * what makes a second message safe where a second render would not be: this
   * channel is structurally incapable of changing what the document says.
   */
  annotate(marks: readonly Mark[], anchors?: readonly Anchor[]): void;
  setScroll(position: ScrollPosition): void;
  revealChange(changeId: string, top: number): void;
}

function postFrame(
  frame: HTMLIFrameElement | null | undefined,
  message: object
): void {
  if (frame) frameChannel(frame)?.post(message);
}

/**
 * One render frame on the usercontent origin.
 *
 * The iframe carries `sandbox` without `allow-same-origin`, so the document
 * lands in an opaque origin: it cannot reach this origin, it cannot reach the
 * usercontent origin's storage, and it cannot read `parent.location`. The
 * payload is posted in; the key never is.
 *
 * Scripts and nothing else. Popups are removed by dropping the flag, not by
 * CSP: a popup opens a new top-level context this frame's policy does not
 * govern.
 *
 * A link the frame asks to open is a request, not an action. The host shows the
 * destination in its own chrome (linkConfirm), and a tab opens only from a
 * trusted click on that bar after the reader has had time to read it. The
 * frame's own click check is not trusted, because author code runs in the same
 * realm and can post the request directly.
 *
 * A comparison needs two renders of untrusted content, and it gets them from
 * two of these rather than by relaxing the frame's one-render guard. The
 * guard exists so nothing that can post here can swap the content after the
 * recipient has decided to trust what they are looking at, and a second
 * render is exactly that swap.
 */
export function sandboxFrame(
  view: ReadyView,
  usercontentOrigin: string,
  payload: RenderPayload,
  onTree?: (tree: TreeNode | null) => void,
  transfer: Transferable[] = [],
  onDocumentState?: (state: DocumentStateMessage) => void,
  onDocumentBlocks?: (
    blocks: readonly DocumentBlock[] | null | 'invalid'
  ) => void,
  state?: Pick<FrameStateHost, 'bind' | 'onMessage' | 'dispose'>
): FrameHandle {
  const frame = document.createElement('iframe');
  frame.className = 'usercontent-frame';
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.title = `Version ${view.version} of ${visibleLabel(view.filename)}`;
  frame.src = `${usercontentOrigin}/sandbox.html`;
  const mount = createFrameSlot(frame);

  // The shim transfers a port bound to its own document before the payload is sent.
  let pendingPayload: RenderPayload | undefined = payload;
  let pendingTransfer = transfer;
  let disposed = false;
  const post = (message: object, transferList?: Transferable[]): void => {
    if (!disposed) frameChannel(frame)?.post(message, transferList);
  };

  // A link the frame asks to open is confirmed by the reader, in host chrome,
  // before any tab opens. See open-link-confirm.ts and link-confirm-bar.ts.
  const linkBar = createLinkConfirmBar(
    new LinkConfirmGate(),
    (href) => {
      window.open(href, '_blank', 'noopener,noreferrer');
    },
    view.relicId === undefined
      ? undefined
      : {
          relicId: view.relicId,
          version: view.version,
          prefs: confirmPrefs(),
          activated: () => navigator.userActivation?.isActive === true,
        }
  );

  // The frame cannot see where it sits in the page, so the page says whether
  // the frame is in view. A mark inside a frame scrolled out of view is not
  // drawn, the same as a mark scrolled out of view in the page.
  let frameInView = true;
  const reportVisibility = (): void => {
    post({ type: 'relic:frame-visibility', visible: frameInView });
  };
  const visibility =
    typeof IntersectionObserver === 'function'
      ? new IntersectionObserver((entries) => {
          for (const entry of entries) {
            if (entry.target !== frame) continue;
            if (entry.isIntersecting === frameInView) continue;
            frameInView = entry.isIntersecting;
            reportVisibility();
          }
        })
      : undefined;
  visibility?.observe(frame);

  // Only the bound port delivers messages. It stays with the shim document.
  // One document state and one blocks message per frame. Blocks are taken only
  // once the payload is posted and the document has said it is ready. A second
  // message of either kind is ignored, not counted.
  let documentStateReceived = false;
  let documentReady = false;
  let documentBlocksReceived = false;
  const onMessage = (data: unknown): void => {
    if (disposed) return;
    if (state?.onMessage(data)) return;
    const type =
      typeof data === 'object' && data !== null && 'type' in data
        ? data.type
        : undefined;
    if (!documentStateReceived && isDocumentStateMessage(data)) {
      documentStateReceived = true;
      documentReady = data.state === 'ready';
      onDocumentState?.(data);
      return;
    }
    if (type === 'relic:document-blocks') {
      // Before the document is ready a frame has nothing to compare yet, so the
      // message is ignored. A malformed one counts as the single message.
      if (
        onDocumentBlocks === undefined ||
        !documentReady ||
        documentBlocksReceived
      ) {
        return;
      }
      documentBlocksReceived = true;
      onDocumentBlocks(isDocumentBlocksMessage(data) ? data.blocks : 'invalid');
      return;
    }
    // Refuse an oversized or malformed snapshot without retaining it. The
    // rendered panes remain available even when their comparison is not.
    if (onTree !== undefined && type === 'relic:tree') {
      onTree(isTreeMessage(data) ? data.tree : null);
      return;
    }
    if (isFrameSelectionMessage(data)) {
      frame.dispatchEvent(
        new CustomEvent('relic:frame-selection', {
          detail: data,
          bubbles: true,
        })
      );
      return;
    }
    if (isFrameSelectionClearedMessage(data)) {
      frame.dispatchEvent(
        new CustomEvent('relic:frame-selection-cleared', { bubbles: true })
      );
      return;
    }
    if (isFrameImageMessage(data)) {
      frame.dispatchEvent(
        new CustomEvent('relic:frame-image', {
          detail: data,
          bubbles: true,
        })
      );
      return;
    }
    if (isFrameImagePlacementMessage(data)) {
      frame.dispatchEvent(
        new CustomEvent('relic:frame-image-placement', {
          detail: data,
          bubbles: true,
        })
      );
      return;
    }
    if (isFrameMarkHoverMessage(data)) {
      frame.dispatchEvent(
        new CustomEvent('relic:frame-mark-hover', {
          detail: data,
          bubbles: true,
        })
      );
      return;
    }
    if (isFramePointMessage(data)) {
      frame.dispatchEvent(
        new CustomEvent('relic:frame-point', {
          detail: data,
          bubbles: true,
        })
      );
      return;
    }
    if (isFrameRegionMessage(data)) {
      frame.dispatchEvent(
        new CustomEvent('relic:frame-region', {
          detail: data,
          bubbles: true,
        })
      );
      return;
    }
    if (isFrameMarkClickMessage(data)) {
      frame.dispatchEvent(
        new CustomEvent('relic:frame-mark-click', {
          detail: data,
          bubbles: true,
        })
      );
      return;
    }
    if (isFrameMarkRectMessage(data)) {
      frame.dispatchEvent(
        new CustomEvent('relic:frame-mark-rect', {
          detail: data,
          bubbles: true,
        })
      );
      return;
    }
    if (isFrameOpenEntryMessage(data)) {
      frame.dispatchEvent(
        new CustomEvent('relic:frame-open-entry', {
          detail: data,
          bubbles: true,
        })
      );
      return;
    }
    if (isFrameOpenLinkMessage(data)) {
      // The frame's request is offered to the reader, never acted on here.
      const destination = describeLinkRequest(data.href);
      if (destination === undefined) return;
      // A folder page that names this relik's own address means a sibling file.
      const own =
        view.folder && view.relicId !== undefined
          ? ownEntryReference(
              destination.href,
              window.location.origin,
              view.relicId
            )
          : undefined;
      if (
        own !== undefined &&
        view.folder &&
        resolveFolderReference(view.folder, own)
      )
        frame.dispatchEvent(
          new CustomEvent('relic:frame-open-entry', {
            detail: {
              type: 'relic:open-entry',
              target: own,
              replace: false,
            } satisfies FrameOpenEntryMessage,
            bubbles: true,
          })
        );
      else linkBar.request(destination, data.scripted === true);
      return;
    }
    if (isFrameScrollMessage(data)) {
      frame.dispatchEvent(
        new CustomEvent('relic:frame-scroll', {
          detail: data,
          bubbles: true,
        })
      );
      return;
    }
    if (isFrameFileDragMessage(data)) {
      frame.dispatchEvent(
        new CustomEvent('relic:frame-file-drag', {
          detail: data,
          bubbles: true,
        })
      );
    }
  };
  const role =
    payload.type !== 'relic:render-document'
      ? 'author'
      : payload.compare
        ? 'compare'
        : payload.format;
  const channel = bindFrameChannel({
    frame,
    role,
    readyType: 'relic:sandbox-ready',
    onBound: (bound) => {
      bound.subscribe(onMessage);
      state?.bind((message) => bound.post(message));
      if (pendingPayload !== undefined)
        bound.post(pendingPayload, pendingTransfer);
      pendingPayload = undefined;
      pendingTransfer = [];
      frame.setAttribute('data-file-drag-ready', '');
      reportVisibility();
      frame.dispatchEvent(
        new CustomEvent('relic:frame-ready', { bubbles: true })
      );
    },
  });
  channel.onState((state) => {
    if (state !== 'revoked') return;
    frame.removeAttribute('data-file-drag-ready');
    pendingPayload = undefined;
    pendingTransfer = [];
  });
  const onLoad = (): void => {
    frame.dispatchEvent(
      new CustomEvent('relic:frame-navigation', { bubbles: true })
    );
  };
  frame.addEventListener('load', onLoad);

  return {
    frame,
    mount,
    linkConfirm: linkBar.element,
    linkRemembered: linkBar.remembered,
    post,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      frame.removeAttribute('data-file-drag-ready');
      pendingPayload = undefined;
      pendingTransfer = [];
      visibility?.disconnect();
      channel.dispose();
      state?.dispose();
      frame.removeEventListener('load', onLoad);
    },
    annotate: (marks, anchors) =>
      post({ type: 'relic:annotate', marks, anchors }),
    setScroll: (position: ScrollPosition) =>
      post({ type: 'relic:set-scroll', ...position }),
    revealChange: (changeId: string, top: number) =>
      post({ type: 'relic:reveal-change', changeId, top }),
  };
}

/**
 * A component's payload, or nothing when routing could not compile it.
 *
 * Routing already transpiled the component and carried the text on the view,
 * so rendering never touches the compiler. The service origin never executes
 * relic content: the transform is a text-to-text rewrite, and only its output
 * string is posted. The frame turns that string back into running code by
 * importing it as a module. React is bundled into the inlined frame script
 * because the opaque origin cannot fetch same-origin assets or any remote
 * dependency.
 */
function jsxPayload(view: ReadyView): RenderPayload | undefined {
  if (view.componentModule === undefined) return undefined;
  const folder = view.folder;
  return folder
    ? {
        type: 'relic:render-jsx',
        code: rewriteLocation(view.componentModule),
        page: framePage(folder),
      }
    : { type: 'relic:render-jsx', code: view.componentModule };
}

function payloadFor(view: ReadyView): RenderPayload | undefined {
  return view.route === 'sandboxed-jsx'
    ? jsxPayload(view)
    : { type: 'relic:render', html: decodeText(documentBytes(view)) };
}

/** HTML renders on the usercontent origin and nowhere else. */
export function renderSandboxedHtml(
  view: ReadyView,
  usercontentOrigin: string,
  state?: FrameStateHost
): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'doc doc-html';
  const text = decodeText(documentBytes(view));
  const folder = view.folder;
  const mount = (html: string): void => {
    const handle = sandboxFrame(
      view,
      usercontentOrigin,
      {
        type: 'relic:render',
        html,
        ...(folder ? { page: framePage(folder) } : {}),
      },
      undefined,
      [],
      undefined,
      undefined,
      state
    );
    wrapper.append(handle.linkRemembered, handle.linkConfirm, handle.mount);
  };
  if (!folder) {
    mount(text);
    return wrapper;
  }
  // The frame cannot fetch, so a folder page's pictures and stylesheets are
  // written into it from the folder before it is shown.
  const notFetched = (): HTMLElement =>
    notice(
      'Some files this page uses are not loaded here. Its links to files in this folder still open.'
    );
  void inlineFolderReferences(text, folder).then(
    (result) => {
      if (result.unresolved > 0) wrapper.appendChild(notFetched());
      mount(result.html);
    },
    () => {
      wrapper.appendChild(notFetched());
      mount(text);
    }
  );
  return wrapper;
}

/**
 * A component renders on the usercontent origin and nowhere else, exactly
 * like HTML, but what crosses the frame boundary is different: routing already
 * transpiled the source, and the frame receives that text as it was checked.
 */
export function renderSandboxedJsx(
  view: ReadyView,
  usercontentOrigin: string,
  state?: FrameStateHost
): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'doc doc-jsx';

  const payload = jsxPayload(view);
  if (payload === undefined) {
    // Routing compiles every component before it reaches here, so this is
    // reached only when markup wears a component's name and does not
    // transpile. Source view is the honest fallback: it shows exactly what was
    // published without running it.
    wrapper.appendChild(
      notice(
        'This file is named like a React component, but its contents do not ' +
          'compile as one. It is shown as source.'
      )
    );
    wrapper.appendChild(renderCodeView(view));
    return wrapper;
  }

  const handle = sandboxFrame(
    view,
    usercontentOrigin,
    payload,
    undefined,
    [],
    undefined,
    undefined,
    state
  );
  wrapper.append(handle.linkRemembered, handle.linkConfirm, handle.mount);
  return wrapper;
}

function renderDownloadView(view: ReadyView): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'doc doc-download';

  const card = document.createElement('div');
  card.className = 'card';

  const name = document.createElement('div');
  name.className = 'card-title';
  name.textContent = view.filename.length > 0 ? view.filename : 'Untitled';

  const meta = document.createElement('div');
  meta.className = 'card-meta';
  meta.textContent = `${view.declaredMimetype} · ${formatBytes(view.content.size)}`;

  const action = button('Download', ICONS.download, () =>
    downloadContent(view)
  );
  action.classList.add('primary');

  const note = document.createElement('p');
  note.className = 'card-note';
  note.textContent =
    'This kind of file is not displayed in the browser. It has already been ' +
    'decrypted here, so downloading it does not contact the service again.';

  card.append(name, meta, action, note);
  wrapper.appendChild(card);
  return wrapper;
}

export function renderPdfView(view: ReadyView): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'doc doc-pdf';

  const loading = document.createElement('div');
  loading.className = 'pdf-status-card';
  const headline = document.createElement('p');
  headline.className = 'pdf-status-title';
  headline.textContent = 'Loading PDF document';
  const detail = document.createElement('p');
  detail.className = 'thread-note';
  detail.textContent =
    'Loading the PDF renderer. It is loaded on demand so other documents do not pay for it.';
  loading.append(headline, detail);
  wrapper.appendChild(loading);
  let cleanedUp = false;
  let disposePdf: (() => void) | undefined;
  wrapper.addEventListener(
    'cleanup',
    () => {
      cleanedUp = true;
      disposePdf?.();
    },
    { once: true }
  );

  void import('./pdf.ts')
    .then(async ({ mountPdf }) => {
      if (cleanedUp || wrapper.isConnected === false) return;
      disposePdf = await mountPdf(wrapper, view.content, view.filename);
      if (cleanedUp || !wrapper.isConnected) disposePdf();
    })
    .catch(() => {
      if (cleanedUp || wrapper.isConnected === false) return;
      const win =
        wrapper.ownerDocument?.defaultView ??
        (typeof window !== 'undefined' ? window : undefined);
      const EventCtor =
        win?.CustomEvent ??
        (typeof CustomEvent === 'function' ? CustomEvent : undefined);
      const event = EventCtor
        ? new EventCtor('relic:render-state', {
            detail: 'error',
            bubbles: true,
          })
        : ({
            type: 'relic:render-state',
            detail: 'error',
            bubbles: true,
          } as unknown as Event);
      wrapper.dispatchEvent(event);
      loading.replaceChildren();
      const errTitle = document.createElement('p');
      errTitle.className = 'pdf-status-title';
      errTitle.textContent = 'Could not load PDF renderer';
      const errDetail = document.createElement('p');
      errDetail.className = 'thread-note';
      errDetail.textContent =
        'The viewer could not load the PDF rendering component. Check your connection and try again.';
      loading.append(errTitle, errDetail);
    });

  return wrapper;
}

export function renderMediaView(view: ReadyView): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'doc doc-media';

  // The blob's type comes from its bytes, never the declaration (viewer.md 1.6).
  const blob = view.content.blob(sniffMediaType(view.content.head));
  const blobUrl = URL.createObjectURL(blob);

  let revoked = false;
  const revoke = (): void => {
    if (!revoked) {
      revoked = true;
      URL.revokeObjectURL(blobUrl);
    }
  };

  wrapper.addEventListener('cleanup', revoke);

  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('unload', revoke, { once: true });
  }

  if (
    typeof MutationObserver !== 'undefined' &&
    typeof document !== 'undefined' &&
    document.body
  ) {
    const observer = new MutationObserver(() => {
      if (document.contains && !document.contains(wrapper)) {
        observer.disconnect();
        revoke();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  const isAudio = isAudioMedia(view.declaredMimetype, view.filename);

  let player: HTMLVideoElement | HTMLAudioElement;
  if (isAudio) {
    const audio = document.createElement('audio');
    audio.className = 'media-player media-audio relic-media';
    audio.preload = 'metadata';
    audio.setAttribute('preload', 'metadata');
    audio.src = blobUrl;
    player = audio;
  } else {
    const video = document.createElement('video');
    video.className = 'media-player media-video relic-media';
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.preload = 'metadata';
    video.setAttribute('preload', 'metadata');
    video.src = blobUrl;
    player = video;
  }

  const customPlayer = createMediaPlayer(player, {
    isAudio,
    filename: view.filename,
  });

  if (customPlayer.audioCard) {
    wrapper.appendChild(customPlayer.audioCard);
  }
  wrapper.appendChild(customPlayer.stage);
  wrapper.addEventListener('cleanup', () => customPlayer.destroy());
  const strip = document.createElement('div');
  strip.className = 'media-meta-strip';

  const info = document.createElement('div');
  info.className = 'media-meta-info';

  const name = document.createElement('span');
  name.className = 'media-meta-name';
  name.textContent = view.filename.length > 0 ? view.filename : 'Untitled';

  const details = document.createElement('span');
  details.className = 'media-meta-details';
  details.textContent = `${view.declaredMimetype} · ${formatBytes(view.content.size)}`;

  info.append(name, details);

  const downloadBtn = button('Download', ICONS.download, () =>
    downloadContent(view)
  );

  strip.append(info, downloadBtn);
  wrapper.appendChild(strip);

  return wrapper;
}

/** Relay readiness only when the document watchdog accepts this state. */
export function reportDocumentState(
  root: HTMLElement,
  onState: (state: DocumentStateMessage) => void,
  state: DocumentStateMessage
): void {
  if (state.state !== 'ready') {
    onState(state);
    return;
  }
  let accepted = false;
  const onRepaint = (event: Event): void => {
    if (event.target === root) accepted = true;
  };
  root.addEventListener('relic-repaint', onRepaint);
  try {
    onState(state);
  } finally {
    root.removeEventListener('relic-repaint', onRepaint);
  }
  if (accepted) {
    // A durable marker beside the event, for anything that mounts after the
    // event has already fired and would otherwise wait for it forever.
    root.dataset['renderState'] = 'ready';
    root.dispatchEvent(
      new CustomEvent('relic:render-state', {
        detail: 'ready',
        bubbles: true,
      })
    );
  }
}

export function buildCurrentStage(
  view: ReadyView,
  usercontentOrigin: string,
  options: {
    comparisonNotice?: boolean;
    frameState?: FrameStateHost | undefined;
  } = {}
): HTMLElement {
  const main = document.createElement('main');
  main.className = `stage stage-${view.route}`;

  if (options.comparisonNotice !== false) {
    const unprompted = unpromptedComparisonNotice(view);
    if (unprompted) {
      main.appendChild(notice(unprompted));
    }
  }
  if (view.downgradeNotice !== undefined) {
    main.appendChild(notice(view.downgradeNotice));
  }

  if (
    view.content.size > DOCUMENT_RENDER_LIMIT_BYTES &&
    ['code', 'markdown', 'sandboxed-html', 'sandboxed-jsx'].includes(view.route)
  ) {
    const source = document.createElement('section');
    main.appendChild(source);
    mountTextWindow(source, view.content);
    return main;
  }

  switch (view.route) {
    case 'markdown':
      main.appendChild(
        renderMarkdownSource(
          decodeText(documentBytes(view)),
          view.filename,
          view.folder
        )
      );
      break;
    case 'code': {
      const kind = structuredKindFor(view.filename, view.declaredMimetype);
      main.appendChild(
        kind === undefined
          ? renderCodeView(view)
          : renderStructuredView(view, kind)
      );
      break;
    }
    case 'notebook':
      main.appendChild(renderStructuredView(view, 'notebook'));
      break;
    case 'image':
      main.appendChild(renderImageView(view));
      break;
    case 'media':
      main.appendChild(renderMediaView(view));
      break;
    case 'otio': {
      const root = document.createElement('section');
      root.className = 'otio-view';
      root.textContent = 'Loading OTIO';
      main.appendChild(root);
      void import('./otio-view.ts')
        .then(({ mountOtioView }) =>
          mountOtioView(root, {
            content: view.content,
            revision: view.version,
          })
        )
        .catch(() => {
          if (root.dataset['disposed'] === 'true') return;
          root.textContent = 'OTIO could not be loaded.';
          root.dataset['ready'] = 'error';
        });
      break;
    }
    case 'model': {
      const root = document.createElement('section');
      root.className = 'model-view';
      root.textContent = 'Loading 3D model';
      main.appendChild(root);
      const moduleUrl = '/assets/model-view.js';
      let dispose: (() => void) | undefined;
      const observer = new MutationObserver(() => {
        if (!root.isConnected) {
          observer.disconnect();
          dispose?.();
          root.dataset['disposed'] = 'true';
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      void import(moduleUrl)
        .then((module: { mountModelView: typeof mountModelView }) => {
          if (root.dataset['disposed'] === 'true') return;
          // Routing validated the format; sniffing again could overrule it.
          if (!view.modelFormat) throw new Error('Unrecognized model');
          dispose = module.mountModelView(root, view.modelFormat, view.content);
        })
        .catch(() => {
          if (root.dataset['disposed'] === 'true') return;
          root.textContent =
            'The 3D model could not be loaded. You can still download the original file.';
          root.dispatchEvent(
            new CustomEvent('relic:render-state', {
              bubbles: true,
              detail: 'error',
            })
          );
        });
      break;
    }
    case 'sandboxed-html':
      main.appendChild(
        renderSandboxedHtml(view, usercontentOrigin, options.frameState)
      );
      break;
    case 'sandboxed-jsx':
      if (view.folder)
        main.appendChild(
          notice(
            'Files this page uses are not loaded here. Its links to files in this folder still open.'
          )
        );
      main.appendChild(
        renderSandboxedJsx(view, usercontentOrigin, options.frameState)
      );
      break;
    case 'pdf':
      main.appendChild(renderPdfView(view));
      break;
    case 'spreadsheet': {
      const root = document.createElement('section');
      root.textContent = 'Loading spreadsheet';
      main.appendChild(root);
      void import('./spreadsheet-view.ts')
        .then(({ renderSpreadsheetRoute }) => {
          if (root.isConnected)
            renderSpreadsheetRoute(root, view, () => downloadContent(view));
        })
        .catch(() => {
          if (!root.isConnected) return;
          root.replaceChildren(
            notice(
              'This spreadsheet could not be shown. Download it to inspect it.'
            ),
            renderDownloadView(view)
          );
          root.dispatchEvent(
            new CustomEvent('relic:render-state', {
              bubbles: true,
              detail: 'error',
            })
          );
        });
      break;
    }
    case 'sandboxed-document': {
      if (view.documentKind === 'docx') {
        const root = document.createElement('div');
        root.className = 'doc doc-document';
        root.textContent = 'Loading document';
        main.appendChild(root);
        void Promise.all([
          import('./document-route.ts'),
          import('./document-payload-docx.ts'),
        ])
          .then(([{ mountDocumentRoute }, { selectDocxParts }]) =>
            mountDocumentRoute(
              root,
              view.content,
              'docx',
              selectDocxParts,
              (payload, transfer, onState) =>
                sandboxFrame(
                  view,
                  usercontentOrigin,
                  payload,
                  undefined,
                  transfer,
                  (state) => reportDocumentState(root, onState, state)
                ),
              () => downloadContent(view)
            )
          )
          .catch(() => {
            if (!root.isConnected) return;
            root.replaceChildren(
              notice('This document could not be shown.'),
              renderDownloadView(view)
            );
            root.dispatchEvent(
              new CustomEvent('relic:render-state', {
                detail: 'error',
                bubbles: true,
              })
            );
          });
        break;
      }
      if (view.documentKind !== 'epub') {
        main.appendChild(
          notice(
            'The viewer cannot show this file yet. Download it to inspect it.'
          )
        );
        main.appendChild(renderDownloadView(view));
        break;
      }
      const root = document.createElement('div');
      root.className = 'doc doc-html';
      main.appendChild(root);
      void Promise.all([
        import('./document-route.ts'),
        import('@relic/format/epub-package'),
      ])
        .then(([route, epub]) =>
          route.mountDocumentRoute(
            root,
            view.content,
            'epub',
            epub.readEpubPackage,
            (payload, transfer, onState) =>
              sandboxFrame(
                view,
                usercontentOrigin,
                payload,
                undefined,
                transfer,
                onState
              ),
            () => downloadContent(view)
          )
        )
        .catch(() => {
          if (!root.isConnected) return;
          root.replaceChildren(renderDownloadView(view));
          root.dispatchEvent(
            new CustomEvent('relic:render-state', {
              detail: 'error',
              bubbles: true,
            })
          );
        });
      break;
    }
    default:
      main.appendChild(renderDownloadView(view));
      break;
  }

  return main;
}

function lineNumbers(
  start: number | undefined,
  count: number,
  displayedLines: number
): string {
  let value = '';
  for (let index = 0; index < displayedLines; index++) {
    if (index > 0) value += '\n';
    if (start !== undefined && index < count) value += String(start + index);
  }
  return value;
}

function appendDiffText(body: HTMLElement, part: TextDiffPart): void {
  if (part.segments === undefined) {
    body.textContent = part.value;
    return;
  }

  for (const segment of part.segments) {
    const span = document.createElement('span');
    span.className =
      segment.kind === 'unchanged' ? '' : `diff-inline-${segment.kind}`;
    span.textContent = segment.text;
    body.appendChild(span);
  }
}

function noChanges(summary: string): HTMLElement {
  const empty = document.createElement('div');
  empty.className = 'diff-empty';
  empty.setAttribute('role', 'status');
  const headline = document.createElement('strong');
  headline.textContent = 'No changes';
  const detail = document.createElement('span');
  detail.textContent = summary;
  empty.append(headline, detail);
  return empty;
}

/**
 * The line comparison, now scoped to code.
 *
 * Markdown, HTML and JSX all used to arrive here and be compared as source
 * text. That is a text diff of markup, which is not a visual diff of anything
 * a reader looks at, so each of them now compares as it renders. Code stays,
 * because for code the source is what a reader sees.
 */
export function renderCodeComparison(
  current: ReadyView,
  historical: ReadyView
): HTMLElement {
  const wrapper = document.createElement('section');
  wrapper.className = 'diff-view diff-view-code';
  if (
    current.content.size > MAX_DIFF_BYTES ||
    historical.content.size > MAX_DIFF_BYTES
  ) {
    wrapper.appendChild(
      notice(
        `This version is larger than the ${DIFF_LIMIT_LABEL} comparison limit.`
      )
    );
    return wrapper;
  }

  const result = createTextDiff(
    decodeText(documentBytes(historical)),
    decodeText(documentBytes(current))
  );
  const summary = document.createElement('div');
  summary.className = 'diff-summary';
  const label = document.createElement('strong');
  label.textContent = 'Code comparison';
  const counts = document.createElement('span');
  counts.textContent = result.summary;
  summary.append(label, counts);
  wrapper.appendChild(summary);

  if (!result.changed) {
    wrapper.appendChild(noChanges(result.summary));
    return wrapper;
  }

  const changes = document.createElement('div');
  changes.className = 'diff-changes';
  changes.setAttribute(
    'aria-label',
    `Changes from version ${historical.version} to version ${current.version}`
  );

  for (const part of result.parts) {
    const row = document.createElement('div');
    row.className = `diff-part diff-part-${part.kind}`;
    row.setAttribute(
      'aria-label',
      part.kind === 'unchanged'
        ? 'Unchanged lines'
        : `${part.kind === 'added' ? 'Added' : 'Removed'} lines`
    );

    const displayedLines = Math.max(part.beforeLines, part.currentLines);
    const beforeNumbers = document.createElement('pre');
    beforeNumbers.className = 'diff-gutter diff-gutter-before';
    beforeNumbers.setAttribute('aria-hidden', 'true');
    beforeNumbers.textContent = lineNumbers(
      part.beforeStart,
      part.beforeLines,
      displayedLines
    );

    const currentNumbers = document.createElement('pre');
    currentNumbers.className = 'diff-gutter diff-gutter-current';
    currentNumbers.setAttribute('aria-hidden', 'true');
    currentNumbers.textContent = lineNumbers(
      part.currentStart,
      part.currentLines,
      displayedLines
    );

    const body = document.createElement('pre');
    body.className = 'diff-body';
    appendDiffText(body, part);

    row.append(beforeNumbers, currentNumbers, body);
    changes.appendChild(row);
  }

  wrapper.appendChild(changes);
  return wrapper;
}

/**
 * What a reader sees changed, in rendered terms rather than source terms.
 *
 * `more` counts the changes the list does not carry. They are named by one row
 * at the end and reached through change navigation, so that row is text and
 * not a control: a row that looked pressable and did nothing would be false.
 */
export function renderChangeList(
  changes: readonly RenderedChange[],
  onJump?: (index: number) => void,
  more = 0,
  moreCopy: (n: number) => string = moreChangesCopy
): HTMLElement {
  const list = document.createElement('ul');
  list.className = 'diff-change-list';

  for (const change of changes) {
    const item = document.createElement('li');
    item.className = `diff-change diff-change-${change.kind}`;
    // A row that names a change and cannot take you to it is a description
    // of a search the reader still has to run.
    if (onJump !== undefined && change.jumpIndex !== undefined) {
      const index = change.jumpIndex;
      item.classList.add('is-linked');
      item.tabIndex = 0;
      item.setAttribute('role', 'button');
      item.addEventListener('click', () => onJump(index));
      item.addEventListener('keydown', (event: KeyboardEvent) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onJump(index);
      });
    }

    const kind = document.createElement('span');
    kind.className = 'diff-change-kind';
    kind.textContent = change.kind;

    const what = document.createElement('span');
    what.className = 'diff-change-what';
    what.textContent = change.label;

    const detail = document.createElement('span');
    detail.className =
      change.kind === 'changed' && change.segments !== undefined
        ? 'diff-change-detail diff-change-words'
        : 'diff-change-detail';
    appendChangeDetail(detail, change);

    item.append(kind, what, detail);
    list.appendChild(item);
  }

  if (more > 0) {
    const row = document.createElement('li');
    row.className = 'diff-change-more';
    row.textContent = moreCopy(more);
    list.appendChild(row);
  }
  return list;
}

/**
 * The words of one change, as its row quotes them.
 *
 * A changed row with word segments reads as one sentence: unchanged words as
 * text, removed words in `del`, added words in `ins`, in the order the document
 * reads them. A changed row without segments keeps two lines, the old text and
 * the new. Every piece is its own element, isolated for bidi, so a control or
 * bidi character in one piece cannot reorder the words beside it. Each piece is
 * shown escaped, as the JSON and spreadsheet views show their text. Rendered
 * text reaches the DOM as text nodes or as the text of a mark, never as markup.
 */
function appendChangeDetail(detail: HTMLElement, change: RenderedChange): void {
  if (change.kind === 'changed' && change.segments !== undefined) {
    for (const segment of mergeSegments(
      change.segments.before,
      change.segments.after
    )) {
      let tag = 'bdi';
      if (segment.kind === 'removed') tag = 'del';
      else if (segment.kind === 'added') tag = 'ins';
      const run = document.createElement(tag);
      run.textContent = visibleText(segment.text);
      detail.appendChild(run);
    }
    return;
  }
  if (change.kind === 'changed') {
    const before = document.createElement('del');
    before.textContent = visibleText(change.before);
    const after = document.createElement('ins');
    after.textContent = visibleText(change.after);
    detail.append(before, after);
    return;
  }
  const shown = change.kind === 'added' ? change.after : change.before;
  detail.textContent = visibleText(shown);
}

/**
 * The two sides of a changed row, in the order the document reads them.
 *
 * Each side keeps its unchanged words and marks only its own changes. Walking
 * the two in step rebuilds the sequence that was compared: a removal comes from
 * the before side, an addition from the after side, and an unchanged run is
 * taken once.
 */
function mergeSegments(
  before: readonly DiffSegment[],
  after: readonly DiffSegment[]
): DiffSegment[] {
  const merged: DiffSegment[] = [];
  let b = 0;
  let a = 0;
  while (b < before.length || a < after.length) {
    const removal = before[b];
    const addition = after[a];
    if (removal?.kind === 'removed') {
      merged.push(removal);
      b += 1;
    } else if (addition?.kind === 'added') {
      merged.push(addition);
      a += 1;
    } else {
      // Both sides stand on the same unchanged run, or one side has ended.
      const same = removal ?? addition;
      if (same === undefined) break;
      merged.push({ kind: 'unchanged', text: same.text });
      if (removal !== undefined) b += 1;
      if (addition !== undefined) a += 1;
    }
  }
  return merged;
}

function moreChangesCopy(count: number): string {
  const noun = count === 1 ? 'change' : 'changes';
  return `${count} more ${noun}. Use Next change to reach them.`;
}

/** Where a jumped-to change is placed in the pane, in CSS pixels. */
export const CHANGE_JUMP_TOP = 120;

/**
 * Which pane holds a change.
 *
 * Its own function because getting it wrong is silent: a removal exists only
 * in the older version, and asking the newer pane for it finds nothing,
 * changes nothing, and reports success. A named seam is testable; a ternary
 * inside a callback was not.
 */
export function paneForJump<T>(jump: ChangeJump, before: T, after: T): T {
  return jump.side === 'before' ? before : after;
}

/**
 * Previous, next, and where you are.
 *
 * The position is stated rather than implied, because "next" with no count
 * leaves a reader unable to tell a document with two changes from one with
 * forty, and unable to tell when they have seen them all. Wrapping is
 * deliberate for the same reason the count is: the reader can keep pressing
 * and will not be silently stuck at an end.
 */
export function buildChangeNav(deps: {
  reveal: (jump: ChangeJump, top: number) => boolean;
}): ChangeNav {
  const element = document.createElement('div');
  element.className = 'compare-nav';
  let jumps: ArrayLike<ChangeJump> = [];
  let emptyNote = 'No changes';
  let at = -1;
  /**
   * Whether the comparison has been computed yet.
   *
   * Separate from an empty list, because "there are no changes" and "nobody
   * has looked yet" are different claims and the second one was being made
   * as the first: a comparison said No changes for the seconds before its
   * own diff landed, and for the whole of a comparison whose frames never
   * reported at all.
   */
  let counted = false;

  const position = document.createElement('span');
  position.className = 'compare-nav-position';
  // Polite: a reader moving through changes with the keyboard is told where
  // they landed, and never interrupted mid sentence to hear it.
  position.setAttribute('aria-live', 'polite');

  const show = (): void => {
    position.textContent = !counted
      ? 'Comparing'
      : jumps.length === 0
        ? emptyNote
        : at < 0
          ? `${jumps.length} ${jumps.length === 1 ? 'change' : 'changes'}`
          : `Change ${at + 1} of ${jumps.length}`;
    for (const control of [previous, next]) {
      control.disabled = jumps.length === 0;
    }
  };

  const goTo = (index: number): void => {
    if (jumps.length === 0) return;
    const wrapped = ((index % jumps.length) + jumps.length) % jumps.length;
    const target = jumps[wrapped];
    if (target === undefined) return;
    at = wrapped;
    deps.reveal(target, CHANGE_JUMP_TOP);
    show();
  };

  const step = (delta: 1 | -1): number | undefined => {
    if (jumps.length === 0) return undefined;
    // From nothing, forward means the first and backward means the last,
    // which is what a reader who has not started yet means by either.
    goTo(at < 0 ? (delta === 1 ? 0 : jumps.length - 1) : at + delta);
    return at;
  };

  const previous = button('Previous change', ICONS.chevron, () => step(-1));
  previous.classList.add('compare-nav-previous');
  const next = button('Next change', ICONS.chevron, () => step(1));
  next.classList.add('compare-nav-next');
  element.append(previous, position, next);
  show();

  return {
    element,
    setJumps: (value, note) => {
      jumps = value;
      emptyNote = note ?? 'No changes';
      at = -1;
      counted = true;
      show();
    },
    step,
    goTo,
  };
}

/** Paired changed node nearest the top of one same-origin pane. */
function paneScrollLandmark(pane: HTMLElement) {
  if (typeof pane.getBoundingClientRect !== 'function') return undefined;
  return nearestScrollLandmark(pane, pane.getBoundingClientRect().top);
}

/** Align one same-origin pane on the exact paired node, when it has it. */
function applyPaneScrollLandmark(
  pane: HTMLElement,
  landmark: NonNullable<ReturnType<typeof paneScrollLandmark>>
): boolean {
  if (typeof pane.getBoundingClientRect !== 'function') return false;
  const delta = landmarkScrollDelta(
    pane,
    landmark,
    pane.getBoundingClientRect().top
  );
  if (delta === null) return false;
  const travel = pane.scrollHeight - pane.clientHeight;
  if (!(travel > 0)) return true;
  const exactTarget = pane.scrollTop + delta;
  // Near either end the requested viewport top can be physically impossible.
  // Returning false chooses the proportional fallback, which preserves the
  // invariant that both documents still meet at their start and end.
  if (exactTarget < 0 || exactTarget > travel) return false;
  const target = Math.round(exactTarget);
  if (Math.abs(pane.scrollTop - target) > 1) pane.scrollTop = target;
  return true;
}

/** How long to wait for a frame that renders nothing at all. */
const TREE_TIMEOUT_MS = 6000;

/**
 * A markdown pane, rendered here rather than in a frame.
 *
 * Markdown renders on the service origin because `renderMarkdown` escapes
 * before it emits markup and its element and attribute set is fixed by the
 * viewer, so nothing in the source can become an element. That means both
 * versions are ordinary DOM on this origin, and the comparison needs no frame
 * and no protocol.
 */
function markdownPane(view: ReadyView): ComparisonPane<TreeNode> {
  const prose = document.createElement('article');
  prose.className = 'prose';
  prose.innerHTML = renderMarkdown(decodeText(documentBytes(view)));
  return {
    element: prose,
    snapshot: Promise.resolve(captureTree(prose)),
    annotate: (marks, anchors) => {
      applyMarks(prose, marks);
      // Second, because the first call clears authored ids before painting
      // its own and would take these with it.
      applyAnchors(prose, anchors);
    },
    revealChange: (changeId, top) => revealChangeIn(prose, changeId, top),
  };
}

/**
 * The nearest box that actually scrolls this node.
 *
 * Asked of the layout rather than assumed, because the element a pane hands
 * over is its content and not the box around it: a markdown pane is an
 * article inside the scrolling column. Writing `scrollTop` on the article
 * lit the right paragraph and moved nothing, which is the shape of defect
 * only a browser shows.
 */
function scrollerFor(node: HTMLElement): HTMLElement | undefined {
  let walk: HTMLElement | null = node.parentElement ?? null;
  while (walk !== null) {
    if (walk.scrollHeight - walk.clientHeight > 1) return walk;
    walk = walk.parentElement ?? null;
  }
  return undefined;
}

/**
 * Scroll a same-origin pane so one change sits at `top`.
 *
 * Never the window: the comparison stage clips and each side scrolls
 * independently, which is the whole reason the two are synced rather than
 * sharing one scrollbar.
 */
export function revealChangeIn(
  pane: HTMLElement,
  changeId: string,
  top: number
): boolean {
  // Cleared before the lookup, and on every pane the stop is offered to,
  // because a light left standing in the other pane means two nodes both
  // claim to be the one the reader was sent to.
  for (const lit of pane.querySelectorAll('.is-current-change')) {
    lit.classList.remove('is-current-change');
  }
  const node = pane.querySelector<HTMLElement>(
    `[data-relic-change-id="${changeId}"]`
  );
  if (node === null) return false;
  // The element a pane hands over is its content, not the box that scrolls
  // it: a markdown pane is an article inside a scrolling column. Writing
  // `scrollTop` on the article lit the right paragraph and moved nothing,
  // which is the shape of defect only a browser shows.
  const scroller = scrollerFor(node) ?? pane;
  if (
    typeof node.getBoundingClientRect !== 'function' ||
    typeof scroller.getBoundingClientRect !== 'function'
  ) {
    return false;
  }
  const offset =
    node.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  const travel = scroller.scrollHeight - scroller.clientHeight;
  const target = Math.max(
    0,
    Math.min(scroller.scrollTop + offset - top, travel)
  );
  scroller.scrollTop = Math.round(target);
  // Lit as well as scrolled to. A reader taken to the eighth change in a
  // document with forty marked nodes cannot tell which one they were sent
  // to from position alone.
  node.classList.add('is-current-change');
  return true;
}

/**
 * A pane whose content is a page or a component, so it renders in its own
 * network-denied frame.
 *
 * Two frames rather than two renders in one: each keeps the single-render
 * guarantee it already had. The parent cannot read a frame's DOM, because the
 * render frame is an opaque origin, so the frame reports its own rendered
 * structure and the parent posts back marks that carry no content.
 */
function framePane(
  view: ReadyView,
  usercontentOrigin: string
): ComparisonPane<TreeNode> {
  const payload = payloadFor(view);
  if (payload === undefined) {
    return {
      element: notice(
        `Version ${view.version} is named like a React component and does ` +
          'not compile as one, so it cannot be rendered for comparison.'
      ),
      // Never settles. The comparison's own timeout is what reports it.
      snapshot: Promise.withResolvers<TreeNode | null>().promise,
      annotate: () => {},
    };
  }

  const { promise: snapshot, resolve: settle } =
    Promise.withResolvers<TreeNode | null>();
  const host = document.createElement('div');
  host.className = 'frame-pane-host';
  const handle = sandboxFrame(view, usercontentOrigin, payload, (reported) =>
    settle(reported)
  );
  host.append(handle.linkRemembered, handle.linkConfirm, handle.mount);
  return {
    element: host,
    snapshot,
    annotate: handle.annotate,
    setScroll: handle.setScroll,
    revealChange: (changeId, top) => {
      handle.revealChange(changeId, top);
      // Posted rather than answered: the frame is the only side that knows
      // whether it has the node, and a message cannot return. The caller
      // treats a framed pane as able to try, which is true.
      return true;
    },
  };
}

/**
 * The layout, labels and swipe of one comparison, around two panes the caller
 * has built.
 *
 * The caller knows what is in each pane. This builds only what a reader uses
 * to move between them, so every class lays out the same way.
 */
export function buildCompareStage(o: CompareStageOptions): CompareStage {
  const stage = document.createElement('div');
  stage.className = 'compare-stage';
  // Side by side, whatever the class. These are documents people read, and
  // reading two of them at once is what the pane pair is for; the swipe answers
  // "did the pixels move", which is a narrower question and one press away. A
  // remembered choice beats this default.
  stage.dataset['layout'] = readCompareLayout() ?? 'split';
  stage.style.setProperty('--split', '50%');

  const beforePane = document.createElement('div');
  beforePane.className = 'compare-pane compare-pane-before';
  beforePane.appendChild(o.before);

  const afterPane = document.createElement('div');
  afterPane.className = 'compare-pane compare-pane-current';
  afterPane.appendChild(o.after);

  const beforeLabel = document.createElement('span');
  beforeLabel.className = 'compare-label compare-label-before';
  beforeLabel.textContent =
    o.historical.version === o.historical.currentVersion
      ? `Version ${o.historical.version}, current`
      : `Version ${o.historical.version}`;
  const afterLabel = document.createElement('span');
  afterLabel.className = 'compare-label compare-label-current';
  afterLabel.textContent =
    o.current.version === o.current.currentVersion
      ? `Version ${o.current.version}, current`
      : `Version ${o.current.version}`;
  const divider = document.createElement('span');
  divider.className = 'compare-divider';
  divider.setAttribute('aria-hidden', 'true');
  stage.append(beforePane, afterPane, beforeLabel, afterLabel, divider);

  const controls = document.createElement('div');
  controls.className = 'compare-controls';

  const swipeControl = document.createElement('label');
  swipeControl.className = 'compare-swipe';
  const swipeText = document.createElement('span');
  const swipeLabel = `Reveal version ${o.current.version} over version ${o.historical.version}`;
  swipeText.textContent = swipeLabel;
  const slider = document.createElement('input');
  slider.type = 'range';
  slider.min = '0';
  slider.max = '100';
  slider.value = '50';
  slider.setAttribute('aria-label', swipeLabel);
  slider.addEventListener('input', () => {
    stage.style.setProperty('--split', `${slider.value}%`);
  });
  swipeControl.append(swipeText, slider);

  const layout = document.createElement('div');
  layout.className = 'compare-layout';
  const buttons: HTMLButtonElement[] = [];
  const setLayout = (next: 'swipe' | 'split'): void => {
    stage.dataset['layout'] = next;
    for (const candidate of buttons) {
      const active = candidate.dataset['layout'] === next;
      candidate.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    swipeControl.hidden = next !== 'swipe';
  };
  for (const [value, text, path] of [
    ['swipe', 'Swipe', ICONS.swipe],
    ['split', 'Side by side', ICONS.columns],
  ] as const) {
    const control = button(text, path, () => {
      setLayout(value);
      // Written only for a press, never for the initial paint, so opening a
      // comparison cannot quietly overwrite what the reader last chose.
      writeCompareLayout(value);
    });
    control.dataset['layout'] = value;
    buttons.push(control);
    layout.appendChild(control);
  }
  setLayout(stage.dataset['layout'] === 'split' ? 'split' : 'swipe');

  controls.append(layout, o.nav.element, swipeControl);
  return { stage, controls, beforePane, afterPane };
}

/**
 * Two versions side by side, with their changes listed beside them.
 *
 * What differs by class is the spec: how each side is read, how the two are
 * diffed, and what the copy says. What a reader does with them (swipe, move
 * through the changes, keep the panes in step) is the same for every class.
 */
export function renderPairedComparison<S>(
  spec: PairedComparisonSpec<S>,
  current: ReadyView,
  historical: ReadyView,
  onChanges?: (report: ChangeReport) => void
): HTMLElement {
  const wrapper = document.createElement('section');
  wrapper.className = `diff-view diff-view-${spec.mode}`;

  const summary = document.createElement('div');
  summary.className = 'diff-summary';
  const label = document.createElement('strong');
  label.textContent = spec.label;
  const counts = document.createElement('span');
  counts.textContent = 'Rendering both versions.';
  summary.append(label, counts);
  wrapper.appendChild(summary);

  const before = spec.pane(historical);
  const after = spec.pane(current);
  const result = document.createElement('div');
  result.className = 'diff-rendered-result';

  // Moving through the changes, rather than hunting for the outlines. A
  // comparison with forty marked nodes is a search problem without this, and
  // the reader is the one who has to solve it.
  const nav = buildChangeNav({
    reveal: (jumpTarget, top) => {
      // Offered to both. The pane that does not hold this stop clears its own
      // light and does nothing else, which is how the two stop disagreeing
      // about where the reader is.
      paneForJump(jumpTarget, after, before).revealChange?.(
        jumpTarget.changeId,
        top
      );
      const pane = paneForJump(jumpTarget, before, after);
      return pane.revealChange?.(jumpTarget.changeId, top) ?? false;
    },
  });

  const stage = buildCompareStage({
    before: before.element,
    after: after.element,
    current,
    historical,
    nav,
  });
  // The listeners live on the panes, so they go when the stage does.
  if (spec.sync === 'landmark') {
    syncScrollers([stage.beforePane, stage.afterPane], undefined, {
      read: paneScrollLandmark,
      apply: applyPaneScrollLandmark,
    });
  } else if (before.setScroll !== undefined && after.setScroll !== undefined) {
    syncFrameScrollers([
      {
        setScrollPosition: before.setScroll,
        addEventListener: (type, listener) =>
          before.element.addEventListener(type, listener),
        removeEventListener: (type, listener) =>
          before.element.removeEventListener(type, listener),
      },
      {
        setScrollPosition: after.setScroll,
        addEventListener: (type, listener) =>
          after.element.addEventListener(type, listener),
        removeEventListener: (type, listener) =>
          after.element.removeEventListener(type, listener),
      },
    ]);
  }
  wrapper.append(stage.controls, stage.stage, result);

  // The structural comparison is the annotation, and the two live renders are
  // the evidence. So a pane that never reports costs the outlines and the
  // change list, and leaves the reader everything a swipe can show.
  const { promise: timeout, resolve: giveUp } =
    Promise.withResolvers<undefined>();
  setTimeout(() => giveUp(undefined), spec.snapshotTimeoutMs);
  // What is compared and what is not. It sits with the changes when there is a
  // list, and in the result when there is none.
  const scope = spec.scope === undefined ? undefined : scopeLine(spec.scope);
  void Promise.race([
    Promise.all([before.snapshot, after.snapshot]),
    timeout,
  ]).then((snapshots) => {
    if (typeof document === 'undefined') return;
    const beforeSnapshot = snapshots?.[0] ?? null;
    const afterSnapshot = snapshots?.[1] ?? null;
    if (beforeSnapshot === null || afterSnapshot === null) {
      counts.textContent =
        (beforeSnapshot === null ? before : after).failure?.() ??
        spec.unavailable;
      result.replaceChildren(...(scope === undefined ? [] : [scope]));
      return;
    }
    const diff = spec.diff(beforeSnapshot, afterSnapshot, nav.goTo);
    if ('unavailable' in diff) {
      counts.textContent = diff.unavailable;
      result.replaceChildren(...(scope === undefined ? [] : [scope]));
      return;
    }
    counts.textContent = diff.summary;
    before.annotate(diff.removedMarks, diff.beforeAnchors);
    after.annotate(diff.addedMarks, diff.afterAnchors);
    nav.setJumps(diff.jumps);
    const preface = prefaceFor(scope, diff.preface);
    if (onChanges !== undefined) {
      onChanges({
        changes: diff.changes,
        total: diff.total,
        summary: diff.summary,
        onJump: nav.goTo,
        ...(preface === undefined ? {} : { preface }),
      });
      return;
    }
    // With no sidebar, the same content goes in the result.
    const parts: HTMLElement[] = [];
    if (preface !== undefined) parts.push(preface);
    if (!diff.changed) {
      parts.push(noChanges(diff.summary));
    } else if (diff.changes.length > 0) {
      parts.push(
        renderChangeList(
          diff.changes,
          nav.goTo,
          diff.total - diff.changes.length
        )
      );
    }
    result.replaceChildren(...parts);
  });

  return wrapper;
}

/**
 * The rendered comparison of markdown and HTML, through the paired shell.
 *
 * Markdown renders on this origin, so its panes are ordinary DOM and keep in
 * step by their landmarks. A page or a component renders in its own frame and
 * reports its structure back, so its panes keep in step through the frame.
 */
export function renderRenderedComparison(
  current: ReadyView,
  historical: ReadyView,
  mode: 'markdown' | 'rendered',
  usercontentOrigin: string,
  onChanges?: (report: ChangeReport) => void
): HTMLElement {
  return renderPairedComparison<TreeNode>(
    {
      mode,
      label: 'Rendered comparison',
      snapshotTimeoutMs: TREE_TIMEOUT_MS,
      unavailable:
        'Both versions are shown. Relik could not read their rendered ' +
        'structure, so changes are not outlined.',
      sync: mode === 'markdown' ? 'landmark' : 'frame',
      pane: (view) =>
        mode === 'markdown'
          ? markdownPane(view)
          : framePane(view, usercontentOrigin),
      diff: (before, after) => {
        const diff = diffTrees(before, after);
        return { ...diff, total: diff.jumps.length };
      },
    },
    current,
    historical,
    onChanges
  );
}

function scopeLine(text: string): HTMLElement {
  const line = document.createElement('p');
  line.className = 'diff-scope';
  line.textContent = text;
  return line;
}

/** The scope line, then whatever preface the diff brings with it. */
function prefaceFor(
  scope: HTMLElement | undefined,
  preface: HTMLElement | undefined
): HTMLElement | undefined {
  if (scope === undefined) return preface;
  if (preface === undefined) return scope;
  const both = document.createElement('div');
  both.append(scope, preface);
  return both;
}

/** What the Changes sidebar shows under its count: the preface, then the list. */
export function changeSidebarContent(
  report: ChangeReport
): HTMLElement | undefined {
  const beyond = report.more;
  const more = beyond?.count ?? report.total - report.changes.length;
  const moreCopy =
    beyond === undefined ? undefined : (n: number): string => beyond.copy(n);
  const list =
    report.changes.length > 0 || more > 0
      ? renderChangeList(report.changes, report.onJump, more, moreCopy)
      : undefined;
  if (report.preface === undefined) return list;
  if (list === undefined) return report.preface;
  const content = document.createElement('div');
  content.append(report.preface, list);
  return content;
}

/**
 * The shell's services for the lazily loaded comparison modules, bound to this
 * viewer's usercontent origin. Those modules take them as a parameter and never
 * import this file.
 */
export function compareUiFor(usercontentOrigin: string): CompareUi {
  return {
    buildCompareStage,
    buildChangeNav,
    renderChangeList,
    notice,
    noChanges,
    renderSingleVersion: (view, reason) =>
      renderSingleVersion(view, usercontentOrigin, reason),
    documentFrame: (view, payload, transfer, onState, onBlocks) =>
      sandboxFrame(
        view,
        usercontentOrigin,
        payload,
        undefined,
        transfer,
        onState,
        onBlocks
      ),
    download: downloadContent,
  };
}

async function loadImage(
  image: HTMLImageElement,
  url: string
): Promise<HTMLImageElement> {
  image.src = url;
  try {
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function renderImageComparison(
  current: ReadyView,
  historical: ReadyView
): HTMLElement {
  const wrapper = document.createElement('section');
  wrapper.className = 'diff-view diff-view-image';

  const heading = document.createElement('div');
  heading.className = 'diff-summary';
  const label = document.createElement('strong');
  label.textContent = 'Image comparison';
  const status = document.createElement('span');
  status.textContent = 'Loading image dimensions.';
  heading.append(label, status);
  wrapper.appendChild(heading);

  // Both reads are ceiling-bounded even for callers outside the comparison shell.
  void Promise.all([
    historical.content.readWhole(MAX_DIFF_BYTES),
    current.content.readWhole(MAX_DIFF_BYTES),
  ])
    .then(([beforeBytes, currentBytes]) => {
      if (!beforeBytes || !currentBytes) {
        status.textContent = `This version is larger than the ${DIFF_LIMIT_LABEL} comparison limit.`;
        return;
      }
      if (bytesEqual(beforeBytes, currentBytes)) {
        status.textContent = 'No changed pixels or metadata bytes.';
        wrapper.appendChild(noChanges(IDENTICAL_CONTENT_COPY));
        return;
      }

      const canvas = document.createElement('div');
      canvas.className = 'image-diff-canvas';
      canvas.style.setProperty('--split', '50%');

      const before = document.createElement('img');
      before.className = 'image-diff-before';
      before.alt = `Version ${historical.version}`;

      const after = document.createElement('img');
      after.className = 'image-diff-current';
      after.alt = `Version ${current.version}`;

      const historicalUrl = URL.createObjectURL(
        historical.content.blob(sniffImageType(historical.content.head))
      );
      const currentUrl = URL.createObjectURL(
        current.content.blob(sniffImageType(current.content.head))
      );

      const beforeLabel = document.createElement('span');
      beforeLabel.className = 'image-diff-label image-diff-label-before';
      beforeLabel.textContent =
        historical.version === historical.currentVersion
          ? `Version ${historical.version}, current`
          : `Version ${historical.version}`;
      const currentLabel = document.createElement('span');
      currentLabel.className = 'image-diff-label image-diff-label-current';
      currentLabel.textContent =
        current.version === current.currentVersion
          ? `Version ${current.version}, current`
          : `Version ${current.version}`;
      const divider = document.createElement('span');
      divider.className = 'image-diff-divider';
      divider.setAttribute('aria-hidden', 'true');
      canvas.append(before, after, beforeLabel, currentLabel, divider);

      const control = document.createElement('label');
      control.className = 'image-diff-control';
      const controlText = document.createElement('span');
      controlText.textContent = `Reveal version ${current.version} over version ${historical.version}`;
      const slider = document.createElement('input');
      slider.type = 'range';
      slider.min = '0';
      slider.max = '100';
      slider.value = '50';
      slider.setAttribute(
        'aria-label',
        `Reveal version ${current.version} over version ${historical.version}`
      );
      slider.addEventListener('input', () => {
        canvas.style.setProperty('--split', `${slider.value}%`);
      });
      control.append(controlText, slider);

      wrapper.append(canvas, control);

      void Promise.all([
        loadImage(before, historicalUrl),
        loadImage(after, currentUrl),
      ]).then(
        ([loadedBefore, loadedCurrent]) => {
          const result = createImageDiff(
            beforeBytes,
            currentBytes,
            {
              width: loadedBefore.naturalWidth,
              height: loadedBefore.naturalHeight,
            },
            {
              width: loadedCurrent.naturalWidth,
              height: loadedCurrent.naturalHeight,
            }
          );
          status.textContent = result.summary;
        },
        () => {
          wrapper.replaceChildren(
            notice(
              'One of these image versions could not be decoded by the browser.'
            )
          );
        }
      );
    })
    .catch(() => {
      status.textContent = 'This image could not be decoded by the browser.';
    });

  return wrapper;
}

export function comparisonCopy(
  leftVersion: number,
  rightVersion: number,
  currentVersion: number,
  comparable = true
): { readonly headline: string; readonly detail: string } {
  const headline = comparable
    ? `Comparing version ${leftVersion} with version ${rightVersion}`
    : `Version ${leftVersion} of ${rightVersion}`;

  let detail: string;
  if (leftVersion === rightVersion) {
    detail = 'Choose two different versions to see what changed between them.';
  } else if (rightVersion === currentVersion) {
    detail =
      `Version ${rightVersion} is current. Version ${leftVersion} is retained history ` +
      'and may contain content removed from the current artifact.';
  } else if (leftVersion === currentVersion) {
    detail =
      `Version ${leftVersion} is current. Version ${rightVersion} is retained history ` +
      'and may contain content removed from the current artifact.';
  } else {
    detail =
      `Version ${currentVersion} is current. Versions ${leftVersion} and ${rightVersion} ` +
      'are retained history and may contain content removed from the current artifact.';
  }

  return { headline, detail };
}

export interface SidePickerHandle {
  readonly wrap: HTMLElement;
  readonly trigger: HTMLButtonElement;
  readonly list: HTMLElement;
  readonly options: HTMLElement[];
  setVersion(version: number): void;
}

export function buildSidePicker(
  side: 'left' | 'right',
  labelText: string,
  initialVersion: number,
  currentVersion: number,
  onSelect: (version: number) => void
): SidePickerHandle {
  let selected = initialVersion;

  const wrap = document.createElement('div');
  wrap.className = `compare-picker-side compare-picker-${side}`;
  wrap.dataset['side'] = side;

  const caption = document.createElement('span');
  caption.className = 'compare-picker-caption';
  caption.textContent = labelText;
  wrap.appendChild(caption);

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'version-label version-trigger compare-picker-trigger';
  trigger.dataset['side'] = side;
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');

  const triggerValue = document.createElement('span');
  triggerValue.className = 'compare-picker-value';

  const updateTriggerLabel = (): void => {
    const isCurrent = selected === currentVersion;
    const text = isCurrent
      ? `Version ${selected}, current`
      : `Version ${selected}`;
    triggerValue.textContent = text;
    trigger.setAttribute('aria-label', `${labelText} version: ${text}`);
  };
  updateTriggerLabel();

  trigger.append(triggerValue, icon(ICONS.chevron));
  wrap.appendChild(trigger);

  const list = document.createElement('div');
  list.className = 'version-list compare-picker-list';
  list.dataset['side'] = side;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', `${labelText} version to compare`);
  list.hidden = true;

  const optionElements: HTMLElement[] = [];
  for (let v = currentVersion; v >= 1; v--) {
    const option = document.createElement('div');
    option.className = 'version-option compare-picker-option';
    option.dataset['version'] = String(v);
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', v === selected ? 'true' : 'false');
    option.tabIndex = -1;
    option.textContent =
      v === currentVersion ? `Version ${v}, current` : `Version ${v}`;

    option.addEventListener('click', () => {
      close();
      if (v !== selected) {
        selected = v;
        updateTriggerLabel();
        updateOptionsSelected();
        onSelect(v);
      }
    });

    list.appendChild(option);
    optionElements.push(option);
  }

  const updateOptionsSelected = (): void => {
    for (const opt of optionElements) {
      const v = Number(opt.dataset['version']);
      opt.setAttribute('aria-selected', v === selected ? 'true' : 'false');
    }
  };

  let open = false;
  function close(focusTrigger = false): void {
    if (!open) return;
    open = false;
    list.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (focusTrigger) trigger.focus();
  }

  function showList(index: number): void {
    open = true;
    list.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    optionElements[index]?.focus();
  }

  const move = (from: number, delta: number): void => {
    const last = optionElements.length - 1;
    const next = Math.min(last, Math.max(0, from + delta));
    optionElements[next]?.focus();
  };

  trigger.addEventListener('click', () => {
    if (open) {
      close();
    } else {
      const currentIndex = optionElements.findIndex(
        (el) => Number(el.dataset['version']) === selected
      );
      showList(currentIndex >= 0 ? currentIndex : 0);
    }
  });

  trigger.addEventListener('keydown', (event: KeyboardEvent) => {
    if (
      event.key === 'ArrowDown' ||
      event.key === 'Enter' ||
      event.key === ' '
    ) {
      const currentIndex = optionElements.findIndex(
        (el) => Number(el.dataset['version']) === selected
      );
      showList(currentIndex >= 0 ? currentIndex : 0);
    } else if (event.key === 'ArrowUp') {
      showList(optionElements.length - 1);
    } else {
      return;
    }
    event.preventDefault();
  });

  list.addEventListener('keydown', (event: KeyboardEvent) => {
    const index = optionElements.indexOf(event.target as HTMLElement);
    if (index < 0) return;
    if (event.key === 'ArrowDown') move(index, 1);
    else if (event.key === 'ArrowUp') move(index, -1);
    else if (event.key === 'Home') move(index, -optionElements.length);
    else if (event.key === 'End') move(index, optionElements.length);
    else if (event.key === 'Escape' || event.key === 'Tab') close(true);
    else if (event.key === 'Enter' || event.key === ' ') {
      optionElements[index]?.click();
    } else {
      return;
    }
    event.preventDefault();
  });

  document.addEventListener('click', (event: Event) => {
    if (!wrap.contains(event.target as Node)) close();
  });

  wrap.appendChild(list);

  return {
    wrap,
    trigger,
    list,
    options: optionElements,
    setVersion(version: number): void {
      selected = version;
      updateTriggerLabel();
      updateOptionsSelected();
    },
  };
}

export interface ComparePickerOptions {
  readonly leftVersion: number;
  readonly rightVersion: number;
  readonly currentVersion: number;
  readonly onSelectLeft: (version: number) => void;
  readonly onSelectRight: (version: number) => void;
}

export interface ComparePickerHandle {
  readonly element: HTMLElement;
  readonly left: SidePickerHandle;
  readonly right: SidePickerHandle;
  setVersions(left: number, right: number): void;
}

export function buildComparePicker(
  options: ComparePickerOptions
): ComparePickerHandle {
  const container = document.createElement('div');
  container.className = 'compare-picker';
  container.setAttribute('role', 'group');
  container.setAttribute('aria-label', 'Compare versions');

  const left = buildSidePicker(
    'left',
    'Left',
    options.leftVersion,
    options.currentVersion,
    options.onSelectLeft
  );

  const separator = document.createElement('span');
  separator.className = 'compare-picker-separator';
  separator.setAttribute('aria-hidden', 'true');
  separator.textContent = 'to';

  const right = buildSidePicker(
    'right',
    'Right',
    options.rightVersion,
    options.currentVersion,
    options.onSelectRight
  );

  container.append(left.wrap, separator, right.wrap);

  return {
    element: container,
    left,
    right,
    setVersions(newLeft: number, newRight: number): void {
      left.setVersion(newLeft);
      right.setVersion(newRight);
    },
  };
}

export interface ComparisonScaffold {
  readonly main: HTMLElement;
  readonly result: HTMLElement;
  readonly headline: HTMLElement;
  readonly historyNote: HTMLElement;
  readonly picker: ComparePickerHandle;
}

/**
 * The comparison shell, carrying the version pickers in the toolbar.
 */
export function buildComparisonScaffold(
  currentVersion: number,
  initialLeft: number,
  initialRight: number,
  onPick: (left: number, right: number) => void
): ComparisonScaffold {
  const main = document.createElement('main');
  main.className = 'stage stage-diff';

  const shell = document.createElement('div');
  shell.className = 'diff-shell';

  const toolbar = document.createElement('header');
  toolbar.className = 'diff-toolbar';

  const copy = document.createElement('div');
  copy.className = 'diff-heading';
  const eyebrow = document.createElement('div');
  eyebrow.className = 'diff-eyebrow';
  eyebrow.textContent = 'Version history';
  const headline = document.createElement('h1');
  headline.tabIndex = -1;
  const historyNote = document.createElement('p');
  historyNote.className = 'diff-history-note';
  copy.append(eyebrow, headline, historyNote);

  let left = initialLeft;
  let right = initialRight;

  const picker = buildComparePicker({
    leftVersion: left,
    rightVersion: right,
    currentVersion,
    onSelectLeft: (selectedLeft) => {
      left = selectedLeft;
      onPick(left, right);
    },
    onSelectRight: (selectedRight) => {
      right = selectedRight;
      onPick(left, right);
    },
  });

  toolbar.append(copy, picker.element);

  const result = document.createElement('div');
  result.className = 'diff-result';
  result.setAttribute('aria-live', 'polite');

  shell.append(toolbar, result);
  main.appendChild(shell);

  return { main, result, headline, historyNote, picker };
}

/**
 * Why these two versions cannot be shown side by side, in a reader's terms.
 *
 * One sentence per cause, and each names the version it is about. "Relik
 * cannot compare them" alone leaves a reader guessing whether they did
 * something wrong, whether the relic is broken, and whether the version they
 * asked for arrived.
 */
export function uncomparableReason(
  current: ReadyView,
  historical: ReadyView,
  selectedVersion: number
): string {
  const histNoun = uncomparableClassNoun(historical.route);
  if (histNoun !== undefined) {
    return (
      `Relik cannot show version ${selectedVersion} of this ${histNoun} ` +
      `beside version ${current.version}. It is open here on its own.`
    );
  }
  const currNoun = uncomparableClassNoun(current.route);
  if (currNoun !== undefined) {
    return (
      `Relik cannot show version ${current.version} of this ${currNoun} ` +
      `beside version ${selectedVersion}. Version ${selectedVersion} is ` +
      'open here on its own.'
    );
  }
  if (diffModeForView(historical) === undefined) {
    return (
      `Version ${selectedVersion} is download-only, so it cannot be shown ` +
      `beside version ${current.version}. It is open here on its own.`
    );
  }
  if (diffModeForView(current) === undefined) {
    return (
      `Version ${current.version} is download-only, so it cannot be shown ` +
      `beside version ${selectedVersion}. Version ${selectedVersion} is ` +
      'open here on its own.'
    );
  }
  return (
    `Version ${selectedVersion} and version ${current.version} display ` +
    `differently, so they cannot be shown side by side. Version ` +
    `${selectedVersion} is open here on its own.`
  );
}

/**
 * One version, rendered on its own, with a note saying why it is alone.
 *
 * Reuses `buildCurrentStage`, which already renders any `ReadyView` through
 * the same routing the current version gets. That matters more than saving
 * code: a historical version shown through a second, simpler path would
 * sanitize differently from the current one, and the sandbox boundary is not
 * somewhere to keep two implementations.
 */
export function renderSingleVersion(
  view: ReadyView,
  usercontentOrigin: string,
  reason?: string
): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'diff-single';
  if (reason !== undefined && reason.length > 0) {
    wrap.appendChild(notice(reason));
  }

  const label = document.createElement('p');
  label.className = 'diff-single-label';
  label.textContent = `Version ${view.version}: ${visibleLabel(view.filename)}`;
  wrap.appendChild(label);

  wrap.appendChild(
    buildCurrentStage(view, usercontentOrigin, { comparisonNotice: false })
  );
  return wrap;
}

/**
 * The version a comparison shows alone when one side is over the limit.
 *
 * The version that can be read is the one shown, and the reason names the one
 * that cannot. When only the older version is over, the newer one is shown.
 * When only the newer one is over, the older one is shown. When both are, the
 * older one is shown and the reason names both.
 */
export function oversizeSingle(
  current: ReadyView,
  historical: ReadyView
): { readonly shown: ReadyView; readonly reason: string } | undefined {
  const historicalOver = historical.content.size > MAX_DIFF_BYTES;
  const currentOver = current.content.size > MAX_DIFF_BYTES;
  if (historicalOver && currentOver) {
    return {
      shown: historical,
      reason:
        `Versions ${historical.version} and ${current.version} are larger ` +
        `than the ${DIFF_LIMIT_LABEL} comparison limit, so Relik cannot show ` +
        `them side by side. Version ${historical.version} is open here on ` +
        'its own.',
    };
  }
  if (historicalOver) {
    return {
      shown: current,
      reason: oversizeReason(historical.version, current.version),
    };
  }
  if (currentOver) {
    return {
      shown: historical,
      reason: oversizeReason(current.version, historical.version),
    };
  }
  return undefined;
}

function oversizeReason(failed: number, shown: number): string {
  return (
    `Version ${failed} is larger than the ${DIFF_LIMIT_LABEL} comparison ` +
    `limit, so Relik cannot show it beside another. Version ${shown} is open ` +
    'here on its own.'
  );
}

/**
 * A comparison whose module loads on first use, so the shell never carries it.
 *
 * The slot says it is rendering at once. When the module arrives, the
 * comparison is built and put in the slot within the same turn: a pane mounts
 * on the next microtask, and only a pane already on the page mounts. A module
 * that fails to load leaves the readable version on its own, with the reason.
 */
export function lazyComparison<M>(
  load: () => Promise<M>,
  build: (loaded: M) => HTMLElement,
  historical: ReadyView,
  usercontentOrigin: string
): HTMLElement {
  const slot = document.createElement('div');
  // The slot sits between .diff-result and the comparison, so it carries the
  // same flex column; without it the stage collapses to its iframe's 150 px.
  slot.className = 'diff-lazy';
  const rendering = document.createElement('p');
  rendering.className = 'diff-loading';
  rendering.setAttribute('role', 'status');
  rendering.textContent = 'Rendering both versions.';
  slot.append(rendering);
  void load()
    .then((loaded) => {
      if (!slot.isConnected) return;
      slot.replaceChildren(build(loaded));
    })
    .catch(() => {
      if (!slot.isConnected) return;
      slot.replaceChildren(
        renderSingleVersion(
          historical,
          usercontentOrigin,
          `Relik could not load this comparison. Version ${historical.version} is open here on its own.`
        )
      );
    });
  return slot;
}

/**
 * Whether two versions hold the same bytes. Sizes settle most pairs before a
 * byte is read. A version that cannot be read is left to the comparison that
 * follows, which says what failed.
 */
async function identicalBytes(
  before: ReadyView,
  after: ReadyView
): Promise<boolean> {
  if (before.content.size !== after.content.size) return false;
  try {
    const [left, right] = await Promise.all([
      before.content.readWhole(MAX_DIFF_BYTES),
      after.content.readWhole(MAX_DIFF_BYTES),
    ]);
    return left !== undefined && right !== undefined && bytesEqual(left, right);
  } catch {
    return false;
  }
}

/**
 * How a historical version that loaded is presented.
 *
 * Side by side when the two versions can be diffed, the version on its own
 * when they cannot. Never neither.
 */
export function renderLoadedVersion(
  current: ReadyView,
  historical: ReadyView,
  selectedVersion: number,
  usercontentOrigin: string,
  onChanges?: (report: ChangeReport) => void
): HTMLElement {
  const oversize = oversizeSingle(current, historical);
  if (oversize !== undefined) {
    return renderSingleVersion(
      oversize.shown,
      usercontentOrigin,
      oversize.reason
    );
  }
  const mode = diffModeForViews(current, historical);
  if (mode === 'image') return renderImageComparison(current, historical);
  if (mode === 'code') return renderCodeComparison(current, historical);
  if (mode === 'markdown' || mode === 'rendered') {
    return renderRenderedComparison(
      current,
      historical,
      mode,
      usercontentOrigin,
      onChanges
    );
  }
  if (mode === 'docx' || mode === 'epub') {
    return lazyComparison(
      () => import('./document-compare.ts'),
      ({ documentComparisonSpec }) =>
        renderPairedComparison(
          documentComparisonSpec(mode, compareUiFor(usercontentOrigin)),
          current,
          historical,
          onChanges
        ),
      historical,
      usercontentOrigin
    );
  }
  if (mode === 'xlsx') {
    return lazyComparison(
      () => import('./spreadsheet-compare.ts'),
      ({ renderSpreadsheetComparison }) =>
        renderSpreadsheetComparison(
          current,
          historical,
          compareUiFor(usercontentOrigin),
          onChanges
        ),
      historical,
      usercontentOrigin
    );
  }
  // Anything else has no side-by-side comparison, so it is shown on its own.
  return renderSingleVersion(
    historical,
    usercontentOrigin,
    uncomparableReason(current, historical, selectedVersion)
  );
}

export interface ChangesSidebarHandle {
  readonly sidebar: HTMLElement;
  readonly resizer: HTMLElement;
  readonly tab: HTMLElement;
  setChanges(count: number, content: HTMLElement | undefined): void;
}

export function buildChangesSidebar(): ChangesSidebarHandle {
  const sidebar = document.createElement('aside');
  sidebar.className = 'thread diff-changes-sidebar is-open';
  sidebar.id = 'diff-changes-sidebar';
  sidebar.setAttribute('aria-labelledby', 'changes-title');

  const title = document.createElement('h2');
  title.className = 'thread-title';
  title.id = 'changes-title';

  const toggle = document.createElement('button');
  toggle.className = 'thread-toggle';
  toggle.type = 'button';
  toggle.setAttribute('aria-controls', sidebar.id);
  toggle.setAttribute('aria-expanded', 'true');

  const toggleLabel = document.createElement('span');
  toggleLabel.textContent = 'Changes';
  const toggleCount = document.createElement('span');
  toggleCount.className = 'action-count';
  toggleCount.textContent = '0';
  toggle.append(toggleLabel, toggleCount);
  title.appendChild(toggle);

  const resizer = document.createElement('div');
  resizer.className = 'thread-resizer diff-resizer';
  resizer.setAttribute('role', 'separator');
  resizer.setAttribute('aria-orientation', 'vertical');
  resizer.setAttribute('aria-label', 'Resize the changes');
  resizer.tabIndex = 0;

  const tab = document.createElement('button');
  tab.className = 'thread-tab diff-tab';
  tab.type = 'button';
  tab.setAttribute('aria-controls', sidebar.id);
  tab.setAttribute('aria-expanded', 'true');
  const tabLabel = document.createElement('span');
  tabLabel.textContent = 'Changes';
  const tabCount = document.createElement('span');
  tabCount.className = 'action-count';
  tabCount.textContent = '0';
  tab.append(tabLabel, tabCount);

  const body = document.createElement('div');
  body.className = 'diff-changes-body';

  sidebar.append(title, body);

  const setOpen = (open: boolean): void => {
    sidebar.classList.toggle('is-open', open);
    toggle.setAttribute('aria-expanded', String(open));
    tab.setAttribute('aria-expanded', String(open));
    if (open) toggle.focus({ preventScroll: true });
  };

  const toggleOpen = (): void => {
    setOpen(!sidebar.classList.contains('is-open'));
  };

  toggle.addEventListener('click', toggleOpen);
  tab.addEventListener('click', toggleOpen);

  resizer.addEventListener('pointerdown', (event) => {
    const row = resizer.parentElement;
    if (row === null) return;
    event.preventDefault();
    const right = row.getBoundingClientRect().right;
    resizer.setPointerCapture(event.pointerId);
    const move = (moved: PointerEvent): void => {
      const minStage = 448;
      const width = Math.max(
        280,
        Math.min(window.innerWidth - minStage, right - moved.clientX)
      );
      document.documentElement.style.setProperty(
        '--thread-width',
        `${Math.round(width)}px`
      );
    };
    const done = (): void => {
      resizer.removeEventListener('pointermove', move);
      resizer.removeEventListener('pointerup', done);
      resizer.removeEventListener('pointercancel', done);
    };
    resizer.addEventListener('pointermove', move);
    resizer.addEventListener('pointerup', done);
    resizer.addEventListener('pointercancel', done);
  });

  return {
    sidebar,
    resizer,
    tab,
    setChanges(count: number, content: HTMLElement | undefined): void {
      toggleCount.textContent = String(count);
      tabCount.textContent = String(count);
      if (content !== undefined) {
        body.replaceChildren(content);
      } else {
        body.replaceChildren(noChanges('No changes between these versions.'));
      }
      // On a narrow screen the list is a drawer over the panes, so it waits
      // for its tab rather than covering the comparison it lists.
      const narrow =
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(max-width: 44rem)').matches;
      setOpen(count > 0 && !narrow);
    },
  };
}

function renderCodeChangeList(parts: readonly TextDiffPart[]): HTMLElement {
  const list = document.createElement('ul');
  list.className = 'diff-change-list';
  for (const part of parts) {
    if (part.kind === 'unchanged') continue;
    const item = document.createElement('li');
    item.className = `diff-change diff-change-${part.kind}`;
    const kind = document.createElement('span');
    kind.className = 'diff-change-kind';
    kind.textContent = part.kind;
    const what = document.createElement('span');
    what.className = 'diff-change-what';
    what.textContent =
      part.kind === 'added'
        ? `Line ${part.currentStart ?? 1}`
        : `Line ${part.beforeStart ?? 1}`;
    const detail = document.createElement('span');
    detail.className = 'diff-change-detail';
    detail.textContent = part.value.trim();
    item.append(kind, what, detail);
    list.appendChild(item);
  }
  return list;
}

function renderImageChangeNotice(): HTMLElement {
  const list = document.createElement('ul');
  list.className = 'diff-change-list';
  const item = document.createElement('li');
  item.className = 'diff-change diff-change-changed';
  const kind = document.createElement('span');
  kind.className = 'diff-change-kind';
  kind.textContent = 'changed';
  const what = document.createElement('span');
  what.className = 'diff-change-what';
  what.textContent = 'Image';
  const detail = document.createElement('span');
  detail.className = 'diff-change-detail';
  detail.textContent = 'Dimensions or pixel content changed.';
  item.append(kind, what, detail);
  list.appendChild(item);
  return list;
}

/**
 * Seeds the initial pair of versions to compare.
 *
 * Never seeds the same version on both sides. When viewing an earlier version
 * with a predecessor, it pairs backward (predecessor on the left, viewed version
 * on the right). When viewing version 1, which has no predecessor, it pairs
 * forward (version 1 on the left, version 2 on the right).
 */
export function seedComparisonPair(
  viewedVersion: number,
  currentVersion: number
): { readonly left: number; readonly right: number } {
  if (currentVersion <= 1) {
    return { left: 1, right: 1 };
  }
  if (viewedVersion <= 1) {
    return { left: 1, right: 2 };
  }
  return { left: viewedVersion - 1, right: viewedVersion };
}

export function renderComparison(
  current: ReadyView,
  relicId: string,
  usercontentOrigin: string,
  deps: ViewerDeps,
  onClose: () => void,
  initialLeft?: number,
  initialRight?: number,
  afterRender?: (page: HTMLElement, view: ReadyView) => void
): () => void {
  const defaultPair = seedComparisonPair(
    current.version,
    current.currentVersion
  );
  let leftVersion = initialLeft ?? defaultPair.left;
  let rightVersion = initialRight ?? defaultPair.right;

  const store = versionsFor(relicId, current, deps);
  const pinned = new Set<number>();

  let request = 0;
  let entryPreparation: AbortController | undefined;
  const cancelEntryPreparation = (): void => {
    entryPreparation?.abort();
    entryPreparation = undefined;
  };

  const disposeComparison = (): void => {
    request += 1;
    cancelEntryPreparation();
    for (const version of pinned) store.unpin(version);
    pinned.clear();
  };

  /** Leaving the comparison invalidates any result still in flight. */
  const closeComparison = (): void => {
    disposeComparison();
    onClose();
  };

  const scaffold = buildComparisonScaffold(
    current.currentVersion,
    leftVersion,
    rightVersion,
    (newLeft, newRight) => {
      leftVersion = newLeft;
      rightVersion = newRight;
      void updateSelected();
    }
  );

  const changesSidebar = buildChangesSidebar();

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const minStage = 448;
    const maxSidebar = Math.max(280, window.innerWidth - minStage);
    const stored = readThreadWidth();
    if (stored !== undefined && stored > maxSidebar) {
      document.documentElement.style.setProperty(
        '--thread-width',
        `${Math.round(maxSidebar)}px`
      );
    }
  }

  const getVersion = async (
    version: number,
    onProg?: (p: LoadProgress) => void
  ): Promise<HistoricalVersionState> => {
    return store.get(version, {
      onProgress: onProg,
      maxBytes: FOLDER_COMPARE_MAX_BYTES,
    });
  };

  const updateSelected = async (): Promise<void> => {
    cancelEntryPreparation();
    const thisRequest = ++request;

    // Refuse comparison if both sides are identical
    if (leftVersion === rightVersion) {
      scaffold.headline.textContent = `Version ${leftVersion}`;
      scaffold.historyNote.textContent =
        'Choose two different versions to see what changed between them.';
      scaffold.result.setAttribute('aria-busy', 'false');
      scaffold.result.replaceChildren(
        notice(
          'Comparing a version to itself produces no diff. Choose two different versions to compare.'
        )
      );
      changesSidebar.setChanges(0, undefined);
      return;
    }

    const copy = comparisonCopy(
      leftVersion,
      rightVersion,
      current.currentVersion
    );
    scaffold.headline.textContent = copy.headline;
    scaffold.historyNote.textContent = copy.detail;
    scaffold.result.setAttribute('aria-busy', 'true');

    const loading = document.createElement('p');
    loading.className = 'diff-loading';
    loading.setAttribute('role', 'status');
    loading.textContent = `Loading comparison: version ${leftVersion} and version ${rightVersion}.`;
    scaffold.result.replaceChildren(loading);

    const updateLoadingLine = (version: number, p: LoadProgress) => {
      if (thisRequest !== request) return;
      loading.textContent = `Loading comparison: version ${leftVersion} and version ${rightVersion}. Version ${version}: ${progressLine(p)}`;
    };

    const [leftRes, rightRes] = await Promise.all([
      getVersion(leftVersion, (p) => updateLoadingLine(leftVersion, p)),
      getVersion(rightVersion, (p) => updateLoadingLine(rightVersion, p)),
    ]);
    if (thisRequest !== request) return;
    if (typeof document === 'undefined') return;
    scaffold.result.setAttribute('aria-busy', 'false');
    for (const version of pinned) store.unpin(version);
    pinned.clear();
    for (const loaded of [leftRes, rightRes]) {
      if (loaded.kind === 'ready') {
        store.pin(loaded.view.version);
        pinned.add(loaded.view.version);
      }
    }
    for (const picker of [scaffold.picker.left, scaffold.picker.right]) {
      for (const option of picker.options) {
        const version = Number(option.dataset['version']);
        const shape = store.shapeOf(version);
        option.textContent = `Version ${version}${version === current.currentVersion ? ', current' : ''}${shape ? `, ${shape}` : ''}`;
      }
    }

    if (leftRes.kind === 'unavailable') {
      scaffold.result.replaceChildren(
        notice(
          current.folder && leftRes.code === 'version_too_large'
            ? FOLDER_COMPARE_LIMIT_COPY
            : failureText(leftRes, vaultHoldsKey(relicId, deps))
        )
      );
      changesSidebar.setChanges(0, undefined);
      return;
    }
    if (rightRes.kind === 'unavailable') {
      scaffold.result.replaceChildren(
        notice(
          current.folder && rightRes.code === 'version_too_large'
            ? FOLDER_COMPARE_LIMIT_COPY
            : failureText(rightRes, vaultHoldsKey(relicId, deps))
        )
      );
      changesSidebar.setChanges(0, undefined);
      return;
    }

    if (leftRes.view.folder || rightRes.view.folder) {
      if (
        (leftRes.view.folder?.whole.size ?? leftRes.view.content.size) >
          FOLDER_COMPARE_MAX_BYTES ||
        (rightRes.view.folder?.whole.size ?? rightRes.view.content.size) >
          FOLDER_COMPARE_MAX_BYTES
      ) {
        scaffold.result.replaceChildren(notice(FOLDER_COMPARE_LIMIT_COPY));
        changesSidebar.setChanges(0, undefined);
        return;
      }
      try {
        const files = await compareFolderFiles(
          leftRes.view,
          rightRes.view,
          safeDownloadName
        );
        if (thisRequest !== request) return;
        const container = document.createElement('div');
        const fileList = document.createElement('ul');
        fileList.className = 'diff-change-list';
        const detail = document.createElement('div');
        const unchanged = document.createElement('details');
        const summary = document.createElement('summary');
        const unchangedList = document.createElement('ul');
        unchangedList.className = 'diff-change-list';
        const unchangedCount = files.filter(
          (file) => file.kind === 'unchanged'
        ).length;
        summary.textContent = `${unchangedCount} unchanged file${unchangedCount === 1 ? '' : 's'}`;
        unchanged.append(summary, unchangedList);
        let selection = 0;
        for (const file of files) {
          const item = document.createElement('li');
          item.className = `diff-change diff-change-${file.kind}`;
          const button = document.createElement('button');
          button.type = 'button';
          button.disabled = file.kind !== 'changed';
          button.textContent = `${file.kind}: ${file.path}`;
          button.addEventListener('click', () => {
            if (file.kind !== 'changed') return;
            const selected = ++selection;
            cancelEntryPreparation();
            const preparation = new AbortController();
            entryPreparation = preparation;
            void Promise.all([
              file.beforeIndex === undefined
                ? leftRes.view
                : entryView(leftRes.view, file.beforeIndex, preparation.signal),
              file.afterIndex === undefined
                ? rightRes.view
                : entryView(rightRes.view, file.afterIndex, preparation.signal),
            ])
              .then(([before, after]) => {
                if (thisRequest !== request || selected !== selection) return;
                detail.replaceChildren(
                  renderLoadedVersion(
                    after,
                    before,
                    before.version,
                    usercontentOrigin
                  )
                );
              })
              .catch(() => {
                if (thisRequest === request && selected === selection)
                  detail.replaceChildren(
                    notice('This file could not be compared.')
                  );
              })
              .finally(() => {
                preparation.abort();
                if (entryPreparation === preparation)
                  entryPreparation = undefined;
              });
          });
          item.appendChild(button);
          (file.kind === 'unchanged' ? unchangedList : fileList).appendChild(
            item
          );
        }
        container.append(fileList);
        if (unchangedCount) container.append(unchanged);
        if (!files.some((file) => file.kind !== 'unchanged'))
          container.appendChild(noChanges(IDENTICAL_CONTENT_COPY));
        container.appendChild(detail);
        scaffold.result.replaceChildren(container);
        changesSidebar.setChanges(
          files.filter((file) => file.kind !== 'unchanged').length,
          notice('Select a changed file to compare it.')
        );
      } catch {
        if (thisRequest === request)
          scaffold.result.replaceChildren(
            notice('These files could not be compared.')
          );
      }
      return;
    }
    if (
      leftRes.view.content.size > MAX_DIFF_BYTES ||
      rightRes.view.content.size > MAX_DIFF_BYTES
    ) {
      scaffold.result.replaceChildren(
        renderLoadedVersion(
          rightRes.view,
          leftRes.view,
          leftVersion,
          usercontentOrigin
        )
      );
      changesSidebar.setChanges(0, undefined);
      return;
    }

    const mode = diffModeForViews(leftRes.view, rightRes.view);
    const comparable = mode !== undefined;
    scaffold.headline.textContent = comparisonCopy(
      leftVersion,
      rightVersion,
      current.currentVersion,
      comparable
    ).headline;

    // Identical bytes need no comparison, so they are answered before any
    // frame or worker starts, and the left version is shown on its own.
    if (
      (mode === 'docx' || mode === 'epub' || mode === 'xlsx') &&
      (await identicalBytes(leftRes.view, rightRes.view))
    ) {
      if (thisRequest !== request) return;
      scaffold.result.replaceChildren(
        renderSingleVersion(
          leftRes.view,
          usercontentOrigin,
          IDENTICAL_CONTENT_COPY
        )
      );
      changesSidebar.setChanges(0, undefined);
      return;
    }

    if (mode === 'code') {
      const textDiff = createTextDiff(
        decodeText(documentBytes(leftRes.view)),
        decodeText(documentBytes(rightRes.view))
      );
      const changedParts = textDiff.parts.filter((p) => p.kind !== 'unchanged');
      changesSidebar.setChanges(
        changedParts.length,
        changedParts.length > 0
          ? renderCodeChangeList(textDiff.parts)
          : undefined
      );
    } else if (mode === 'image') {
      const [leftBytes, rightBytes] = await Promise.all([
        leftRes.view.content.readWhole(MAX_DIFF_BYTES),
        rightRes.view.content.readWhole(MAX_DIFF_BYTES),
      ]);
      if (thisRequest !== request || !leftBytes || !rightBytes) return;
      const isChanged = !bytesEqual(leftBytes, rightBytes);
      changesSidebar.setChanges(
        isChanged ? 1 : 0,
        isChanged ? renderImageChangeNotice() : undefined
      );
    }

    scaffold.result.replaceChildren(
      renderLoadedVersion(
        rightRes.view,
        leftRes.view,
        leftVersion,
        usercontentOrigin,
        (report) => {
          if (thisRequest !== request) return;
          changesSidebar.setChanges(report.total, changeSidebarContent(report));
        }
      )
    );
  };

  const diffRow = document.createElement('div');
  diffRow.className = 'relic-row diff-row';
  diffRow.append(
    scaffold.main,
    changesSidebar.sidebar,
    changesSidebar.resizer,
    changesSidebar.tab
  );

  document.body.replaceChildren(
    buildBar(current, relicId, {
      onCompare: closeComparison,
      comparisonOpen: true,
      selectedVersion: rightVersion,
      // A private relik is shared from its owner's Access panel.
      ...(current.access === 'private'
        ? {}
        : {
            onShare: (opener: HTMLElement) => {
              openSharePanel(current, relicId, deps, opener);
            },
          }),
    }),
    diffRow
  );
  afterRender?.(document.body, current);
  scaffold.headline.focus();
  void updateSelected();
  return disposeComparison;
}

/* ---------- the comment thread ---------- */

/**
 * A paragraph, because the thread builds a dozen of them and they have to
 * agree on getting their text through `textContent`.
 */
function line(className: string, text: string): HTMLElement {
  const element = document.createElement('p');
  element.className = className;
  element.textContent = text;
  return element;
}

/** A labelled control, since the composer builds three. */
function field(
  labelText: string,
  control: HTMLInputElement | HTMLTextAreaElement
): HTMLElement {
  const label = document.createElement('label');
  label.className = 'compose-field';
  const text = document.createElement('span');
  text.textContent = labelText;
  label.append(text, control);
  return label;
}

/** Said when the session could not be read, so the address is asked for. */
const UNKNOWN_SESSION_NOTE =
  'Relik could not tell whether this browser is already verified, so it is ' +
  'asking. Entering an address you have used before costs nothing but the ' +
  'email.';

/** The policy page, linked beside each disclosure that summarises it. */
function policyLink(): HTMLElement {
  const link = document.createElement('a');
  link.className = 'thread-policy';
  link.href = `${SERVICE_ORIGIN}/policy`;
  link.rel = 'noopener noreferrer';
  link.textContent = 'What Relik knows';
  return link;
}

export function linkSentCopy(
  address: string,
  relicId: string,
  fragment: string,
  deps: ViewerDeps
): { readonly message: string; readonly warning?: string } {
  const message =
    `If ${plainLabel(address)} can receive mail, an email with a code and a link is on its way. ` +
    'Type the code below to sign in on this page, or follow the link: it verifies the address and brings you back here.';
  const warning = !keySurvivesNavigation(relicId, fragment, deps)
    ? KEY_AT_RISK_NOTE
    : undefined;
  return { message, ...(warning ? { warning } : {}) };
}

function codeEntryFactory(
  deps: ViewerDeps
): (onVerified: (email: string) => void) => HTMLElement {
  return (onVerified: (email: string) => void): HTMLElement => {
    return signInCodeEntry({
      deps,
      focus: true,
      onVerified: (email: string) => {
        takeFreshPasskeyOfferMarker();
        announceVerified();
        onVerified(email);
      },
    });
  };
}

export function requestFreshLink(
  relicId: string,
  fragment: string,
  deps: ViewerDeps
): (address: string) => Promise<LinkRequestOutcome> {
  return async (address: string): Promise<LinkRequestOutcome> => {
    const result = await requestMagicLink(relicId, address, deps);
    if (result.kind === 'refused') {
      return { kind: 'failed' };
    }
    const copy = linkSentCopy(address, relicId, fragment, deps);
    return {
      kind: 'sent',
      ...copy,
      codeEntry: codeEntryFactory(deps),
    };
  };
}

export function dashboardLinkSent(address: string): string {
  return (
    `If ${plainLabel(address)} can receive mail, an email with a code and a link is on its way. ` +
    'Type the code below, or follow the link: it verifies the address and brings you back to this dashboard.'
  );
}

/**
 * The address step, for a reader this browser has not verified.
 *
 * One flow for the comment composer and the share panel, because both want
 * the same session, and two copies of the magic-link round trip would drift
 * on exactly the parts that matter: the fragment never goes in the request,
 * and the reader is warned when following the link here would lose the key.
 * `lead` is what each caller says above the field.
 */

export function signInForm(
  lead: readonly HTMLElement[],
  options: {
    readonly relicId: string;
    readonly fragment: string;
    readonly deps: ViewerDeps;
    readonly outcome: HTMLElement;
    readonly label: string;
    readonly onSignedIn?: (signal?: { readonly offerPending: boolean }) => void;
  }
): { readonly form: HTMLFormElement; readonly email: HTMLInputElement } {
  const { relicId, fragment, deps, outcome } = options;
  const form = document.createElement('form');
  form.append(...lead);

  const email = document.createElement('input');
  email.type = 'email';
  email.required = true;
  email.autocomplete = 'username webauthn';
  email.className = 'compose-input';
  email.placeholder = 'you@example.com';
  form.appendChild(field(options.label, email));

  form.appendChild(line('compose-fine', DELIVERY_DISCLOSURE));

  const send = document.createElement('button');
  send.type = 'submit';
  send.className = 'action primary';
  send.textContent = 'Email me a code';
  form.appendChild(send);
  const passkeyHost = document.createElement('div');
  passkeyHost.className = 'passkey-sign-in';
  passkeyHost.setAttribute('data-passkey-sign-in-host', '');
  form.appendChild(passkeyHost);

  const isSecure =
    typeof globalThis.isSecureContext === 'undefined' ||
    globalThis.isSecureContext;
  if (typeof PublicKeyCredential === 'function' && isSecure) {
    void import('./passkey-sign-in.ts').then(({ mountPasskeySignIn }) => {
      mountPasskeySignIn({
        host: passkeyHost,
        email,
        outcome,
        deps,
        onSignedIn: () => {
          announceVerified();
          options.onSignedIn?.();
        },
      });
    });
  }

  form.addEventListener('submit', (event) => {
    // The control. `form-action 'none'` in the shell's CSP is the backstop,
    // and both are wanted: a submission that got past this would put the
    // address in a query string on the one page whose URL must stay clean.
    event.preventDefault();
    const address = email.value.trim();
    if (address.length === 0) return;
    send.disabled = true;
    outcome.replaceChildren(line('thread-note', 'Sending.'));
    void requestMagicLink(relicId, address, deps).then((result) => {
      send.disabled = false;
      if (result.kind === 'refused') {
        outcome.replaceChildren(threadRefusal(result.refusal, () => {}));
        return;
      }
      // Deliberately does not confirm the address exists. The endpoint
      // answers 202 either way so it cannot be used to find out who has
      // commented before, and copy reading "we sent it" would hand back
      // exactly what that 202 withholds.
      const copy = linkSentCopy(address, relicId, fragment, deps);
      const said: HTMLElement[] = [line('thread-note', copy.message)];
      if (copy.warning) {
        said.push(line('compose-warning', copy.warning));
      }
      const codeEntry = signInCodeEntry({
        deps,
        focus: true,
        onVerified: (email) => {
          const offerPending = takeFreshPasskeyOfferMarker();
          outcome.replaceChildren(line('thread-note', signedInCopy(email)));
          announceVerified();
          options.onSignedIn?.({ offerPending });
        },
      });
      said.push(codeEntry);
      outcome.replaceChildren(...said);
    });
  });
  return { form, email };
}

/**
 * One comment.
 *
 * The address is the identity, so it is always present and never replaced. A
 * display name sits in front of it as an alias, which is what `frame.md`
 * settled when it reversed the no-accounts non-goal: names are decoration and
 * the address is the record.
 *
 * Both are untrusted display text on the origin that holds the fragment. The
 * name is chosen by any link holder, and the address only proves a mailbox
 * answered, so both go in through `textContent` with the bidirectional
 * controls stripped.
 */
export function commentRow(
  entry: CommentEntry,
  /**
   * Whether this comment's mark exists and could not be placed on the page.
   *
   * Read as a parameter rather than derived here, because whether a mark
   * lands depends on what is currently rendered and only the paint pass
   * knows that.
   */
  unplaceable = false,
  addressed?: AddressedBy | null,
  replies: HTMLElement[] = [],
  isReply = false,
  suggestionCard?: HTMLElement | null
): HTMLElement {
  const row = document.createElement('li');
  row.className =
    entry.kind === 'open' ? 'comment' : 'comment comment-undecryptable';
  if (isReply) {
    row.classList.add('comment-reply');
  }
  if (entry.id !== null) row.dataset.commentId = entry.id;

  const head = document.createElement('div');
  head.className = 'comment-head';

  if (entry.kind === 'open' && entry.displayName !== null) {
    const name = document.createElement('span');
    name.className = 'comment-name';
    name.textContent = plainLabel(entry.displayName);
    head.appendChild(name);
  }

  // A row this page could not read at all may carry no author, so the slot is
  // left empty rather than filled with a stand in. Inventing a sender for a
  // row that named none would be the only fabrication on the page.
  if (entry.author !== null) {
    const author = document.createElement('span');
    author.className = 'comment-author';
    author.textContent = plainLabel(entry.author);
    head.appendChild(author);
  }

  if (entry.author === PUBLISHER_AUTHOR) {
    // True by construction rather than by claim: this comment was authorized
    // by the publish token, and only the machine that published the relic
    // holds one.
    const badge = document.createElement('span');
    badge.className = 'comment-badge';
    badge.textContent = 'Published this relik';
    head.appendChild(badge);
  }
  if (entry.version === null || entry.version === undefined) {
    const unversioned = document.createElement('span');
    unversioned.className = 'comment-badge comment-badge-unversioned';
    unversioned.textContent = 'Version unknown';
    // setAttribute rather than the title property, because the badge is read
    // back through getAttribute in tests and the two were being set twice.
    unversioned.setAttribute('title', 'Predates versioning');
    head.appendChild(unversioned);
  }

  if (entry.editedAt !== null && entry.editedAt !== undefined) {
    // Said rather than shown, because the earlier text does not exist to
    // show: one ciphertext per comment means an edit overwrote it. What a
    // reader is owed is that the words on screen are not the words posted.
    const edited = document.createElement('span');
    edited.className = 'comment-badge comment-badge-edited';
    edited.textContent = EDITED_LABEL;
    edited.setAttribute('title', `Replaced ${commentTime(entry.editedAt)}`);
    head.appendChild(edited);
  }

  const resolution = entry.resolution ?? null;
  if (resolution !== null) {
    // The row goes quiet rather than disappearing. A settled remark is still
    // part of what was said, and a thread that hides them reads as a shorter
    // conversation than it was.
    row.classList.add('is-resolved');
    const settled = document.createElement('span');
    settled.className = 'comment-badge comment-badge-resolved';
    settled.textContent = 'Resolved';
    settled.setAttribute('title', resolvedLabel(resolution));
    head.appendChild(settled);
  }

  const resolvedAddressed =
    entry.kind === 'open' && entry.suggestion
      ? null
      : (addressed ?? (entry.kind === 'open' ? entry.addressed : null));
  if (resolvedAddressed !== null && resolvedAddressed !== undefined) {
    const addressedBadge = document.createElement('span');
    addressedBadge.className = 'comment-badge comment-badge-addressed';
    addressedBadge.textContent = addressedBadgeLabel(resolvedAddressed);
    addressedBadge.dataset.addressedKind = resolvedAddressed.kind;
    if (
      resolvedAddressed.version !== null &&
      resolvedAddressed.version !== undefined
    ) {
      addressedBadge.dataset.addressedVersion = String(
        resolvedAddressed.version
      );
    }
    head.appendChild(addressedBadge);
  }

  if (entry.createdAt !== null) {
    const time = document.createElement('time');
    time.className = 'comment-time';
    time.setAttribute('datetime', entry.createdAt);
    time.textContent = commentTime(entry.createdAt);
    head.appendChild(time);
  }

  row.appendChild(head);

  if (entry.kind === 'open') {
    const body = document.createElement('div');
    body.className = 'comment-body';
    if (entry.suggestion) {
      if (suggestionCard) body.appendChild(suggestionCard);
      else body.textContent = 'This passage cannot be found in this version.';
    } else body.innerHTML = renderMarkdown(entry.body);
    row.appendChild(body);
  } else if (entry.kind === 'sealed') {
    row.appendChild(
      line(
        'comment-body comment-sealed',
        'This comment did not decrypt. It was either written under a ' +
          'different key for this relik or altered in storage, and there is ' +
          'no way to tell which from here. It is shown rather than dropped, ' +
          'because a thread that quietly hides what it cannot read is one ' +
          'you cannot trust the length of.'
      )
    );
  } else {
    row.appendChild(
      line(
        'comment-body comment-sealed',
        'This comment did not arrive in a form this page can read, so there ' +
          'may never have been a body to open. It is counted here rather ' +
          'than hidden, because a thread that is shorter than it looks is ' +
          'one you cannot trust the length of.'
      )
    );
  }
  // Said on the row rather than left to be inferred from a missing mark. A
  // comment that points at something and shows nothing reads as a comment
  // about the whole relic, which is the wrong thing to conclude from it.
  if (unplaceable) {
    row.appendChild(line('comment-unplaceable', MARK_UNPLACEABLE_NOTE));
  }

  if (replies.length > 0) {
    const repliesList = document.createElement('ol');
    repliesList.className = 'comment-replies';
    repliesList.append(...replies);
    row.appendChild(repliesList);
  }
  return row;
}

/** A refusal, with its cause named and a retry only where one could work. */
export function threadRefusal(
  refusal: Refusal,
  onRetry: () => void
): HTMLElement {
  const card = document.createElement('div');
  card.className = 'thread-refusal';
  const headline = document.createElement('p');
  headline.className = 'thread-refusal-title';
  headline.textContent = refusal.headline;
  card.append(headline, line('thread-note', refusal.detail));
  if (refusal.retryable) {
    const again = button('Try again', ICONS.rendered, onRetry);
    again.classList.add('primary');
    card.appendChild(again);
  }
  const code = document.createElement('div');
  code.className = 'accession';
  code.textContent = refusal.code;
  card.appendChild(code);
  return card;
}

/** Copy for a thread with nothing in it yet, which is not an error. */
export const THREAD_EMPTY_NOTE =
  'No comments yet. Anyone holding this link can leave one, and the text is ' +
  'encrypted the same way the file is, so Relik stores it without being ' +
  'able to read it.';

/**
 * Copy for the wait, with its reason attached.
 *
 * A bare spinner here would be hiding the interesting part: the bodies arrive
 * as ciphertext and are opened in this browser, so the list can exist before
 * the words in it do.
 */
export const THREAD_LOADING_NOTE =
  'Reading the thread. Comment text arrives encrypted and is decrypted here ' +
  'with the key from your link.';

interface ThreadHandle {
  readonly element: HTMLElement;
  /** The edge tab that opens the sidebar, for a row that has room for it. */
  readonly tab: HTMLElement;
  /** The divider between the relic and the sidebar. */
  readonly resizer: HTMLElement;
  readonly suggestionBar?: HTMLElement;
  readonly dispose: () => boolean;
  /** Opens or closes the sidebar beside the relic. */
  readonly toggle: () => void;
  /**
   * Settles when the first load has finished painting.
   *
   * A caller that discards the page while this is pending leaves a fetch
   * whose continuation has nowhere to paint. Tests await it; the browser
   * path ignores it, because there the page outlives the fetch.
   */
  readonly ready: Promise<void>;
  /** Settles active thread reads and deletions before a caller tears down. */
  readonly idle: () => Promise<void>;
  /** The stage the marks are painted on. */
  readonly attach: (host: HTMLElement) => void;
}

/** Compares two session states without comparing objects. */
function sessionSignature(state: SessionState): string {
  return state.kind === 'verified' ? `verified:${state.email}` : state.kind;
}
/** Updates the sidebar header without replacing the interactive control. */
export function updateThreadToggle(toggle: HTMLElement, count: number): void {
  toggle.textContent = threadCountLabel(count);
}

/** The narrowest sidebar a comment is worth reading in, in CSS pixels. */
const THREAD_MIN_WIDTH = 272;

/** What a reader gets before they have ever dragged the divider. */
const THREAD_DEFAULT_WIDTH = 352;

/** The widest sidebar, so a wide window still spends most of itself on the relic. */
const THREAD_MAX_WIDTH = 640;

const THREAD_WIDTH_KEY = 'relic:comment-width';

/**
 * Deliberately not keyed by relic.
 *
 * A display name belongs to the reader, not to the file they are looking at,
 * and retyping it per relic is the same annoyance as signing in per relic. It
 * is untrusted text the reader chose and it is not a credential, which is why
 * it can live here at all: the session proving who they are stays in an
 * HttpOnly cookie that no script on this origin can read.
 */
const DISPLAY_NAME_KEY = 'relic:display-name';

/**
 * Clamps a dragged width to what the viewport can actually spare.
 *
 * The ceiling is a share of the viewport rather than a constant, so dragging
 * the divider in a narrow window cannot push the relic out of the row.
 */
export function clampThreadWidth(width: number, viewport: number): number {
  const max = Math.max(
    THREAD_MIN_WIDTH,
    Math.min(THREAD_MAX_WIDTH, viewport * 0.6)
  );
  return Math.min(Math.max(width, THREAD_MIN_WIDTH), max);
}

/**
 * Storage for reader preferences, or nothing.
 *
 * Touching `localStorage` throws outright in some embedded contexts rather
 * than being absent, so the guard has to be a try and not a null check.
 * Preferences only: relic keys go through the vault and the session is a
 * cookie, neither of which belongs here.
 */
function preferenceStore(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}
/** The confirmation store for this browser, shared by every relic on this origin. */
let confirmPrefsStore: ConfirmPrefs | undefined;
function confirmPrefs(): ConfirmPrefs {
  confirmPrefsStore ??= createConfirmPrefs(preferenceStore());
  return confirmPrefsStore;
}

/** The display name this reader last posted under, on any relic. */
export function readDisplayName(): string {
  try {
    return preferenceStore()?.getItem(DISPLAY_NAME_KEY) ?? '';
  } catch {
    return '';
  }
}

/** Remembers it, so the next comment and the next relic start filled in. */
export function writeDisplayName(name: string): void {
  try {
    const store = preferenceStore();
    if (store === undefined) return;
    const trimmed = name.trim();
    // Clearing it is a choice worth keeping, so an empty name removes the
    // entry rather than leaving the previous one to reappear.
    if (trimmed.length === 0) store.removeItem(DISPLAY_NAME_KEY);
    else store.setItem(DISPLAY_NAME_KEY, trimmed);
  } catch {
    // Quota, or storage disabled mid-session. A remembered name is a
    // convenience, and failing to keep one is not worth an error page.
  }
}

/**
 * The display name field, already filled in.
 *
 * A function rather than four lines inline so the prefill is assertable: the
 * whole point of the change is that this field arrives carrying the name the
 * reader typed on some other relic, and an untested assignment is exactly the
 * kind of one-liner that silently stops happening.
 */
export function displayNameInput(): HTMLInputElement {
  const name = document.createElement('input');
  name.type = 'text';
  name.className = 'compose-input';
  // A coarse guard only: `maxLength` counts UTF-16 units and the cap is on
  // UTF-8 bytes, so the byte check before encryption is the authority.
  name.maxLength = MAX_DISPLAY_NAME_BYTES;
  name.placeholder = 'Optional, shown beside your address';
  name.value = readDisplayName();
  return name;
}

/** Where the remembered comparison layout lives. */
const COMPARE_LAYOUT_KEY = 'relic:compare-layout';

/**
 * The layout this reader last chose, across relics and across versions.
 *
 * Remembered because switching versions rebuilds the comparison, and a
 * rebuild that reset the layout put a reader who had chosen side by side
 * back into the swipe every time they moved a version. The default only
 * applies until they express a preference; after that it is theirs.
 */
export function readCompareLayout(): 'swipe' | 'split' | undefined {
  try {
    const raw = preferenceStore()?.getItem(COMPARE_LAYOUT_KEY);
    return raw === 'swipe' || raw === 'split' ? raw : undefined;
  } catch {
    return undefined;
  }
}

export function writeCompareLayout(layout: 'swipe' | 'split'): void {
  try {
    preferenceStore()?.setItem(COMPARE_LAYOUT_KEY, layout);
  } catch {
    // A reader with storage denied still gets the layout they pressed for
    // as long as the page lives. Losing it on reload is worth less than
    // throwing here would cost.
  }
}

/** The width this reader last dragged the divider to, if it was kept. */
function readThreadWidth(): number | undefined {
  try {
    const raw = preferenceStore()?.getItem(THREAD_WIDTH_KEY);
    if (raw === null || raw === undefined) return undefined;
    const width = Number.parseInt(raw, 10);
    return Number.isFinite(width) ? width : undefined;
  } catch {
    return undefined;
  }
}

/** Keeps a dragged width, so the next relic opens the way this one was left. */
function writeThreadWidth(width: number): void {
  try {
    preferenceStore()?.setItem(THREAD_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // Quota, or storage disabled mid-session. A remembered width is a
    // convenience, and failing to keep one is not worth an error page.
  }
}

/** The scrolled stage, as the numbers a mark needs from it. */
export interface StageBox {
  readonly left: number;
  readonly top: number;
  readonly scrollLeft: number;
  readonly scrollTop: number;
  readonly scrollWidth: number;
  readonly scrollHeight: number;
}

/**
 * Where a click landed, as a fraction of the whole rendered relic.
 *
 * Of the whole relic, not of the visible box. A mark belongs to the line it
 * was put on, and the reader scrolls. Measuring against the visible box pins a
 * comment to a screen position instead, which is how a mark ends up beside
 * unrelated text one scroll later, and how a mark placed halfway down a long
 * relic lands near the top of it.
 */
export function pinFraction(
  box: StageBox,
  clientX: number,
  clientY: number
): { readonly x: number; readonly y: number } | undefined {
  if (box.scrollWidth <= 0 || box.scrollHeight <= 0) return undefined;
  const x = (clientX - box.left + box.scrollLeft) / box.scrollWidth;
  const y = (clientY - box.top + box.scrollTop) / box.scrollHeight;
  if (x < 0 || x > 1 || y < 0 || y > 1) return undefined;
  return { x, y };
}

/**
 * Where a stored fraction sits, in the scrolled content's own pixels.
 *
 * Pixels rather than percentages: a percentage inside a scroll container
 * resolves against the visible box, so a pin two screens down would paint
 * itself onto the first screen.
 */
export function pinOffsets(
  anchor: { readonly x: number; readonly y: number },
  content: { readonly scrollWidth: number; readonly scrollHeight: number }
): { readonly left: number; readonly top: number } {
  return {
    left: anchor.x * content.scrollWidth,
    top: anchor.y * content.scrollHeight,
  };
}

/** What an armed pin tool tells the reader to do next. */
export const MARK_PIN_HINT = 'Click the document to place a point';

/** What an armed region tool tells the reader to do next. */
export const MARK_REGION_HINT =
  'Click to place a point, or drag to select a region (use arrows and Enter for keyboard)';

/**
 * How long a pointer rests on a mark before its comment opens.
 *
 * Short enough to read as a response to pointing, long enough that crossing
 * a paragraph of marked text does not flash a card per word.
 */
export const MARK_HOVER_OPEN_MS = 140;

/**
 * Grace before a card closes after the pointer leaves.
 *
 * The gap between a mark and the card above it is real, and a card that
 * closed while the pointer crossed it could never be reached at all.
 */
export const MARK_HOVER_CLOSE_MS = 220;

/**
 * What `stickyId` holds while a new comment is being written.
 *
 * A colon cannot occur in a service-minted id, which is the same reason the
 * provisional mark key below is shaped this way, so this can never collide
 * with a real comment.
 */
const COMPOSING = 'composing:new';

/**
 * The key a provisional mark is painted under.
 *
 * A colon cannot occur in a server-minted comment id, which is base64url, so
 * this can never collide with a real one. That matters because the pairing
 * handler and the unwrap pass both address marks by this key, and a collision
 * would light the wrong comment or strand a mark on the page.
 */
export const PENDING_MARK_ID = 'pending:target';

/**
 * Paints the target the reader has aimed but not yet posted.
 *
 * Runs inside the same pass as the posted marks rather than beside it. Two
 * passes would mean two places that decide what the document shows, and the
 * provisional mark would survive a refresh that removed everything else.
 */
export function paintPendingMark(
  host: HTMLElement,
  pins: HTMLElement,
  anchor: CommentAnchor | null
): boolean {
  const surface = anchorSurfaceFor(host);
  if (surface !== undefined)
    invalidateImageMarkRequests(surface, PENDING_MARK_ID);
  if (anchor === null) {
    postFrame(
      host.querySelector<HTMLIFrameElement>('iframe.usercontent-frame'),
      {
        type: 'relic:clear-mark',
        id: PENDING_MARK_ID,
      }
    );
    return false;
  }
  if (anchor.kind === 'text') {
    wrapTextQuote(host, anchor.quote, PENDING_MARK_ID);
    const painted = host.querySelector(
      `mark[data-comment-id="${PENDING_MARK_ID}"]`
    );
    painted?.classList.add('is-pending');
    return false;
  }
  if (anchor.kind === 'pin') {
    // A framed relic scrolls inside its frame, so a pin over it is drawn
    // there by its adapter, which marks the provisional one itself.
    const framed =
      surface === undefined ? undefined : adapterFor(anchor, surface);
    if (surface !== undefined && framed !== undefined) {
      framed.paint(surface, pins, anchor, PENDING_MARK_ID);
      return false;
    }
    const pin = document.createElement('div');
    // Not a button: there is no comment to scroll to yet, and a control that
    // answers a press by doing nothing is the defect this whole change removed.
    pin.className = 'comment-pin is-pending';
    pin.dataset.commentId = PENDING_MARK_ID;
    const offsets = pinOffsets(anchor, host);
    pin.style.left = `${offsets.left}px`;
    pin.style.top = `${offsets.top}px`;
    pins.appendChild(pin);
    return false;
  }
  // A precise kind paints its provisional mark through the same adapter that
  // paints the posted one, so the reader sees the thing they aimed at rather
  // than a preview that differs from the result.
  if (surface === undefined) return false;
  const adapter = adapterFor(anchor, surface);
  if (adapter === undefined) return false;
  const requested = adapter.paint(surface, pins, anchor, PENDING_MARK_ID);
  for (const root of [pins, host]) {
    for (const painted of root.querySelectorAll(
      `[data-comment-id="${PENDING_MARK_ID}"]`
    )) {
      painted.classList.add('is-pending');
    }
  }
  return requested;
}

/**
 * The element geometry is measured against, given the stage marks live on.
 *
 * The artifact, when there is exactly one: the `img`, the `video`, the frame,
 * the page canvas. Otherwise the stage stands in as its own content box,
 * which is right for flowing text where there is no single framed object and
 * the host *is* the content.
 *
 * `undefined` never happens today and is kept in the signature because a
 * future class could render more than one candidate, and silently picking
 * the first would put marks on whichever one happened to be first in the DOM.
 */
export function anchorSurfaceFor(host: HTMLElement): AnchorSurface | undefined {
  const candidates = host.querySelectorAll(
    '.otio-view, img.relic-image, video.relic-media, audio.relic-media, iframe.usercontent-frame, canvas.relic-page'
  );
  if (candidates.length > 1) return undefined;
  const only = candidates.item?.(0) ?? candidates[0];
  return {
    host,
    content: only ? (only as HTMLElement) : host,
  };
}

/**
 * What the composer says the next comment is about.
 *
 * Having no target is a state with wording rather than a blank, because the
 * blank is what shipped: nothing on the page said marks existed, and a reader
 * who had selected something by accident had no way to find out that the next
 * comment they wrote was about to land on it.
 */
export function markTargetLabel(
  anchor: CommentAnchor | null,
  surface?: AnchorSurface
): string {
  if (anchor === null) return 'Commenting on the whole document';
  if (anchor.kind === 'pin') return 'Commenting on a point';
  if (anchor.kind === 'image') return 'Commenting on an image.';
  if (anchor.kind === 'text') return quotedTargetLabel(anchor.quote);
  return anchorLabel(anchor, surface) ?? UNSUPPORTED_ANCHOR_LABEL;
}

/** The aiming controls, and the one target they hold between them. */
export interface MarkControls {
  /**
   * The chip the composer carries in every state, including holding no target
   * at all. That state is the one worth announcing: it answers "can I comment
   * on a line", and before this there was nothing on the page that did.
   */
  readonly chip: HTMLElement;
  /** The row offering the pin tool, or saying why this relic cannot have one. */
  readonly tools: HTMLElement;
  /** Binds a rendered stage, and decides there whether marks can work at all. */
  attach(host: HTMLElement): void;
  /** Read once, when a comment is posted. */
  target(): CommentAnchor | null;
  /** Back to the whole document, with the pin tool disarmed. */
  clear(): void;
  /** Puts back a target a refused post had taken, unless the reader has chosen another. */
  restore(anchor: CommentAnchor): void;
}

export interface MarkDeps {
  /** Promise that resolves when the thread has finished initialising. */
  readonly ready?: Promise<void>;
  /** Whether the thread has finished initialising. */
  readonly isReady?: () => boolean;
  /** Aiming a mark is the start of writing one, so the thread comes open. */
  readonly open: () => void;
  /** Where the reader types, once a target is locked. */
  readonly focusBody: () => void;
  /**
   * Repaints the document's marks, because the target changed.
   *
   * A chip that names a quote while the page shows nothing tells the reader
   * where their comment is going and gives them no way to check it. The
   * target is painted on the document from the same pass that paints posted
   * comments, so a provisional mark and a real one cannot drift apart.
   */
  readonly repaint: () => void;
  /**
   * Writes the comment where the reader is looking, rather than in a sidebar
   * they are not looking at.
   *
   * Returns false when the page cannot compose here: composing needs an
   * identity, verifying one needs the magic-link flow, and that flow lives
   * in the sidebar. A panel that offered a field nobody could post from
   * would be worse than the hand-off.
   */
  readonly compose?: (
    anchor: CommentAnchor,
    box: AnchorBox | undefined,
    options?: ComposeOptions
  ) => boolean;
  readonly suggestionSelection?: (range: Range) => {
    readonly applied: boolean;
    readonly suggesting: boolean;
    readonly canSuggest: boolean;
    readonly replyId: string | null;
  };
  readonly suggestSelection?: (range: Range) => void;
  readonly replyToSuggestion?: (id: string, box: AnchorBox) => void;
}

/** What a composer opened over the page is told beyond where it goes. */
export interface ComposeOptions {
  /**
   * Whether the field takes focus. False while the reader is still adjusting
   * what the comment is about, because focus belongs to the control they
   * are adjusting it with.
   */
  readonly focus?: boolean;
  /**
   * Measures the target again, in the host's content coordinates, for a page
   * that moved under the panel: a stage going into fullscreen or coming out.
   */
  readonly reanchor?: () => AnchorBox | undefined;
}

/**
 * Tells the media player what a comment is aimed at, or that it no longer is.
 *
 * Dispatched on the player's own controls, because that is where it listens
 * and an event dispatched on the stage around it bubbles away from the
 * player rather than down into it. It still bubbles out to the stage, so
 * anything listening there hears it too.
 */
function tellPlayer(
  host: HTMLElement,
  type: 'relic:time-selection' | 'relic:time-selection-cleared',
  anchor?: CommentAnchor
): void {
  if (typeof CustomEvent !== 'function') return;
  const player =
    host.querySelector<HTMLElement>('.custom-media-player') ?? host;
  if (typeof player.dispatchEvent !== 'function') return;
  player.dispatchEvent(
    new CustomEvent(type, {
      bubbles: true,
      ...(anchor !== undefined ? { detail: { anchor } } : {}),
    })
  );
}

/**
 * Leaves fullscreen when something inside this stage holds it, then runs
 * `next`.
 *
 * The sidebar sits outside the fullscreen element and cannot be seen from
 * inside it, so anything that has to put the reader in the sidebar has to
 * bring the page back first.
 */
function leaveStageFullscreen(host: HTMLElement, next: () => void): void {
  const shown = document.fullscreenElement;
  if (
    shown === null ||
    shown === undefined ||
    !host.contains(shown) ||
    typeof document.exitFullscreen !== 'function'
  ) {
    next();
    return;
  }
  Promise.resolve(document.exitFullscreen()).then(next, next);
}

/**
 * A box reported by the frame, in the host's content coordinates.
 *
 * Two conversions, and both are easy to forget. The frame measures against
 * its own viewport, so the iframe's position has to be added, and the host
 * scrolls its children, so its scroll has to be added after that. Doing it
 * here means the popover code never sees a frame coordinate.
 */
export function frameAnchorBox(
  frame: HTMLElement,
  rect: FrameRect,
  host: HTMLElement
): AnchorBox {
  const framed = frame.getBoundingClientRect();
  return anchorFromClientRect(
    {
      left: framed.left + rect.left,
      top: framed.top + rect.top,
      width: rect.width,
      height: rect.height,
    },
    host.getBoundingClientRect(),
    host
  );
}

/**
 * Writes a placement onto a panel already inserted in the host.
 *
 * Inserted first because the panel's own height decides whether it fits
 * above the thing it points at, and an element outside the document has no
 * height to read.
 */
function positionPanel(
  panel: HTMLElement,
  anchor: AnchorBox,
  host: HTMLElement
): void {
  const placed = placePopover(
    anchor,
    { width: panel.offsetWidth, height: panel.offsetHeight },
    host
  );
  panel.style.left = `${placed.left}px`;
  panel.style.top = `${placed.top}px`;
  panel.dataset['side'] = placed.side;
}

/**
 * Reads the selection the browser has finished settling.
 *
 * `mouseup` fires before the selection it produced is readable, so a handler
 * that reads immediately reads the previous one. Ten milliseconds is what
 * haiku's review app settled on for the same reason.
 */
function afterSelection(run: () => void): void {
  window.setTimeout(run, 10);
}

/**
 * The controls that let a reader aim a comment, and see what it is aimed at.
 *
 * Before this the target was set by any selection and rendered nowhere, so a
 * stray selection silently anchored the next comment to an unrelated line and
 * nothing on the page said so. Three changes fix that and they are one unit: a
 * selection now only offers a target, the composer always names the target it
 * holds, and a point is placed by an armed tool rather than by whichever click
 * happened to miss the text.
 */
export function buildMarkControls(deps: MarkDeps): MarkControls {
  let anchor: CommentAnchor | null = null;
  let previewTarget: CommentAnchor | null = null;
  let host: HTMLElement | undefined;
  let bubble: HTMLElement | undefined;
  let mode: HTMLElement | undefined;
  let hint: HTMLElement | undefined;
  let teardownStage: (() => void) | undefined;
  let dragOrigin:
    | { clientX: number; clientY: number; unit: { x: number; y: number } }
    | undefined;
  let isDragging = false;
  let suppressClick = false;
  let drawingBox: HTMLElement | undefined;
  /**
   * Watches for an artifact that mounts after the stage does.
   *
   * The PDF renderer is a lazily imported chunk, so the page canvas appears
   * well after `attach` runs. Without this the tools row describes a stage
   * that has not finished rendering.
   */
  let lateArtifact: MutationObserver | undefined;
  let timeMode: HTMLElement | undefined;
  let timeHint: HTMLElement | undefined;
  let spanStart: number | null = null;
  let quoteAction: HTMLElement | undefined;
  let keyboardBox: HTMLElement | undefined;
  let keyboardRect: { x: number; y: number; w: number; h: number } | undefined;
  const chip = document.createElement('div');
  chip.className = 'compose-target';
  // Polite: a target arriving is worth announcing to a reader who cannot see
  // the chip change, and never worth interrupting one mid sentence.
  chip.setAttribute('aria-live', 'polite');

  const tools = document.createElement('div');
  tools.className = 'thread-tools';

  // One element rather than one per repaint, because there is one clear
  // control and its listener is attached once.
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.className = 'compose-target-clear';
  reset.textContent = 'Clear';
  reset.setAttribute('aria-label', 'Comment on the whole document instead');

  const dismiss = (): void => {
    bubble?.remove();
    bubble = undefined;
    quoteAction?.remove();
    quoteAction = undefined;
  };

  /** The button's own pressed state is the armed state, so there is one. */
  const armed = (): boolean => mode?.getAttribute('aria-pressed') === 'true';

  const removeKeyboardBox = (): void => {
    keyboardBox?.remove();
    keyboardBox = undefined;
    keyboardRect = undefined;
  };

  const disarmSpan = (): void => {
    spanStart = null;
    if (timeMode !== undefined) {
      timeMode.setAttribute('aria-pressed', 'false');
      const isAudio = host?.querySelector('audio') !== null;
      timeMode.textContent = isAudio
        ? 'Comment on this moment'
        : 'Comment on this frame';
    }
    timeHint?.remove();
    timeHint = undefined;
  };

  const disarm = (): void => {
    mode?.setAttribute('aria-pressed', 'false');
    host?.classList.remove('is-pinning');
    hint?.remove();
    hint = undefined;
    removeKeyboardBox();
    postFrame(
      host?.querySelector<HTMLIFrameElement>('iframe.usercontent-frame'),
      {
        type: 'relic:arm-pointing',
        armed: false,
      }
    );
  };

  const cancelAiming = (): void => {
    dismiss();
    disarm();
    disarmSpan();
    removeKeyboardBox();
    if (host !== undefined) tellPlayer(host, 'relic:time-selection-cleared');
  };

  const paintChip = (): void => {
    const label = document.createElement('span');
    label.className = 'compose-target-label';
    label.textContent = markTargetLabel(
      anchor,
      host === undefined ? undefined : anchorSurfaceFor(host)
    );
    if (anchor === null) {
      chip.replaceChildren(label);
      return;
    }
    chip.replaceChildren(label, reset);
  };

  const clear = (): void => {
    anchor = null;
    previewTarget = null;
    dragOrigin = undefined;
    isDragging = false;
    suppressClick = false;
    drawingBox?.remove();
    drawingBox = undefined;
    cancelAiming();
    paintChip();
    deps.repaint();
    deps.focusBody();
  };
  reset.addEventListener('click', clear);

  const aim = (
    next: CommentAnchor,
    keepSpanArmed = false,
    focusBody = true
  ): void => {
    anchor = next;
    dismiss();
    disarm();
    if (!keepSpanArmed) disarmSpan();
    removeKeyboardBox();
    paintChip();
    deps.repaint();
    deps.open();
    if (focusBody) {
      deps.focusBody();
    }
    if (next.kind === 'time' && host !== undefined) {
      tellPlayer(host, 'relic:time-selection', next);
    }
  };
  const aimOnStage = (next: CommentAnchor, box?: AnchorBox): void => {
    dismiss();
    disarm();
    disarmSpan();
    removeKeyboardBox();
    if (deps.compose?.(next, box) === true) {
      return;
    }
    if (deps.isReady && !deps.isReady() && deps.ready) {
      void deps.ready.then(() => {
        if (deps.compose?.(next, box) === true) {
          return;
        }
        aim(next);
      });
      return;
    }
    aim(next);
  };
  const arm = (): void => {
    const surface = host;
    if (mode === undefined || surface === undefined) return;
    mode.setAttribute('aria-pressed', 'true');
    surface.classList.add('is-pinning');
    const said = document.createElement('p');
    said.className = 'mark-hint';
    said.setAttribute('aria-live', 'polite');
    const isImg = surface.querySelector('img.relic-image') !== null;
    said.textContent = isImg ? MARK_REGION_HINT : MARK_PIN_HINT;
    // looking at the document, the sidebar is not on the row at all at narrow
    // width, and a hint that took layout space would shift the line under the
    // cursor between arming and the click that places the point.
    surface.appendChild(said);
    hint = said;

    const s = anchorSurfaceFor(surface);
    if (isImg && s) {
      removeKeyboardBox();
      keyboardRect = { x: 0.35, y: 0.35, w: 0.3, h: 0.3 };
      const kbox = document.createElement('div');
      kbox.className = 'comment-region is-drawing is-pending is-keyboard';
      surface.appendChild(kbox);
      keyboardBox = kbox;

      const box = boxFromUnit(s, keyboardRect);
      if (box) {
        kbox.style.left = `${box.left}px`;
        kbox.style.top = `${box.top}px`;
        kbox.style.width = `${box.width}px`;
        kbox.style.height = `${box.height}px`;
      }
      if (surface.tabIndex < 0) surface.tabIndex = 0;
      surface.focus?.();
    } else {
      if (surface.tabIndex < 0) surface.tabIndex = 0;
      surface.focus?.();
    }

    postFrame(
      surface.querySelector<HTMLIFrameElement>('iframe.usercontent-frame'),
      {
        type: 'relic:arm-pointing',
        armed: true,
      }
    );
  };

  /**
   * Two verbs over the words, and a way out.
   *
   * The intermediate step exists because selecting text is not a declaration
   * of intent: most selections are made to read or to copy, and a panel that
   * goes straight to a composer treats every one of them as the start of a
   * comment. One builder rather than two, so a selection inside a sandboxed
   * frame is offered exactly what a selection on this origin is.
   */
  const showOffer = (offered: {
    readonly target: CommentAnchor;
    readonly anchorBox: AnchorBox;
    readonly text: string;
    readonly canCopy: boolean;
    readonly deselect: () => void;
    readonly range?: Range;
    readonly applied?: boolean;
    readonly replyId?: string | null;
    readonly canSuggest?: boolean;
  }): void => {
    const surface = host;
    if (surface === undefined) return;
    const panel: HTMLElement = selectionOffer({
      text: offered.text,
      canCopy: offered.canCopy,
      onCopy: () => {
        void (async () => {
          if (await copyText(offered.text)) {
            dismiss();
            return;
          }
          // The clipboard is refused often enough to matter, and claiming a
          // copy that did not happen leaves the reader pasting whatever they
          // copied an hour ago. The selection is still live, so the keyboard
          // route still works and the panel says so.
          const note = document.createElement('p');
          note.className = 'popover-note';
          note.textContent = COPY_FAILED_NOTE;
          panel.appendChild(note);
          positionPanel(panel, offered.anchorBox, surface);
        })();
      },
      onComment: () => {
        // Captured when the panel appeared rather than re-read on click, so
        // what gets anchored is what the reader was offered.
        if (deps.compose?.(offered.target, offered.anchorBox) === true) {
          dismiss();
          return;
        }
        if (deps.isReady && !deps.isReady() && deps.ready) {
          dismiss();
          void deps.ready.then(() => {
            if (deps.compose?.(offered.target, offered.anchorBox) === true) {
              return;
            }
            aim(offered.target);
          });
          return;
        }
        dismiss();
        aim(offered.target);
      },
      ...(offered.canSuggest && offered.range
        ? {
            onSuggest: () => {
              dismiss();
              deps.suggestSelection?.(offered.range!);
            },
          }
        : {}),
      ...(offered.applied
        ? {
            allowComment: false,
            reason:
              'This view is read-only. Reply to a suggestion to discuss it.',
            ...(offered.replyId
              ? {
                  onReply: () => {
                    dismiss();
                    deps.replyToSuggestion?.(
                      offered.replyId!,
                      offered.anchorBox
                    );
                  },
                }
              : {}),
          }
        : {}),
      onCancel: () => {
        dismiss();
        offered.deselect();
      },
    });
    surface.appendChild(panel);
    positionPanel(panel, offered.anchorBox, surface);
    bubble = panel;
  };

  /** Offers a target for a settled selection, and offers nothing otherwise. */
  const offer = (): void => {
    const surface = host;
    if (surface === undefined) return;
    const selection = window.getSelection();
    if (
      selection === null ||
      selection.isCollapsed ||
      selection.rangeCount === 0
    ) {
      dismiss();
      return;
    }
    const range = selection.getRangeAt(0);
    const suggestion = deps.suggestionSelection?.(range);
    if (suggestion?.suggesting) {
      dismiss();
      return;
    }
    if (!surface.contains(range.commonAncestorContainer)) {
      dismiss();
      return;
    }
    const quote = selection.toString().trim();
    // A structured view names its own anchor for a selection it drew, such as a
    // table cell. Cell text is not selectable (the grid is user-select: none), so
    // the view is asked first, and empty text is refused only when it names nothing.
    const viewAnchor = structuredViewFor(surface)?.selectionAnchor();
    if (quote.length === 0 && viewAnchor === undefined) {
      dismiss();
      return;
    }
    // Captured before the bubble is built, and the bubble is only offered if
    // it succeeded. A button that anchors to a position the reader did not
    // select is worse than no button: the chip names their words either way,
    // so the only place the difference shows is the mark, after posting.
    const captured =
      viewAnchor ?? captureSelectionQuote(surface, range, selection);
    if (captured === null && !suggestion?.applied) {
      dismiss();
      return;
    }
    const target: CommentAnchor = captured ?? { kind: 'text', quote };

    dismiss();
    const rect = range.getBoundingClientRect();
    const box = surface.getBoundingClientRect();
    // Content coordinates, not viewport ones: the stage scrolls its own
    // children, so an offset measured against the visible box would leave the
    // panel behind the moment the reader scrolls.
    showOffer({
      target,
      anchorBox: anchorFromClientRect(rect, box, surface),
      // A view's selection has no words, so the offer names what it is about,
      // and Copy is offered only for the reader's own text.
      text:
        quote.length > 0
          ? quote
          : markTargetLabel(target, anchorSurfaceFor(surface)).replace(
              /^Commenting on /,
              ''
            ),
      canCopy: quote.length > 0,
      ...(suggestion?.canSuggest ? { range: range.cloneRange() } : {}),
      applied: suggestion?.applied ?? false,
      replyId: suggestion?.replyId ?? null,
      canSuggest: suggestion?.canSuggest ?? false,
      deselect: () => {
        window.getSelection()?.removeAllRanges();
      },
    });
    if (suggestion?.applied) return;

    // Keyboard and sidebar affordance
    const qa = document.createElement('button');
    qa.type = 'button';
    qa.className = 'mark-quote-action';
    qa.textContent = 'Quote selection';
    const shortQuote =
      quote.length > 24 ? `${quote.slice(0, 24).trimEnd()}…` : quote;
    qa.setAttribute('aria-label', `Quote "${shortQuote}"`);
    qa.addEventListener('click', () => {
      aim(target);
    });
    tools.appendChild(qa);
    quoteAction = qa;
  };

  /** Places a point, but only for a click the reader armed the tool for. */
  const place = (event: MouseEvent): void => {
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    const surface = host;
    if (surface === undefined || !armed()) return;
    if (!(event.target instanceof Element)) return;
    // An existing mark, the bubble and the conversation are controls. Only the
    // document itself takes a point.
    if (
      event.target.closest(
        '.comment-pin, .comment-region, .mark-bubble, .thread'
      )
    ) {
      return;
    }
    const rect = surface.getBoundingClientRect();
    const fraction = pinFraction(
      {
        left: rect.left,
        top: rect.top,
        scrollLeft: surface.scrollLeft,
        scrollTop: surface.scrollTop,
        scrollWidth: surface.scrollWidth,
        scrollHeight: surface.scrollHeight,
      },
      event.clientX,
      event.clientY
    );
    // A click the stage cannot place leaves the tool armed, because nothing
    // was placed and disarming would read as though something had been.
    if (fraction === undefined) return;
    const offsets = pinOffsets(fraction, surface);
    const box = {
      left: offsets.left - 10,
      top: offsets.top - 10,
      width: 20,
      height: 20,
    };
    aimOnStage({ kind: 'pin', ...fraction }, box);
  };

  const onMouseDown = (event: MouseEvent): void => {
    // A new press changes the selection before its next offer is drawn.
    // Keep the previous offer from being used for the wrong selection.
    if (
      bubble !== undefined &&
      event.target instanceof Element &&
      !bubble.contains(event.target)
    ) {
      dismiss();
    }
    if (!armed()) return;
    if (!(event.target instanceof Element)) return;
    if (
      event.target.closest(
        '.comment-pin, .comment-region, .mark-bubble, .thread'
      )
    ) {
      return;
    }
    if (host === undefined) return;
    const surface = anchorSurfaceFor(host);
    if (surface === undefined || !isImageElement(surface.content)) return;

    const start = unitFromPointer(surface, event.clientX, event.clientY);
    if (start === undefined) {
      // Pressed outside the image content box (in the letterbox). Do not start
      // a drag so that clicks in the letterbox never clamp to the picture.
      return;
    }

    dragOrigin = {
      clientX: event.clientX,
      clientY: event.clientY,
      unit: start,
    };
    isDragging = false;
    suppressClick = false;
    // Prevent default browser image dragging so mousemove tracks smoothly:
    event.preventDefault();
  };

  const onMouseMove = (event: MouseEvent): void => {
    if (dragOrigin === undefined || host === undefined) return;
    const surface = anchorSurfaceFor(host);
    if (surface === undefined) return;

    const dx = event.clientX - dragOrigin.clientX;
    const dy = event.clientY - dragOrigin.clientY;
    if (!isDragging && Math.hypot(dx, dy) >= 4) {
      isDragging = true;
      suppressClick = true;
    }
    if (!isDragging) return;

    if (drawingBox === undefined) {
      drawingBox = document.createElement('div');
      drawingBox.className = 'comment-region is-drawing is-pending';
      host.appendChild(drawingBox);
    }

    const current = unitFromPointer(surface, event.clientX, event.clientY);
    if (current === undefined) {
      drawingBox.style.display = 'none';
      return;
    }

    const rect = rectFromCorners(
      dragOrigin.unit,
      current,
      unitMinimumForPixels(surface, MIN_REGION_PX) ?? 0.005
    );
    if (rect === undefined) {
      drawingBox.style.display = 'none';
      return;
    }

    const box = boxFromUnit(surface, rect);
    if (box === undefined) {
      drawingBox.style.display = 'none';
      return;
    }

    drawingBox.style.display = 'block';
    drawingBox.style.left = `${box.left}px`;
    drawingBox.style.top = `${box.top}px`;
    drawingBox.style.width = `${box.width}px`;
    drawingBox.style.height = `${box.height}px`;
  };

  const onMouseUp = (event: MouseEvent): void => {
    if (dragOrigin === undefined || host === undefined) return;
    const wasDragging = isDragging;
    const start = dragOrigin.unit;
    dragOrigin = undefined;
    isDragging = false;
    drawingBox?.remove();
    drawingBox = undefined;

    if (wasDragging) {
      suppressClick = true;
      const surface = anchorSurfaceFor(host);
      if (surface === undefined) return;
      const current = unitFromPointer(surface, event.clientX, event.clientY);
      // A drag ending in the letterbox outside the image must not silently
      // clamp onto the picture; it produces no anchor and leaves the tool armed.
      if (current === undefined) return;
      const rect = rectFromCorners(
        start,
        current,
        unitMinimumForPixels(surface, MIN_REGION_PX) ?? 0.005
      );
      if (rect === undefined) return;
      const box = boxFromUnit(surface, rect);
      aimOnStage({ kind: 'region', rect }, box);
    }
  };
  const onTouchStart = (event: TouchEvent): void => {
    if (!armed()) return;
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (!touch || !(event.target instanceof Element)) return;
    if (
      event.target.closest(
        '.comment-pin, .comment-region, .mark-bubble, .thread'
      )
    ) {
      return;
    }
    if (host === undefined) return;
    const surface = anchorSurfaceFor(host);
    if (surface === undefined || !isImageElement(surface.content)) return;

    const start = unitFromPointer(surface, touch.clientX, touch.clientY);
    if (start === undefined) return;

    dragOrigin = {
      clientX: touch.clientX,
      clientY: touch.clientY,
      unit: start,
    };
    isDragging = false;
    suppressClick = false;
  };

  const onTouchMove = (event: TouchEvent): void => {
    if (dragOrigin === undefined || host === undefined) return;
    if (event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (!touch) return;
    const surface = anchorSurfaceFor(host);
    if (surface === undefined) return;

    const dx = touch.clientX - dragOrigin.clientX;
    const dy = touch.clientY - dragOrigin.clientY;
    if (!isDragging && Math.hypot(dx, dy) >= 6) {
      isDragging = true;
      suppressClick = true;
    }
    if (!isDragging) return;

    // Prevent touch scrolling while actively dragging a region on the image:
    event.preventDefault();

    if (drawingBox === undefined) {
      drawingBox = document.createElement('div');
      drawingBox.className = 'comment-region is-drawing is-pending';
      host.appendChild(drawingBox);
    }

    const current = unitFromPointer(surface, touch.clientX, touch.clientY);
    if (current === undefined) {
      drawingBox.style.display = 'none';
      return;
    }

    const rect = rectFromCorners(
      dragOrigin.unit,
      current,
      unitMinimumForPixels(surface, MIN_REGION_PX) ?? 0.005
    );
    if (rect === undefined) {
      drawingBox.style.display = 'none';
      return;
    }

    const box = boxFromUnit(surface, rect);
    if (box === undefined) {
      drawingBox.style.display = 'none';
      return;
    }

    drawingBox.style.display = 'block';
    drawingBox.style.left = `${box.left}px`;
    drawingBox.style.top = `${box.top}px`;
    drawingBox.style.width = `${box.width}px`;
    drawingBox.style.height = `${box.height}px`;
  };

  const onTouchEnd = (event: TouchEvent): void => {
    if (dragOrigin === undefined || host === undefined) return;
    const wasDragging = isDragging;
    const start = dragOrigin.unit;
    dragOrigin = undefined;
    isDragging = false;
    drawingBox?.remove();
    drawingBox = undefined;

    if (wasDragging) {
      suppressClick = true;
      const touch = event.changedTouches[0];
      if (!touch) return;
      const surface = anchorSurfaceFor(host);
      if (surface === undefined) return;
      const current = unitFromPointer(surface, touch.clientX, touch.clientY);
      if (current === undefined) return;
      const rect = rectFromCorners(
        start,
        current,
        unitMinimumForPixels(surface, MIN_REGION_PX) ?? 0.005
      );
      if (rect === undefined) return;
      const box = boxFromUnit(surface, rect);
      aimOnStage({ kind: 'region', rect }, box);
    }
  };

  // Bound to the document once, here rather than in `attach`, because a
  // comparison closing rebuilds the stage and attaches again: listeners added
  // there would accumulate one copy per visit.
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      if (spanStart !== null) {
        disarmSpan();
        return;
      }
      if (
        armed() ||
        keyboardBox !== undefined ||
        bubble !== undefined ||
        isDragging
      ) {
        cancelAiming();
        return;
      }
      if (anchor !== null) {
        clear();
      }
      return;
    }

    if (!armed()) return;

    const surface = host;
    if (surface === undefined) return;
    const s = anchorSurfaceFor(surface);
    const content = s?.content ?? surface;
    const isImg =
      content.tagName === 'IMG' || surface.querySelector('img') !== null;

    if (isImg && keyboardRect !== undefined) {
      let handled = false;
      const step = 0.05;
      if (event.shiftKey) {
        if (event.key === 'ArrowRight') {
          keyboardRect.w = Math.min(1 - keyboardRect.x, keyboardRect.w + step);
          handled = true;
        } else if (event.key === 'ArrowLeft') {
          keyboardRect.w = Math.max(0.05, keyboardRect.w - step);
          handled = true;
        } else if (event.key === 'ArrowDown') {
          keyboardRect.h = Math.min(1 - keyboardRect.y, keyboardRect.h + step);
          handled = true;
        } else if (event.key === 'ArrowUp') {
          keyboardRect.h = Math.max(0.05, keyboardRect.h - step);
          handled = true;
        }
      } else {
        if (event.key === 'ArrowRight') {
          keyboardRect.x = Math.min(1 - keyboardRect.w, keyboardRect.x + step);
          handled = true;
        } else if (event.key === 'ArrowLeft') {
          keyboardRect.x = Math.max(0, keyboardRect.x - step);
          handled = true;
        } else if (event.key === 'ArrowDown') {
          keyboardRect.y = Math.min(1 - keyboardRect.h, keyboardRect.y + step);
          handled = true;
        } else if (event.key === 'ArrowUp') {
          keyboardRect.y = Math.max(0, keyboardRect.y - step);
          handled = true;
        }
      }

      if (handled) {
        event.preventDefault();
        if (keyboardBox && s) {
          const box = boxFromUnit(s, keyboardRect);
          if (box) {
            keyboardBox.style.left = `${box.left}px`;
            keyboardBox.style.top = `${box.top}px`;
            keyboardBox.style.width = `${box.width}px`;
            keyboardBox.style.height = `${box.height}px`;
          }
        }
        return;
      }

      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        const box = s ? boxFromUnit(s, keyboardRect) : undefined;
        aimOnStage({ kind: 'region', rect: { ...keyboardRect } }, box);
        return;
      }
    } else if (!isImg) {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        aimOnStage({ kind: 'pin', x: 0.5, y: 0.5 });
        return;
      }
    }
  };

  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('selectionchange', () => {
    const live = window.getSelection();
    if (live === null || live.isCollapsed) dismiss();
  });

  paintChip();

  return {
    chip,
    tools,
    target: () => previewTarget ?? anchor,
    clear,
    restore: (next) => {
      if (anchor !== null || previewTarget !== null) return;
      anchor = next;
      paintChip();
      deps.repaint();
    },
    attach: (next) => {
      const stageChanged = host !== next;
      if (stageChanged) {
        dismiss();
        disarm();
        teardownStage?.();
        teardownStage = undefined;
        disarmSpan();
        host = next;
      }

      if (
        next.querySelector('.doc-download') !== null ||
        next.classList?.contains?.('stage-download') ||
        (next.querySelector('.notice') !== null &&
          next.querySelector('.doc, img, video, audio, canvas, iframe') ===
            null)
      ) {
        mode = undefined;
        timeMode = undefined;
        tools.replaceChildren();
        return;
      }

      // Hoisted because the listener binding below needs it too, and unlike
      // the page canvas a frame is present the moment the stage is built:
      // `sandboxFrame` creates the iframe synchronously, so there is no late
      // arrival to wait for here.
      const isFramed = next.querySelector('iframe.usercontent-frame') !== null;

      /**
       * Build the row from the artifact that is on the page right now.
       *
       * Wrapped in a function rather than run once, because one of these
       * artifacts mounts after `attach` does. The PDF renderer is a lazily
       * imported chunk, deliberately, so that readers of every other class
       * do not download it; the consequence is that at attach time there is
       * no page canvas and a row decided here would describe a stage that
       * has not finished rendering. That is not a race to tolerate, it is
       * the normal case for that class.
       */
      const describeTools = (): void => {
        const isImg = next.querySelector('img.relic-image') !== null;
        const isPdf = next.querySelector('canvas.relic-page') !== null;
        const media = next.querySelector(
          'video.relic-media, audio.relic-media, video, audio'
        ) as HTMLMediaElement | null;

        if (next.querySelector('.model-view') !== null) {
          mode = undefined;
          timeMode = undefined;
          tools.replaceChildren();
          return;
        }

        if (next.querySelector('.otio-view') !== null) {
          mode = undefined;
          timeMode = undefined;
          const hint = document.createElement('span');
          hint.className = 'thread-hint';
          hint.textContent = 'Point or range on a named track';
          tools.replaceChildren(hint);
        } else if (isFramed) {
          const toggle = document.createElement('button');
          toggle.type = 'button';
          toggle.className = 'mark-mode';
          toggle.textContent = 'Point at something';
          toggle.setAttribute('aria-pressed', 'false');
          toggle.addEventListener('click', () => {
            if (armed()) disarm();
            else arm();
          });
          mode = toggle;

          const framedHint = document.createElement('span');
          framedHint.className = 'thread-hint';
          framedHint.textContent = 'Select text inside document to quote';
          tools.replaceChildren(toggle, framedHint);
        } else if (media !== null) {
          const isAudio = media.tagName === 'AUDIO';
          const timeToggle = document.createElement('button');
          timeToggle.type = 'button';
          timeToggle.className = 'mark-mode mark-time';
          timeToggle.textContent = isAudio
            ? 'Comment on this moment'
            : 'Comment on this frame';
          timeToggle.setAttribute('aria-pressed', 'false');
          timeToggle.addEventListener('click', () => {
            disarm();
            const t = media.currentTime;
            if (typeof media.pause === 'function') {
              media.pause();
            }
            if (spanStart === null) {
              spanStart = t;
              timeToggle.setAttribute('aria-pressed', 'true');
              timeToggle.textContent = 'Mark end of span';
              aim({ kind: 'time', t }, true);
              const said = document.createElement('p');
              said.className = 'mark-hint mark-time-hint';
              said.setAttribute('aria-live', 'polite');
              said.textContent = isAudio
                ? 'Play, seek, or scrub to mark the end of the span, or press Escape to keep this moment.'
                : 'Play, seek, or scrub to mark the end of the span, or press Escape to keep this frame.';
              next.appendChild(said);
              timeHint = said;
            } else {
              const tEnd = t;
              if (tEnd !== spanStart) {
                const start = Math.min(spanStart, tEnd);
                const end = Math.max(spanStart, tEnd);
                aim({ kind: 'time', t: start, t_end: end });
              } else {
                aim({ kind: 'time', t: spanStart });
              }
              disarmSpan();
            }
          });
          timeMode = timeToggle;
          mode = undefined;
          // Audio gets only time mode; video gets time mode. No text hints or broken point controls.
          tools.replaceChildren(timeToggle);
        } else if (isImg) {
          timeMode = undefined;
          const toggle = document.createElement('button');
          toggle.type = 'button';
          toggle.className = 'mark-mode mark-region';
          toggle.textContent = 'Mark a region or point';
          toggle.setAttribute('aria-pressed', 'false');
          toggle.addEventListener('click', () => {
            if (armed()) disarm();
            else arm();
          });
          mode = toggle;
          // Images carry no text to select, so only the region/point control is offered.
          tools.replaceChildren(toggle);
        } else if (isPdf) {
          timeMode = undefined;
          const toggle = document.createElement('button');
          toggle.type = 'button';
          toggle.className = 'mark-mode mark-page';
          toggle.textContent = 'Mark on page';
          toggle.setAttribute('aria-pressed', 'false');
          toggle.addEventListener('click', () => {
            if (armed()) disarm();
            else arm();
          });
          mode = toggle;
          const pdfHint = document.createElement('span');
          pdfHint.className = 'thread-hint';
          pdfHint.textContent = 'Drag a box on the page to mark an area';
          tools.replaceChildren(toggle, pdfHint);
        } else {
          timeMode = undefined;
          const toggle = document.createElement('button');
          toggle.type = 'button';
          toggle.className = 'mark-mode mark-pin';
          toggle.textContent = 'Point at something';
          toggle.setAttribute('aria-pressed', 'false');
          toggle.addEventListener('click', () => {
            if (armed()) disarm();
            else arm();
          });
          mode = toggle;

          const textHint = document.createElement('span');
          textHint.className = 'thread-hint';
          textHint.textContent = 'Select text in document to quote';
          tools.replaceChildren(toggle, textHint);
        }
      };

      /**
       * Which artifacts are on the stage, as a comparable string.
       *
       * The row is rebuilt only when this changes, and that condition is not
       * an optimisation. Arming appends a hint and a keyboard box into the
       * stage, so an observer that reacted to any subtree mutation rebuilt
       * the row in response to its own controls: the fresh toggle came back
       * with `aria-pressed="false"`, `armed()` then read false, and every
       * arrow key was dropped by the handler's own guard. Arming looked
       * correct on screen, with the crosshair and the keyboard box both
       * visible, and did nothing.
       */
      const artifacts = (): string =>
        [
          'iframe.usercontent-frame',
          'img.relic-image',
          'canvas.relic-page',
          'video.relic-media',
          'audio.relic-media',
          '.otio-view',
        ]
          .filter((selector) => next.querySelector(selector) !== null)
          .join(',');

      // `attach` runs again on every repaint, and a repaint happens while a
      // reader is aiming: the resize observer fires as the keyboard box is
      // sized. Rebuilding the row then replaces the toggle that `arm` had
      // just marked pressed, so `mode` ends up on an orphaned button and
      // `armed()` reads false while the stage still shows the crosshair, the
      // hint, and the keyboard box. Arming looked correct and every arrow key
      // was dropped by the handler's own guard.
      //
      // So the row is rebuilt only when the artifacts it describes change.
      // The signature is stored on the element rather than in a closure,
      // because each `attach` call makes a fresh closure and a fresh closure
      // remembers nothing.
      const signature = artifacts();
      if (next.dataset.markTools !== signature) {
        next.dataset.markTools = signature;
        describeTools();
      }
      // Watches for an artifact that mounts after the stage does, which for a
      // pdf relic is the normal case rather than a race. Disconnected with
      // the stage: an observer outliving the subtree it watches leaks on
      // every navigation.
      if (typeof MutationObserver !== 'undefined') {
        lateArtifact?.disconnect();
        lateArtifact = new MutationObserver(() => {
          const now = artifacts();
          if (next.dataset.markTools === now) return;
          next.dataset.markTools = now;
          describeTools();
        });
        lateArtifact.observe(next, { childList: true, subtree: true });
      }

      // Repaint on resize and on image load so unit-coordinate regions update
      // whenever the content box dimensions change.
      const updateKeyboardBox = (): void => {
        if (keyboardBox !== undefined && keyboardRect !== undefined) {
          const s = anchorSurfaceFor(host ?? next);
          if (s) {
            const box = boxFromUnit(s, keyboardRect);
            if (box) {
              keyboardBox.style.left = `${box.left}px`;
              keyboardBox.style.top = `${box.top}px`;
              keyboardBox.style.width = `${box.width}px`;
              keyboardBox.style.height = `${box.height}px`;
            }
          }
        }
      };

      // Repaint on resize and on image load so unit-coordinate regions update
      // whenever the content box dimensions change.
      const onResize = (): void => {
        updateKeyboardBox();
        deps.repaint();
      };
      window.addEventListener('resize', onResize);

      let ro: ResizeObserver | undefined;
      if (typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(() => {
          updateKeyboardBox();
          deps.repaint();
        });
        ro.observe(next);
        const surface = anchorSurfaceFor(next);
        if (surface !== undefined && surface.content !== next) {
          ro.observe(surface.content);
        }
      }

      const img = next.querySelector('img.relic-image');
      let onImgLoad: (() => void) | undefined;
      if (isImageElement(img) && 'complete' in img && !img.complete) {
        onImgLoad = (): void => {
          updateKeyboardBox();
          deps.repaint();
        };
        img.addEventListener('load', onImgLoad);
      }

      // Teardown verified: every listener attached to window, ResizeObserver,
      // or image is tracked here and cleaned up when the stage is replaced or
      // controls are cleared, preventing memory leaks across relic navigation.
      teardownStage = (): void => {
        window.removeEventListener('resize', onResize);
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
        next.removeEventListener?.(
          'touchstart',
          onTouchStart as unknown as EventListener
        );
        next.removeEventListener?.(
          'touchmove',
          onTouchMove as unknown as EventListener
        );
        next.removeEventListener?.(
          'touchend',
          onTouchEnd as unknown as EventListener
        );
        ro?.disconnect();
        lateArtifact?.disconnect();
        lateArtifact = undefined;
        if (onImgLoad && img && typeof img.removeEventListener === 'function') {
          img.removeEventListener('load', onImgLoad);
        }
        drawingBox?.remove();
        drawingBox = undefined;
        dragOrigin = undefined;
        isDragging = false;
        suppressClick = false;
      };

      if (next.dataset.markBind !== '1') {
        next.dataset.markBind = '1';
        // Three ways a selection settles, because a selection made with the
        // keyboard or a finger is the same act as one made with a mouse and a
        // pointer-only offer silently excludes both. These are additive to the
        // drag handlers below: `afterSelection` offers nothing when the
        // selection is collapsed, which is the state a drag leaves behind.
        // Pointer gestures on the stage only. Inside a framed document
        // they never reach this origin, and binding them anyway would let a
        // drag in the margin around the frame produce a region anchor
        // measured against the wrong box.
        if (!isFramed) {
          next.addEventListener('mouseup', () => {
            afterSelection(offer);
          });
        }
        next.addEventListener('keyup', () => {
          afterSelection(offer);
        });
        next.addEventListener('touchend', () => {
          afterSelection(offer);
        });
        next.addEventListener('click', place);
        next.addEventListener('mousedown', onMouseDown);
        next.addEventListener('mousemove', onMouseMove);
        next.addEventListener('mouseup', onMouseUp);
        next.addEventListener(
          'touchstart',
          onTouchStart as unknown as EventListener,
          {
            passive: true,
          }
        );
        next.addEventListener(
          'touchmove',
          onTouchMove as unknown as EventListener,
          {
            passive: false,
          }
        );
        next.addEventListener(
          'touchend',
          onTouchEnd as unknown as EventListener
        );
      }
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);

      // The four the shim sends outward. They can only originate in the
      // frame, so they need no framed guard of their own.
      next.addEventListener('relic:frame-selection', ((
        event: CustomEvent<FrameSelectionMessage>
      ) => {
        const msg = event.detail;
        if (!msg?.exact || msg.exact.trim().length === 0) return;
        const target: CommentAnchor = {
          kind: 'quote',
          exact: msg.exact.trim(),
          ...(msg.prefix ? { prefix: msg.prefix } : {}),
          ...(msg.suffix ? { suffix: msg.suffix } : {}),
        };
        const frame = event.target;
        dismiss();
        if (msg.rect === undefined || !(frame instanceof HTMLElement)) {
          // No geometry to draw over, which is what every framed selection
          // looked like before the frame reported boxes. The sidebar takes
          // it, exactly as it did then.
          aim(target);
          return;
        }
        showOffer({
          target,
          anchorBox: frameAnchorBox(frame, msg.rect, next),
          // The mark's quote is capped at 512 bytes, so copying it would
          // hand back less than was selected without saying so. The frame
          // sends the whole selection separately, and when it could not,
          // Copy is not offered rather than offered as a prefix.
          text: msg.text ?? msg.exact,
          canCopy: msg.text !== undefined && msg.truncated !== true,
          // The selection lives in the other origin and there is no message
          // for reaching in to clear it. Taking the panel down is the whole
          // of what this side can do.
          deselect: () => {},
        });
      }) as EventListener);
      next.addEventListener('relic:frame-selection-cleared', () => {
        dismiss();
      });
      next.addEventListener('relic:frame-image', ((
        event: CustomEvent<FrameImageMessage>
      ) => {
        const frame = event.target;
        if (!(frame instanceof HTMLIFrameElement) || !event.detail) return;
        aimOnStage(
          event.detail.anchor,
          frameAnchorBox(frame, event.detail.box, next)
        );
      }) as EventListener);
      next.addEventListener('relic:frame-point', ((
        event: CustomEvent<FramePointMessage>
      ) => {
        if (!armed()) return;
        const msg = event.detail;
        if (!msg) return;
        const frame = event.target;
        const box =
          msg.box && frame instanceof HTMLElement
            ? frameAnchorBox(frame, msg.box, next)
            : undefined;
        aimOnStage({ kind: 'pin', x: msg.x, y: msg.y }, box);
      }) as EventListener);
      next.addEventListener('relic:frame-region', ((
        event: CustomEvent<FrameRegionMessage>
      ) => {
        if (!armed()) return;
        const msg = event.detail;
        if (!msg?.rect) return;
        const frame = event.target;
        const box =
          msg.box && frame instanceof HTMLElement
            ? frameAnchorBox(frame, msg.box, next)
            : undefined;
        aimOnStage({ kind: 'region', rect: msg.rect }, box);
      }) as EventListener);
      // A moment or a span on the scrubber. Written in a panel over the
      // scrubber, exactly as a selection is written over the words, and
      // handed to the sidebar only when the page cannot compose here.
      const aimTemporal = ((
        event: CustomEvent<TimeAimDetail | OtioAimDetail>
      ) => {
        const detail = event.detail;
        if (!detail?.anchor) return;
        const focus = detail.focus ?? true;
        const reanchor = (): AnchorBox | undefined => {
          const measured = detail.measure?.();
          if (measured === undefined) return undefined;
          return anchorFromClientRect(
            measured,
            next.getBoundingClientRect(),
            next
          );
        };
        const box = reanchor();
        if (
          box !== undefined &&
          deps.compose?.(detail.anchor, box, {
            focus,
            reanchor,
          }) === true
        ) {
          dismiss();
          return;
        }
        const fallbackToSidebar = (): void => {
          if (focus) {
            leaveStageFullscreen(next, () => {
              aim(detail.anchor, false, true);
            });
            return;
          }
          aim(detail.anchor, false, false);
        };
        if (deps.isReady && !deps.isReady() && deps.ready) {
          void deps.ready.then(() => {
            const rebox = reanchor();
            if (
              rebox !== undefined &&
              deps.compose?.(detail.anchor, rebox, {
                focus,
                reanchor,
              }) === true
            ) {
              dismiss();
              return;
            }
            fallbackToSidebar();
          });
          return;
        }
        fallbackToSidebar();
      }) as EventListener;
      next.addEventListener('relic:time-aim', aimTemporal);
      next.addEventListener('relic:otio-aim', aimTemporal);
      // A structured view's events, once per stage. A Comment control in a
      // tree, a notebook or a table names its anchor, and the composer opens on
      // it exactly as it does for a selection. A view swapped for its source, or
      // back, repaints the marks, since a view drawn again starts with none.
      if (next.dataset.structuredBind !== '1') {
        next.dataset.structuredBind = '1';
        next.addEventListener('relic:structured-comment', ((
          event: CustomEvent<{ anchor?: CommentAnchor }>
        ) => {
          const anchor = event.detail?.anchor;
          const control = event.target;
          if (anchor === undefined || !(control instanceof Element)) return;
          aimOnStage(
            anchor,
            anchorFromClientRect(
              control.getBoundingClientRect(),
              next.getBoundingClientRect(),
              next
            )
          );
        }) as EventListener);
        next.addEventListener('relic:structured-state', () => {
          deps.repaint();
        });
      }

      // A box on a rendered page. Self-guarding on a `canvas.relic-page`
      // target, so it costs nothing on the classes that have no pages.
      let dragStart: { readonly x: number; readonly y: number } | null = null;
      let dragPage = 1;
      let isDragging = false;

      next.addEventListener('pointerdown', (event: PointerEvent) => {
        if (armed()) return;
        const target = event.target;
        if (
          !(target instanceof HTMLCanvasElement) ||
          !target.classList.contains('relic-page')
        ) {
          return;
        }
        const surface = anchorSurfaceFor(next);
        if (surface === undefined) return;
        const point = unitFromPointer(surface, event.clientX, event.clientY);
        if (point === undefined) return;
        dragStart = point;
        const pageAttr = target.dataset['pageNumber'];
        dragPage = pageAttr !== undefined ? Number.parseInt(pageAttr, 10) : 1;
        isDragging = false;
      });

      next.addEventListener('pointermove', (event: PointerEvent) => {
        if (dragStart === null) return;
        const surface = anchorSurfaceFor(next);
        if (surface === undefined) return;
        const current = unitFromPointer(surface, event.clientX, event.clientY);
        if (current === undefined) return;
        const rect = rectFromCorners(
          dragStart,
          current,
          unitMinimumForPixels(surface, MIN_REGION_PX) ?? 0.005
        );
        if (rect !== undefined) {
          isDragging = true;
          previewTarget = { kind: 'page', page: dragPage, rect };
          deps.repaint();
        }
      });

      const finishDrag = (event: PointerEvent): void => {
        if (dragStart === null) return;
        const wasDragging = isDragging;
        const start = dragStart;
        dragStart = null;
        isDragging = false;
        previewTarget = null;
        if (!wasDragging) return;
        const surface = anchorSurfaceFor(next);
        if (surface === undefined) return;
        const current = unitFromPointer(surface, event.clientX, event.clientY);
        const rect =
          current !== undefined
            ? rectFromCorners(
                start,
                current,
                unitMinimumForPixels(surface, MIN_REGION_PX) ?? 0.005
              )
            : undefined;
        if (rect !== undefined) {
          const box = boxFromUnit(surface, rect);
          aimOnStage({ kind: 'page', page: dragPage, rect }, box);
        }
      };

      next.addEventListener('pointerup', finishDrag);
      next.addEventListener('pointercancel', () => {
        dragStart = null;
        isDragging = false;
        previewTarget = null;
        deps.repaint();
      });
    },
  };
}

function stampedCommentVersion(entry: CommentEntry): number | null {
  const version = entry.version;
  return typeof version === 'number' &&
    Number.isSafeInteger(version) &&
    version > 0
    ? version
    : null;
}

/**
 * OTIO coordinates are sealed inside the body, while the service stamps the
 * row's revision. They must agree before either one can place or fetch media.
 */
function sealedOtioAnchorMatchesEntryVersion(entry: CommentEntry): boolean {
  if (entry.kind !== 'open' || entry.anchor?.kind !== 'otio') return false;
  const version = stampedCommentVersion(entry);
  return version !== null && entry.anchor.relic_version === version;
}

function visibleOtioEntryAtVersion(
  entry: CommentEntry,
  viewedVersion: number
): boolean {
  const version = stampedCommentVersion(entry);
  if (version === null) return viewedVersion === 1;
  return sealedOtioAnchorMatchesEntryVersion(entry)
    ? version <= viewedVersion
    : version === viewedVersion;
}

/**
 * A data-table cell, header or body, named by the record and column its
 * element carries.
 *
 * The grid draws and drops rows as it scrolls, so a cell is held by these
 * values rather than by an element that may be gone the next frame. The
 * header row is record 0 wherever it is drawn, so a card on it follows that
 * record when the header row is turned on or off.
 */
interface TableCell {
  readonly record: string;
  readonly column: string;
}

/** The data-table cell `node` is drawn in, if it is drawn in one. */
function tableCellOf(node: Element): TableCell | undefined {
  // Header cells carry both classes. Naming `.dt-hcell` keeps the header
  // row's indicators counted without relying on that.
  const cell = node.closest<HTMLElement>(
    '.dt-cell[data-r][data-c], .dt-hcell[data-r][data-c]'
  );
  const record = cell?.dataset['r'];
  const column = cell?.dataset['c'];
  return record === undefined || column === undefined
    ? undefined
    : { record, column };
}

function sameTableCell(cell: TableCell, other: TableCell | undefined): boolean {
  return other?.record === cell.record && other.column === cell.column;
}

/**
 * The thread, in the service-origin chrome.
 *
 * It cannot live in the render frame and this is not a preference: the frame
 * is denied HTTP requests, `default-src 'none'` with sandbox exactly
 * `allow-scripts`, so it could not fetch a comment if it tried. The chrome
 * around it can, and it is also the only side of the boundary that holds the
 * key the bodies are sealed under.
 */
export function buildThread(
  view: ReadyView,
  relicId: string,
  deps: ViewerDeps,
  onCount: (count: number) => void,
  onViewOriginal?: (version: number) => void,
  onFileCounts?: (counts: ReadonlyMap<string, number>) => void
): ThreadHandle {
  const canComment =
    view.viewOnly !== true &&
    (view.settings?.comments !== false || view.manage === true);
  const canSuggest = view.settings?.suggestions !== false && canComment;
  const section = document.createElement('aside');
  section.className = 'thread';
  section.id = 'comment-thread';
  section.setAttribute('aria-labelledby', 'thread-title');

  const title = document.createElement('h2');
  title.className = 'thread-title';
  title.id = 'thread-title';
  const toggle = document.createElement('button');
  toggle.className = 'thread-toggle';
  toggle.type = 'button';
  toggle.textContent = 'Comments';
  toggle.setAttribute('aria-controls', section.id);
  toggle.setAttribute('aria-expanded', 'false');
  title.appendChild(toggle);

  // The divider lives in the row rather than in the sidebar, because the
  // sidebar scrolls and a divider that scrolled away with the conversation
  // would be a control that disappears while it is being used.
  const resizer = document.createElement('div');
  resizer.className = 'thread-resizer';
  resizer.setAttribute('role', 'separator');
  resizer.setAttribute('aria-orientation', 'vertical');
  resizer.setAttribute('aria-label', 'Resize the comments');
  resizer.tabIndex = 0;

  // The one entry that survives every width. The taskbar control leaves the
  // row at the 320px floor, and a reader on a phone still has to get in.
  const tab = document.createElement('button');
  tab.className = 'thread-tab';
  tab.type = 'button';
  tab.textContent = 'Comments';
  tab.setAttribute('aria-controls', section.id);
  tab.setAttribute('aria-expanded', 'false');

  const status = document.createElement('div');
  status.className = 'thread-status';
  // Polite: a comment arriving is worth announcing and never worth
  // interrupting what is being read.
  status.setAttribute('aria-live', 'polite');

  const list = document.createElement('ol');
  list.className = 'thread-list';

  const composer = document.createElement('div');
  composer.className = 'compose-slot';

  // Outcomes live outside the composer, so repainting the composer after a
  // lapsed session does not throw away the sentence explaining why.
  const outcome = document.createElement('div');
  outcome.className = 'thread-outcome';
  outcome.setAttribute('aria-live', 'polite');
  const deletionOutcome = document.createElement('div');
  deletionOutcome.className = 'comment-delete-outcome';
  deletionOutcome.setAttribute('aria-live', 'polite');

  let settled = false;
  let readyResolve: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    readyResolve = () => {
      settled = true;
      resolve();
    };
  });

  // The aiming controls, built here because two places carry a piece of them:
  // what a comment is about belongs in the composer, and arming the pin tool
  // belongs in the sidebar beside the conversation it will join.
  const marks = buildMarkControls({
    ready,
    isReady: () => settled,
    open: () => {
      setOpen(true);
    },
    focusBody: () => {
      // Absent for a reader who has not verified an address yet, and that is
      // the state the chip exists for: the target is announced even when
      // there is nothing yet to type it into.
      const box = composer.querySelector('.compose-textarea');
      if (box instanceof HTMLElement) box.focus();
    },
    repaint: () => {
      // The entries it already has, because the target changed and the
      // conversation did not. Refetching the thread to redraw one provisional
      // mark would put a network round trip behind a text selection.
      paintMarks(lastEntries);
    },
    compose: (anchor, box, options) => {
      // A framed document can send image requests itself. Never let one
      // redirect text that is already being written, even in this composer.
      if (
        anchor.kind === 'image' &&
        (holdsUnsavedText() ||
          !!composer
            .querySelector<HTMLTextAreaElement>('.compose-textarea')
            ?.value.trim())
      )
        return true;
      if (host === undefined || popover === undefined) return false;
      if (!canComment || session.kind !== 'verified' || cipher === undefined)
        return false;
      const targetBox =
        anchor.kind === 'image' ? box : (anchorBoxFor(PENDING_MARK_ID) ?? box);
      if (targetBox === undefined) return false;
      openComposer(anchor, targetBox, options);
      return true;
    },
    suggestionSelection: (range) => {
      const selectedSurface = host ? suggestionSurfaceFor(host) : undefined;
      const selectedRoot =
        selectedSurface?.root ??
        host?.querySelector(
          view.route === 'code' || view.route === 'notebook'
            ? 'pre.code-body'
            : 'article.prose'
        );
      return {
        applied: suggestionController?.applied ?? false,
        suggesting: suggestionController?.suggesting ?? false,
        canSuggest:
          canSuggest &&
          sourceIssue() === null &&
          !!selectedRoot?.contains(range.commonAncestorContainer) &&
          (selectedSurface?.acceptsSelection?.(range.startContainer) ??
            true) === true &&
          (selectedSurface?.acceptsSelection?.(range.endContainer) ?? true) ===
            true,
        replyId: suggestionController?.selectedSuggestion(range) ?? null,
      };
    },
    suggestSelection: (range) => {
      if (session.kind !== 'verified') {
        setOpen(true);
        return;
      }
      leaveStructuredView();
      void ensureSuggestion(range).then((controller) => {
        if (!controller) return;
        const selected = window.getSelection();
        controller.setSuggesting(
          true,
          selected?.rangeCount ? selected.getRangeAt(0) : range
        );
      });
    },
    replyToSuggestion: (id, box) => {
      cardForId(id, box, true);
      popover
        ?.current()
        ?.querySelector<HTMLButtonElement>('.popover-reply')
        ?.click();
    },
  });

  section.append(
    title,
    marks.tools,
    deleteRememberedStrip(confirmPrefs(), relicId, () => {
      showDeleteOutcome('Deleting my comments will ask again.');
      toggle.focus();
    }),
    status,
    deletionOutcome,
    list,
    composer,
    outcome
  );

  // A public link holds one key for every version, and a private view resolves
  // each version's key through that version's own wrap. The cipher is derived
  // per version, so each comment opens under the key of the version it is on.
  const keyFor = keyForView(view);
  const cipherFor = async (version: number | null): Promise<CommentCipher> =>
    commentCipher(
      await deriveCommentKey(await keyFor(version ?? view.version))
    );

  // A private view's link carries no key, so its sign-in return carries none.
  const fragment = view.access === 'private' ? '' : new URL(view.shareUrl).hash;
  let cipher: CommentCipher | undefined;
  let session: SessionState = { kind: 'unknown' };
  let host: HTMLElement | undefined;
  let lastEntries: readonly CommentEntry[] = [];
  // The complete successful read is distinct from the version-filtered rows
  // held by paintMarks. Only this snapshot can distinguish a missing parent
  // from one that is deliberately hidden on another revision.
  let allEntries: readonly CommentEntry[] = [];
  let suggestionController: SuggestController | undefined;
  let suggestionLoading: Promise<SuggestController | undefined> | undefined;
  let suggestionDisposed = false;
  let suggestionPainting = false;
  let presence: PresenceController | undefined;
  let presenceLoading: Promise<void> | undefined;
  let presenceReader: string | undefined;
  let presenceGeneration = 0;
  let presencePageHidden = false;
  const textSuggestions =
    view.route === 'markdown' ||
    view.route === 'code' ||
    view.route === 'notebook';
  // A view with no suggestion surface hands editing off to Source.
  const leaveStructuredView = (): void => {
    const handle = host === undefined ? undefined : structuredViewFor(host);
    if (handle?.structured && host && !suggestionSurfaceFor(host))
      handle.showSource();
  };
  const sourceIssue = (): string | null =>
    suggestionIssueFor(
      view,
      host !== undefined && suggestionSurfaceFor(host) !== undefined
    );
  const suggestionBar = document.createElement('div');
  suggestionBar.className = 'sg-strip';
  const modeGroup = document.createElement('div');
  modeGroup.className = 'sg-seg';
  modeGroup.setAttribute('role', 'group');
  modeGroup.setAttribute('aria-label', 'Reading mode');
  const readingMode = document.createElement('button');
  readingMode.type = 'button';
  readingMode.dataset['sgReading'] = '';
  readingMode.textContent = 'Reading';
  readingMode.setAttribute('aria-pressed', 'true');
  const suggestingMode = document.createElement('button');
  suggestingMode.type = 'button';
  suggestingMode.dataset['sgSuggesting'] = '';
  suggestingMode.textContent = 'Suggesting';
  suggestingMode.setAttribute('aria-pressed', 'false');
  suggestingMode.disabled = true;
  modeGroup.append(readingMode, suggestingMode);
  const appliedMode = document.createElement('button');
  appliedMode.type = 'button';
  appliedMode.className = 'sg-switch';
  appliedMode.dataset['sgApplied'] = '';
  appliedMode.setAttribute('role', 'switch');
  appliedMode.setAttribute('aria-checked', 'false');
  const switchBox = document.createElement('span');
  switchBox.className = 'sg-switch-box';
  switchBox.setAttribute('aria-hidden', 'true');
  const appliedLabel = document.createElement('span');
  appliedLabel.textContent = 'Show suggestions applied';
  appliedMode.append(switchBox, appliedLabel);
  const presenceSlot = document.createElement('span');
  presenceSlot.dataset['sgPresence'] = '';
  const suggestionCount = document.createElement('span');
  suggestionCount.className = 'sg-strip-meta';
  suggestionCount.dataset['sgCount'] = '';
  suggestionCount.textContent = '0 suggestions';
  suggestionCount.title = 'Hover over a change to see its thread.';
  const suggestionNotice = document.createElement('span');
  suggestionNotice.className = 'sg-strip-meta';
  suggestionNotice.dataset['sgNotice'] = '';
  suggestionNotice.setAttribute('role', 'status');
  suggestionBar.append(
    modeGroup,
    appliedMode,
    presenceSlot,
    suggestionCount,
    suggestionNotice
  );
  const updateSuggestionStub = (): void => {
    syncPresence();
    if (suggestionController) {
      suggestionController.sync();
      return;
    }
    readingMode.setAttribute('aria-pressed', 'true');
    suggestingMode.setAttribute('aria-pressed', 'false');
    appliedMode.hidden = false;
    appliedMode.setAttribute('aria-checked', 'false');
    const reason =
      sourceIssue() ??
      (session.kind === 'verified' ? null : 'Sign in to suggest edits.');
    suggestingMode.disabled = reason !== null;
    suggestingMode.title = reason ?? '';
    suggestionNotice.textContent = reason ?? '';
  };
  const ensureSuggestion = (
    initialSelection?: Range
  ): Promise<SuggestController | undefined> => {
    if (suggestionController) return Promise.resolve(suggestionController);
    if (!canSuggest) return Promise.resolve(undefined);
    if (suggestionLoading) return suggestionLoading;
    const stage = host;
    if (!stage || suggestionDisposed) return Promise.resolve(undefined);
    suggestionLoading = import('./suggest-controller.ts')
      .then(({ mountSuggestionController }) => {
        if (suggestionDisposed || host !== stage) return undefined;
        const controller = mountSuggestionController({
          view,
          relicId,
          deps,
          host: stage,
          bar: suggestionBar,
          ...(initialSelection ? { initialSelection } : {}),
          session: () => session,
          cipher: () => cipher,
          entries: () =>
            view.folder
              ? allEntries.filter(
                  (entry) =>
                    entry.kind === 'open' &&
                    entry.entry ===
                      view.folder?.manifest.entries[view.folder.index]?.path
                )
              : allEntries.filter(
                  (entry) => entry.kind !== 'open' || entry.entry === undefined
                ),
          displayName: () => readDisplayName() || null,
          refresh,
          readCurrentVersion: async () => {
            try {
              const result = await decisionAccess(
                view,
                relicId,
                deps
              ).listDecisions();
              return result.kind === 'listed' ? result.currentVersion : null;
            } catch {
              return null;
            }
          },
          repaint: () => paintMarks(lastEntries),
          signIn: () => setOpen(true),
          onPresenceChange: () => syncPresence(),
          onPosted: (id) => presence?.announcePosted(id),
          onSurfaceReleased: () => {
            if (suggestionController !== controller) return;
            if (!controller.hasPendingDraft()) {
              controller.retire();
              suggestionController = undefined;
            }
            updateSuggestionStub();
            paintMarks(lastEntries);
          },
          open: (id, target) => {
            const box = target
              ? anchorFromClientRect(
                  target.getBoundingClientRect(),
                  stage.getBoundingClientRect(),
                  stage
                )
              : undefined;
            // A conflict member opened from a card on a table cell stays on
            // that cell, whose indicator carries every member.
            const cell =
              target !== undefined &&
              popover?.contains(target) === true &&
              tableCardMembers?.includes(id) === true
                ? tableCardCell
                : undefined;
            cardForId(id, box, true, cell);
          },
        });
        suggestionController = controller;
        paintMarks(lastEntries);
        rerenderRows?.();
        controller.restoreSelection();
        return controller;
      })
      .catch(() => {
        suggestingMode.disabled = true;
        suggestionNotice.textContent =
          'Suggesting stopped because the page changed unexpectedly.';
        return undefined;
      })
      .finally(() => {
        suggestionLoading = undefined;
      });
    return suggestionLoading;
  };
  const stopPresence = (): void => {
    presenceGeneration++;
    presence?.dispose();
    presence = undefined;
    presenceReader = undefined;
    presenceSlot.replaceChildren();
    presenceSlot.className = '';
  };
  const syncPresence = (): void => {
    const stage = host;
    const reader = session.kind === 'verified' ? session.email : undefined;
    if (
      !stage ||
      !reader ||
      !textSuggestions ||
      suggestionDisposed ||
      presencePageHidden ||
      view.version !== view.currentVersion ||
      suggestionController?.currentVersion === false
    ) {
      if (presence || presenceLoading) stopPresence();
      return;
    }
    if (presence && presenceReader !== reader) stopPresence();
    if (presence) {
      presence.sync();
      return;
    }
    if (presenceLoading) return;
    const generation = ++presenceGeneration;
    presenceLoading = Promise.all([
      import('./presence-controller.ts'),
      keyFor(view.version),
    ])
      .then(([module, keyBytes]) => {
        if (
          generation !== presenceGeneration ||
          host !== stage ||
          session.kind !== 'verified' ||
          session.email !== reader ||
          suggestionDisposed ||
          suggestionController?.currentVersion === false
        )
          return;
        presenceSlot.className = '';
        presence = module.mountPresenceController({
          serviceOrigin: deps.serviceOrigin,
          relicId,
          keyBytes,
          version: view.version,
          name: readDisplayName() || null,
          color: Math.floor(Math.random() * 4) + 1,
          stage: stage.querySelector<HTMLElement>('.stage') ?? stage,
          chip: presenceSlot,
          suggestion: () => suggestionController,
          ensureSuggestion,
          refresh,
          access: () => ({
            signedIn: session.kind === 'verified' && session.email === reader,
            rendererClass: view.route,
            currentVersion: suggestionController?.currentVersion ?? true,
          }),
        });
        presenceReader = reader;
      })
      .catch(() => {
        if (generation !== presenceGeneration) return;
        presenceSlot.className = 'sg-presence is-off';
        presenceSlot.textContent = 'Live presence unavailable';
      })
      .finally(() => {
        presenceLoading = undefined;
        if (generation !== presenceGeneration) syncPresence();
      });
  };
  const presenceWindow =
    textSuggestions &&
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
      ? window
      : undefined;
  const hidePresence = (): void => {
    presencePageHidden = true;
    stopPresence();
  };
  const showPresence = (): void => {
    presencePageHidden = false;
    syncPresence();
  };
  presenceWindow?.addEventListener('pagehide', hidePresence);
  presenceWindow?.addEventListener('pageshow', showPresence);
  readingMode.addEventListener('click', () =>
    suggestionController?.setSuggesting(false)
  );
  suggestingMode.addEventListener('click', () => {
    leaveStructuredView();
    void ensureSuggestion().then((controller) =>
      controller?.setSuggesting(true)
    );
  });
  appliedMode.addEventListener('click', () => {
    void ensureSuggestion().then((controller) =>
      controller?.setApplied(!controller.applied)
    );
  });
  updateSuggestionStub();
  let hasThreadSnapshot = false;
  let loadGeneration = 0;
  const threadWork = new Set<Promise<void>>();
  const confirmedAbsent = new Set<string>();
  const pendingDeletes = new Set<string>();
  const unconfirmedDeletes = new Set<string>();
  let deleteDialog: HTMLDialogElement | undefined;
  const deleteNotice = document.createElement('div');
  deleteNotice.className = 'mark-hint comment-delete-notice';
  deleteNotice.setAttribute('role', 'status');
  deleteNotice.setAttribute('aria-live', 'polite');
  deleteNotice.style.pointerEvents = 'auto';
  deleteNotice.hidden = true;
  let addressedById = new Map<string, AddressedBy>();
  let composerDraft = '';
  let composerNameDraft: string | undefined;
  let sidebarBody: HTMLTextAreaElement | undefined;
  let sidebarName: HTMLInputElement | undefined;
  let sidebarPost: HTMLButtonElement | undefined;
  let sidebarPaintCount: (() => void) | undefined;
  let composerDraftRevision = 0;
  let sidebarSubmission:
    | { readonly body: string; readonly revision: number }
    | undefined;
  let sessionGeneration = 0;
  const projectionAttempts = new WeakMap<OtioUiController, Set<string>>();
  const otioProjectionWork = new WeakMap<OtioUiController, Promise<void>>();
  let otioMarkPaintGeneration = 0;
  const versionStore = versionsFor(relicId, view, deps);
  const projectionFailures = new Set<string>();

  const addOtioFeedbackContext = (
    row: HTMLElement,
    entry: CommentEntry
  ): void => {
    if (entry.kind !== 'open' || entry.anchor?.kind !== 'otio') return;
    const anchor = entry.anchor;
    const context = document.createElement('div');
    context.className = 'otio-feedback-projection';
    const label = document.createElement('span');
    if (!sealedOtioAnchorMatchesEntryVersion(entry)) {
      context.dataset['projectionStatus'] = 'unresolvable';
      label.textContent =
        'This OTIO target is unresolvable because its sealed revision is not ' +
        'bound to the version recorded with the comment.';
      context.append(label);
      row.appendChild(context);
      return;
    }
    const target = document.createElement('p');
    target.className = 'otio-feedback-target';
    target.textContent = markTargetLabel(anchor);
    if (anchor.track_id !== null) {
      const track = document.createElement('span');
      track.textContent = anchor.track_id;
      target.appendChild(track);
    }
    row.querySelector('.comment-body')?.before(target);
    if (anchor.relic_version === view.version) return;
    if (view.content.size > AUTO_PROJECTION_MAX_BYTES) {
      context.dataset['projectionStatus'] = 'unavailable';
      label.textContent = `Made on version ${anchor.relic_version}. Open version ${anchor.relic_version} to see where it lands.`;
      const original = button('View original', ICONS.source, () =>
        onViewOriginal?.(anchor.relic_version)
      );
      context.append(label, original);
      row.appendChild(context);
      return;
    }
    const projection =
      host === undefined
        ? undefined
        : otioControllerFor(host)?.projection(anchor);
    context.dataset['projectionStatus'] =
      projection?.status ??
      (projectionFailures.has(entry.id) ? 'unavailable' : 'loading');
    label.textContent = `Earlier feedback · v${anchor.relic_version} → v${view.version} · ${
      projection?.status ??
      (projectionFailures.has(entry.id)
        ? 'Original context unavailable'
        : 'Loading original version')
    }`;
    const original = document.createElement('button');
    original.type = 'button';
    original.className = 'otio-view-original';
    original.textContent = 'View original';
    original.addEventListener('click', (event) => {
      event.stopPropagation();
      onViewOriginal?.(anchor.relic_version);
    });
    context.append(label, original);
    row.appendChild(context);
  };

  const projectEarlierOtioFeedback = async (
    entries: readonly CommentEntry[]
  ): Promise<void> => {
    if (host === undefined) return;
    if (view.content.size > AUTO_PROJECTION_MAX_BYTES) return;
    const controller = otioControllerFor(host);
    if (controller === undefined || controller.disposed) return;
    const attempts = projectionAttempts.get(controller) ?? new Set<string>();
    projectionAttempts.set(controller, attempts);
    let changed = false;
    const pass = async (): Promise<void> => {
      for (const entry of entries) {
        if (
          entry.kind !== 'open' ||
          entry.anchor?.kind !== 'otio' ||
          !sealedOtioAnchorMatchesEntryVersion(entry) ||
          entry.anchor.relic_version === view.version ||
          attempts.has(entry.id)
        ) {
          continue;
        }
        attempts.add(entry.id);
        const anchor = entry.anchor;
        versionStore.pin(anchor.relic_version);
        try {
          const original = await versionStore.get(anchor.relic_version, {
            maxBytes: AUTO_PROJECTION_MAX_BYTES,
          });
          if (
            typeof document === 'undefined' ||
            controller.disposed ||
            host === undefined ||
            otioControllerFor(host) !== controller
          ) {
            attempts.delete(entry.id);
            return;
          }
          if (original.kind !== 'ready')
            throw new Error('Original context unavailable');
          await controller.project(anchor, original.view.content);
        } catch {
          if (
            controller.disposed ||
            host === undefined ||
            otioControllerFor(host) !== controller
          ) {
            attempts.delete(entry.id);
            return;
          }
          projectionFailures.add(entry.id);
        } finally {
          versionStore.unpin(anchor.relic_version);
        }
        changed = true;
      }
    };
    // One pass per controller, chained: a later call joins the earlier work,
    // so loads run one at a time and completion covers the latest paint.
    const joined = (
      otioProjectionWork.get(controller) ?? Promise.resolve()
    ).then(pass);
    otioProjectionWork.set(
      controller,
      joined.catch(() => {})
    );
    await joined;
    if (
      changed &&
      typeof document !== 'undefined' &&
      !controller.disposed &&
      host !== undefined &&
      otioControllerFor(host) === controller
    ) {
      paintMarks(lastEntries);
      rerenderRows?.();
    }
  };
  /**
   * Comment ids whose mark is real but has nowhere to land on this page.
   *
   * Two causes, one reader-visible consequence: a kind this build has no
   * adapter for, and a quote the current version of the relic no longer
   * contains. The thread says so on the row, because a comment that appears
   * to point at nothing is worse than one that says where it pointed.
   */
  const unplaceable = new Set<string>();
  let pendingImagePlaced = false;
  let pendingImageStatus: 'pending' | 'placed' | 'unavailable' = 'unavailable';
  let pendingImageAnchor: CommentAnchor | null = null;
  const imageWaiters = new Set<() => void>();
  const notifyImageWaiters = (): void => {
    for (const notify of imageWaiters) notify();
  };
  const awaitPendingImage = (
    anchor: CommentAnchor
  ): Promise<'placed' | 'unavailable' | 'changed' | 'timeout'> =>
    new Promise((resolve) => {
      const finish = (
        result: 'placed' | 'unavailable' | 'changed' | 'timeout'
      ): void => {
        clearTimeout(timer);
        imageWaiters.delete(check);
        resolve(result);
      };
      const check = (): void => {
        if (pendingImageAnchor !== anchor) finish('changed');
        else if (pendingImageStatus !== 'pending') finish(pendingImageStatus);
      };
      const timer = setTimeout(() => finish('timeout'), 5000);
      imageWaiters.add(check);
      check();
    });
  /** Puts the width where the sidebar and the divider both read it. */
  const applyWidth = (width: number): number => {
    const clamped = Math.round(clampThreadWidth(width, window.innerWidth));
    document.documentElement.style.setProperty(
      '--thread-width',
      `${clamped}px`
    );
    return clamped;
  };
  applyWidth(readThreadWidth() ?? THREAD_DEFAULT_WIDTH);

  const setOpen = (open: boolean): void => {
    section.classList.toggle('is-open', open);
    toggle.setAttribute('aria-expanded', String(open));
    tab.setAttribute('aria-expanded', String(open));
    if (open) toggle.focus({ preventScroll: true });
  };
  const toggleOpen = (): void => {
    setOpen(!section.classList.contains('is-open'));
  };
  toggle.addEventListener('click', toggleOpen);
  tab.addEventListener('click', toggleOpen);

  // Pointer capture, so a drag that outruns the divider keeps arriving here
  // instead of being swallowed by whatever it crossed.
  resizer.addEventListener('pointerdown', (event) => {
    const row = resizer.parentElement;
    if (row === null) return;
    event.preventDefault();
    const right = row.getBoundingClientRect().right;
    resizer.setPointerCapture(event.pointerId);
    let width = section.getBoundingClientRect().width;
    const move = (moved: PointerEvent): void => {
      width = applyWidth(right - moved.clientX);
    };
    const done = (): void => {
      resizer.removeEventListener('pointermove', move);
      resizer.removeEventListener('pointerup', done);
      resizer.removeEventListener('pointercancel', done);
      writeThreadWidth(width);
    };
    resizer.addEventListener('pointermove', move);
    resizer.addEventListener('pointerup', done);
    resizer.addEventListener('pointercancel', done);
  });

  // A divider that only answers a pointer is a divider a keyboard cannot
  // reach, and this one is in the tab order.
  resizer.addEventListener('keydown', (event) => {
    const step =
      event.key === 'ArrowLeft' ? 24 : event.key === 'ArrowRight' ? -24 : 0;
    if (step === 0) return;
    event.preventDefault();
    writeThreadWidth(applyWidth(section.getBoundingClientRect().width + step));
  });

  // The overlays the stage draws itself: pins, boxes and text highlights that
  // sit in the page rather than inside the sandboxed frame. The frame reports
  // its own. Both feed one rule, in mark-visibility.ts, so a mark is drawn by
  // the same test wherever it is.
  const frameConcealed = new Map<string, Concealment>();
  let hostConcealed: ReadonlyMap<string, Concealment> = new Map();
  let hostWatch: ScrollportWatch | undefined;
  let hostObserver: MutationObserver | undefined;
  let hostConcealScheduled = false;
  // A virtualized table may unmount the indicator while its card is open.
  let tableCardMembers: readonly string[] | undefined;
  // The cell the open card was opened on. A conflict paints all of its
  // members, first id included, on every cell it touches, so the ids alone
  // cannot say which of those cells the card belongs to.
  let tableCardCell: TableCell | undefined;
  let inertTableCard: { node: HTMLElement; wasInert: boolean } | undefined;

  function setMissingTableCardInert(missing: boolean): void {
    const current = missing ? popover?.current() : undefined;
    if (inertTableCard && inertTableCard.node !== current) {
      if (!inertTableCard.wasInert)
        inertTableCard.node.removeAttribute('inert');
      inertTableCard = undefined;
    }
    if (current && !inertTableCard) {
      inertTableCard = {
        node: current,
        wasInert: current.hasAttribute('inert'),
      };
      current.setAttribute('inert', '');
    }
  }

  function tableIndicatorFor(
    id: string,
    visibleOnly = false,
    cell?: TableCell
  ): HTMLElement | undefined {
    if (!host) return undefined;
    for (const indicator of host.querySelectorAll<HTMLElement>(
      '.dt-suggestion-indicator[data-comment-id]'
    )) {
      const members = (indicator.dataset['clusterMembers'] ?? '').split(/\s+/);
      if (
        indicator.closest('.popover') ||
        (indicator.dataset['commentId'] !== id && !members.includes(id)) ||
        (cell !== undefined && !sameTableCell(cell, tableCellOf(indicator)))
      )
        continue;
      if (
        visibleOnly &&
        (indicator.hasAttribute('data-concealed') ||
          !isRendered(indicator) ||
          hostWatch?.inView(indicator) === false)
      )
        continue;
      return indicator;
    }
    return undefined;
  }

  function rememberTableCard(id: string, cell?: TableCell): void {
    const indicator = tableIndicatorFor(id, false, cell);
    if (indicator) {
      const members = indicator.dataset['clusterMembers'];
      tableCardMembers = members ? members.split(/\s+/).filter(Boolean) : [id];
    } else if (
      !tableCardMembers?.includes(id) ||
      (cell !== undefined && !sameTableCell(cell, tableCardCell))
    ) {
      tableCardMembers = undefined;
    }
    tableCardCell = tableCardMembers === undefined ? undefined : cell;
  }

  // A pin or a box is drawn on the surface it sits over, so the surface being
  // hidden hides it. A text highlight is its own subject: it is the thing.
  const hostSubject = (node: HTMLElement): Element => {
    if (host === undefined || node.closest('.comment-pins') === null) {
      return node;
    }
    return anchorSurfaceFor(host)?.content ?? host;
  };

  const reconcileHostMarks = (): void => {
    if (host === undefined || hostWatch === undefined) return;
    const nodes = Array.from(
      host.querySelectorAll<HTMLElement>('[data-comment-id]')
    ).filter((node) => node.closest('.popover') === null);
    const concealed = concealMarks(
      nodes.map((node) => ({ node, subject: hostSubject(node) })),
      hostWatch,
      true
    );
    const id = cardId;
    const tableCard =
      id !== undefined && tableCardMembers?.includes(id) === true;
    // A card opened on a cell answers to that cell's marks alone: the same
    // ids drawn in another cell say nothing about this one.
    const cell = tableCard ? tableCardCell : undefined;
    const drawn = nodes.filter(
      (node) =>
        tableCard &&
        id !== undefined &&
        (cell === undefined || sameTableCell(cell, tableCellOf(node))) &&
        (node.dataset['commentId'] === id ||
          (node.dataset['clusterMembers'] ?? '').split(/\s+/).includes(id))
    );
    const missingTableMark = tableCard && drawn.length === 0;
    if (missingTableMark && id) {
      const withMissing = new Map(concealed);
      withMissing.set(id, 'offscreen');
      hostConcealed = withMissing;
    } else if (cell !== undefined && id !== undefined) {
      // The concealment above is merged across every cell drawing the id,
      // so the card takes its own cell's instead.
      const reasons = drawn.map((node) => node.getAttribute('data-concealed'));
      const forCell = new Map(concealed);
      if (reasons.includes(null)) forCell.delete(id);
      else if (reasons.includes('hidden')) forCell.set(id, 'hidden');
      else forCell.set(id, 'offscreen');
      hostConcealed = forCell;
    } else {
      hostConcealed = concealed;
    }
    applyCardConcealment();
    setMissingTableCardInert(!!missingTableMark);
  };

  const scheduleHostConceal = (): void => {
    if (hostConcealScheduled) return;
    hostConcealScheduled = true;
    const run = (): void => {
      hostConcealScheduled = false;
      reconcileHostMarks();
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(run);
    } else {
      run();
    }
  };

  /**
   * Watches the stage for whatever moves an overlay: layout that resizes it,
   * scroll at any depth, and the attributes that open or hide a region.
   */
  const bindHostConcealment = (stage: HTMLElement): void => {
    // The DOM-less test stages bind here too. A stub window with no event
    // listeners has no scroll or resize to watch, so there is nothing to bind.
    if (
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function'
    )
      return;
    hostWatch = createScrollportWatch(scheduleHostConceal);
    hostObserver =
      typeof MutationObserver === 'function'
        ? new MutationObserver(scheduleHostConceal)
        : undefined;
    hostObserver?.observe(stage, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['class', 'hidden', 'open', 'style'],
    });
    window.addEventListener('scroll', scheduleHostConceal, {
      capture: true,
      passive: true,
    });
    window.addEventListener('resize', scheduleHostConceal);
    scheduleHostConceal();
  };

  const disposeHostConcealment = (): void => {
    hostWatch?.disconnect();
    hostWatch = undefined;
    hostObserver?.disconnect();
    hostObserver = undefined;
    if (
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      window.removeEventListener('scroll', scheduleHostConceal, {
        capture: true,
      });
      window.removeEventListener('resize', scheduleHostConceal);
    }
    setMissingTableCardInert(false);
    tableCardMembers = undefined;
    tableCardCell = undefined;
    hostConcealed = new Map();
  };

  const paintMarks = (entries: readonly CommentEntry[]): void => {
    lastEntries = entries;
    if (host === undefined) return;
    if (suggestionController && !suggestionPainting) {
      suggestionController.repaint(() => {
        suggestionPainting = true;
        try {
          paintMarks(entries);
        } finally {
          suggestionPainting = false;
        }
      });
      return;
    }
    const markHost = host;
    const markController = otioControllerFor(markHost);
    if (markController?.disposed) return;
    const markPass = ++otioMarkPaintGeneration;
    const markBatch = markController?.beginMarkBatch();
    const currentSurface = anchorSurfaceFor(host);
    if (currentSurface !== undefined)
      invalidateImageMarkRequests(currentSurface);
    frameRects.clear();
    frameConcealed.clear();
    pendingImagePlaced = false;
    if (!textWindowFor(host)) unwrapTextQuotes(host);
    host.querySelector('.comment-pins')?.remove();
    markController?.clearMarks();
    structuredViewFor(markHost)?.clearMarks();
    postFrame(
      host.querySelector<HTMLIFrameElement>('iframe.usercontent-frame'),
      {
        type: 'relic:clear-marks',
      }
    );
    const pins = document.createElement('div');
    pins.className = 'comment-pins';
    let number = 0;
    // Ids whose mark could not be placed on this page, so the thread can say
    // so on the row instead of showing a comment that appears to point at
    // nothing. Rebuilt every pass, because whether a mark lands depends on
    // the content currently rendered.
    unplaceable.clear();
    textWindowFor(host)?.setMarks(
      entries.flatMap((entry) =>
        entry.kind === 'open' && entry.anchor !== null && !entry.suggestion
          ? [
              {
                id: entry.id,
                anchor: entry.anchor,
                resolved: entry.resolution != null,
              },
            ]
          : []
      )
    );
    for (const entry of entries) {
      if (entry.kind !== 'open' || entry.anchor === null || entry.suggestion)
        continue;
      if (
        entry.anchor.kind === 'otio' &&
        !sealedOtioAnchorMatchesEntryVersion(entry)
      ) {
        continue;
      }
      number += 1;
      if (
        textWindowFor(host) &&
        (entry.anchor.kind === 'text' || entry.anchor.kind === 'quote')
      )
        continue;
      if (entry.anchor.kind === 'text') {
        // A drawn tree, notebook or table places its own text comments.
        const view = drawnTextView(host);
        if (view !== undefined) {
          if (!view.paintMark(entry.anchor, entry.id)) {
            unplaceable.add(entry.id);
          }
        } else {
          wrapTextQuote(host, entry.anchor.quote, entry.id);
        }
        continue;
      }
      if (entry.anchor.kind === 'pin') {
        // A framed relic draws its own pins, inside the frame that scrolls.
        const surface = anchorSurfaceFor(host);
        const framed =
          surface === undefined ? undefined : adapterFor(entry.anchor, surface);
        if (surface !== undefined && framed !== undefined) {
          if (!framed.paint(surface, pins, entry.anchor, entry.id)) {
            unplaceable.add(entry.id);
          }
          continue;
        }
        const pin = document.createElement('button');
        pin.type = 'button';
        pin.className = 'comment-pin';
        pin.textContent = String(number);
        // Addressable, so hovering the pin can light its comment. Posted pins
        // and marks now carry the same key, which is what lets one pairing
        // handler serve both shapes.
        pin.dataset.commentId = entry.id;
        const offsets = pinOffsets(entry.anchor, host);
        pin.style.left = `${offsets.left}px`;
        pin.style.top = `${offsets.top}px`;
        pin.title = entry.body;
        pins.appendChild(pin);
        continue;
      }
      // Every precise kind, through its adapter. A kind with no adapter
      // registered, or one whose mark has nowhere to land because the relic
      // was republished, leaves the comment in the thread and marks the row
      // as unplaceable rather than dropping either.
      const surface = anchorSurfaceFor(host);
      const adapter =
        surface === undefined ? undefined : adapterFor(entry.anchor, surface);
      const placed =
        adapter !== undefined &&
        surface !== undefined &&
        adapter.paint(surface, pins, entry.anchor, entry.id);
      if (!placed || entry.anchor.kind === 'image') unplaceable.add(entry.id);
    }
    const pendingTarget =
      composing !== undefined && isDocKind(composing.anchor.kind)
        ? composing.anchor
        : marks.target();
    const requested = paintPendingMark(host, pins, pendingTarget);
    pendingImageAnchor = pendingTarget?.kind === 'image' ? pendingTarget : null;
    pendingImageStatus =
      pendingImageAnchor && requested ? 'pending' : 'unavailable';
    notifyImageWaiters();
    host.appendChild(pins);

    // After every mark is painted rather than during, because a text mark is
    // wrapped into the document and a region is appended to the overlay, and
    // only one pass sees both. A settled remark stays visible and goes
    // quiet: hiding it would make the page claim a conversation that did
    // not happen.
    const settled: string[] = [];
    for (const entry of entries) {
      if (entry.id === null) continue;
      if ((entry.resolution ?? null) === null) continue;
      settled.push(entry.id);
      for (const node of host.querySelectorAll(
        `[data-comment-id="${entry.id}"]`
      )) {
        node.classList.add('is-resolved');
      }
    }
    // The frame owns the marks inside it, so the fact that a comment is
    // settled has to cross the boundary. The whole list every time, because
    // a resolution can be undone.
    postFrame(
      host.querySelector<HTMLIFrameElement>('iframe.usercontent-frame'),
      {
        type: 'relic:quiet-marks',
        ids: settled,
      }
    );
    reconcileHostMarks();
    const projected = projectEarlierOtioFeedback(entries);
    if (markController !== undefined && markBatch !== undefined) {
      const work = Promise.withResolvers<void>();
      threadWork.add(work.promise);
      void projected
        .then(() => {
          if (
            typeof document === 'undefined' ||
            markController.disposed ||
            !hasThreadSnapshot ||
            markPass !== otioMarkPaintGeneration ||
            host !== markHost ||
            otioControllerFor(markHost) !== markController ||
            markHost.isConnected === false
          )
            return;
          markController.completeMarkBatch(markBatch);
        })
        .finally(() => {
          threadWork.delete(work.promise);
          work.resolve();
        });
    }
  };

  /**
   * Lights a comment and the thing it points at, together.
   *
   * A thread and a document are two views of one set of remarks, and without
   * this the reader has to hold the pairing in their head: the sidebar says
   * what was said and the page says where, and nothing joins them.
   */
  const pair = (id: string | undefined, on: boolean): void => {
    if (host === undefined) return;
    const selector = id === undefined ? null : `[data-comment-id="${id}"]`;
    if (selector === null) return;
    for (const root of [host, list]) {
      for (const found of root.querySelectorAll(selector)) {
        found.classList.toggle('is-active', on);
      }
    }
  };

  // Delegated rather than bound per row and per mark, because both are
  // replaced wholesale on every repaint and a listener attached to the old
  // element would light nothing at all.
  const bindPairing = (root: HTMLElement): void => {
    const enter = (event: Event): void => {
      if (!(event.target instanceof Element)) return;
      pair(
        event.target.closest<HTMLElement>('[data-comment-id]')?.dataset
          .commentId,
        true
      );
    };
    const leave = (event: Event): void => {
      if (!(event.target instanceof Element)) return;
      pair(
        event.target.closest<HTMLElement>('[data-comment-id]')?.dataset
          .commentId,
        false
      );
    };
    root.addEventListener('mouseover', enter);
    root.addEventListener('mouseout', leave);
    // A pin is a button, so it is in the tab order. Pairing on focus keeps a
    // keyboard reader from being the only one who cannot see the join.
    root.addEventListener('focusin', enter);
    root.addEventListener('focusout', leave);
  };

  // --- the conversation, opened on the thing it is about ----------------

  let popover: PopoverLayer | undefined;
  /** The comment whose card is pinned open, as opposed to merely hovered. */
  let stickyId: string | undefined;
  let activeId: string | undefined;
  /** The comment whose card is open, if one is. Follows the card, not hover. */
  let cardId: string | undefined;
  let returnFocusTarget: HTMLElement | undefined;

  function preferFor(kind: string): 'above' | 'below' {
    return kind === 'time' || kind === 'otio' ? 'below' : 'above';
  }

  function familyOf(kind: string): 'time' | 'otio' | 'document' {
    // A time anchor on a drawn cue list marks a document, not media.
    if (kind === 'time') {
      return host !== undefined &&
        drawnStructuredView(host, 'cues') !== undefined
        ? 'document'
        : 'time';
    }
    if (kind === 'otio') return 'otio';
    return 'document';
  }

  function isDocKind(kind: string): boolean {
    return familyOf(kind) === 'document';
  }

  const frameRects = new Map<string, { rect?: FrameRect; first?: FrameRect }>();
  function savedAnchor(id: string): CommentAnchor | null | undefined {
    const entry = lastEntries.find((item) => item.id === id);
    return entry?.kind === 'open' ? entry.anchor : undefined;
  }

  const awaitFrameRect = (
    id: string,
    fresh = false
  ): Promise<AnchorBox | undefined> => {
    return new Promise((resolve) => {
      const frame = host?.querySelector<HTMLIFrameElement>(
        'iframe.usercontent-frame'
      );
      const existing = frameRects.get(id);
      if (!fresh && existing?.rect && frame && host) {
        const frameBox = frameAnchorBox(frame, existing.rect, host);
        const firstBox = existing.first
          ? frameAnchorBox(frame, existing.first, host)
          : undefined;
        resolve(chooseTargetBox(frameBox, firstBox, host.clientHeight));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        frame?.removeEventListener('relic:frame-mark-rect', onRect);
        resolve(undefined);
      }, 1000);
      const onRect = (e: Event) => {
        const detail = (e as CustomEvent<FrameMarkRectMessage>).detail;
        if (savedAnchor(id)?.kind === 'image' && unplaceable.has(id)) return;
        if (frame !== host?.querySelector('iframe.usercontent-frame')) return;
        if (detail?.id === id && detail.rect && frame && host) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          frame.removeEventListener('relic:frame-mark-rect', onRect);
          const frameBox = frameAnchorBox(frame, detail.rect, host);
          const firstBox = detail.first
            ? frameAnchorBox(frame, detail.first, host)
            : undefined;
          resolve(chooseTargetBox(frameBox, firstBox, host.clientHeight));
        }
      };
      frame?.addEventListener('relic:frame-mark-rect', onRect);
      postFrame(frame, { type: 'relic:track-mark', id });
    });
  };

  // The global timers rather than the ones hanging off `window`: a browser
  // gives you the same function either way, and the test's window stub is
  // deliberately partial, so reaching through it makes a real behaviour
  // depend on how completely the harness imitates a browser.
  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  let leaveTimer: ReturnType<typeof setTimeout> | undefined;
  let cardGeneration = 0;
  let restoringCardFocus = false;
  /**
   * The new comment being written in the open panel, while there is one.
   *
   * Held apart from the panel because its target can move under it: a
   * reader who drags the end of a span, or draws a new one, while the
   * composer holds a sentence gets the target moved and the sentence kept.
   */
  let composing:
    | {
        anchor: CommentAnchor;
        readonly panel: HTMLElement;
        readonly target: HTMLElement;
        readonly field: HTMLTextAreaElement;
        readonly lastBox?: AnchorBox;
      }
    | undefined;
  /** Measures the open panel's target again, after the page moves under it. */
  let reanchor: (() => AnchorBox | undefined) | undefined;
  /**
   * Draws the thread's rows again from the last load, without fetching.
   *
   * A time mark cannot be placed until the media knows its duration, so the
   * first paint, which runs before the metadata arrives, counts every time
   * comment as unplaceable. The adapter paints them itself once the metadata
   * lands and says so with `relic-repaint`; the rows have to hear it too, or
   * each one goes on saying its mark cannot be shown while the mark sits on
   * the scrubber.
   */
  let rerenderRows: (() => void) | undefined;
  let repaintCardPermissions: (() => void) | undefined;

  const currentFrame = (): HTMLIFrameElement | null =>
    host?.querySelector<HTMLIFrameElement>('iframe.usercontent-frame') ?? null;

  /**
   * Lights one mark and its row, and puts out the last one.
   *
   * The frame is told separately because it owns the marks inside it and
   * this origin cannot reach into them. Without that message, clicking a
   * comment about text in a sandboxed relic scrolls to a mark that looks
   * like every other mark.
   */
  const setActiveMark = (id: string | undefined): void => {
    // Idempotent, and that is load bearing rather than tidy. The frame
    // answers an active mark with its geometry so a row press can open the
    // card over it, and re-announcing the same mark on the way would put
    // the two origins in a loop.
    if (activeId === id) return;
    if (activeId !== undefined) pair(activeId, false);
    activeId = id;
    if (id !== undefined) pair(id, true);
    postFrame(currentFrame(), { type: 'relic:active-mark', id: id ?? null });
  };

  /**
   * The composer is gone, so whatever it was aimed at is no longer a target.
   *
   * A moment or a span is painted on the scrubber by the player rather than
   * by `paintMarks`, so the player is told. Leaving it painted would show a
   * target that nothing on the page is going to post to.
   */
  const dropComposing = (): void => {
    const held = composing;
    if (held === undefined) return;
    composing = undefined;
    if (held.anchor.kind === 'time' && host !== undefined) {
      tellPlayer(host, 'relic:time-selection-cleared');
    } else {
      paintMarks(lastEntries);
    }
  };

  const closeCard = (): void => {
    cardGeneration++;
    cardId = undefined;
    tableCardMembers = undefined;
    tableCardCell = undefined;
    setMissingTableCardInert(false);
    clearTimeout(hoverTimer);
    clearTimeout(leaveTimer);
    popover?.hide();
    stickyId = undefined;
    reanchor = undefined;
    dropComposing();
    setActiveMark(undefined);
    postFrame(currentFrame(), { type: 'relic:track-mark', id: null });
    if (returnFocusTarget?.isConnected) {
      const active =
        typeof document === 'undefined' ? null : document.activeElement;
      if (!active || active === document.body) {
        restoringCardFocus = true;
        try {
          returnFocusTarget.focus({ preventScroll: true });
        } finally {
          restoringCardFocus = false;
        }
      }
    }
  };

  /**
   * Keeps the open card in step with the mark it is about.
   *
   * A hidden mark takes its card with it. The card closes, unless the reader
   * has typed into it, in which case it is hidden in place so the words
   * survive. A mark that is only scrolled away keeps its card waiting in
   * place, and a mark that is drawn again brings the card back.
   */
  const applyCardConcealment = (): void => {
    const layer = popover;
    const id = cardId;
    if (layer === undefined || id === undefined) return;
    if (layer.current() === undefined) return;
    const reason = hostConcealed.get(id) ?? frameConcealed.get(id);
    if (reason === undefined) {
      layer.conceal(undefined);
      return;
    }
    if (reason === 'hidden' && !holdsUnsavedText()) {
      closeCard();
      return;
    }
    layer.conceal(reason);
  };

  /**
   * Where a painted mark sits, in the stage's content coordinates.
   *
   * With `cell`, only what is drawn in that table cell counts. A conflict
   * draws its ids on every cell it touches, and a card opened on one of them
   * must never be placed on another.
   */
  const anchorBoxFor = (
    id: string,
    cell?: TableCell
  ): AnchorBox | undefined => {
    if (host === undefined) return undefined;
    const viewHeight = host.clientHeight;

    const frame = host.querySelector<HTMLIFrameElement>(
      'iframe.usercontent-frame'
    );
    if (frame !== null) {
      const held = frameRects.get(id);
      if (held?.rect) {
        const frameBox = frameAnchorBox(frame, held.rect, host);
        const firstBox = held.first
          ? frameAnchorBox(frame, held.first, host)
          : undefined;
        const frameRect = frame.getBoundingClientRect();
        if (
          held.rect.left + held.rect.width > 0 &&
          held.rect.top + held.rect.height > 0 &&
          held.rect.left < frameRect.width &&
          held.rect.top < frameRect.height
        ) {
          return chooseTargetBox(frameBox, firstBox, viewHeight);
        }
        return undefined;
      }
      if (id !== PENDING_MARK_ID) return undefined;
    }

    const otioView = host.querySelector('.otio-view');
    if (otioView !== null) {
      const controller = otioControllerFor(host);
      if (controller?.measure) {
        const measured = controller.measure(
          id === PENDING_MARK_ID ? undefined : id
        );
        if (measured) {
          return anchorFromClientRect(
            measured,
            host.getBoundingClientRect(),
            host
          );
        }
      }
    }
    // Prefer the visible table indicator over a potentially clipped inline mark.
    const tableIndicator = tableIndicatorFor(id, true, cell);
    if (tableIndicator) {
      return anchorFromClientRect(
        tableIndicator.getBoundingClientRect(),
        host.getBoundingClientRect(),
        host
      );
    }

    const inCell = (node: Element): boolean =>
      cell === undefined || sameTableCell(cell, tableCellOf(node));
    const candidates: HTMLElement[] = [];
    for (const node of host.querySelectorAll<HTMLElement>(
      `[data-comment-id="${id}"]`
    )) {
      if (!node.closest('.popover') && inCell(node)) {
        const painted =
          node.closest<HTMLElement>('[data-cluster-members]') ?? node;
        candidates.push(painted);
      }
    }
    for (const cluster of host.querySelectorAll<HTMLElement>(
      '[data-cluster-members]'
    )) {
      if (
        cluster.closest('.popover') ||
        !inCell(cluster) ||
        !(cluster.dataset['clusterMembers'] ?? '').split(/\s+/).includes(id) ||
        candidates.includes(cluster)
      )
        continue;
      if (!cluster.hasAttribute('data-concealed')) candidates.unshift(cluster);
      else if (candidates.length === 0) candidates.push(cluster);
    }
    if (candidates.length === 0 && id === PENDING_MARK_ID) {
      for (const node of host.querySelectorAll<HTMLElement>(
        '.relic-text-mark.is-pending, .comment-pin.is-pending, .comment-region.is-pending, .relic-page-selection, .mark-page.is-pending'
      )) {
        if (!node.closest('.popover')) candidates.push(node);
      }
    }
    if (candidates.length === 0) return undefined;

    const isText = candidates.some(
      (el) => el.tagName === 'MARK' || el.classList.contains('relic-text-mark')
    );
    if (isText) {
      const allRects: DOMRect[] = [];
      let firstRect: DOMRect | undefined;
      for (const el of candidates) {
        let rects: DOMRect[] = [];
        try {
          rects = Array.from(el.getClientRects()).filter(
            (r) => r.width > 0 || r.height > 0
          );
        } catch {
          rects = [];
        }
        if (rects.length > 0) {
          if (!firstRect) firstRect = rects[0];
          allRects.push(...rects);
        } else {
          const b = el.getBoundingClientRect();
          if (b.width > 0 || b.height > 0) {
            if (!firstRect) firstRect = b;
            allRects.push(b);
          }
        }
      }
      if (allRects.length === 0) return undefined;
      const minLeft = Math.min(...allRects.map((r) => r.left));
      const minTop = Math.min(...allRects.map((r) => r.top));
      const maxRight = Math.max(...allRects.map((r) => r.right));
      const maxBottom = Math.max(...allRects.map((r) => r.bottom));
      const unionClient = new DOMRect(
        minLeft,
        minTop,
        maxRight - minLeft,
        maxBottom - minTop
      );
      const full = anchorFromClientRect(
        unionClient,
        host.getBoundingClientRect(),
        host
      );
      const first = firstRect
        ? anchorFromClientRect(firstRect, host.getBoundingClientRect(), host)
        : undefined;
      return chooseTargetBox(full, first, viewHeight);
    }

    const firstEl = candidates[0]!;
    const rect = firstEl.getBoundingClientRect();
    const full = anchorFromClientRect(rect, host.getBoundingClientRect(), host);
    return chooseTargetBox(full, undefined, viewHeight);
  };
  const entryById = (id: string): CommentEntry | undefined =>
    lastEntries.find((entry) => entry.id === id);

  const findNode = (
    nodes: readonly CommentNode[],
    id: string
  ): CommentNode | undefined => {
    for (const node of nodes) {
      if (node.entry.id === id) return node;
      const child = findNode(node.replies, id);
      if (child !== undefined) return child;
    }
    return undefined;
  };

  /** Every depth and placement uses the same recovery note and author gate. */
  const renderCommentNode = (
    node: CommentNode,
    isReply = false
  ): HTMLElement => {
    const entry = node.entry;
    const row = commentRow(
      entry,
      entry.id !== null && unplaceable.has(entry.id),
      entry.id !== null ? (addressedById.get(entry.id) ?? null) : null,
      node.replies.map((child) => renderCommentNode(child, true)),
      isReply,
      suggestionController?.card(entry)
    );
    const head = row.children[0];
    if (node.recovery !== undefined) {
      const note = line('thread-note comment-recovery', node.recovery.detail);
      note.dataset['recovery'] = node.recovery.kind;
      row.replaceChildren(note, ...Array.from(row.children));
    }
    addOtioFeedbackContext(row, entry);
    if (canDeleteComment(entry, session) && entry.id !== null) {
      const id = entry.id;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'popover-action comment-delete';
      remove.dataset['deleteCommentId'] = id;
      remove.textContent = pendingDeletes.has(id) ? 'Deleting...' : 'Delete';
      remove.disabled = pendingDeletes.has(id) || unconfirmedDeletes.has(id);
      remove.addEventListener('click', (event) => {
        event.stopPropagation();
        if (
          !remove.disabled &&
          event.isTrusted &&
          confirmPrefs().has('delete-comment', relicId)
        )
          void performDelete(entry);
        else if (!remove.disabled) confirmDelete(entry, remove);
      });
      head?.appendChild(remove);
    }
    return row;
  };

  // Replacing only the rows keeps reply/edit fields, their selection and the
  // panel itself alive. A delayed mutation never opens or replaces a card.
  const repaintCardRows = (): void => {
    const panel = popover?.current();
    if (panel === undefined || cardId === undefined) return;
    const rows = panel.querySelector('.popover-thread');
    if (rows === null) return;
    const scrollTop = rows.scrollTop;
    const node = findNode(threadEntries(lastEntries, allEntries), cardId);
    if (node !== undefined) rows.replaceChildren(renderCommentNode(node));
    repaintCardPermissions?.();
    popover?.reposition();
    rows.scrollTop = scrollTop;
  };

  const repaintDeleteControls = (): void => {
    if (
      deleteDialog !== undefined &&
      (session.kind !== 'verified' ||
        deleteDialog.dataset['commentAuthor'] !== session.email)
    ) {
      deleteDialog.close();
    }
    const focused = document.activeElement;
    const focusedId =
      typeof HTMLElement !== 'undefined' && focused instanceof HTMLElement
        ? focused.dataset['deleteCommentId']
        : undefined;
    const inCard =
      typeof Element !== 'undefined' &&
      focused instanceof Element &&
      focused.closest('.popover');
    rerenderRows?.();
    repaintCardRows();
    if (focusedId === undefined || deleteDialog !== undefined) return;
    const root = inCard ? popover?.current() : list;
    const replacement = root?.querySelector<HTMLButtonElement>(
      `[data-delete-comment-id="${focusedId}"]`
    );
    const fallback = section.classList.contains('is-open') ? toggle : tab;
    (replacement && !replacement.disabled ? replacement : fallback).focus({
      preventScroll: true,
    });
  };

  const showDeleteOutcome = (text: string, refreshable = false): void => {
    deletionOutcome.replaceChildren(line('thread-note', text));
    deleteNotice.replaceChildren(line('', text));
    if (refreshable) {
      deletionOutcome.appendChild(deleteRefreshControl());
      deleteNotice.appendChild(deleteRefreshControl());
    }
    deleteNotice.setAttribute(
      'aria-live',
      section.classList.contains('is-open') ? 'off' : 'polite'
    );
    deleteNotice.hidden = false;
    // A status with no outcome must not join the stage's aiming hints.
    // Mount it only once it has something to report.
    host?.appendChild(deleteNotice);
  };

  const deleteRefreshControl = (): HTMLElement => {
    const again = document.createElement('button');
    again.type = 'button';
    again.className = 'action';
    again.textContent = 'Refresh comments';
    again.addEventListener('click', () => {
      again.disabled = true;
      void refresh().then((readBack) => {
        if (readBack !== true) {
          again.disabled = false;
          return;
        }
        showDeleteOutcome(
          'Comments refreshed. Check the thread before deleting again.'
        );
      });
    });
    return again;
  };

  const performDelete = async (entry: CommentEntry): Promise<void> => {
    const id = entry.id;
    if (
      id === null ||
      !canDeleteComment(entry, session) ||
      pendingDeletes.has(id) ||
      unconfirmedDeletes.has(id)
    )
      return;
    const work = Promise.withResolvers<void>();
    threadWork.add(work.promise);
    try {
      pendingDeletes.add(id);
      // A read begun before this write must never paint over its result.
      loadGeneration++;
      repaintDeleteControls();
      showDeleteOutcome('Deleting comment...');
      const result = await deleteComment(relicId, id, deps);
      if (typeof document === 'undefined') return;
      pendingDeletes.delete(id);
      loadGeneration++;
      if (
        result.kind === 'deleted' ||
        result.refusal.code === 'comment_not_found'
      ) {
        confirmedAbsent.add(id);
        allEntries = allEntries.filter((candidate) => candidate.id !== id);
        if (cardId === id) closeCard();
        if (activeId === id) setActiveMark(undefined);
        paintThreadSnapshot();
        const message =
          result.kind === 'deleted'
            ? 'Comment deleted. Replies remain.'
            : 'This comment was already absent. Replies remain.';
        showDeleteOutcome(message);
        const readBack = await refresh();
        if (readBack === false) {
          showDeleteOutcome(
            `${message} The thread could not be refreshed. The confirmed removal is kept here.`,
            true
          );
        }
        return;
      }
      // A transport failure can follow a committed write. Read before allowing
      // another deliberate attempt; never turn Try again into another DELETE.
      const refusal = result.refusal;
      unconfirmedDeletes.add(id);
      if (refusal.code === 'invalid_session') {
        sessionGeneration++;
        session = { kind: 'anonymous' };
        section.dataset['session'] = session.kind;
        updateSuggestionStub();
        paintComposer();
        repaintCardPermissions?.();
      } else if (refusal.code === 'comment_forbidden') {
        // DELETE uses this refusal for both ownership and an expired cookie.
        // Ask the session endpoint rather than guessing which one occurred.
        await recheck();
      }
      repaintDeleteControls();
      showDeleteOutcome(
        'Deletion could not be confirmed. Refresh comments to check whether it took effect.',
        true
      );
      deletionOutcome.appendChild(
        threadRefusal({ ...refusal, retryable: false }, () => {})
      );
    } finally {
      threadWork.delete(work.promise);
      work.resolve();
    }
  };

  const confirmDelete = (entry: CommentEntry, opener: HTMLElement): void => {
    if (deleteDialog !== undefined || !canDeleteComment(entry, session)) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'share-panel comment-delete-dialog';
    dialog.dataset['commentAuthor'] = entry.author ?? '';
    dialog.setAttribute('aria-label', 'Delete comment?');
    dialog.setAttribute('aria-describedby', 'comment-delete-consequence');
    const heading = line('share-title', 'Delete comment?');
    const head = document.createElement('div');
    head.className = 'share-head';
    head.appendChild(heading);
    const body = document.createElement('div');
    body.className = 'share-body';
    const consequence = line(
      'thread-note',
      'This removes only your comment. Replies will stay. Relik has no undo.'
    );
    consequence.id = 'comment-delete-consequence';
    const excerpt =
      entry.kind === 'open'
        ? plainLabel(entry.body).replace(/\s+/g, ' ').trim().slice(0, 240)
        : 'Comment text unavailable.';
    body.append(
      line('comment-author', plainLabel(entry.author ?? '')),
      line('comment-body', excerpt || 'Comment text unavailable.'),
      consequence
    );
    const tools = document.createElement('div');
    tools.className = 'popover-tools';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'action comment-delete-cancel';
    cancel.textContent = 'Cancel';
    cancel.setAttribute('autofocus', '');
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'action comment-delete-confirm';
    remove.textContent = 'Delete comment';
    body.append(
      rememberControl(
        confirmPrefs(),
        { kind: 'delete-comment', relicId },
        remove,
        "Don't ask again for my comments on this relik"
      )
    );
    const cleanUp = (): void => {
      if (deleteDialog !== dialog) return;
      deleteDialog = undefined;
      dialog.remove();
      if (opener.isConnected) opener.focus({ preventScroll: true });
      else tab.focus({ preventScroll: true });
    };
    const dismiss = (): void => {
      if (typeof dialog.close === 'function') dialog.close();
      cleanUp();
    };
    cancel.addEventListener('click', dismiss);
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      dismiss();
    });
    dialog.addEventListener('close', cleanUp);
    dialog.addEventListener('keydown', (event) => event.stopPropagation());
    dialog.addEventListener('pointerdown', (event) => event.stopPropagation());
    remove.addEventListener('click', () => {
      // Capture the row before closing. Confirmation cannot drift to another
      // card while its request is waiting.
      remove.disabled = true;
      dismiss();
      void performDelete(entry);
    });
    tools.append(cancel, remove);
    body.appendChild(tools);
    dialog.append(head, body);
    deleteDialog = dialog;
    document.body.appendChild(dialog);
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    cancel.focus({ preventScroll: true });
  };

  /**
   * The card, built from the same renderer the sidebar uses.
   *
   * Two renderings of one comment drift until the same remark reads
   * differently depending on where it was seen, so the row is built by
   * `commentRow` here exactly as it is there and only the surroundings
   * differ.
   */
  const openCard = (
    entry: CommentEntry,
    box: AnchorBox,
    sticky: boolean,
    cell?: TableCell
  ): void => {
    if (host === undefined || entry.id === null) return;
    const layer = popover;
    if (layer === undefined) return;
    setMissingTableCardInert(false);
    cardGeneration++;
    cardId = entry.id ?? undefined;
    rememberTableCard(entry.id, cell);
    clearTimeout(leaveTimer);
    // The card takes the panel, so a composer that held it is over.
    dropComposing();

    const nodes = threadEntries(lastEntries, allEntries);
    const node = findNode(nodes, entry.id);
    const rows = document.createElement('ol');
    rows.className = 'popover-thread popover-bounded-body';
    rows.tabIndex = 0;
    rows.setAttribute('aria-label', 'Comments');
    rows.appendChild(renderCommentNode(node ?? { entry, replies: [] }));

    const id = entry.id;
    const actions: PopoverAction[] = [];
    let activePanel: HTMLElement;
    const reopen = (): void => {
      if (layer.current() !== activePanel) return;
      const fresh = entryById(id);
      const at = anchorBoxFor(id, cell) ?? box;
      if (fresh !== undefined) openCard(fresh, at, true, cell);
      else closeCard();
    };

    if (canComment)
      actions.push({
        label: 'Reply',
        className: 'popover-reply',
        onSelect: () => {
          stickyId = id;
          if (session.kind !== 'verified' || cipher === undefined) {
            // Replying needs an identity, verifying one needs the magic-link
            // flow, and that flow lives in the sidebar. Saying so beats a
            // field nobody could post from.
            setOpen(true);
            const note = document.createElement('p');
            note.className = 'popover-note';
            note.textContent =
              'Verify an address in the comments panel, then reply here.';
            layer.current()?.appendChild(note);
            layer.reposition();
            return;
          }
          cardGeneration++;
          const dismiss =
            activePanel.querySelector<HTMLElement>('.popover-dismiss');
          if (dismiss) dismiss.hidden = true;
          const composer = inlineComposer({
            placeholder: `Reply to ${plainLabel(entry.author ?? 'this comment')}`,
            submitLabel: 'Post reply',
            onCancel: reopen,
            onSubmit: (body) => {
              const opener = cipher;
              if (opener === undefined) return;
              const replyPanel = activePanel;
              composer.setBusy(true);
              void (async () => {
                const result = await postComment(
                  relicId,
                  {
                    body,
                    display_name: readDisplayName() || null,
                    // A reply answers a comment that already carries a mark,
                    // so it does not get one of its own. The thread nests it
                    // under what it answers.
                    anchor: null,
                    addresses: id,
                    ...(entry.kind === 'open' && entry.entry !== undefined
                      ? { entry: entry.entry }
                      : {}),
                  },
                  deps,
                  opener,
                  view.version
                );
                if (result.kind === 'refused') {
                  composer.setBusy(false);
                  composer.setNote(result.refusal.headline);
                  return;
                }
                await refresh();
                if (layer.current() === replyPanel) reopen();
              })();
            },
          });
          composer.element.style.flex = 'none';
          layer.current()?.appendChild(composer.element);
          layer.reposition();
          composer.field.focus();
        },
      });

    const permissionActions = (): PopoverAction[] => {
      const actions: PopoverAction[] = [];
      const entry = entryById(id);
      if (entry === undefined) return actions;
      if (
        entry.kind === 'open' &&
        canComment &&
        !entry.suggestion &&
        canEditComment(entry, session)
      ) {
        actions.push({
          label: 'Edit',
          className: 'popover-edit',
          onSelect: () => {
            cardGeneration++;
            stickyId = id;
            const target = document.createElement('p');
            target.className = 'popover-target';
            target.textContent = markTargetLabel(
              entry.anchor,
              host === undefined ? undefined : anchorSurfaceFor(host)
            );
            const panel = popoverCard({
              content: target,
              actions: [],
              commentId: id,
            });
            const composer = inlineComposer({
              placeholder: 'What it should say instead',
              submitLabel: 'Save',
              value: entry.body,
              disclosure: 'Editing replaces the text. No earlier copy is kept.',
              onCancel: reopen,
              onSubmit: (body) => {
                const opener = cipher;
                if (opener === undefined) return;
                composer.setBusy(true);
                void (async () => {
                  const result = await editComment(
                    relicId,
                    id,
                    {
                      body,
                      display_name: entry.displayName,
                      // Carried forward rather than rebuilt. An edit changes
                      // what a remark says and never where it points, and
                      // moving the mark would leave every reply answering
                      // something the reader can no longer see.
                      anchor: entry.anchor,
                      addresses: entry.addresses ?? null,
                      ...(entry.entry !== undefined
                        ? { entry: entry.entry }
                        : {}),
                    },
                    deps,
                    opener
                  );
                  if (layer.current() !== panel) {
                    if (result.kind !== 'refused') await refresh();
                    return;
                  }
                  if (result.kind === 'refused') {
                    composer.setBusy(false);
                    composer.setNote(result.refusal.headline);
                    return;
                  }
                  await refresh();
                  if (layer.current() === panel) reopen();
                })();
              },
            });
            const editKind = entry.anchor ? entry.anchor.kind : 'text';
            panel.dataset['anchorKind'] = editKind;
            panel.appendChild(composer.element);
            activePanel = panel;
            layer.show(panel, box, {
              follow: () => anchorBoxFor(id, cell),
              reveal: sticky,
              prefer: preferFor(editKind),
            });
            composer.field.focus({ preventScroll: true });
          },
        });
      }

      if (canResolveComment(entry, session)) {
        const settled = (entry.resolution ?? null) !== null;
        actions.push({
          label: settled
            ? 'Reopen'
            : entry.kind === 'open' && entry.suggestion
              ? 'Withdraw'
              : 'Resolve',
          className: 'popover-resolve',
          onSelect: () => {
            const resolvePanel = activePanel;
            const resolveGeneration = cardGeneration;
            stickyId = id;
            void (async () => {
              const result = await setCommentResolved(
                relicId,
                id,
                !settled,
                deps
              );
              if (
                layer.current() !== resolvePanel ||
                cardGeneration !== resolveGeneration
              ) {
                if (result.kind !== 'refused') await refresh();
                return;
              }
              if (result.kind === 'refused') {
                const note = document.createElement('p');
                note.className = 'popover-note';
                note.textContent = result.refusal.headline;
                layer.current()?.appendChild(note);
                layer.reposition();
                return;
              }
              await refresh();
              if (
                layer.current() === resolvePanel &&
                cardGeneration === resolveGeneration
              )
                reopen();
            })();
          },
        });
      }
      return actions;
    };
    actions.push(...permissionActions());

    actions.push({
      label: 'Open in thread',
      className: 'popover-open-thread',
      kind: 'quiet',
      onSelect: () => {
        closeCard();
        const surface = host;
        const show = (): void => {
          setOpen(true);
          const row = list.querySelector(`[data-comment-id="${id}"]`);
          if (row instanceof HTMLElement)
            row.scrollIntoView({ block: 'nearest' });
          setActiveMark(id);
        };
        // The thread is in the sidebar, which a fullscreen stage hides, so
        // asking for it from a card in fullscreen brings the page back.
        if (surface === undefined) show();
        else leaveStageFullscreen(surface, show);
      },
    });
    actions.push({
      label: 'Dismiss',
      ariaLabel: 'Dismiss comment overlay',
      className: 'popover-dismiss',
      kind: 'quiet',
      onSelect: closeCard,
    });

    const cardKind =
      entry.kind === 'open' && entry.anchor ? entry.anchor.kind : 'text';
    const card = popoverCard({ content: rows, actions, commentId: id });
    // Recursive threads can exceed either side of the target. Reuse the
    // bounded-body scroller while keeping the card's actions on screen.
    card.style.display = 'flex';
    card.style.flexDirection = 'column';
    card.style.overflow = 'hidden';
    const tools = card.querySelector<HTMLElement>('.popover-tools');
    if (tools !== null) tools.style.flex = 'none';
    activePanel = card;
    repaintCardPermissions = (): void => {
      if (layer.current() !== card) return;
      // The toolbar can change identity without replacing a reply field.
      const tools = card.querySelector('.popover-tools');
      if (tools === null) return;
      tools.querySelector('.popover-edit')?.remove();
      tools.querySelector('.popover-resolve')?.remove();
      const before = tools.querySelector('.popover-open-thread');
      for (const action of permissionActions()) {
        const control = document.createElement('button');
        control.type = 'button';
        control.className = `popover-action ${action.className ?? ''}`;
        control.textContent = action.label;
        control.addEventListener('click', action.onSelect);
        if (before !== null) before.before(control);
        else tools.appendChild(control);
      }
    };
    card.dataset['anchorKind'] = cardKind;
    holdOnHover(card);
    layer.show(card, box, {
      follow: () => anchorBoxFor(id, cell),
      reveal: sticky,
      prefer: preferFor(cardKind),
    });
    if (sticky) stickyId = id;
    setActiveMark(id);
    postFrame(currentFrame(), { type: 'relic:track-mark', id });
  };
  /**
   * Crossing the gap from a mark into its own card must not close it, and
   * the pointer leaving both must. Bound on the card rather than tracked
   * globally, because the card is replaced on every state change.
   */
  const holdOnHover = (card: HTMLElement): void => {
    card.addEventListener('mouseenter', () => {
      clearTimeout(leaveTimer);
    });
    card.addEventListener('mouseleave', () => {
      if (stickyId !== undefined) return;
      leaveTimer = setTimeout(closeCard, MARK_HOVER_CLOSE_MS);
    });
  };

  /**
   * Several comments that sit too close on the timeline to tell apart.
   *
   * A list that leads to each one's own card, rather than every thread
   * stacked in one panel, because each card already carries its own reply,
   * edit and resolve. A stack would need those per thread or lose them, and
   * a list keeps every comment one press away.
   *
   * With `cell`, the list and every member's card stay on that table cell,
   * however many other cells draw the same ids.
   */
  const openClusterCard = (
    ids: readonly string[],
    box: AnchorBox,
    sticky: boolean,
    cell?: TableCell
  ): void => {
    const layer = popover;
    if (host === undefined || layer === undefined) return;
    const members = ids
      .map((id) => entryById(id))
      .filter((entry): entry is CommentEntry => entry !== undefined);
    const first = members[0];
    const firstId = first?.id;
    if (first === undefined || firstId === null || firstId === undefined) {
      return;
    }
    setMissingTableCardInert(false);
    cardGeneration++;
    cardId = firstId;
    rememberTableCard(firstId, cell);
    clearTimeout(leaveTimer);
    dropComposing();

    const firstAnchor = first.kind === 'open' ? first.anchor : null;
    const label =
      firstAnchor?.kind === 'time'
        ? `${members.length} comments around ${formatTimecode(firstAnchor.t)}`
        : `${members.length} comments here`;
    const heading = document.createElement('p');
    heading.className = 'popover-target';
    heading.textContent = label;

    const list = document.createElement('ol');
    list.className = 'popover-members';
    for (const member of members) {
      const memberId = member.id;
      if (memberId === null) continue;
      const anchor = member.kind === 'open' ? member.anchor : null;
      // Tenths, because these sit close enough to have clustered, and in
      // whole seconds most of them read as the same time.
      const when =
        anchor?.kind !== 'time'
          ? ''
          : anchor.t_end === undefined
            ? formatTimecodeTenths(anchor.t)
            : `${formatTimecodeTenths(anchor.t)} to ${formatTimecodeTenths(anchor.t_end)}`;
      const who =
        member.kind === 'open' && member.displayName !== null
          ? member.displayName
          : (member.author ?? '');
      const said =
        member.kind === 'open'
          ? member.body.replace(/\s+/g, ' ').trim()
          : 'This comment did not decrypt.';

      const pick = document.createElement('button');
      pick.type = 'button';
      pick.className = 'popover-member';
      pick.dataset['memberId'] = memberId;
      const time = document.createElement('span');
      time.className = 'popover-member-time';
      time.textContent = when;
      const author = document.createElement('span');
      author.className = 'popover-member-author';
      author.textContent = plainLabel(who);
      const body = document.createElement('span');
      body.className = 'popover-member-body';
      body.textContent = plainLabel(said);
      pick.append(time, author, body);
      pick.addEventListener('click', (event) => {
        event.preventDefault();
        // The cluster's own press went to its first member's moment. This
        // one is a choice of member, so it goes to that member's.
        const surface = host === undefined ? undefined : anchorSurfaceFor(host);
        if (surface !== undefined && anchor !== null) {
          adapterFor(anchor, surface)?.reveal?.(surface, anchor, memberId);
        }
        openCard(member, anchorBoxFor(memberId, cell) ?? box, true, cell);
      });
      const item = document.createElement('li');
      item.appendChild(pick);
      list.appendChild(item);
    }

    const wrapper = document.createElement('div');
    wrapper.append(heading, list);
    const card = popoverCard({
      content: wrapper,
      actions: [
        {
          label: 'Dismiss',
          ariaLabel: 'Dismiss comment overlay',
          className: 'popover-dismiss',
          kind: 'quiet',
          onSelect: closeCard,
        },
      ],
    });
    card.setAttribute('aria-label', label);
    card.dataset['anchorKind'] = firstAnchor?.kind ?? 'time';
    holdOnHover(card);
    layer.show(card, box, {
      follow: () => anchorBoxFor(firstId, cell),
      reveal: sticky,
      prefer: preferFor(firstAnchor?.kind ?? 'time'),
    });
    reanchor = () => anchorBoxFor(firstId, cell);
    if (sticky) stickyId = firstId;
    setActiveMark(firstId);
  };
  const focusedOtioViewport = (): AnchorBox | undefined => {
    if (!host) return undefined;
    const transport = host.querySelector<HTMLElement>(
      '.otio-view.is-element-focused .otio-transport'
    );
    if (!transport) return undefined;
    const bounds = host.getBoundingClientRect();
    const top = Math.max(
      bounds.top + host.clientTop,
      transport.getBoundingClientRect().bottom
    );
    return anchorFromClientRect(
      {
        left: bounds.left + host.clientLeft,
        top,
        width: host.clientWidth,
        height: Math.max(
          0,
          bounds.top + host.clientTop + host.clientHeight - top
        ),
      },
      bounds,
      host
    );
  };
  /**
   * Writing a new comment on the thing it is about.
   *
   * The sidebar composer stays: it is where a remark about the whole
   * document is written and where an address is verified. This one exists
   * because a reader who has just selected a sentence, or pressed a moment
   * on the timeline, is looking at it, and asking them to cross the page to
   * say something about it is how a mark ends up on the wrong line.
   *
   * A time composer that is already open is re-aimed rather than rebuilt:
   * dragging the end of the span, or drawing a new one, moves the target and
   * the panel and never touches the sentence being typed.
   */
  const openComposer = (
    anchor: CommentAnchor,
    box: AnchorBox,
    options: ComposeOptions = {}
  ): void => {
    const layer = popover;
    const opener = cipher;
    if (layer === undefined || opener === undefined) return;
    const focus = options.focus ?? true;
    const held = composing;
    if (
      anchor.kind === 'otio' &&
      !focus &&
      holdsUnsavedText() &&
      (!held ||
        layer.current() !== held.panel ||
        familyOf(held.anchor.kind) !== familyOf(anchor.kind))
    )
      return;
    cardId = PENDING_MARK_ID;

    if (!returnFocusTarget) {
      const active =
        typeof document === 'undefined'
          ? null
          : (document.activeElement as HTMLElement | null);
      if (active && host?.contains(active) && !active.closest('.popover')) {
        returnFocusTarget = active;
      }
    }

    const isDoc = isDocKind(anchor.kind);
    const followFn =
      options.reanchor ??
      (isDoc ? () => anchorBoxFor(PENDING_MARK_ID) : undefined);

    if (
      held !== undefined &&
      layer.current() === held.panel &&
      familyOf(held.anchor.kind) === familyOf(anchor.kind)
    ) {
      held.anchor = anchor;
      held.target.textContent = markTargetLabel(
        anchor,
        host === undefined ? undefined : anchorSurfaceFor(host)
      );
      held.panel.classList.toggle(
        'is-focused-otio-composer',
        anchor.kind === 'otio' && focusedOtioViewport() !== undefined
      );
      if (isDoc) {
        paintMarks(lastEntries);
      } else if (anchor.kind === 'time' && host !== undefined) {
        tellPlayer(host, 'relic:time-selection', anchor);
      }
      layer.show(held.panel, followFn?.() ?? box, {
        ...(followFn !== undefined ? { follow: followFn } : {}),
        reveal: true,
        prefer: preferFor(anchor.kind),
        ...(anchor.kind === 'otio' ? { viewport: focusedOtioViewport } : {}),
      });
      reanchor = followFn;
      if (focus) held.field.focus({ preventScroll: true });
      return;
    }

    closeCard();

    const boundedBody = document.createElement('div');
    boundedBody.className = 'popover-bounded-body';

    const target = document.createElement('p');
    target.className = 'popover-target';
    target.textContent = markTargetLabel(
      anchor,
      host === undefined ? undefined : anchorSurfaceFor(host)
    );
    boundedBody.appendChild(target);

    const composer = inlineComposer({
      placeholder: 'What is wrong with this, or what should change.',
      submitLabel: 'Post',
      disclosure: IDENTITY_DISCLOSURE,
      onCancel: () => {
        closeCard();
        window.getSelection()?.removeAllRanges();
      },
      onSubmit: (body) => {
        if (composer.field.disabled) return;
        composer.setBusy(true);
        const aimed = state.anchor;
        void (async () => {
          if (aimed.kind === 'image') {
            const placement = await awaitPendingImage(aimed);
            if (layer.current() !== state.panel) return;
            if (placement !== 'placed' || state.anchor !== aimed) {
              composer.setBusy(false);
              composer.setNote(
                placement === 'unavailable'
                  ? 'This image is unavailable. Choose it again or clear the target.'
                  : placement === 'timeout'
                    ? 'Could not verify this image. Try posting again.'
                    : 'The target changed. Review it and post again.'
              );
              return;
            }
          }
          const result = await postComment(
            relicId,
            {
              body,
              display_name: readDisplayName() || null,
              anchor: aimed,
              ...(view.folder
                ? {
                    entry:
                      view.folder.manifest.entries[view.folder.index]!.path,
                  }
                : {}),
            },
            deps,
            opener,
            view.version
          );
          if (result.kind === 'refused') {
            composer.setBusy(false);
            composer.setNote(result.refusal.headline);
            return;
          }
          window.getSelection()?.removeAllRanges();
          await refresh();

          if (layer.current() === state.panel && result.commentId !== null) {
            const commentId = result.commentId;
            const entry = entryById(commentId);
            dropComposing();
            if (entry) {
              if (aimed?.kind === 'otio') {
                const controller =
                  host === undefined ? undefined : otioControllerFor(host);
                if (controller === undefined) {
                  closeCard();
                  return;
                }
                controller.reveal(aimed, commentId);
              }
              let atBox: AnchorBox | undefined;
              const frame = host?.querySelector<HTMLIFrameElement>(
                'iframe.usercontent-frame'
              );
              if (frame) {
                atBox = await awaitFrameRect(commentId);
                if (layer.current() !== state.panel) return;
              }
              if (
                aimed.kind === 'image' &&
                (!atBox || unplaceable.has(commentId))
              ) {
                closeCard();
                return;
              }
              if (!atBox) {
                atBox = anchorBoxFor(commentId);
              }
              if (!atBox) {
                atBox = box;
              }
              openCard(entry, atBox, true);
              const card = layer.current();
              if (card) {
                card.tabIndex = -1;
                card.focus({ preventScroll: true });
              }
              return;
            }
          }
          if (layer.current() === state.panel) closeCard();
        })();
      },
    });

    const disclosure = composer.element.querySelector('.popover-disclosure');
    if (disclosure) boundedBody.appendChild(disclosure);
    const note = composer.element.querySelector('.popover-note');
    if (note) boundedBody.appendChild(note);

    const panel = popoverCard({ content: boundedBody, actions: [] });
    panel.classList.add('popover-composer');
    if (anchor.kind === 'otio') {
      panel.classList.add('is-otio-composer');
      panel.classList.toggle(
        'is-focused-otio-composer',
        focusedOtioViewport() !== undefined
      );
      boundedBody.tabIndex = 0;
    }
    panel.dataset['anchorKind'] = anchor.kind;
    panel.appendChild(composer.field);
    const tools = composer.element.querySelector('.popover-tools');
    if (tools) panel.appendChild(tools);

    const state = {
      anchor,
      panel,
      target,
      field: composer.field,
      lastBox: box,
    };
    composing = state;
    stickyId = COMPOSING;
    if (isDoc) {
      paintMarks(lastEntries);
    }

    layer.show(panel, followFn?.() ?? box, {
      ...(followFn !== undefined ? { follow: followFn } : {}),
      reveal: true,
      prefer: preferFor(anchor.kind),
      ...(anchor.kind === 'otio' ? { viewport: focusedOtioViewport } : {}),
    });
    reanchor = followFn;

    postFrame(currentFrame(), {
      type: 'relic:track-mark',
      id: PENDING_MARK_ID,
    });

    if (focus) composer.field.focus({ preventScroll: true });
  };

  /** Opens the card for a mark the reader is pointing at, by id. */
  const cardForId = (
    id: string,
    box: AnchorBox | undefined,
    sticky: boolean,
    cell?: TableCell
  ): void => {
    // A press on a mark is not a reason to throw away what somebody is
    // typing in the open panel, and nothing here could give it back.
    if (holdsUnsavedText()) return;
    const entry = entryById(id);
    if (entry === undefined) return;
    if (
      entry.kind === 'open' &&
      entry.anchor?.kind === 'image' &&
      unplaceable.has(id)
    )
      return;
    if (
      sticky &&
      host &&
      entry.kind === 'open' &&
      entry.anchor?.kind === 'otio' &&
      sealedOtioAnchorMatchesEntryVersion(entry)
    ) {
      otioControllerFor(host)?.reveal(entry.anchor, id);
      box = anchorBoxFor(id) ?? box;
    }
    const at = box ?? anchorBoxFor(id, cell);
    if (at === undefined) return;
    openCard(entry, at, sticky, cell);
  };

  /**
   * The card for whatever mark the pointer or the focus landed on: one
   * comment's, or the list for a cluster of them on the timeline. A mark in
   * a table cell keeps its card on that cell.
   */
  const cardForMark = (mark: HTMLElement, sticky: boolean): void => {
    if (suggestionController?.suggesting && mark.hasAttribute('data-sg-id'))
      return;
    const cell = tableCellOf(mark);
    const members = (mark.dataset['clusterMembers'] ?? '')
      .split(' ')
      .filter((member) => member.length > 0);
    const first = members[0];
    if (members.length > 1 && first !== undefined) {
      if (holdsUnsavedText()) return;
      const at = anchorBoxFor(first, cell);
      if (at !== undefined) openClusterCard(members, at, sticky, cell);
      return;
    }
    const id = mark.dataset['commentId'];
    if (id !== undefined) cardForId(id, undefined, sticky, cell);
  };

  const bindMarkPointing = (root: HTMLElement): void => {
    root.addEventListener('mouseover', (event: Event) => {
      if (!(event.target instanceof Element)) return;
      const mark = event.target.closest<HTMLElement>('[data-comment-id]');
      if (mark === null || stickyId !== undefined) return;
      clearTimeout(leaveTimer);
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => {
        // Asked again when the delay runs out, not only when it starts. A
        // drag across the timeline passes over markers on its way to the
        // release that opens a composer, and a hover that began before the
        // composer must not replace it after.
        if (stickyId !== undefined) return;
        cardForMark(mark, false);
      }, MARK_HOVER_OPEN_MS);
    });
    root.addEventListener('mouseout', (event: Event) => {
      if (!(event.target instanceof Element)) return;
      if (event.target.closest('[data-comment-id]') === null) return;
      if (stickyId !== undefined) return;
      clearTimeout(hoverTimer);
      leaveTimer = setTimeout(closeCard, MARK_HOVER_CLOSE_MS);
    });
    // A pin and a timeline marker are buttons, so they are in the tab order.
    // A keyboard reader gets the card the same way a pointer does.
    root.addEventListener('focusin', (event: Event) => {
      if (restoringCardFocus) return;
      if (!(event.target instanceof Element)) return;
      // Focus moving inside an open card is the reader using it: the field
      // a Reply just put up, or the next button along. The card carries its
      // comment's id, so without this the focus rebuilt the card around it
      // and threw away the reply before a word of it was typed.
      if (event.target.closest('.popover') !== null) return;
      const mark = event.target.closest<HTMLElement>('[data-comment-id]');
      if (mark === null) return;
      cardForMark(mark, true);
    });
    root.addEventListener('click', (event: Event) => {
      if (!(event.target instanceof Element)) return;
      if (event.target.closest('.popover') !== null) return;
      if (popover?.contains(event.target) === true) return;
      const mark = event.target.closest<HTMLElement>('[data-comment-id]');
      if (mark === null) return;
      if (suggestionController?.suggesting && mark.hasAttribute('data-sg-id'))
        return;
      event.preventDefault();
      const isKeyboard = (event as MouseEvent).detail === 0;
      if (isKeyboard) {
        returnFocusTarget = mark;
      }
      cardForMark(mark, true);
      if (isKeyboard) {
        const card = popover?.current();
        const action = card?.querySelector<HTMLElement>(
          '.popover-action, .popover-member'
        );
        action?.focus({ preventScroll: true });
      }
    });
    root.addEventListener('relic:frame-mark-hover', ((
      event: CustomEvent<FrameMarkHoverMessage>
    ) => {
      const msg = event.detail;
      if (stickyId !== undefined) return;
      clearTimeout(hoverTimer);
      clearTimeout(leaveTimer);
      if (msg?.id === null || msg?.id === undefined) {
        leaveTimer = setTimeout(closeCard, MARK_HOVER_CLOSE_MS);
        return;
      }
      const frame = event.target;
      const id = msg.id;
      const box =
        msg.rect !== undefined &&
        frame instanceof HTMLElement &&
        host !== undefined
          ? frameAnchorBox(frame, msg.rect, host)
          : undefined;
      hoverTimer = setTimeout(() => {
        if (stickyId !== undefined) return;
        cardForId(id, box, false);
      }, MARK_HOVER_OPEN_MS);
    }) as EventListener);
    root.addEventListener('relic:frame-mark-click', ((
      event: CustomEvent<FrameMarkClickMessage>
    ) => {
      const msg = event.detail;
      if (!msg?.id) return;
      const frame = event.target;
      const box =
        msg.rect !== undefined &&
        frame instanceof HTMLElement &&
        host !== undefined
          ? frameAnchorBox(frame, msg.rect, host)
          : undefined;
      cardForId(msg.id, box, true);
    }) as EventListener);
    root.addEventListener('relic:frame-image-placement', ((
      event: CustomEvent<FrameImagePlacementMessage>
    ) => {
      const msg = event.detail;
      const frame = host?.querySelector<HTMLIFrameElement>(
        'iframe.usercontent-frame'
      );
      const surface = host === undefined ? undefined : anchorSurfaceFor(host);
      if (
        !msg ||
        event.target !== frame ||
        surface === undefined ||
        !isCurrentImageMarkRequest(surface, msg.id, msg.requestId)
      )
        return;
      const pending = msg.id === PENDING_MARK_ID;
      const target = pending
        ? (composing?.anchor ?? marks.target())
        : savedAnchor(msg.id);
      if (target?.kind !== 'image') return;
      if (msg.status === 'concealed') {
        frameRects.delete(msg.id);
        frameConcealed.set(msg.id, msg.concealment ?? 'hidden');
        if (pending) {
          pendingImagePlaced = false;
          pendingImageStatus = 'unavailable';
          notifyImageWaiters();
        }
        applyCardConcealment();
        return;
      }
      frameConcealed.delete(msg.id);
      if (msg.status === 'placed' && msg.rect) {
        frameRects.set(msg.id, { rect: msg.rect });
        if (pending) {
          pendingImagePlaced = true;
          pendingImageStatus = 'placed';
          notifyImageWaiters();
        } else unplaceable.delete(msg.id);
      } else {
        frameRects.delete(msg.id);
        if (pending) {
          pendingImagePlaced = false;
          pendingImageStatus = 'unavailable';
          notifyImageWaiters();
        } else unplaceable.add(msg.id);
      }
      if (!pending) rerenderRows?.();
      if (stickyId === msg.id || (pending && composing !== undefined))
        popover?.track();
    }) as EventListener);
    root.addEventListener('relic:frame-mark-rect', ((
      event: CustomEvent<FrameMarkRectMessage>
    ) => {
      const msg = event.detail;
      if (!msg?.id) return;
      if (msg.concealed !== undefined) {
        frameRects.delete(msg.id);
        frameConcealed.set(msg.id, msg.concealed);
        applyCardConcealment();
        return;
      }
      frameConcealed.delete(msg.id);
      const target =
        msg.id === PENDING_MARK_ID
          ? (composing?.anchor ?? marks.target())
          : savedAnchor(msg.id);
      if (
        target?.kind === 'image' &&
        (msg.id === PENDING_MARK_ID
          ? !pendingImagePlaced
          : unplaceable.has(msg.id))
      ) {
        return;
      }
      const frameRect: FrameRect | undefined = msg.rect;
      const firstRect: FrameRect | undefined = msg.first;
      frameRects.set(msg.id, {
        ...(frameRect !== undefined ? { rect: frameRect } : {}),
        ...(firstRect !== undefined ? { first: firstRect } : {}),
      });
      const currentAnchor = composing?.anchor;
      const isPending =
        composing !== undefined && isDocKind(currentAnchor?.kind ?? '');
      const followedId = stickyId ?? (isPending ? PENDING_MARK_ID : undefined);
      if (msg.id === followedId) {
        popover?.track();
      }
      applyCardConcealment();
    }) as EventListener);
  };
  // Escape closes the conversation the same way it closes the offer, because
  // a reader who has learned one has learned the other.
  document.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    if (deleteDialog !== undefined) return;
    if (popover?.current() !== undefined) closeCard();
    else cardGeneration++;
  });

  // A stage going into fullscreen or coming out of it moves whatever the
  // open panel points at, and changes where a panel can be seen at all. The
  // panel follows instead of closing, because it can be holding a sentence;
  // `show` on the open panel moves it, into the stage or back out of it,
  // with its text and its focus.
  document.addEventListener('fullscreenchange', () => {
    const layer = popover;
    const open = layer?.current();
    if (layer === undefined || open === undefined) return;
    const at = reanchor?.();
    if (at !== undefined) layer.show(open, at);
  });

  /** Text a reader typed and has not posted, anywhere in the open panel. */
  const holdsUnsavedText = (): boolean => {
    // Read by shape rather than by constructor: this is our own field, and
    // an `instanceof` here would answer false in any environment that does
    // not define the constructor, quietly turning the exception off.
    const field = popover?.current()?.querySelector('.popover-field') as
      | { value?: unknown }
      | null
      | undefined;
    const value = field?.value;
    return typeof value === 'string' && value.trim().length > 0;
  };

  /**
   * Pressing away from the conversation puts it down.
   *
   * On the document rather than on the stage, because a press lands
   * wherever the reader is looking: the sidebar, the taskbar, the margin.
   * A rule bound to the stage answered for one of those and left the card
   * open for every other.
   *
   * `pointerdown` rather than `click`, so the card goes before whatever the
   * press was for rather than after it.
   *
   * The one exception is a composer holding text. A reader who typed two
   * sentences and pressed the margin meant to press the margin, not to
   * throw the sentences away, and nothing here could give them back.
   */
  document.addEventListener('pointerdown', (event: Event) => {
    if (deleteDialog !== undefined) return;
    if (popover?.current() === undefined) {
      if (
        !(event.target instanceof Element) ||
        event.target.closest('[data-comment-id]') === null
      )
        cardGeneration++;
      return;
    }
    if (!(event.target instanceof Element)) return;
    if (event.target.closest('.popover') !== null) return;
    // A press on another mark is that mark's business: it opens its own
    // card, and closing here first would make the two fight.
    if (event.target.closest('[data-comment-id]') !== null) return;
    if (
      composing?.anchor.kind === 'otio' &&
      event.target
        .closest('.otio-transport')
        ?.closest('.otio-view')
        ?.classList.contains('is-element-focused')
    )
      return;
    if (holdsUnsavedText()) return;
    closeCard();
  });

  bindPairing(list);
  list.addEventListener('click', (event: Event) => {
    if (!(event.target instanceof Element)) return;
    const row = event.target.closest<HTMLElement>('[data-comment-id]');
    if (row === null) return;
    const commentId = row.dataset['commentId'];
    if (commentId === undefined || host === undefined) return;
    const entry = lastEntries.find((e) => e.id === commentId);
    if (entry === undefined || entry.kind !== 'open' || entry.anchor === null) {
      return;
    }
    if (
      entry.anchor.kind === 'otio' &&
      !sealedOtioAnchorMatchesEntryVersion(entry)
    ) {
      return;
    }
    if (entry.anchor.kind === 'image' && unplaceable.has(commentId)) return;
    if (entry.anchor.kind === 'text' || entry.anchor.kind === 'quote') {
      const windowed = textWindowFor(host);
      if (windowed) {
        // The window paints a quote only after locating it, so the card opens
        // over the mark once the reveal settles, as on a document painted
        // whole. A later row press or card supersedes this one.
        const generation = ++cardGeneration;
        void windowed.reveal(commentId).then(() => {
          setActiveMark(commentId);
          if (generation !== cardGeneration) return;
          const box = anchorBoxFor(commentId);
          if (box !== undefined) openCard(entry, box, true);
        });
        return;
      }
    }
    const surface = anchorSurfaceFor(host);
    if (surface === undefined) return;
    const adapter = adapterFor(entry.anchor, surface);
    adapter?.reveal?.(surface, entry.anchor, commentId);
    // Revealing answers "where", and lighting answers "which one". A reader
    // who clicked a row about one sentence in a paragraph of marked
    // sentences needs the second answer more than the first.
    setActiveMark(commentId);
    const frame = host.querySelector<HTMLIFrameElement>(
      'iframe.usercontent-frame'
    );
    if (frame !== null && entry.anchor.kind === 'image') {
      const pins = host.querySelector<HTMLElement>('.comment-pins');
      if (!pins || !adapter) return;
      const generation = ++cardGeneration;
      const stage = host;
      const onPlacement = (event: Event): void => {
        const msg = (event as CustomEvent<FrameImagePlacementMessage>).detail;
        if (
          !msg ||
          msg.id !== commentId ||
          !isCurrentImageMarkRequest(surface, msg.id, msg.requestId)
        )
          return;
        clearTimeout(timer);
        frame.removeEventListener('relic:frame-image-placement', onPlacement);
        if (
          generation === cardGeneration &&
          msg.status === 'placed' &&
          msg.rect &&
          stage === host &&
          frame === host.querySelector('iframe.usercontent-frame')
        ) {
          const at = frameAnchorBox(frame, msg.rect, stage);
          queueMicrotask(() => {
            if (generation === cardGeneration && !unplaceable.has(commentId)) {
              openCard(entry, at, true);
            }
          });
        }
      };
      const timer = setTimeout(() => {
        frame.removeEventListener('relic:frame-image-placement', onPlacement);
      }, 1000);
      frame.addEventListener('relic:frame-image-placement', onPlacement);
      frameRects.delete(commentId);
      unplaceable.add(commentId);
      if (!adapter.paint(surface, pins, entry.anchor, commentId)) {
        clearTimeout(timer);
        frame.removeEventListener('relic:frame-image-placement', onPlacement);
        rerenderRows?.();
      }
      return;
    }
    if (frame !== null) {
      const generation = ++cardGeneration;
      void awaitFrameRect(commentId, entry.anchor.kind === 'image').then(
        (box) => {
          if (generation === cardGeneration && box !== undefined) {
            openCard(entry, box, true);
          }
        }
      );
    } else {
      const box = anchorBoxFor(commentId);
      if (box !== undefined) openCard(entry, box, true);
    }
  });

  const refresh = async (): Promise<boolean | undefined> => {
    if (typeof document === 'undefined') return false;
    const opener = cipher;
    if (opener === undefined) return false;
    const work = Promise.withResolvers<void>();
    threadWork.add(work.promise);
    try {
      const generation = ++loadGeneration;
      status.replaceChildren(line('thread-note', THREAD_LOADING_NOTE));
      const state = await loadThread(relicId, deps, opener, cipherFor);
      if (typeof document === 'undefined') return false;
      if (generation !== loadGeneration) return undefined;
      if (state.kind === 'refused') {
        if (!hasThreadSnapshot) list.replaceChildren();
        status.replaceChildren(
          threadRefusal(state.refusal, () => {
            void refresh();
          })
        );
        return false;
      }
      allEntries = state.entries.filter(
        (entry) => entry.id === null || !confirmedAbsent.has(entry.id)
      );
      hasThreadSnapshot = true;
      unconfirmedDeletes.clear();
      paintThreadSnapshot();
      return true;
    } finally {
      threadWork.delete(work.promise);
      work.resolve();
    }
  };

  const paintThreadSnapshot = (): void => {
    // Paint first, then build the rows. Which marks landed is only known
    // after the paint pass, and a row that has to say its mark could not be
    // placed cannot be built before that is decided.
    const viewedVersion = view.version;
    const isCurrentVersion = view.version === view.currentVersion;
    const hasHistory = view.currentVersion > 1;
    const filteredEntries = allEntries.filter((entry) => {
      // OTIO placement is eligible only when its sealed target is bound to the
      // service-stamped revision. A mismatch remains on that service revision
      // as unresolvable body text, never as a claimed historical coordinate.
      if (entry.kind === 'open' && entry.anchor?.kind === 'otio') {
        return visibleOtioEntryAtVersion(entry, viewedVersion);
      }
      // 1. When a relic has no version history (currentVersion <= 1), there is
      // no version dimension for a reader to navigate. Every comment shows
      // regardless of stored version so single-version relics never lose rows.
      if (!hasHistory) {
        return true;
      }

      // 2. Comments explicitly stamped with a version belong to that version
      // and show only when viewing it.
      if (entry.version !== null && entry.version !== undefined) {
        return entry.version === viewedVersion;
      }

      // 3. Comments carrying no version predate versioning. Their true version
      // is unknowable, so they cannot be claimed for any specific later version,
      // and the current or latest version must remain clean per Jason's rule.
      // Version 1 (the oldest version) is where they land so they remain
      // reachable without polluting newer revisions.
      return viewedVersion === 1;
    });

    const paths = new Set(
      view.folder?.manifest.entries.map((item) => item.path) ?? []
    );
    const selectedPath = view.folder?.manifest.entries[view.folder.index]?.path;
    const isWhole = (entry: CommentEntry): boolean =>
      view.folder
        ? entry.kind !== 'open' ||
          entry.entry === undefined ||
          !paths.has(entry.entry)
        : entry.kind === 'open' && entry.entry !== undefined;
    if (view.folder) {
      const counts = new Map<string, number>();
      for (const entry of filteredEntries) {
        if (
          entry.kind === 'open' &&
          entry.entry !== undefined &&
          paths.has(entry.entry)
        ) {
          counts.set(entry.entry, (counts.get(entry.entry) ?? 0) + 1);
        }
      }
      onFileCounts?.(counts);
    }
    const visibleEntries = view.folder
      ? filteredEntries.filter(
          (entry) =>
            isWhole(entry) ||
            (entry.kind === 'open' && entry.entry === selectedPath)
        )
      : filteredEntries;

    addressedById = resolveAddressedMap(allEntries);
    const tree = threadEntries(visibleEntries, allEntries);
    const displayedEntries = collectDisplayedEntries(tree);
    suggestionController?.sync();
    if (
      !suggestionController &&
      displayedEntries.some(
        (entry) => entry.kind === 'open' && entry.suggestion
      )
    )
      void ensureSuggestion();

    paintMarks(
      displayedEntries.filter((entry) =>
        view.folder
          ? !isWhole(entry)
          : entry.kind !== 'open' || entry.entry === undefined
      )
    );
    lastEntries = displayedEntries;
    for (const entry of displayedEntries) {
      if (
        entry.kind === 'open' &&
        entry.anchor !== null &&
        ((view.folder && isWhole(entry)) ||
          (!view.folder && entry.entry !== undefined))
      ) {
        unplaceable.add(entry.id);
      }
    }

    const renderRows = (): void => {
      if (!view.folder && !tree.some((node) => isWhole(node.entry))) {
        list.replaceChildren(...tree.map((node) => renderCommentNode(node)));
        return;
      }
      const whole = tree.filter((node) => isWhole(node.entry));
      const file = tree.filter((node) => !isWhole(node.entry));
      const rows: HTMLElement[] = [];
      if (whole.length) {
        const heading = document.createElement('li');
        heading.textContent = 'Whole relik';
        rows.push(
          heading,
          ...whole.map((node) => {
            const row = renderCommentNode(node);
            if (node.entry.kind === 'open') {
              row.prepend(
                line(
                  'thread-note',
                  node.entry.entry === undefined
                    ? 'Not tied to a file'
                    : `This file is not in version ${viewedVersion}`
                )
              );
            }
            return row;
          })
        );
      }
      rows.push(...file.map((node) => renderCommentNode(node)));
      list.replaceChildren(...rows);
    };
    rerenderRows = renderRows;
    repaintDeleteControls();
    updateThreadToggle(toggle, displayedEntries.length);
    status.replaceChildren(
      ...(displayedEntries.length === 0
        ? [
            line(
              'thread-note',
              isCurrentVersion
                ? THREAD_EMPTY_NOTE
                : `No comments on version ${viewedVersion}.`
            ),
          ]
        : [])
    );
    onCount(displayedEntries.length);
  };

  /** The address form, for a reader this browser has not verified. */
  const composeIdentity = (): HTMLElement => {
    const heading = document.createElement('h3');
    heading.className = 'compose-title';
    heading.textContent = 'Leave a comment';
    const { form } = signInForm(
      [
        heading,
        marks.chip,
        ...(session.kind === 'unknown'
          ? [line('thread-note', UNKNOWN_SESSION_NOTE)]
          : []),
        line('compose-note', IDENTITY_DISCLOSURE),
        policyLink(),
      ],
      {
        relicId,
        fragment,
        deps,
        outcome,
        label: 'Email address',
        onSignedIn: (signal) => {
          offerOwed = signal?.offerPending === true;
          void recheck();
        },
      }
    );
    form.className = 'compose';
    return form;
  };

  /** The comment form, for a verified reader. */
  const composeComment = (email: string): HTMLElement => {
    const form = document.createElement('form');
    form.className = 'compose';

    const heading = document.createElement('h3');
    heading.className = 'compose-title';
    heading.textContent = 'Leave a comment';

    const identity = document.createElement('p');
    identity.className = 'compose-identity';
    const address = document.createElement('strong');
    address.textContent = plainLabel(email);
    identity.append(document.createTextNode('Commenting as '), address);

    form.append(
      heading,
      identity,
      marks.chip,
      line('compose-note', IDENTITY_DISCLOSURE),
      policyLink()
    );

    const name = displayNameInput();
    if (composerNameDraft !== undefined) name.value = composerNameDraft;
    sidebarName = name;
    form.appendChild(field('Display name', name));
    // The aside that used to inflate the identity disclosure into a
    // paragraph, said where it is actually a question.
    form.appendChild(line('compose-fine', DISPLAY_NAME_NOTE));

    const body = document.createElement('textarea');
    body.className = 'compose-textarea';
    body.rows = 4;
    body.value = composerDraft;
    sidebarBody = body;
    body.required = true;
    form.appendChild(field('Comment', body));

    const foot = document.createElement('div');
    foot.className = 'compose-foot';

    const count = document.createElement('span');
    count.className = 'compose-count';
    const paintCount = (): void => {
      const used = utf8Bytes(body.value);
      // Bytes rather than characters, because the cap is on bytes and an
      // emoji costing four of them would otherwise be a surprise at submit.
      count.textContent = `${used} of ${MAX_BODY_BYTES} bytes`;
      count.classList.toggle('over', used > MAX_BODY_BYTES);
    };
    sidebarPaintCount = paintCount;
    paintCount();
    body.addEventListener('input', () => {
      composerDraftRevision++;
      composerDraft = body.value;
      paintCount();
    });

    const post = document.createElement('button');
    post.type = 'submit';
    post.className = 'action primary';
    post.textContent = 'Post comment';
    post.disabled = sidebarSubmission !== undefined;
    sidebarPost = post;

    foot.append(count, post);
    form.appendChild(foot);

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const sealer = cipher;
      if (
        sealer === undefined ||
        post.disabled ||
        sidebarSubmission !== undefined
      )
        return;
      const submitted = {
        body: body.value,
        revision: composerDraftRevision,
      };
      sidebarSubmission = submitted;
      post.disabled = true;
      const work = Promise.withResolvers<void>();
      threadWork.add(work.promise);
      try {
        const target = marks.target();
        if (target?.kind === 'image') {
          body.disabled = true;
          const placement = await awaitPendingImage(target);
          body.disabled = false;
          if (!form.isConnected) return;
          if (placement !== 'placed' || marks.target() !== target) {
            outcome.replaceChildren(
              line(
                'thread-note',
                placement === 'unavailable'
                  ? 'This image is unavailable. Choose it again or clear the target.'
                  : placement === 'timeout'
                    ? 'Could not verify this image. Try posting again.'
                    : 'The target changed. Review it and post again.'
              )
            );
            return;
          }
        }
        const draft = {
          body: submitted.body,
          display_name: name.value.trim().length > 0 ? name.value.trim() : null,
          anchor: marks.target(),
          ...(view.folder
            ? { entry: view.folder.manifest.entries[view.folder.index]!.path }
            : {}),
        };
        // The target belongs to this captured submission, not the next draft.
        marks.clear();
        outcome.replaceChildren(line('thread-note', 'Encrypting and posting.'));
        const result = await postComment(
          relicId,
          draft,
          deps,
          sealer,
          view.version
        );
        if (typeof document === 'undefined') return;
        if (result.kind === 'refused') {
          if (draft.anchor !== null) marks.restore(draft.anchor);
          outcome.replaceChildren(threadRefusal(result.refusal, () => {}));
          if (result.refusal.code === 'invalid_session') {
            sessionGeneration++;
            session = { kind: 'anonymous' };
            section.dataset['session'] = session.kind;
            updateSuggestionStub();
            paintComposer();
            repaintDeleteControls();
            repaintCardPermissions?.();
          }
          return;
        }
        // A passkey or session repaint may have replaced the original form.
        // Clear the submitted text only if the live draft is still that text.
        const liveBody = sidebarBody?.value ?? composerDraft;
        if (
          composerDraftRevision === submitted.revision &&
          liveBody === submitted.body
        ) {
          composerDraft = '';
          if (sidebarBody !== undefined) sidebarBody.value = '';
        }
        writeDisplayName(sidebarName?.value ?? composerNameDraft ?? name.value);
        sidebarPaintCount?.();
        outcome.replaceChildren(
          line(
            'thread-note',
            `Posted as ${plainLabel(result.author)}, which is what everybody ` +
              'holding this link now sees.'
          )
        );
        await refresh();
      } finally {
        if (sidebarSubmission === submitted) {
          sidebarSubmission = undefined;
          if (sidebarPost !== undefined) sidebarPost.disabled = false;
        }
        post.disabled = false;
        body.disabled = false;
        threadWork.delete(work.promise);
        work.resolve();
      }
    });

    return form;
  };

  let offerHost: HTMLElement | undefined;

  const paintComposer = (): void => {
    if (sidebarBody !== undefined) composerDraft = sidebarBody.value;
    if (sidebarName !== undefined) composerNameDraft = sidebarName.value;
    sidebarBody = undefined;
    sidebarName = undefined;
    sidebarPost = undefined;
    sidebarPaintCount = undefined;
    if (!canComment) {
      composer.replaceChildren(line('thread-note', 'Comments are closed.'));
      return;
    }
    if (session.kind === 'verified') {
      const commentEl = composeComment(session.email);
      composer.replaceChildren(
        ...(offerHost !== undefined ? [offerHost, commentEl] : [commentEl])
      );
      if (view.settings?.comments === false) {
        composer.prepend(
          line(
            'thread-note',
            'Comments are closed to readers. You can still comment.'
          )
        );
      }
    } else {
      composer.replaceChildren(composeIdentity());
    }
  };

  let offerOwed = false;

  const mountOfferFor = (email: string): boolean => {
    if (offerHost !== undefined) return false;
    if (preferenceStore()?.getItem('relic:passkey-offer') !== null) {
      return false;
    }
    const isSecure =
      typeof globalThis.isSecureContext === 'undefined' ||
      globalThis.isSecureContext;
    if (typeof PublicKeyCredential !== 'function' || !isSecure) {
      return false;
    }
    offerHost = document.createElement('div');
    void import('./passkey-sign-in.ts').then(({ mountPasskeyOffer }) => {
      if (offerHost) {
        mountPasskeyOffer({
          host: offerHost,
          deps,
          email,
          store: preferenceStore(),
          requestLink: () => requestFreshLink(relicId, fragment, deps)(email),
          onDone: () => {
            offerHost = undefined;
            paintComposer();
          },
        });
      }
    });
    return true;
  };

  /**
   * A magic link opened in another tab verifies this browser, not this tab.
   *
   * That is the common case rather than the edge: a mail client opens links
   * in its own tab, so the relic page that asked for the link is still
   * sitting there with its key in memory and no idea anything happened. Both
   * signals below are cheap and neither carries an address or a key.
   */
  const recheck = async (): Promise<void> => {
    if (cipher === undefined) return;
    const generation = ++sessionGeneration;
    const discovered = await readSession(deps);
    if (typeof document === 'undefined' || generation !== sessionGeneration)
      return;
    let mounted = false;
    if (offerOwed && discovered.kind === 'verified') {
      offerOwed = false;
      mounted = mountOfferFor(discovered.email);
    }
    const sessionChanged =
      sessionSignature(discovered) !== sessionSignature(session);
    if (sessionChanged) {
      session = discovered;
      section.dataset['session'] = session.kind;
      updateSuggestionStub();
      if (suggestionController) paintMarks(lastEntries);
    }
    if (sessionChanged || mounted) {
      paintComposer();
      repaintDeleteControls();
      repaintCardPermissions?.();
    }
  };

  const initialise = async (): Promise<void> => {
    try {
      status.replaceChildren(line('thread-note', THREAD_LOADING_NOTE));
      try {
        cipher = await cipherFor(view.version);
      } catch {
        // Unreachable from a ready view, which exists only because its key
        // resolved. Caught rather than thrown because an error escaping here
        // would be an error object holding the key, and section 1.8 rules that
        // out.
        status.replaceChildren(
          threadRefusal(
            {
              code: 'no_comment_key',
              headline: 'Comments need the key from your link',
              detail:
                'Comment text is sealed under a key derived from the one in ' +
                'this link, and this page does not have it.',
              retryable: false,
            },
            () => {}
          )
        );
        return;
      }
      const generation = ++sessionGeneration;
      const [, discovered] = await Promise.all([refresh(), readSession(deps)]);
      if (typeof document === 'undefined') return;
      if (generation === sessionGeneration) session = discovered;
      section.dataset['threadReady'] = 'true';
      section.dataset['session'] = session.kind;
      updateSuggestionStub();
      if (suggestionController) paintMarks(lastEntries);
      if (session.kind === 'verified' && takePasskeyOfferMarker()) {
        mountOfferFor(session.email);
      }
      paintComposer();
      repaintDeleteControls();
      repaintCardPermissions?.();
      if (session.kind === 'verified') {
        announceVerified();
      }
    } finally {
      readyResolve();
    }
  };

  if (typeof BroadcastChannel === 'function') {
    new BroadcastChannel('relic:auth').addEventListener('message', () => {
      void recheck();
    });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void recheck();
  });

  // Exposed rather than fired and forgotten. A caller that tears its page
  // down while this is in flight gets the continuation painting into a
  // document that no longer exists, which is exactly what happened in CI:
  // two unhandled `document is not defined` errors between test files, from
  // a thread whose fetch outlived the test that started it.
  void initialise();

  return {
    element: section,
    tab,
    resizer,
    ...(textSuggestions && canSuggest ? { suggestionBar } : {}),
    dispose: () => {
      if (suggestionController && !suggestionController.destroy()) return false;
      suggestionDisposed = true;
      // A hover still counting down would open or close a card on a thread
      // that has gone. Nothing may fire into it once it is disposed.
      clearTimeout(hoverTimer);
      clearTimeout(leaveTimer);
      stopPresence();
      presenceWindow?.removeEventListener('pagehide', hidePresence);
      presenceWindow?.removeEventListener('pageshow', showPresence);
      return true;
    },
    ready,
    idle: async () => {
      while (threadWork.size > 0) await Promise.all([...threadWork]);
    },
    toggle: toggleOpen,
    attach: (next) => {
      if (host !== undefined && host !== next) {
        const previous = anchorSurfaceFor(host);
        if (previous !== undefined) invalidateImageMarkRequests(previous);
        frameRects.clear();
        pendingImagePlaced = false;
        disposeHostConcealment();
        stopPresence();
      }
      host = next;
      popover = popoverLayer(next);
      if (!deleteNotice.hidden) next.appendChild(deleteNotice);
      // Once per stage. A second binding would toggle the class twice on one
      // pointer crossing, which reads as the pairing not working at all.
      if (next.dataset.pairBind !== '1') {
        next.dataset.pairBind = '1';
        next.addEventListener('relic:before-structured-swap', (event) => {
          if (host !== next) return;
          const reason =
            guardSurfaceSwap(suggestionController) ??
            (suggestionController?.postInFlight &&
            event instanceof CustomEvent &&
            event.detail === 'table-cell'
              ? 'Wait for the suggestion to finish sending.'
              : null);
          if (reason) {
            event.preventDefault();
            suggestionNotice.textContent = reason;
          }
        });
        next.addEventListener('relic:structured-state', (event) => {
          if (host !== next) return;
          if (suggestionController?.destroy()) suggestionController = undefined;
          updateSuggestionStub();
          if (
            event instanceof CustomEvent &&
            event.detail === 'structured' &&
            allEntries.some(
              (entry) => entry.kind === 'open' && entry.suggestion
            )
          )
            void ensureSuggestion();
        });
        next.addEventListener('relic:table-suggest', () => {
          if (host !== next) return;
          void ensureSuggestion().then((controller) =>
            controller?.setSuggesting(true)
          );
        });
        bindHostConcealment(next);
        bindPairing(next);
        bindMarkPointing(next);
        next.addEventListener('relic:frame-navigation', () => {
          const surface = anchorSurfaceFor(next);
          if (surface !== undefined) invalidateImageMarkRequests(surface);
          frameRects.clear();
          pendingImagePlaced = false;
          paintMarks(lastEntries);
          rerenderRows?.();
        });
        next.addEventListener('relic:page-changed', () => {
          paintMarks(lastEntries);
        });
        next.addEventListener('relic:frame-ready', () => {
          paintMarks(lastEntries);
        });
        next.addEventListener('relic:otio-ready', () => {
          paintMarks(lastEntries);
          rerenderRows?.();
        });
        // Time marks wait for the media's duration. When it arrives they
        // land, and the rows that said they could not are drawn again.
        next.addEventListener('relic-repaint', () => {
          paintMarks(lastEntries);
          rerenderRows?.();
        });
        // A bare press on the scrubber seeks, and the player drops its
        // pending selection when it does. While a composer is still aimed at
        // a moment, that moment stays painted, so the scrubber and the
        // panel never disagree about what the comment is about.
        next.addEventListener('relic:time-selection-cleared', () => {
          const held = composing;
          if (held === undefined || held.anchor.kind !== 'time') return;
          if (popover?.current() !== held.panel) return;
          tellPlayer(next, 'relic:time-selection', held.anchor);
        });
      }
      paintMarks(lastEntries);
      marks.attach(next);
      updateSuggestionStub();
      if (
        lastEntries.some((entry) => entry.kind === 'open' && entry.suggestion)
      )
        void ensureSuggestion();
    },
  };
}

/** The rendered relic, which is also the surface the marks are painted on. */
export function buildStageWrap(
  view: ReadyView,
  usercontentOrigin: string,
  frameState?: FrameStateHost
): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'stage-wrap';
  wrap.appendChild(buildCurrentStage(view, usercontentOrigin, { frameState }));
  return wrap;
}

/**
 * The relic beside its conversation.
 *
 * Reading and commenting happen together, so the sidebar takes width from the
 * row rather than covering the relic or sitting under it. The relic reflows
 * narrower, which is the whole point: a comment is written next to the line it
 * is about, while that line is still on the screen.
 *
 * Order matters. The divider and the edge tab follow the sidebar so the
 * stylesheet can hide each of them from the sidebar's own state with a
 * sibling selector, rather than asking the row to carry a second copy of it.
 */
export function buildRelicRow(
  stage: HTMLElement,
  sidebar?: HTMLElement,
  resizer?: HTMLElement,
  tab?: HTMLElement
): HTMLElement {
  const row = document.createElement('div');
  row.className = 'relic-row';
  row.appendChild(stage);
  if (sidebar !== undefined) row.appendChild(sidebar);
  if (resizer !== undefined) row.appendChild(resizer);
  if (tab !== undefined) row.appendChild(tab);
  return row;
}

/* ---------- the copy-link panel ---------- */

export const COPY_LINK_PANEL_ID = 'copy-link-panel';

export interface CopyLinkPanelHandle {
  readonly element: HTMLElement;
  /** Settles when the phrase, or its failure note, is painted. */
  readonly ready: Promise<void>;
  readonly close: (returnFocus: boolean) => void;
}

function selectElementText(target: Node): void {
  const selection = window.getSelection();
  if (selection) {
    const range = document.createRange();
    range.selectNodeContents(target);
    selection.removeAllRanges();
    selection.addRange(range);
  }
}

/** Opens the panel, or closes the open one and returns undefined. */
export function toggleCopyLinkPanel(
  shareUrl: string,
  opener: HTMLElement,
  entryPath?: string
): CopyLinkPanelHandle | undefined {
  const existing = document.getElementById(COPY_LINK_PANEL_ID);
  if (existing !== null) {
    existing.remove();
    const currentOpener =
      document.querySelector<HTMLElement>('.bar [data-action="copy-link"]') ??
      opener;
    currentOpener.setAttribute('aria-expanded', 'false');
    currentOpener.removeAttribute('aria-controls');
    return undefined;
  }

  let open = true;

  const section = document.createElement('section');
  section.id = COPY_LINK_PANEL_ID;
  section.className = 'copy-panel';
  section.setAttribute('role', 'dialog');
  section.setAttribute('aria-labelledby', 'copy-link-title');

  const head = document.createElement('div');
  head.className = 'copy-panel-head';

  const title = document.createElement('h2');
  title.id = 'copy-link-title';
  title.className = 'copy-panel-title';
  title.textContent = COPY_PANEL_TITLE;

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'copy-panel-close';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.appendChild(icon(ICONS.close));
  closeBtn.addEventListener('click', () => close(true));

  head.append(title, closeBtn);

  const body = document.createElement('div');
  body.className = 'copy-panel-body';

  // Link row
  const linkRow = document.createElement('div');
  linkRow.className = 'copy-row';
  linkRow.dataset.copyRow = 'link';

  const linkLabel = document.createElement('p');
  linkLabel.className = 'copy-label';
  linkLabel.textContent = LINK_LABEL;

  const linkValue = document.createElement('p');
  linkValue.className = 'copy-value';
  linkValue.dataset.copyValue = 'link';

  // In a folder the link names the file on screen. The choice to name it is
  // the reader's: the same link without it opens the folder's default file.
  let atEntry = entryPath !== undefined;
  const fullLink = (): string =>
    withEntry(shareUrl, atEntry ? entryPath : undefined);

  const linkNote = document.createElement('p');
  linkNote.className = 'copy-note';

  const hashIndex = shareUrl.indexOf('#');
  const originAndPath =
    hashIndex === -1 ? shareUrl : shareUrl.slice(0, hashIndex);
  const urlObj = new URL(originAndPath);
  const originSlash = `${urlObj.origin}/`;
  const relicPath = originAndPath.slice(originSlash.length);

  const pathSpan = document.createElement('span');
  pathSpan.append(originSlash, document.createElement('wbr'), relicPath);

  const paintLink = (): void => {
    const url = fullLink();
    const at = url.indexOf('#');
    const fragment = at === -1 ? '' : url.slice(at);
    const slash = fragment.indexOf('/');
    const keyPart = slash === -1 ? fragment : fragment.slice(0, slash);
    const filePart = slash === -1 ? '' : fragment.slice(slash);
    linkValue.replaceChildren(pathSpan);
    if (keyPart.length > 0) {
      linkValue.appendChild(document.createElement('wbr'));
      const keySpan = document.createElement('span');
      keySpan.className = 'copy-link-key';
      keySpan.textContent = keyPart;
      linkValue.appendChild(keySpan);
    }
    if (filePart.length > 0) {
      linkValue.appendChild(document.createElement('wbr'));
      linkValue.append(filePart);
    }
    linkNote.textContent = filePart.length > 0 ? LINK_NOTE_FILE : LINK_NOTE;
  };
  paintLink();

  const linkActions = document.createElement('div');
  linkActions.className = 'copy-actions';

  const copyLinkBtn = button(COPY_LINK_LABEL, ICONS.copy, () => {
    void copyText(fullLink()).then((copied) => {
      if (copied) {
        toast(LINK_COPIED_NOTE);
      } else {
        selectElementText(linkValue);
        toast(COPY_FAILED_NOTE);
      }
    });
  });
  copyLinkBtn.classList.add('primary');
  copyLinkBtn.dataset.copy = 'link';

  const copyKeylessBtn = document.createElement('button');
  copyKeylessBtn.type = 'button';
  copyKeylessBtn.className = 'action';
  copyKeylessBtn.dataset.copy = 'keyless';
  const copyKeylessSpan = document.createElement('span');
  copyKeylessSpan.textContent = COPY_KEYLESS_LABEL;
  copyKeylessBtn.appendChild(copyKeylessSpan);
  copyKeylessBtn.addEventListener('click', () => {
    const keyless = withEntry(
      keylessLink(shareUrl),
      atEntry ? entryPath : undefined
    );
    void copyText(keyless).then((copied) => {
      if (copied) {
        toast(KEYLESS_COPIED_NOTE);
      } else {
        selectElementText(pathSpan);
        toast(COPY_FAILED_NOTE);
      }
    });
  });

  linkActions.append(copyLinkBtn, copyKeylessBtn);

  linkRow.append(linkLabel, linkValue);
  if (entryPath !== undefined) {
    const toggle = document.createElement('label');
    toggle.className = 'copy-entry-toggle';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = true;
    box.dataset.copy = 'entry';
    box.addEventListener('change', () => {
      atEntry = box.checked;
      paintLink();
    });
    const name = document.createElement('code');
    name.textContent = entryPath;
    toggle.append(box, ` ${FILE_TOGGLE_LABEL}: `, name);
    linkRow.append(toggle);
  }
  linkRow.append(linkActions, linkNote);

  // Phrase row
  const phraseRow = document.createElement('div');
  phraseRow.className = 'copy-row';
  phraseRow.dataset.copyRow = 'phrase';

  const phraseLabel = document.createElement('p');
  phraseLabel.className = 'copy-label';
  phraseLabel.textContent = PHRASE_LABEL;

  const phraseList = document.createElement('ol');
  phraseList.className = 'copy-phrase';
  phraseList.dataset.copyValue = 'phrase';
  phraseList.setAttribute('aria-label', 'Key phrase, 12 words');
  phraseList.setAttribute('role', 'list');
  phraseList.setAttribute('aria-busy', 'true');

  const loadingStatus = document.createElement('li');
  loadingStatus.className = 'copy-phrase-status';
  loadingStatus.textContent = PHRASE_LOADING_NOTE;
  phraseList.appendChild(loadingStatus);

  const phraseActions = document.createElement('div');
  phraseActions.className = 'copy-actions';

  const copyPhraseBtn = button(COPY_PHRASE_LABEL, ICONS.copy, () => {
    const lis = phraseList.querySelectorAll('li');
    const words = Array.from(lis)
      .map((li) => li.textContent?.trim() ?? '')
      .filter((w) => w.length > 0 && !w.includes(' '));
    const phrase = words.join(' ');
    void copyText(phrase).then((copied) => {
      if (copied) {
        toast(PHRASE_COPIED_NOTE);
      } else {
        selectElementText(phraseList);
        toast(COPY_FAILED_NOTE);
      }
    });
  });
  copyPhraseBtn.dataset.copy = 'phrase';
  copyPhraseBtn.disabled = true;

  phraseActions.appendChild(copyPhraseBtn);

  const phraseNote = document.createElement('p');
  phraseNote.className = 'copy-note';
  phraseNote.textContent = PHRASE_NOTE;

  phraseRow.append(phraseLabel, phraseList, phraseActions, phraseNote);

  const splitNote = document.createElement('p');
  splitNote.className = 'copy-note copy-split';
  splitNote.textContent = SPLIT_NOTE;

  body.append(linkRow, phraseRow, splitNote);
  section.append(head, body);

  const reposition = (): void => {
    const bar = document.querySelector('.bar');
    if (bar !== null && typeof bar.getBoundingClientRect === 'function') {
      section.style.setProperty(
        '--copy-top',
        `${Math.round(bar.getBoundingClientRect().bottom)}px`
      );
    }
    const currentOpener =
      document.querySelector<HTMLElement>('.bar [data-action="copy-link"]') ??
      opener;
    if (
      currentOpener !== null &&
      typeof currentOpener.getBoundingClientRect === 'function'
    ) {
      const openerRect = currentOpener.getBoundingClientRect();
      const rightOffset = Math.max(8, window.innerWidth - openerRect.right);
      section.style.setProperty('--copy-right', `${Math.round(rightOffset)}px`);
    }
  };

  let resizeRaf: number | undefined;
  const onResize = (): void => {
    if (resizeRaf !== undefined) return;
    if (typeof requestAnimationFrame === 'function') {
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = undefined;
        reposition();
      });
    } else {
      reposition();
    }
  };
  window.addEventListener('resize', onResize);

  const onDocKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      close(true);
    }
  };
  document.addEventListener('keydown', onDocKeyDown);

  section.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close(true);
    }
  });

  const onPointerDown = (e: MouseEvent | PointerEvent): void => {
    const target = e.target as Node | null;
    if (!target) return;
    const currentOpener =
      document.querySelector<HTMLElement>('.bar [data-action="copy-link"]') ??
      opener;
    if (section.contains(target) || currentOpener?.contains(target)) {
      return;
    }
    close(false);
  };
  document.addEventListener('pointerdown', onPointerDown);
  document.addEventListener('mousedown', onPointerDown);

  section.addEventListener('focusout', (e: FocusEvent) => {
    const nextTarget = e.relatedTarget as Node | null;
    const currentOpener =
      document.querySelector<HTMLElement>('.bar [data-action="copy-link"]') ??
      opener;
    if (
      nextTarget !== null &&
      !section.contains(nextTarget) &&
      !currentOpener?.contains(nextTarget)
    ) {
      close(false);
    }
  });

  let observer: MutationObserver | undefined;
  if (typeof MutationObserver === 'function' && document.body) {
    observer = new MutationObserver(() => {
      if (!document.body.contains(section)) {
        close(false);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  const close = (returnFocus: boolean): void => {
    if (!open) return;
    open = false;
    window.removeEventListener('resize', onResize);
    document.removeEventListener('keydown', onDocKeyDown);
    document.removeEventListener('pointerdown', onPointerDown);
    document.removeEventListener('mousedown', onPointerDown);
    if (observer) {
      observer.disconnect();
      observer = undefined;
    }
    section.remove();

    const currentOpener =
      document.querySelector<HTMLElement>('.bar [data-action="copy-link"]') ??
      opener;
    if (currentOpener) {
      currentOpener.setAttribute('aria-expanded', 'false');
      currentOpener.removeAttribute('aria-controls');
      if (returnFocus && typeof currentOpener.focus === 'function') {
        currentOpener.focus();
      }
    }
  };

  const bar =
    document.querySelector('header.bar') ?? document.querySelector('.bar');
  if (bar?.parentNode) {
    bar.parentNode.insertBefore(section, bar.nextSibling);
  } else {
    document.body.appendChild(section);
  }

  reposition();

  opener.setAttribute('aria-expanded', 'true');
  opener.setAttribute('aria-controls', COPY_LINK_PANEL_ID);
  if (typeof copyLinkBtn.focus === 'function') {
    copyLinkBtn.focus();
  }

  const ready = keyPhraseWords(shareUrl).then(
    (words) => {
      if (!open) return;
      phraseList.removeAttribute('aria-busy');
      phraseList.replaceChildren();
      for (const word of words) {
        const li = document.createElement('li');
        li.textContent = word;
        phraseList.appendChild(li);
      }
      copyPhraseBtn.disabled = false;
    },
    () => {
      if (!open) return;
      phraseList.removeAttribute('aria-busy');
      phraseList.replaceChildren();
      const failed = document.createElement('li');
      failed.className = 'copy-phrase-status is-failed';
      failed.textContent = PHRASE_FAILED_NOTE;
      phraseList.appendChild(failed);
      copyPhraseBtn.disabled = true;
    }
  );

  return {
    element: section,
    ready,
    close,
  };
}
/* ---------- the share panel ---------- */

export interface SharePanelHandle {
  readonly element: HTMLElement;
  /** Settles when the session has been read and the first state painted. */
  readonly ready: Promise<void>;
  /**
   * Settles when the share request in flight, if any, has painted its answer.
   * Exposed for the same reason `ThreadHandle.ready` is: a caller that tears
   * the page down mid-request leaves a continuation with nowhere to paint.
   */
  readonly idle: () => Promise<void>;
  readonly close: () => void;
}

/**
 * The Share action's sheet, for any reader holding the link and its key.
 *
 * It walks one errand: the comment sign-in when there is no session, the
 * addresses, a request carrying a proof derived from the key (never the key),
 * and then the email, composed here and sent from the reader's own mail. The
 * two facts a sharer is owed, that Relic never sends that email and that it
 * keeps the addresses in the clear to tell them about new versions, are said
 * before anything is typed rather than after.
 */
export function openSharePanel(
  view: ReadyView,
  relicId: string,
  deps: ViewerDeps,
  opener?: HTMLElement
): SharePanelHandle {
  // The one place the in-memory fragment is already carried, as the thread
  // reads it, so there is still exactly one copy of the key on the view.
  const fragment = new URL(view.shareUrl).hash;

  const dialog = document.createElement('dialog');
  dialog.className = 'share-panel';
  dialog.setAttribute('aria-labelledby', 'share-title');

  const head = document.createElement('div');
  head.className = 'share-head';
  const title = document.createElement('h2');
  title.className = 'share-title';
  title.id = 'share-title';
  title.tabIndex = -1;
  title.textContent = 'Share this relik';
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'share-close';
  dismiss.setAttribute('aria-label', 'Close');
  dismiss.appendChild(icon(ICONS.close));
  head.append(title, dismiss);

  const body = document.createElement('div');
  body.className = 'share-body';
  dialog.append(head, body);

  let session: SessionState = { kind: 'unknown' };
  let checking = true;
  let draft = '';
  let shared: Shared | undefined;
  /** A refusal about the relic itself, after which the form is not offered. */
  let ended: Refusal | undefined;
  /** Why the sign-in step is back, when a session lapsed mid-errand. */
  let lapsed: Refusal | undefined;
  let inFlight: Promise<void> = Promise.resolve();
  let open = true;
  let channel: BroadcastChannel | undefined;

  const facts = (): HTMLElement[] => {
    const box = document.createElement('div');
    box.className = 'compose-note share-facts';
    box.append(line('', SHARE_FACT_SENDING), line('', SHARE_FACT_STORING));
    return [box, policyLink()];
  };

  const outcomeSlot = (): HTMLElement => {
    const outcome = document.createElement('div');
    outcome.className = 'share-outcome';
    outcome.setAttribute('aria-live', 'polite');
    return outcome;
  };

  /** The sign-in step, as the composer has it, with sharing's reason. */
  const paintSignIn = (): HTMLElement => {
    const outcome = outcomeSlot();
    if (lapsed !== undefined) body.appendChild(threadRefusal(lapsed, () => {}));
    body.appendChild(line('thread-note', SHARE_SIGN_IN_REASON));
    if (session.kind === 'unknown') {
      body.appendChild(line('thread-note', UNKNOWN_SESSION_NOTE));
    }
    body.append(...facts());
    const { form, email } = signInForm([], {
      relicId,
      fragment,
      deps,
      outcome,
      label: 'Your email address',
      onSignedIn: recheck,
    });
    form.className = 'share-form';
    body.append(form, outcome);
    return email;
  };

  /** The addresses, for a reader this browser has verified. */
  const paintAddresses = (email: string): HTMLElement => {
    const identity = document.createElement('p');
    identity.className = 'compose-identity';
    const address = document.createElement('strong');
    address.textContent = plainLabel(email);
    identity.append(document.createTextNode('Sharing as '), address);
    body.append(identity, ...facts());

    const form = document.createElement('form');
    form.className = 'share-form';
    form.noValidate = true;

    const box = document.createElement('textarea');
    box.className = 'compose-input share-addresses';
    box.id = 'share-addresses';
    box.rows = 3;
    box.autocomplete = 'off';
    box.spellcheck = false;
    box.placeholder = 'lin@example.com, sam@example.com';
    box.value = draft;
    box.setAttribute(
      'aria-describedby',
      'share-hint share-count share-problem'
    );
    form.appendChild(field('Their email addresses', box));

    const hint = line(
      'compose-fine',
      `Separate them with commas or new lines. Up to ${SHARE_MAX_PER_CALL} ` +
        'at a time.'
    );
    hint.id = 'share-hint';
    form.appendChild(hint);

    const problem = document.createElement('div');
    problem.className = 'share-problem';
    problem.id = 'share-problem';
    problem.setAttribute('aria-live', 'polite');
    form.appendChild(problem);

    const foot = document.createElement('div');
    foot.className = 'compose-foot';
    const count = document.createElement('span');
    count.className = 'compose-count';
    count.id = 'share-count';
    const submit = document.createElement('button');
    submit.type = 'submit';
    submit.className = 'action primary';
    submit.textContent = 'Add and write the email';
    foot.append(count, submit);
    form.appendChild(foot);

    const outcome = outcomeSlot();

    const paintCount = (): ParsedAddresses => {
      const parsed = parseAddresses(box.value);
      const n = addressCount(parsed);
      count.textContent = `${n} of ${SHARE_MAX_PER_CALL} addresses`;
      count.classList.toggle('over', n > SHARE_MAX_PER_CALL);
      return parsed;
    };
    /** Says what is wrong with the list, and whether anything is. */
    const judge = (final: boolean): string[] | undefined => {
      const parsed = paintCount();
      const said = addressProblem(parsed, final);
      box.setAttribute('aria-invalid', said === undefined ? 'false' : 'true');
      problem.replaceChildren(
        ...(said === undefined ? [] : [line('compose-warning', said)])
      );
      return said === undefined ? [...parsed.addresses] : undefined;
    };
    paintCount();
    if (draft.trim().length > 0) judge(false);

    box.addEventListener('input', () => {
      draft = box.value;
      // Only clears a complaint already made, so a half-typed address is
      // not called wrong while it is still being typed.
      if (box.getAttribute('aria-invalid') === 'true') judge(false);
      else paintCount();
    });
    box.addEventListener('blur', () => {
      if (box.value.trim().length > 0) judge(false);
    });

    const attempt = (): void => {
      const addresses = judge(true);
      if (addresses === undefined) {
        box.focus();
        return;
      }
      let key: Uint8Array;
      try {
        key = parseFragment(fragment).key;
      } catch {
        // Unreachable from a ready view, which exists only because the
        // fragment parsed. Caught so no error object holding it escapes.
        ended = shareRefusal('no_share_key');
        paint('title');
        return;
      }
      submit.disabled = true;
      box.readOnly = true;
      outcome.replaceChildren(line('thread-note', SHARE_PROVING_NOTE));
      inFlight = requestShare(relicId, key, addresses, deps).then((result) => {
        if (!open) return;
        submit.disabled = false;
        box.readOnly = false;
        if (result.kind === 'shared') {
          shared = result;
          draft = '';
          paint('summary');
          return;
        }
        const refusal = result.refusal;
        if (refusal.code === 'invalid_session') {
          session = { kind: 'anonymous' };
          lapsed = refusal;
          paint();
          return;
        }
        if (refusalEndsSharing(refusal.code)) {
          ended = refusal;
          paint('title');
          return;
        }
        outcome.replaceChildren(threadRefusal(refusal, attempt));
      });
    };

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      attempt();
    });

    body.append(form, outcome);
    return box;
  };

  /** The email, ready to leave from the reader's own mail. */
  const paintShared = (result: Shared): HTMLElement => {
    const summary = line('share-done', sharedSummary(result));
    summary.tabIndex = -1;

    const heading = document.createElement('h3');
    heading.className = 'compose-title';
    heading.textContent = 'Now send it from your own mail';

    const email = readerShareEmail(view.shareUrl, result);
    const card = document.createElement('figure');
    card.className = 'share-email';
    card.setAttribute('aria-label', 'The email to send');
    const meta = document.createElement('dl');
    meta.className = 'share-email-head';
    const term = (text: string): HTMLElement => {
      const dt = document.createElement('dt');
      dt.textContent = text;
      return dt;
    };
    const value = (text: string): HTMLElement => {
      const dd = document.createElement('dd');
      dd.textContent = text;
      return dd;
    };
    meta.append(
      term('To'),
      value(email.to.join(', ')),
      term('Subject'),
      value(email.subject)
    );
    const text = document.createElement('pre');
    text.className = 'share-email-body';
    text.textContent = email.text;
    card.append(meta, text);

    const outcome = outcomeSlot();
    const send = document.createElement('div');
    send.className = 'share-send';
    const mail = document.createElement('a');
    mail.className = 'action primary share-mailto';
    mail.href = shareMailtoUrl(email);
    mail.appendChild(icon(ICONS.share));
    const mailText = document.createElement('span');
    mailText.textContent = 'Open in your mail app';
    mail.appendChild(mailText);
    const copy = button('Copy message', ICONS.copy, () => {
      void copyText(email.text).then((copied) => {
        if (copied) {
          // Said in the panel rather than as a toast: a modal dialog sits in
          // the top layer, and a toast on the page would land under its
          // backdrop.
          outcome.replaceChildren(line('thread-note', SHARE_COPIED_NOTE));
          return;
        }
        // Selected so the keyboard copy the note promises actually works.
        const selection = window.getSelection?.();
        if (selection && typeof document.createRange === 'function') {
          const range = document.createRange();
          range.selectNodeContents(text);
          selection.removeAllRanges();
          selection.addRange(range);
        }
        outcome.replaceChildren(line('compose-warning', COPY_FAILED_NOTE));
      });
    });
    send.append(mail, copy);

    const again = document.createElement('button');
    again.type = 'button';
    again.className = 'share-again';
    again.textContent = 'Share with someone else';
    again.addEventListener('click', () => {
      shared = undefined;
      paint();
    });

    body.append(
      summary,
      heading,
      card,
      line('compose-warning', SHARE_KEY_WARNING),
      send,
      outcome,
      again
    );
    return summary;
  };

  const paint = (focus: 'field' | 'title' | 'summary' = 'field'): void => {
    body.replaceChildren();
    let target: HTMLElement = title;
    if (checking) {
      body.appendChild(line('thread-note', SHARE_CHECKING_NOTE));
    } else if (ended !== undefined) {
      body.append(
        threadRefusal(ended, () => {}),
        button('Close', ICONS.close, close)
      );
    } else if (shared !== undefined) {
      target = paintShared(shared);
    } else if (session.kind === 'verified') {
      target = paintAddresses(session.email);
    } else {
      target = paintSignIn();
    }
    if (focus === 'title') title.focus();
    else target.focus();
  };

  /**
   * A link followed in another tab verifies this browser, not this panel, so
   * the panel listens for the same bare marker the thread does.
   */
  const recheck = async (): Promise<void> => {
    if (!open || checking) return;
    const discovered = await readSession(deps);
    if (!open || sessionSignature(discovered) === sessionSignature(session)) {
      return;
    }
    session = discovered;
    if (discovered.kind === 'verified') lapsed = undefined;
    if (shared === undefined && ended === undefined) paint();
  };
  const onVisible = (): void => {
    if (document.visibilityState === 'visible') void recheck();
  };

  const cleanUp = (): void => {
    if (!open) return;
    open = false;
    channel?.close();
    document.removeEventListener('visibilitychange', onVisible);
    dialog.remove();
    opener?.focus();
  };
  function close(): void {
    if (typeof dialog.close === 'function' && dialog.open) dialog.close();
    else cleanUp();
  }

  dismiss.addEventListener('click', close);
  // Escape and the close button both arrive here, through the dialog's own
  // `close` event, so there is one teardown however the panel was left.
  dialog.addEventListener('close', cleanUp);
  dialog.addEventListener('click', (event: Event) => {
    // A press on the backdrop lands on the dialog itself.
    if (event.target === dialog) close();
  });

  if (typeof BroadcastChannel === 'function') {
    channel = new BroadcastChannel('relic:auth');
    channel.addEventListener('message', () => {
      void recheck();
    });
  }
  document.addEventListener('visibilitychange', onVisible);

  document.body.appendChild(dialog);
  // Under the band as it is actually drawn: a two-line identity makes it
  // taller than `--bar-height`, and the sheet must not cover its rule.
  const bar = document.querySelector('.bar');
  if (bar !== null && typeof bar.getBoundingClientRect === 'function') {
    dialog.style.setProperty(
      '--share-top',
      `${Math.round(bar.getBoundingClientRect().bottom)}px`
    );
  }
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  paint('title');

  const ready = readSession(deps).then((discovered) => {
    if (!open) return;
    session = discovered;
    checking = false;
    paint();
  });

  return {
    element: dialog,
    ready,
    idle: () => inFlight,
    close,
  };
}

let disposeReadyReader: (() => void) | undefined;

export function renderReady(
  view: ReadyView,
  relicId: string,
  usercontentOrigin: string,
  deps: ViewerDeps,
  afterRender?: (page: HTMLElement, view: ReadyView) => void
): void {
  disposeReadyReader?.();
  const lifecycle = createLifecycle();
  let entryPreparation: AbortController | undefined;
  let disposeComparison: (() => void) | undefined;
  let disposeSigning: (() => void) | undefined;
  let folderHistoryHandler: ((event: PopStateEvent) => void) | undefined;
  let disposed = false;
  const readerWindow = typeof window === 'undefined' ? undefined : window;
  const advance = (): void => {
    lifecycle.advance();
    entryPreparation?.abort();
    entryPreparation = undefined;
  };
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    advance();
    disposeComparison?.();
    disposeSigning?.();
    disposeSigning = undefined;
    disposeComparison = undefined;
    sharedState.dispose();
    if (
      readerWindow &&
      folderHistoryHandler !== undefined &&
      readerWindow.onpopstate === folderHistoryHandler
    ) {
      readerWindow.onpopstate = null;
    }
    folderHistoryHandler = undefined;
    readerWindow?.removeEventListener('unload', dispose);
    if (disposeReadyReader === dispose) disposeReadyReader = undefined;
  };
  disposeReadyReader = dispose;
  readerWindow?.addEventListener('unload', dispose, { once: true });
  const prepareEntry = (
    base: ReadyView,
    index: number,
    address?: FolderAddress
  ): Promise<ReadyView> => {
    const controller = new AbortController();
    entryPreparation = controller;
    return entryView(base, index, controller.signal, address).finally(() => {
      if (entryPreparation === controller) entryPreparation = undefined;
    });
  };
  // Kept across remounts, so pages that redirect each other run out of it.
  const frameOpens = frameOpenBudget();
  /** The attached taskbar, updated in place as collaboration data arrives. */
  let bar: HTMLElement | undefined;
  let commentCount: number | undefined;
  let thread: ThreadHandle | undefined;
  /** Counts for the version shown; `undefined` until its list lands. */
  let decisionTally: DecisionTally | null | undefined;
  let decisionPanel: DecisionPanelHandle | undefined;
  let decisionPanelLoading = false;
  let signingOpen: (() => void) | undefined;

  let activeView = view;
  const versionStore = versionsFor(relicId, view, deps);
  const sharedState: SharedState = createSharedState({
    relicId,
    view,
    deps,
    prefs: confirmPrefs,
    signIn(lead, onSignedIn) {
      const outcome = document.createElement('div');
      outcome.setAttribute('aria-live', 'polite');
      const { form } = signInForm(lead, {
        relicId,
        fragment: view.access === 'private' ? '' : new URL(view.shareUrl).hash,
        deps,
        outcome,
        label: 'Email',
        onSignedIn,
      });
      return [form, outcome];
    },
    toast,
    openCurrentVersion: () => {
      void showVersion(activeView.currentVersion);
    },
  });

  /**
   * Keep existing controls mounted while counts and capabilities arrive. A
   * replacement between pointerdown and pointerup drops the reader's click.
   */
  const updateBar = (): void => {
    if (bar === undefined || bar.isConnected !== true) return;
    const actions = bar.querySelector<HTMLElement>('.actions');
    if (!actions) return;

    const comments = actions.querySelector<HTMLElement>('.action-comments');
    if (comments && commentCount !== undefined) {
      let count = comments.querySelector<HTMLElement>('.action-count');
      if (!count) {
        count = document.createElement('span');
        count.className = 'action-count';
        comments.appendChild(count);
      }
      count.textContent = String(commentCount);
      comments.title = threadCountLabel(commentCount);
    }

    const signing = actions.querySelector<HTMLButtonElement>(
      '[data-action="open-signing"]'
    );
    if (signingOpen === undefined) {
      signing?.remove();
    } else if (!signing) {
      const control = button('Signing', ICONS.stamp, () => signingOpen?.());
      control.dataset['action'] = 'open-signing';
      actions.insertBefore(
        control,
        actions.querySelector(
          '.action-history, [data-action="copy-link"], .action-download'
        )
      );
    }

    let decide = actions.querySelector<HTMLButtonElement>(
      '[data-decision-open]'
    );
    const tally = decisionTally;
    if (
      tally === undefined ||
      tally === null ||
      activeView.viewOnly === true ||
      activeView.belowComment === true ||
      activeView.settings?.decisions === false
    ) {
      decide?.remove();
    } else {
      if (!decide) {
        const control = button('Decisions', ICONS.stamp, () =>
          toggleDecisions(control)
        );
        decorateDecisionControl(control, activeView.version, tally);
        actions.insertBefore(
          control,
          actions.querySelector(
            '[data-action="open-signing"], .action-history, [data-action="copy-link"], .action-download'
          )
        );
        decide = control;
      } else if (
        decide.getAttribute('data-decision-approvals') !==
          String(tally.approve) ||
        decide.getAttribute('data-decision-rejections') !== String(tally.reject)
      ) {
        const expanded = decide.getAttribute('aria-expanded');
        decide.querySelector('.decision-tally')?.remove();
        decorateDecisionControl(decide, activeView.version, tally);
        if (expanded !== null) decide.setAttribute('aria-expanded', expanded);
      }
      decisionPanel?.setOpener(decide);
    }
  };

  const refreshDecisionTally = (shown: ReadyView): void => {
    decisionTally = undefined;
    let access: DecisionAccess;
    try {
      access = decisionAccess(shown, relicId, deps);
    } catch {
      return;
    }
    void access.listDecisions().then((listed) => {
      if (activeView !== shown) return;
      decisionTally = tallyFromList(listed, shown.version);
      updateBar();
    });
  };

  const toggleDecisions = (opener: HTMLElement): void => {
    if (decisionPanel !== undefined) {
      decisionPanel.close();
      return;
    }
    if (decisionPanelLoading) return;
    decisionPanelLoading = true;
    const shown = activeView;
    // Its own chunk: a reader who never decides never downloads the sheet,
    // the ceremony, or the WebAuthn conversion.
    void import('./decision-panel.ts')
      .then(({ openDecisionPanel }) => {
        decisionPanelLoading = false;
        if (activeView !== shown) return;
        const fragment =
          shown.access === 'private' ? '' : new URL(shown.shareUrl).hash;
        decisionPanel = openDecisionPanel({
          view: shown,
          relicId,
          deps,
          opener,
          ...decisionAccess(shown, relicId, deps),
          readSession: () => readSession(deps),
          requestLink: requestFreshLink(relicId, fragment, deps),
          signIn: (host) => {
            const outcome = document.createElement('div');
            outcome.setAttribute('aria-live', 'polite');
            const { form } = signInForm([], {
              relicId,
              fragment,
              deps,
              outcome,
              label: 'Your email address',
            });
            host.append(form, outcome);
          },
          onTally: (tally) => {
            if (activeView !== shown) return;
            decisionTally = tally;
            updateBar();
          },
          onOpenVersion: (version) => {
            void showVersion(version);
          },
          onClose: () => {
            decisionPanel = undefined;
          },
        });
      })
      .catch(() => {
        decisionPanelLoading = false;
        toast('The decisions panel could not load. Try again.');
      });
  };

  function barFor(comparisonOpen = false): HTMLElement {
    const built = buildBar(activeView, relicId, {
      comparisonOpen,
      selectedVersion: activeView.version,
      versionShape: (version) => versionStore.shapeOf(version),
      onSelectVersion: (version: number) => {
        void showVersion(version);
      },
      ...(activeView.belowComment === true
        ? {}
        : {
            onCompare: () => {
              if (comparisonOpen) {
                showSingle(activeView);
              } else {
                const pair = seedComparisonPair(
                  activeView.version,
                  activeView.currentVersion
                );
                showComparison(pair.left, pair.right);
              }
            },
          }),
      // A private relik is shared from its owner's Access panel.
      ...(activeView.access === 'private' || activeView.viewOnly === true
        ? {}
        : {
            onShare: (opener: HTMLElement) => {
              openSharePanel(activeView, relicId, deps, opener);
            },
          }),
      ...(activeView.settings?.decisions === false ||
      activeView.viewOnly === true ||
      activeView.belowComment === true
        ? {}
        : { onDecide: toggleDecisions }),
      ...(decisionTally === undefined ? {} : { decisionTally }),
      ...(signingOpen === undefined
        ? {}
        : { onSigning: () => signingOpen?.() }),
      ...(thread === undefined
        ? {}
        : {
            onComments: thread.toggle,
            ...(commentCount === undefined ? {} : { commentCount }),
          }),
    });
    // A copy's owner has no settings values to hold: its panel reads its own.
    const publicCopy = activeView.access === 'public_copy';
    if (activeView.manage && (publicCopy || activeView.settings)) {
      const control = document.createElement('button');
      control.type = 'button';
      control.className = 'action';
      control.textContent = 'Settings';
      control.dataset['action'] = 'open-settings';
      control.addEventListener('click', () => {
        const settings = activeView.settings;
        if (!publicCopy && !settings) return;
        openSettingsPanel({
          relicId,
          private: activeView.access === 'private',
          ...(publicCopy || !settings ? {} : { settings }),
          signable: !publicCopy && isSignableView(activeView),
          view: activeView,
          deps,
          ...(publicCopy
            ? {}
            : {
                savedValues: {
                  summary: () => sharedState.summary(),
                  clear: () => sharedState.clear(),
                },
              }),
          onSaved: (next: RelicSettingsJSON) => {
            showSingle({ ...activeView, settings: next });
          },
          onDeleted: () => {
            // The link now answers that the relik was removed.
            window.location.reload();
          },
        });
      });
      built.append(control);
    }
    if (activeView.folder) {
      const more = built.querySelector<HTMLElement>('.band-more-list');
      const downloadAll = button('Download all', ICONS.download, () => {
        built.querySelector<HTMLButtonElement>('.action-more')?.click();
        document.querySelector<HTMLButtonElement>('.folder-toggle')?.click();
        document.querySelector<HTMLButtonElement>('.folder-download')?.click();
      });
      more?.appendChild(downloadAll);
    }
    const decide = built.querySelector?.<HTMLElement>('[data-decision-open]');
    if (decisionPanel !== undefined && decide) decisionPanel.setOpener(decide);
    installSkippedConfirmations(
      built,
      relicId,
      activeView.version,
      formatBytes(activeView.content.size),
      confirmPrefs()
    );
    return built;
  }
  let pinnedView: number | undefined;
  const showSingle = (viewToShow: ReadyView, alreadyPinned = false): void => {
    advance();
    if (thread && !thread.dispose()) {
      if (alreadyPinned) versionStore.unpin(viewToShow.version);
      return;
    }
    disposeComparison?.();
    disposeSigning?.();
    disposeSigning = undefined;
    signingOpen = undefined;
    disposeComparison = undefined;
    decisionPanel?.close();
    // Below comment level nothing of the thread or the decisions is asked for.
    const collaborates =
      viewToShow.viewOnly !== true && viewToShow.belowComment !== true;
    if (
      collaborates &&
      (viewToShow !== activeView || decisionTally === undefined)
    ) {
      refreshDecisionTally(viewToShow);
    }
    if (pinnedView !== viewToShow.version) {
      if (pinnedView !== undefined) versionStore.unpin(pinnedView);
      if (!alreadyPinned) versionStore.pin(viewToShow.version);
      pinnedView = viewToShow.version;
    } else if (alreadyPinned) {
      versionStore.unpin(viewToShow.version);
    }
    activeView = viewToShow;
    let setFolderCounts:
      | ((counts: ReadonlyMap<string, number>) => void)
      | undefined;
    if (
      collaborates &&
      (viewToShow.route !== 'download' || viewToShow.folder)
    ) {
      thread = buildThread(
        viewToShow,
        relicId,
        deps,
        (count) => {
          if (activeView !== viewToShow) return;
          commentCount = count;
          updateBar();
        },
        (version) => {
          void showVersion(version);
        },
        (counts) => setFolderCounts?.(counts)
      );
    } else {
      thread = undefined;
    }
    const statePage = sharedState.open(viewToShow);
    bar = barFor(false);
    statePage.decorateBar(bar);
    const wrap = buildStageWrap(viewToShow, usercontentOrigin, statePage.frame);
    const stage = (wrap.firstElementChild as HTMLElement) ?? wrap;
    const row = buildRelicRow(
      wrap,
      thread?.element,
      thread?.resizer,
      thread?.tab
    );
    let toolbar: HTMLElement | undefined;
    if (viewToShow.folder) {
      const openEntry = (
        index: number,
        fragment = '',
        search = '',
        replace = false
      ): void => {
        advance();
        const selection = lifecycle.token();
        void prepareEntry(viewToShow, index, { search, fragment })
          .then((next) => {
            if (!lifecycle.isCurrent(selection)) return;
            history[replace ? 'replaceState' : 'pushState'](
              {
                ...history.state,
                ...folderHistoryAddress(next),
                relicId,
                version: next.version,
              },
              ''
            );
            showSingle(next);
            if (fragment) scrollToFolderFragment(document.body, fragment);
          })
          .catch(() => {
            if (lifecycle.isCurrent(selection))
              toast('This file could not be opened.');
          });
      };
      wrap.addEventListener('relic:open-entry', (event) => {
        const detail = (
          event as CustomEvent<{
            index: number;
            fragment: string;
            search: string;
          }>
        ).detail;
        frameOpens.reset();
        openEntry(detail.index, detail.fragment, detail.search);
      });
      wrap.addEventListener('relic:frame-open-entry', (event) => {
        const folder = viewToShow.folder;
        if (!folder) return;
        const { target, replace } = (
          event as CustomEvent<FrameOpenEntryMessage>
        ).detail;
        const found = resolveFolderReference(folder, target);
        if (!found) {
          toast(`${visibleLabel(target)} is not in this relik.`);
          return;
        }
        // A click inside the frame activates this page too; script cannot.
        if (!frameOpens.take(navigator.userActivation?.isActive === true)) {
          toast('This page keeps opening other files, so it was stopped.');
          return;
        }
        openEntry(found.index, found.fragment, found.search, replace);
      });
      const tree = folderTreeView(
        viewToShow.folder,
        viewToShow.folder.header.name || relicId,
        (index) => {
          frameOpens.reset();
          openEntry(index);
        },
        (blob, filename) => saveBlob(blob, safeDownloadName(filename)),
        (path) => {
          const extension = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
          const shape = /^(json|js|jsx|ts|tsx|html|css|xml|svg)$/.test(
            extension
          )
            ? ICONS.source
            : /^(png|jpe?g|gif|webp)$/.test(extension)
              ? ICONS.grid
              : ICONS.rendered;
          return icon(shape);
        }
      );
      setFolderCounts = tree.setCommentCounts;
      toolbar = tree.toolbar;
      row.prepend(tree.pane);
    }
    disposeOtioViews(document.body);
    document.body.replaceChildren(
      bar,
      ...(toolbar ? [toolbar] : []),
      ...(thread?.suggestionBar ? [thread.suggestionBar] : []),
      row
    );
    thread?.attach(wrap);
    statePage.attach(bar, wrap);
    afterRender?.(document.body, activeView);
    trackRenderState(stage, wrap, viewToShow.route, viewToShow.documentKind);
    void import('./signing/controller.ts')
      .then(({ mountSigning }) => {
        if (
          disposed ||
          activeView !== viewToShow ||
          viewToShow.viewOnly === true ||
          // A link never makes a signer.
          viewToShow.sharingLink !== undefined ||
          !stage.isConnected
        )
          return;
        disposeSigning = mountSigning({
          view: viewToShow,
          relicId,
          deps,
          usercontentOrigin,
          stage,
          onAvailable: (open) => {
            if (disposed || activeView !== viewToShow) return;
            signingOpen = open;
            updateBar();
          },
          onOpenVersion: (version) => {
            void showVersion(version);
          },
          onSignIn: (done) => {
            const panel = document.createElement('aside');
            panel.className = 'access-panel signing-panel';
            panel.setAttribute('role', 'dialog');
            panel.setAttribute('aria-label', 'Sign in to sign');
            const body = document.createElement('div');
            body.className = 'panel-body';
            const outcome = document.createElement('p');
            outcome.setAttribute('aria-live', 'polite');
            const { form } = signInForm([], {
              relicId,
              fragment:
                viewToShow.access === 'private'
                  ? ''
                  : new URL(viewToShow.shareUrl).hash,
              deps,
              outcome,
              label: 'Your email address',
              onSignedIn: () => {
                panel.remove();
                done();
              },
            });
            body.append(form, outcome);
            panel.appendChild(body);
            document.body.appendChild(panel);
          },
        });
      })
      .catch(() => {});
  };

  const showVersion = async (v: number): Promise<void> => {
    // Every selection starts a new state. A result still in flight for an
    // earlier selection, or for a screen the reader has left, may not act.
    advance();
    frameOpens.reset();
    const selection = lifecycle.token();
    // A pill left by an earlier selection belongs to that selection. Removing
    // it here means this selection never writes into or removes another's.
    document
      .querySelector?.('div.render-status[data-version-progress]')
      ?.remove();
    if (v === activeView.version) {
      showSingle(activeView);
      return;
    }

    let versionPill: HTMLElement | null = null;
    if (document.createElement) {
      versionPill = document.createElement('div');
      versionPill.className = 'render-status';
      versionPill.dataset['versionProgress'] = '';
      versionPill.setAttribute('role', 'status');
      const label = document.createElement('span');
      label.className = 'render-status-label';
      label.textContent = `Opening version ${v}`;
      versionPill.appendChild(label);
      if (bar?.after) {
        bar.after(versionPill);
      } else if (bar?.parentElement?.insertBefore) {
        bar.parentElement.insertBefore(versionPill, bar.nextSibling);
      } else if (document.body?.appendChild) {
        document.body.appendChild(versionPill);
      }
    }
    versionStore.pin(v);

    const res = await versionStore.get(v, {
      onProgress: (p) => {
        if (!lifecycle.isCurrent(selection)) return;
        if (versionPill) {
          const label =
            versionPill.querySelector?.('.render-status-label') ?? versionPill;
          if (p.phase === 'opening') {
            label.textContent = `Opening version ${v}`;
          } else if (p.phase === 'fetching') {
            label.replaceChildren();
            const vSpan = document.createElement('span');
            vSpan.className = 'render-status-version';
            vSpan.textContent = `Version ${v}: `;
            const progSpan = document.createElement('span');
            progSpan.textContent = `${PHASE_FETCHING} ${formatTransfer(p.received, p.total)}`;
            label.append(vSpan, progSpan);
          }
        }
      },
    });

    if (lifecycle.isCurrent(selection)) versionPill?.remove?.();

    if (!lifecycle.isCurrent(selection)) {
      versionStore.unpin(v);
      return;
    }
    if (res.kind === 'ready') {
      let next = res.view;
      const previous =
        activeView.folder?.manifest.entries[activeView.folder.index]?.path;
      if (previous && next.folder) {
        const index = next.folder.manifest.entries.findIndex(
          (entry) => entry.path === previous
        );
        if (index >= 0 && index !== next.folder.index) {
          try {
            next = await prepareEntry(next, index);
          } catch {
            versionStore.unpin(v);
            if (lifecycle.isCurrent(selection))
              toast('This file could not be opened.');
            return;
          }
          if (!lifecycle.isCurrent(selection)) {
            versionStore.unpin(v);
            return;
          }
        } else if (index < 0) {
          toast(
            `${previous} is not in version ${v}. Showing ${next.folder.manifest.entries[next.folder.index]?.path}.`
          );
        }
      }
      if (next.folder && typeof window !== 'undefined') {
        history.replaceState(
          {
            ...history.state,
            ...folderHistoryAddress(next),
            relicId,
            version: next.version,
          },
          ''
        );
      }
      showSingle(next, true);
    } else {
      versionStore.unpin(v);
      toast(failureText(res, vaultHoldsKey(relicId, deps)));
    }
  };

  const showComparison = (left?: number, right?: number): void => {
    advance();
    if (thread && !thread.dispose()) return;
    sharedState.close();
    decisionPanel?.close();
    if (pinnedView !== undefined) versionStore.unpin(pinnedView);
    pinnedView = undefined;
    disposeComparison = renderComparison(
      activeView,
      relicId,
      usercontentOrigin,
      deps,
      () => showSingle(activeView),
      left,
      right,
      afterRender
    );
  };

  if (activeView.folder && typeof window !== 'undefined') {
    history.replaceState(
      {
        ...history.state,
        ...folderHistoryAddress(activeView),
        relicId,
        version: activeView.version,
      },
      ''
    );
    folderHistoryHandler = (event: PopStateEvent) => {
      if (disposed) return;
      const folder = activeView.folder;
      if (
        !folder ||
        event.state?.relicId !== relicId ||
        event.state?.version !== activeView.version
      )
        return;
      const index = folder.manifest.entries.findIndex(
        (entry) => entry.path === event.state.relicEntry
      );
      if (index < 0) return;
      const search: string = event.state.relicSearch ?? '';
      const fragment: string = event.state.relicFragment ?? '';
      advance();
      if (
        index === folder.index &&
        search === (folder.address?.search ?? '') &&
        fragment === (folder.address?.fragment ?? '')
      )
        return;
      const selection = lifecycle.token();
      void prepareEntry(activeView, index, { search, fragment })
        .then((next) => {
          if (!lifecycle.isCurrent(selection)) return;
          showSingle(next);
          if (fragment) scrollToFolderFragment(document.body, fragment);
        })
        .catch(() => {
          if (lifecycle.isCurrent(selection))
            toast('This file could not be opened.');
        });
    };
    window.onpopstate = folderHistoryHandler;
  }
  showSingle(activeView);
  if (view.missingEntry !== undefined) {
    toast(
      `${view.missingEntry} is not in this relik. Showing ${view.folder?.manifest.entries[view.folder.index]?.path ?? 'the first file'} instead.`
    );
  }
  if (view.access !== 'private') {
    void readSession(deps)
      .then(async (session) => {
        if (session.kind !== 'verified' || disposed) return;
        const response = await deps.fetch(
          `${deps.serviceOrigin}/api/relics/${encodeURIComponent(relicId)}/access`
        );
        if (!response.ok || disposed) return;
        const access = (await response.json()) as PublicAccessJSON;
        if (activeView.access === 'public_copy') {
          // Only the copy's owner gains anything: the Settings control.
          if (access.manage === true)
            showSingle({ ...activeView, manage: true });
          return;
        }
        // A reader who owns nothing learns nothing new: redrawing the whole view
        // would discard selection, scroll and half-painted marks for no change.
        if (
          access.manage !== true &&
          JSON.stringify(access.settings) ===
            JSON.stringify(activeView.settings)
        )
          return;
        showSingle({
          ...activeView,
          manage: access.manage,
          settings: access.settings,
        });
      })
      .catch(() => {});
  }
}

interface PlateHandles {
  readonly bar: HTMLElement;
  readonly plate: HTMLElement;
  readonly phaseEl: HTMLElement | null;
  readonly meterEl: HTMLElement | null;
  readonly transferEl: HTMLElement | null;
  readonly contentsEl: HTMLElement | null;
  readonly custodyEl: HTMLElement | null;
  paint(p: LoadProgress): void;
  remove(): void;
}

export function adoptOrMountPlate(relicId: string): PlateHandles {
  if (typeof document === 'undefined' || !document.querySelector) {
    return {
      bar: null as unknown as HTMLElement,
      plate: null as unknown as HTMLElement,
      phaseEl: null,
      meterEl: null,
      transferEl: null,
      contentsEl: null,
      custodyEl: null,
      paint: () => {},
      remove: () => {},
    };
  }

  let bar = document.querySelector(
    'header.bar[data-load-bar]'
  ) as HTMLElement | null;
  if (!bar) {
    bar = document.createElement('header');
    bar.className = 'bar';
    bar.dataset['loadBar'] = '';

    const mark = document.createElement('div');
    mark.className = 'mark';
    mark.textContent = WORDMARK;

    const identity = document.createElement('div');
    identity.className = 'identity';
    const custody = document.createElement('div');
    custody.className = 'filename';
    custody.dataset['loadCustody'] = '';
    custody.textContent = LOAD_OPENING;
    const meta = document.createElement('div');
    meta.className = 'identity-meta';
    const accession = document.createElement('span');
    accession.className = 'accession';
    accession.textContent = relicId;
    meta.appendChild(accession);
    identity.append(custody, meta);

    const actions = document.createElement('div');
    actions.className = 'actions';
    const policy = document.createElement('a');
    policy.className = 'action';
    policy.href = `${SERVICE_ORIGIN}/policy`;
    policy.setAttribute('aria-label', POLICY_LINK_LABEL);
    policy.appendChild(icon(ICONS.source));
    const policySpan = document.createElement('span');
    policySpan.textContent = POLICY_LINK_LABEL;
    policy.appendChild(policySpan);

    const abuse = document.createElement('a');
    abuse.className = 'action';
    abuse.href = `${SERVICE_ORIGIN}/abuse`;
    abuse.setAttribute('aria-label', REPORT_LINK_LABEL);
    abuse.appendChild(icon(ICONS.flag));
    const abuseSpan = document.createElement('span');
    abuseSpan.textContent = REPORT_LINK_LABEL;
    abuse.appendChild(abuseSpan);

    actions.append(policy, abuse);
    bar.append(mark, identity, actions);
    if (document.body?.prepend) {
      document.body.prepend(bar);
    } else if (document.body?.appendChild) {
      document.body.appendChild(bar);
    }
  }
  ensureUploadButton(bar);

  let plate = document.querySelector(
    'main.stage.stage-loading[data-load-plate]'
  ) as HTMLElement | null;
  if (!plate) {
    plate = document.createElement('main');
    plate.className = 'stage stage-loading';
    plate.dataset['loadPlate'] = '';
    plate.dataset['loadPhase'] = 'opening';

    const card = document.createElement('div');
    card.className = 'card load-card';

    const phase = document.createElement('p');
    phase.id = 'load-phase';
    phase.className = 'load-phase';
    phase.setAttribute('role', 'status');
    phase.setAttribute('aria-live', 'polite');
    phase.textContent = LOAD_OPENING;

    const meter = document.createElement('div');
    meter.className = 'load-meter';
    meter.setAttribute('role', 'progressbar');
    meter.setAttribute('aria-labelledby', 'load-phase');

    const transfer = document.createElement('p');
    transfer.dataset['loadTransfer'] = '';

    const contents = document.createElement('p');
    contents.dataset['loadContents'] = '';
    contents.hidden = true;

    const note = document.createElement('p');
    note.className = 'card-note';
    note.textContent =
      document.getElementById('relic-root')?.dataset['relicAccess'] ===
      'public-copy'
        ? LOAD_EXPLANATION_PUBLIC
        : LOAD_EXPLANATION;

    card.append(phase, meter, transfer, contents, note);
    plate.appendChild(card);
    if (bar.after) {
      bar.after(plate);
    } else if (bar.parentElement) {
      bar.parentElement.insertBefore(plate, bar.nextSibling);
    } else if (document.body?.appendChild) {
      document.body.appendChild(plate);
    }
  }

  const phaseEl = plate?.querySelector
    ? (plate.querySelector('.load-phase') as HTMLElement | null)
    : null;
  const meterEl = plate?.querySelector
    ? (plate.querySelector('.load-meter') as HTMLElement | null)
    : null;
  const transferEl = plate?.querySelector
    ? (plate.querySelector('[data-load-transfer]') as HTMLElement | null)
    : null;
  const contentsEl = plate?.querySelector
    ? (plate.querySelector('[data-load-contents]') as HTMLElement | null)
    : null;
  const custodyEl = bar?.querySelector
    ? (bar.querySelector('[data-load-custody]') as HTMLElement | null)
    : null;

  let pendingProgress: LoadProgress | null = null;
  let rafId: number | null = null;

  const applyProgress = (p: LoadProgress) => {
    plate.dataset['loadPhase'] = p.phase;
    if (phaseEl) {
      // A pending large-open question holds the card at Opening; a progress
      // frame landing behind the dialog must not claim the body is fetching.
      if (
        p.phase === 'opening' ||
        plate.dataset['largeOpenPending'] !== undefined
      ) {
        phaseEl.textContent = LOAD_OPENING;
      } else if (p.phase === 'fetching') {
        phaseEl.textContent = PHASE_FETCHING;
      } else if (p.phase === 'decrypting') {
        phaseEl.textContent = PHASE_DECRYPTING;
      }
    }

    if (p.phase === 'opening') {
      meterEl?.removeAttribute('aria-valuenow');
      meterEl?.removeAttribute('aria-valuetext');
      meterEl?.style.removeProperty('--load-fraction');
    } else if (p.phase === 'fetching') {
      if (meterEl) {
        meterEl.setAttribute('aria-valuemax', String(p.total));
        meterEl.setAttribute('aria-valuenow', String(p.received));
        meterEl.setAttribute(
          'aria-valuetext',
          formatTransfer(p.received, p.total)
        );
        const frac = Math.min(1, Math.max(0, p.received / p.total));
        meterEl.style.setProperty('--load-fraction', String(frac));
      }
      if (transferEl) {
        if (p.received === 0) {
          transferEl.textContent = `${TRANSFER_LABEL} ${formatBytes(p.total)}`;
        } else {
          transferEl.textContent = `${PHASE_FETCHING} ${formatTransfer(p.received, p.total)}`;
        }
      }
      if (p.contents) {
        if (contentsEl) {
          contentsEl.hidden = false;
          contentsEl.textContent = `${CONTENTS_LABEL} ${formatBytes(p.contents.length)}`;
        }
        if (custodyEl) {
          custodyEl.textContent = p.contents.filename;
        }
      }
    } else if (p.phase === 'decrypting') {
      if (meterEl) {
        meterEl.setAttribute('aria-valuemax', String(p.contents.length));
        meterEl.setAttribute('aria-valuenow', String(p.opened));
        meterEl.setAttribute(
          'aria-valuetext',
          formatTransfer(p.opened, p.contents.length)
        );
        const frac = Math.min(1, Math.max(0, p.opened / p.contents.length));
        meterEl.style.setProperty('--load-fraction', String(frac));
      }
      if (transferEl) {
        transferEl.textContent = `${PHASE_DECRYPTING} ${formatTransfer(p.opened, p.contents.length)}`;
      }
      if (contentsEl) {
        contentsEl.hidden = false;
        contentsEl.textContent = `${CONTENTS_LABEL} ${formatBytes(p.contents.length)}`;
      }
      if (custodyEl) {
        custodyEl.textContent = p.contents.filename;
      }
    }
  };

  const paint = (p: LoadProgress) => {
    pendingProgress = p;
    if (typeof requestAnimationFrame === 'function') {
      if (rafId === null) {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          if (pendingProgress) applyProgress(pendingProgress);
        });
      }
    } else {
      applyProgress(p);
    }
  };

  const remove = () => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    plate?.remove();
  };

  return {
    bar,
    plate,
    phaseEl,
    meterEl,
    transferEl,
    contentsEl,
    custodyEl,
    paint,
    remove,
  };
}

export function trackRenderState(
  stage: HTMLElement,
  stageWrap: HTMLElement,
  route: RenderRoute,
  documentKind?: ReadyView['documentKind']
): void {
  if (typeof document === 'undefined' || !document.querySelector) {
    return;
  }
  stage.dataset['renderState'] = 'rendering';
  stageWrap.setAttribute('aria-busy', 'true');

  let statusPill = document.querySelector
    ? (document.querySelector(
        'div.render-status[data-render-status]'
      ) as HTMLElement | null)
    : null;
  if (!statusPill && document.createElement) {
    statusPill = document.createElement('div');
    statusPill.className = 'render-status';
    statusPill.dataset['renderStatus'] = '';
    statusPill.setAttribute('role', 'status');
    const label = document.createElement('span');
    label.className = 'render-status-label';
    label.textContent = PHASE_RENDERING;
    statusPill.appendChild(label);
    const bar =
      document.querySelector('header.bar') ?? document.querySelector('.bar');
    if (bar?.after) {
      bar.after(statusPill);
    } else if (bar?.parentElement?.insertBefore) {
      bar.parentElement.insertBefore(statusPill, bar.nextSibling);
    } else if (document.body?.appendChild) {
      document.body.appendChild(statusPill);
    }
  }

  let settled = false;

  const setReady = () => {
    if (settled) return;
    settled = true;
    stage.dataset['renderState'] = 'ready';
    stageWrap.setAttribute('aria-busy', 'false');
    if (statusPill?.remove) statusPill.remove();
    else statusPill?.parentElement?.removeChild?.(statusPill);
  };

  const setError = () => {
    if (settled) return;
    settled = true;
    stage.dataset['renderState'] = 'error';
    stageWrap.setAttribute('aria-busy', 'false');
    if (statusPill?.remove) statusPill.remove();
    else statusPill?.parentElement?.removeChild?.(statusPill);
  };

  switch (route) {
    case 'image': {
      const img = stage.querySelector(
        'img.relic-image'
      ) as HTMLImageElement | null;
      if (img) {
        if (img.complete && img.naturalWidth > 0) {
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => setReady());
          } else {
            setReady();
          }
        } else {
          img.addEventListener('load', () => setReady(), { once: true });
          img.addEventListener('error', () => setError(), { once: true });
        }
      } else {
        setReady();
      }
      break;
    }
    case 'media': {
      const media = stage.querySelector(
        'video.relic-media, audio.relic-media'
      ) as HTMLMediaElement | null;
      if (media) {
        if (media.readyState >= 1) {
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => setReady());
          } else {
            setReady();
          }
        } else {
          media.addEventListener('loadedmetadata', () => setReady(), {
            once: true,
          });
          media.addEventListener('error', () => setError(), { once: true });
        }
      } else {
        setReady();
      }
      break;
    }
    case 'spreadsheet':
    case 'notebook':
    case 'model': {
      stage.addEventListener('relic:render-state', (event: Event) => {
        const detail = (event as CustomEvent).detail;
        if (detail === 'ready') setReady();
        else if (detail === 'error') setError();
      });
      break;
    }
    case 'sandboxed-document': {
      if (documentKind !== 'docx') {
        setReady();
        break;
      }
      stage.addEventListener('relic:render-state', (event: Event) => {
        const detail = (event as CustomEvent).detail;
        if (detail === 'ready') setReady();
        else if (detail === 'error') setError();
      });
      break;
    }
    case 'pdf': {
      const onRenderState = (event: Event) => {
        const detail = (event as CustomEvent).detail;
        if (detail === 'ready') setReady();
        else if (detail === 'error') setError();
      };
      stage.addEventListener('relic:render-state', onRenderState, {
        once: true,
      });
      break;
    }
    case 'otio': {
      const otioView = stage.querySelector('.otio-view') as HTMLElement | null;
      const readyAttr = otioView?.dataset['ready'];
      if (
        readyAttr === 'true' ||
        readyAttr === 'diagnostic' ||
        readyAttr === 'structural'
      ) {
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => setReady());
        } else {
          setReady();
        }
      } else if (readyAttr === 'error') {
        setError();
      } else {
        const onOtioReady = () => setReady();
        stage.addEventListener('relic:otio-ready', onOtioReady, { once: true });

        if (otioView && typeof MutationObserver !== 'undefined') {
          const obs = new MutationObserver(() => {
            const val = otioView.dataset['ready'];
            if (
              val === 'true' ||
              val === 'diagnostic' ||
              val === 'structural'
            ) {
              obs.disconnect();
              setReady();
            } else if (val === 'error') {
              obs.disconnect();
              setError();
            }
          });
          obs.observe(otioView, {
            attributes: true,
            attributeFilter: ['data-ready'],
          });
        }
      }
      break;
    }
    case 'sandboxed-html':
    case 'sandboxed-jsx': {
      const frame = stage.querySelector(
        'iframe.usercontent-frame'
      ) as HTMLIFrameElement | null;
      if (frame) {
        const channel = frameChannel(frame);
        const unsubscribe = channel?.subscribe((data) => {
          if (
            typeof data === 'object' &&
            data !== null &&
            'type' in data &&
            data.type === 'relic:tree'
          ) {
            unsubscribe?.();
            setReady();
          }
        });
      } else {
        setReady();
      }
      break;
    }
    default: {
      setReady();
      break;
    }
  }
}

export function renderDead(
  dead: DeadView,
  relicId?: string,
  usercontentOrigin?: string,
  deps?: ViewerDeps,
  cachedPrefix?: CachedPrefix,
  onRetry?: () => void
): void {
  if (typeof document === 'undefined') return;
  disposeReadyReader?.();

  let bar = document.querySelector
    ? (document.querySelector('header.bar') as HTMLElement | null)
    : null;
  if (!bar && document.createElement) {
    bar = document.createElement('header');
    bar.className = 'bar';
    const mark = document.createElement('div');
    mark.className = 'mark';
    mark.textContent = WORDMARK;
    bar.appendChild(mark);
    if (document.body?.prepend) {
      document.body.prepend(bar);
    } else if (document.body?.appendChild) {
      document.body.appendChild(bar);
    }
  }
  if (bar) ensureUploadButton(bar);

  const custodyEl = bar?.querySelector?.(
    '[data-load-custody]'
  ) as HTMLElement | null;
  if (custodyEl && custodyEl.textContent === LOAD_OPENING) {
    custodyEl.textContent = '';
  }

  if (document.querySelectorAll) {
    document.querySelectorAll('main.stage').forEach((s) => {
      s.remove();
    });
  }

  const main = document.createElement('main');
  main.className = 'stage stage-dead';

  const card = document.createElement('div');
  card.className = 'card';

  const headline = document.createElement('h1');
  headline.className = 'card-title';
  headline.textContent = dead.headline;
  const paragraphs = dead.detail.split('\n\n');
  card.append(headline);
  for (const para of paragraphs) {
    const p = document.createElement('p');
    p.className = 'card-note';
    p.textContent = para;
    card.appendChild(p);
  }

  const actionsDiv = document.createElement('div');
  actionsDiv.className = 'card-actions';

  let hasActions = false;
  if (dead.action === 'retry' || dead.action === 'retry-report') {
    hasActions = true;
    const retry = button('Try again', ICONS.rendered, () => {
      if (onRetry) {
        onRetry();
      } else {
        window.location.reload();
      }
    });
    retry.classList.add('primary');
    retry.dataset['deadAction'] = 'retry';
    actionsDiv.appendChild(retry);
  }
  if (dead.action === 'report' || dead.action === 'retry-report') {
    hasActions = true;
    const link = document.createElement('a');
    link.className = dead.action === 'report' ? 'action primary' : 'action';
    link.href = `${SERVICE_ORIGIN}/abuse`;
    link.dataset['deadAction'] = 'report';
    link.setAttribute('aria-label', REPORT_LINK_LABEL);
    link.appendChild(icon(ICONS.flag));
    const span = document.createElement('span');
    span.textContent = REPORT_LINK_LABEL;
    link.appendChild(span);
    actionsDiv.appendChild(link);
  }

  if (hasActions) {
    card.appendChild(actionsDiv);
  }
  if (isKeyEntryRecoverable(dead.code) && relicId && deps) {
    const keySection = document.createElement('div');
    keySection.className = 'key-entry';

    const prompt = document.createElement('p');
    prompt.className = 'key-entry-prompt';
    prompt.textContent = KEY_ENTRY_PROMPT;

    const form = document.createElement('form');
    form.className = 'key-entry-form';

    const label = document.createElement('label');
    label.className = 'key-entry-label';
    label.htmlFor = 'relic-key-input';
    label.textContent = KEY_ENTRY_LABEL;

    const inputRow = document.createElement('div');
    inputRow.className = 'key-entry-row';

    const input = document.createElement('input');
    input.type = 'text';
    input.id = 'relic-key-input';
    input.name = 'key';
    input.className = 'compose-input key-entry-input';
    input.placeholder = KEY_ENTRY_PLACEHOLDER;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.required = true;

    const submit = document.createElement('button');
    submit.type = 'submit';
    submit.className = 'action primary key-entry-submit';
    submit.textContent = 'Open relik';

    inputRow.append(input, submit);

    const progressEl = document.createElement('p');
    progressEl.className = 'key-entry-progress';
    progressEl.setAttribute('role', 'status');

    const feedback = document.createElement('div');
    feedback.className = 'key-entry-feedback';
    feedback.setAttribute('role', 'alert');

    form.append(label, inputRow, feedback);

    let activeCachedPrefix = cachedPrefix;

    let keySubmissions = 0;
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const enteredValue = input.value;
      if (enteredValue.trim().length === 0) return;
      const submitted = ++keySubmissions;
      const openAtSubmit = openGeneration;

      submit.disabled = true;
      feedback.replaceChildren();
      progressEl.textContent = '';

      void openRelicWithKey(
        relicId,
        enteredValue,
        deps,
        activeCachedPrefix,
        (p) => {
          progressEl.textContent = progressLine(p);
        }
      ).then(
        (result) => {
          submit.disabled = false;
          progressEl.textContent = '';
          if (result.kind === 'ready') {
            renderReady(result.view, relicId, usercontentOrigin ?? '', deps);
            return;
          }
          if (result.kind === 'invalid') {
            feedback.textContent = result.message;
          } else if (result.kind === 'wrong_key') {
            feedback.textContent = result.message;
            if (result.cachedPrefix) {
              activeCachedPrefix = result.cachedPrefix;
            }
          } else if (result.kind === 'dead') {
            const detail = result.dead.detail;
            if (result.jsxCompilerUnavailable === true) {
              // A stale deploy may heal by reloading. Only this submission,
              // while it is still on screen, may decide.
              const stillHere = (): boolean =>
                submitted === keySubmissions && openAtSubmit === openGeneration;
              void healForRelic(relicId, deps, stillHere).then((reloading) => {
                if (!reloading && stillHere()) {
                  feedback.textContent = detail;
                }
              });
            } else {
              feedback.textContent = detail;
            }
          }
        },
        () => {
          submit.disabled = false;
          progressEl.textContent = '';
          feedback.textContent = 'Decryption could not be completed.';
        }
      );
    });

    keySection.append(prompt, form, progressEl);
    card.appendChild(keySection);
  }

  const code = document.createElement('div');
  code.className = 'accession';
  code.textContent = dead.code;
  if (dead.code !== '') card.appendChild(code);

  main.appendChild(card);
  document.body.appendChild(main);
}

/** Cover image URLs by relic id, filled in after the dashboard paints. */
const dashboardCovers = new Map<string, string>();
/** Ids already asked about, so a repaint never asks again. */
const dashboardCoversAsked = new Set<string>();

/** How the dashboard lays out its reliks: rows, or a gallery of covers. */
type DashboardLayout = 'list' | 'gallery';

/** Where the dashboard layout this reader last pressed for is kept. */
const DASHBOARD_LAYOUT_KEY = 'relic:dashboard-layout';

/**
 * The layout this reader last chose, or the list until they choose.
 *
 * A preference like the comparison layout, not a credential: it says how the
 * reader likes to look at their reliks and nothing about which ones they hold.
 */
function readDashboardLayout(): DashboardLayout {
  try {
    return preferenceStore()?.getItem(DASHBOARD_LAYOUT_KEY) === 'gallery'
      ? 'gallery'
      : 'list';
  } catch {
    return 'list';
  }
}

function writeDashboardLayout(layout: DashboardLayout): void {
  try {
    preferenceStore()?.setItem(DASHBOARD_LAYOUT_KEY, layout);
  } catch {
    // Storage denied or full. The press still holds while the page lives.
  }
}

/** When this relik expires, as plain text under its title. */
function expiryNote(row: DashboardRelicRow): HTMLElement {
  const note = document.createElement('p');
  note.className = 'relic-expiry';
  note.textContent = expiryPhrase(row.expiresAt);
  return note;
}

/**
 * A small cover for a dashboard row. It is the relic's own link-preview image
 * when the service has one, and otherwise a tile built only from local/plain
 * metadata.
 */
function dashboardThumbnail(row: DashboardRelicRow): HTMLElement {
  const thumb = document.createElement('span');
  thumb.className = `relic-thumbnail relic-thumbnail-${row.previewKind}`;
  thumb.setAttribute('role', 'img');
  thumb.setAttribute('aria-label', `${row.previewLabel} relik`);

  const rule = document.createElement('span');
  rule.className = 'relic-thumbnail-rule';
  rule.setAttribute('aria-hidden', 'true');

  const label = document.createElement('span');
  label.className = 'relic-thumbnail-label';
  label.textContent = row.previewLabel;

  thumb.append(rule, label);

  const cover = dashboardCovers.get(row.relicId);
  if (cover !== undefined) {
    const image = document.createElement('img');
    image.className = 'relic-thumbnail-cover';
    image.alt = '';
    image.loading = 'lazy';
    image.decoding = 'async';
    image.src = cover;
    image.addEventListener('error', () => {
      dashboardCovers.delete(row.relicId);
      thumb.classList.remove('has-cover');
      image.remove();
    });
    thumb.classList.add('has-cover');
    thumb.append(image);
  }
  return thumb;
}

/** Asks the service for the covers of rows not yet asked about, then repaints. */
function fetchDashboardCovers(
  deps: ViewerDeps,
  rows: readonly DashboardRelicRow[],
  repaint: () => void
): void {
  const missing = rows
    .map((row) => row.relicId)
    .filter((id) => !dashboardCoversAsked.has(id));
  if (missing.length === 0) return;
  for (const id of missing) dashboardCoversAsked.add(id);
  void loadCovers(deps, missing).then((found) => {
    if (found.size === 0) return;
    for (const [id, url] of found) dashboardCovers.set(id, url);
    repaint();
  });
}

export async function renderDashboard(deps: ViewerDeps): Promise<void> {
  const bar = document.createElement('header');
  bar.className = 'bar';
  const mark = document.createElement('div');
  mark.className = 'mark';
  mark.textContent = WORDMARK;
  bar.appendChild(mark);

  const identity = document.createElement('div');
  identity.className = 'identity';
  const title = document.createElement('div');
  title.className = 'filename';
  title.textContent = 'Dashboard';
  const meta = document.createElement('div');
  meta.className = 'identity-meta';
  const accession = document.createElement('div');
  accession.className = 'accession';
  accession.textContent = 'CATALOGUE';
  meta.appendChild(accession);
  identity.append(title, meta);
  bar.appendChild(identity);

  ensureUploadButton(bar);
  document.body.replaceChildren(bar);

  const main = document.createElement('main');
  main.className = 'stage stage-dashboard';

  const container = document.createElement('div');
  container.className = 'dashboard-container';

  const h1 = document.createElement('h1');
  h1.className = 'dashboard-title';
  h1.textContent = 'Relik Dashboard';
  container.appendChild(h1);

  // Search over titles and contents. The search itself loads on the first
  // keystroke; until then every row is shown and nothing is read.
  let search: DashboardSearch | undefined;
  let localRows: readonly DashboardRelicRow[] = [];
  let commentedRows: readonly DashboardRelicRow[] = [];
  let repaintLocal = (): void => {};
  let repaintCommented = (): void => {};

  const searchField = document.createElement('div');
  searchField.className = 'dashboard-search';
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'compose-input dashboard-search-input';
  searchInput.placeholder = 'Search titles and contents';
  searchInput.setAttribute('aria-label', 'Search reliks by title and contents');
  searchInput.autocomplete = 'off';
  const searchStatus = document.createElement('p');
  searchStatus.className = 'dashboard-search-status';
  searchStatus.setAttribute('role', 'status');
  searchField.append(searchInput);

  // List or gallery, for both lists at once. The choice sits on the column
  // rather than on a list, so every repaint (a keystroke in the search, a
  // cover arriving, a forgotten key) keeps it without being told.
  const layoutSwitch = document.createElement('div');
  layoutSwitch.className = 'dashboard-layout';
  layoutSwitch.setAttribute('role', 'group');
  layoutSwitch.setAttribute('aria-label', 'Show reliks as');
  const layoutButtons: HTMLButtonElement[] = [];
  const setLayout = (next: DashboardLayout): void => {
    container.dataset['layout'] = next;
    for (const candidate of layoutButtons) {
      candidate.setAttribute(
        'aria-pressed',
        String(candidate.dataset['layout'] === next)
      );
    }
  };
  for (const [value, text, path] of [
    ['list', 'List', ICONS.rendered],
    ['gallery', 'Gallery', ICONS.grid],
  ] as const) {
    const control = button(text, path, () => {
      setLayout(value);
      // Written only for a press, so opening the dashboard never overwrites
      // what the reader last chose.
      writeDashboardLayout(value);
    });
    control.dataset['layout'] = value;
    layoutButtons.push(control);
    layoutSwitch.appendChild(control);
  }
  setLayout(readDashboardLayout());

  // The status gets a line of its own under both, so on a narrow column the
  // switch wraps directly under the field rather than under the status.
  const toolbar = document.createElement('div');
  toolbar.className = 'dashboard-toolbar';
  toolbar.append(searchField, layoutSwitch, searchStatus);
  container.appendChild(toolbar);

  const visibleRows = (
    rows: readonly DashboardRelicRow[]
  ): ReadonlyArray<{ row: DashboardRelicRow; match: RowMatch }> =>
    rows.flatMap((row) => {
      const match =
        search === undefined
          ? ({ where: 'title' } as const)
          : search.match(row);
      return match === undefined ? [] : [{ row, match }];
    });

  const matchSnippet = (match: RowMatch): HTMLElement | undefined => {
    if (match.where !== 'content' || !match.snippet) return undefined;
    const snippet = document.createElement('p');
    snippet.className = 'relic-match-snippet';
    snippet.textContent = match.snippet;
    return snippet;
  };

  searchInput.addEventListener('input', () => {
    if (search !== undefined) {
      search.setQuery(searchInput.value);
      return;
    }
    if (searchInput.value.trim() === '') return;
    void import('./dashboard-search.ts').then(({ createDashboardSearch }) => {
      search ??= createDashboardSearch(deps, {
        rows: () => [...localRows, ...commentedRows],
        repaint: () => {
          repaintLocal();
          repaintCommented();
        },
        status: (text) => {
          searchStatus.textContent = text;
        },
      });
      search.setQuery(searchInput.value);
    });
  });

  // Section 1: Relics this browser can open
  const localSection = document.createElement('section');
  localSection.className = 'dashboard-section local-relics-section';

  const localHeading = document.createElement('h2');
  localHeading.className = 'dashboard-section-title';
  localHeading.textContent = 'Reliks this browser can open';

  const localNote = document.createElement('p');
  localNote.className = 'dashboard-section-note';
  localNote.textContent =
    'These keys are saved in this browser. You can open these reliks without signing in.';

  localSection.append(localHeading, localNote);

  const localListContainer = document.createElement('div');
  localListContainer.className = 'local-relics-list-container';

  const paintLocalList = (): void => {
    localListContainer.replaceChildren();
    localRows = buildLocalDashboardRows(deps.keyVault);
    const shown = visibleRows(localRows);
    if (shown.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'relic-list-empty';
      empty.textContent =
        localRows.length === 0
          ? 'No reliks currently saved in this browser.'
          : 'No reliks saved in this browser match your search.';
      localListContainer.appendChild(empty);
      return;
    }

    const ul = document.createElement('ul');
    ul.className = 'dashboard-relic-list';

    for (const { row, match } of shown) {
      const li = document.createElement('li');
      li.className = 'dashboard-relic-item';

      const info = document.createElement('div');
      info.className = 'dashboard-relic-info';

      const link = document.createElement('a');
      link.className = 'relic-link';
      link.href = `/${encodeURIComponent(row.relicId)}#${row.fragment ?? ''}`;
      link.textContent = row.title;
      info.appendChild(link);
      const snippet = matchSnippet(match);
      info.appendChild(expiryNote(row));
      if (snippet !== undefined) info.appendChild(snippet);

      const actions = document.createElement('div');
      actions.className = 'dashboard-relic-actions';
      actions.appendChild(
        createForgetControl({
          title: row.title,
          onForget: () => {
            deps.keyVault.forget(row.relicId);
            paintLocalList();
          },
        }).element
      );

      li.append(dashboardThumbnail(row), info, actions);
      ul.appendChild(li);
    }
    localListContainer.appendChild(ul);
  };

  repaintLocal = paintLocalList;
  paintLocalList();
  fetchDashboardCovers(deps, localRows, () => {
    paintLocalList();
    repaintCommented();
  });
  localSection.appendChild(localListContainer);

  // Vault export & import tools
  const vaultTools = document.createElement('div');
  vaultTools.className = 'vault-tools';

  const toolsTitle = document.createElement('h3');
  toolsTitle.className = 'vault-tools-title';
  toolsTitle.textContent = 'Key backup and transfer';

  const toolsNote = document.createElement('p');
  toolsNote.className = 'vault-tools-note';
  toolsNote.textContent =
    'Exporting creates a backup file containing the decryption keys for every relik listed above. Anyone holding this backup can open your reliks. Keep it safe and treat it as a credential.';

  const toolsRow = document.createElement('div');
  toolsRow.className = 'vault-tools-actions';

  const exportBtn = document.createElement('button');
  exportBtn.type = 'button';
  exportBtn.className = 'action vault-export-btn';
  exportBtn.textContent = 'Export keys';
  exportBtn.addEventListener('click', () => {
    const data = deps.keyVault.exportEntries
      ? deps.keyVault.exportEntries()
      : JSON.stringify({ version: 1, entries: [] });
    const blob = new Blob([data], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'relic-keys-backup.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast('Key backup exported. Treat this file as a credential.');
  });

  const importToggleBtn = document.createElement('button');
  importToggleBtn.type = 'button';
  importToggleBtn.className = 'action vault-import-toggle-btn';
  importToggleBtn.textContent = 'Import keys';

  const importPanel = document.createElement('div');
  importPanel.className = 'vault-import-panel';
  importPanel.hidden = true;

  const importLabel = document.createElement('label');
  importLabel.className = 'compose-field';
  importLabel.textContent = 'Key backup JSON:';

  const importInput = document.createElement('textarea');
  importInput.className = 'compose-textarea vault-import-input';
  importInput.placeholder = 'Paste exported JSON here...';
  importInput.rows = 4;

  const importSubmitBtn = document.createElement('button');
  importSubmitBtn.type = 'button';
  importSubmitBtn.className = 'action primary vault-import-submit-btn';
  importSubmitBtn.textContent = 'Apply import';

  const importFeedback = document.createElement('div');
  importFeedback.className = 'vault-import-feedback';

  importToggleBtn.addEventListener('click', () => {
    importPanel.hidden = !importPanel.hidden;
  });

  importSubmitBtn.addEventListener('click', () => {
    const raw = importInput.value.trim();
    if (raw.length === 0) return;
    const result = deps.keyVault.importEntries
      ? deps.keyVault.importEntries(raw)
      : { added: 0, skipped: 0 };
    importInput.value = '';
    importPanel.hidden = true;
    paintLocalList();
    toast(`Imported ${result.added} keys (${result.skipped} skipped).`);
  });

  importPanel.append(importLabel, importInput, importSubmitBtn, importFeedback);
  toolsRow.append(exportBtn, importToggleBtn);
  vaultTools.append(toolsTitle, toolsNote, toolsRow, importPanel);
  localSection.appendChild(vaultTools);

  container.appendChild(localSection);

  // Section 2: Relics you have commented on / Auth section
  const session = await readSession(deps);
  // An agent's link, to approve a machine or to let one authorize browsers.
  // Signing in, by passkey, code or emailed link, has to come back to it.
  const asked = new URL(deps.locationHref, deps.serviceOrigin).searchParams;
  const approveDevice = asked.get('approve-device');
  const authorityDevice = asked.get('browser-authority');
  const request =
    approveDevice !== null
      ? {
          returnTo: `/dashboard?approve-device=${encodeURIComponent(approveDevice)}`,
          heading: 'Approve a device',
          prompt:
            'Sign in with your email address to approve this device. You come back to this request after you sign in.',
        }
      : authorityDevice !== null
        ? {
            returnTo: `/dashboard?browser-authority=${encodeURIComponent(authorityDevice)}`,
            heading: 'Let a computer authorize browsers',
            prompt:
              'Sign in with your email address to choose. You come back to this request after you sign in.',
          }
        : undefined;
  const signInReturnTo = request?.returnTo ?? '/dashboard';

  if (session.kind === 'verified') {
    const commentedSection = document.createElement('section');
    commentedSection.className = 'dashboard-section commented-relics-section';

    const commentedHeading = document.createElement('h2');
    commentedHeading.className = 'dashboard-section-title';
    commentedHeading.textContent = 'Reliks you have commented on';

    const sessionInfo = document.createElement('p');
    sessionInfo.className = 'dashboard-session-info';
    sessionInfo.textContent = `Signed in as ${session.email}.`;

    commentedSection.append(commentedHeading, sessionInfo);

    const isSecure =
      typeof globalThis.isSecureContext === 'undefined' ||
      globalThis.isSecureContext;
    if (
      takePasskeyOfferMarker() &&
      preferenceStore()?.getItem('relic:passkey-offer') === null &&
      typeof PublicKeyCredential === 'function' &&
      isSecure
    ) {
      const offerHost = document.createElement('div');
      commentedSection.prepend(offerHost);
      void import('./passkey-sign-in.ts').then(({ mountPasskeyOffer }) => {
        mountPasskeyOffer({
          host: offerHost,
          deps,
          email: session.email,
          store: preferenceStore(),
          requestLink: async () => {
            try {
              const res = await deps.fetch(
                `${deps.serviceOrigin}/api/auth/request`,
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    email: session.email,
                    return_to: signInReturnTo,
                  }),
                }
              );
              if (res.status === 202) {
                return {
                  kind: 'sent',
                  message: dashboardLinkSent(session.email),
                  codeEntry: codeEntryFactory(deps),
                };
              }
              return { kind: 'failed' };
            } catch {
              return { kind: 'failed' };
            }
          },
          onDone: () => {
            offerHost.remove();
          },
        });
      });
    }

    const commentedList = document.createElement('div');
    commentedList.className = 'commented-relics-list-container';
    commentedList.textContent = 'Loading commented reliks...';
    commentedSection.appendChild(commentedList);

    container.appendChild(commentedSection);

    let commentedLoaded: readonly CommentedRelic[] | null | undefined;

    repaintCommented = (): void => {
      if (commentedLoaded === undefined) return;
      commentedList.replaceChildren();
      if (commentedLoaded === null || commentedLoaded.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'relic-list-empty';
        empty.textContent =
          commentedLoaded === null
            ? 'Could not load commented reliks.'
            : 'You have not commented on any reliks yet.';
        commentedList.appendChild(empty);
        return;
      }

      const shown = visibleRows(commentedRows);
      if (shown.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'relic-list-empty';
        empty.textContent =
          'No reliks you have commented on match your search.';
        commentedList.appendChild(empty);
        return;
      }
      const ul = document.createElement('ul');
      ul.className = 'dashboard-relic-list';

      for (const { row, match } of shown) {
        const li = document.createElement('li');
        li.className = `dashboard-relic-item ${row.hasKey ? 'relic-openable' : 'relic-unopenable'}`;

        const info = document.createElement('div');
        info.className = 'dashboard-relic-info';

        if (row.hasKey && row.fragment) {
          const link = document.createElement('a');
          link.className = 'relic-link';
          link.href = `/${encodeURIComponent(row.relicId)}#${row.fragment}`;
          link.textContent = row.title;
          info.appendChild(link);
          const snippet = matchSnippet(match);
          if (snippet !== undefined) info.appendChild(snippet);
        } else {
          const titleSpan = document.createElement('span');
          titleSpan.className = 'relic-title-unopenable';
          titleSpan.textContent = row.title;

          const unopenableNote = document.createElement('p');
          unopenableNote.className = 'relic-unopenable-note';
          unopenableNote.textContent =
            'This browser does not hold the key for this relik. The original link is the only way in.';

          info.append(titleSpan, unopenableNote);
        }

        info.appendChild(expiryNote(row));

        li.append(dashboardThumbnail(row), info);
        ul.appendChild(li);
      }
      commentedList.appendChild(ul);
    };

    void loadCommentedRelics(deps).then((commented) => {
      commentedLoaded = commented;
      commentedRows =
        commented === null
          ? []
          : buildCommentedDashboardRows(commented, deps.keyVault);
      repaintCommented();
      fetchDashboardCovers(deps, commentedRows, () => {
        paintLocalList();
        repaintCommented();
      });
      search?.refresh();
    });
  } else {
    // Signed-out state: show local section plus magic-link sign-in affordance
    const authSection = document.createElement('section');
    authSection.className = 'dashboard-section dashboard-auth-section';

    const authHeading = document.createElement('h2');
    authHeading.className = 'dashboard-section-title';
    authHeading.textContent =
      request?.heading ?? 'Reliks you have commented on';

    const authPrompt = document.createElement('p');
    authPrompt.className = 'dashboard-section-note';
    authPrompt.textContent =
      request?.prompt ??
      'Sign in with your email address to view reliks you have commented on.';

    const form = document.createElement('form');
    form.className = 'compose compose-identity-dashboard';

    const emailInput = document.createElement('input');
    emailInput.type = 'email';
    emailInput.required = true;
    emailInput.autocomplete = 'username webauthn';
    emailInput.className = 'compose-input';
    emailInput.placeholder = 'you@example.com';

    const label = document.createElement('label');
    label.className = 'compose-field';
    label.textContent = 'Email address:';
    label.appendChild(emailInput);

    const fine = document.createElement('p');
    fine.className = 'compose-fine';
    fine.textContent = DELIVERY_DISCLOSURE;

    const sendBtn = document.createElement('button');
    sendBtn.type = 'submit';
    sendBtn.className = 'action primary';
    sendBtn.textContent = 'Email me a code';

    const outcome = document.createElement('div');
    outcome.className = 'dashboard-auth-outcome';

    const passkeyHost = document.createElement('div');
    passkeyHost.className = 'passkey-sign-in';
    passkeyHost.setAttribute('data-passkey-sign-in-host', '');

    form.append(label, fine, sendBtn, passkeyHost, outcome);

    const isDashboardSecure =
      typeof globalThis.isSecureContext === 'undefined' ||
      globalThis.isSecureContext;
    if (typeof PublicKeyCredential === 'function' && isDashboardSecure) {
      void import('./passkey-sign-in.ts').then(({ mountPasskeySignIn }) => {
        mountPasskeySignIn({
          host: passkeyHost,
          email: emailInput,
          outcome,
          deps,
          onSignedIn: () => {
            announceVerified();
            location.reload();
          },
        });
      });
    }

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const address = emailInput.value.trim();
      if (address.length === 0) return;

      sendBtn.disabled = true;
      outcome.textContent = 'Sending...';

      void (async () => {
        try {
          const res = await deps.fetch(
            `${deps.serviceOrigin}/api/auth/request`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                email: address,
                return_to: signInReturnTo,
              }),
            }
          );
          sendBtn.disabled = false;
          if (res.status === 202) {
            const message = document.createElement('p');
            message.className = 'thread-note';
            message.textContent = dashboardLinkSent(address);
            const codeEntry = signInCodeEntry({
              deps,
              focus: true,
              onVerified: () => {
                announceVerified();
                if (typeof location !== 'undefined') {
                  location.reload();
                } else if (globalThis.location) {
                  globalThis.location.reload();
                }
              },
            });
            outcome.replaceChildren(message, codeEntry);
          } else {
            outcome.textContent = 'Request refused. Please try again.';
          }
        } catch {
          sendBtn.disabled = false;
          outcome.textContent = 'Network error. Please try again.';
        }
      })();
    });

    authSection.append(authHeading, authPrompt, form);
    if (request === undefined) container.appendChild(authSection);
    else container.insertBefore(authSection, toolbar);
  }

  main.appendChild(container);
  document.body.appendChild(main);
}

/**
 * Service documents the viewer renders in the markdown player, by path.
 *
 * A fixed list rather than whatever the page names, so the view can only ever
 * fetch a document this service publishes. The server answers each path with
 * markdown when asked for it, and with the shell when a browser navigates.
 */
const SERVICE_DOCUMENTS: readonly string[] = ['/policy'];

/**
 * A document the service publishes, in the same player a markdown relic uses
 * and with none of a relic's chrome: no comments, decisions, share, copy link,
 * download or report. It is not a relic, so it has no key, no fragment and no
 * thread.
 */
export async function renderDocument(
  deps: ViewerDeps,
  path: string
): Promise<void> {
  const bar = document.createElement('header');
  bar.className = 'bar';
  const mark = document.createElement('div');
  mark.className = 'mark';
  mark.textContent = WORDMARK;
  bar.appendChild(mark);

  const identity = document.createElement('div');
  identity.className = 'identity';
  const title = document.createElement('div');
  title.className = 'filename';
  title.textContent = 'Document';
  const meta = document.createElement('div');
  meta.className = 'identity-meta';
  const accession = document.createElement('div');
  accession.className = 'accession';
  accession.textContent = 'SERVICE DOCUMENT';
  meta.appendChild(accession);
  identity.append(title, meta);
  bar.appendChild(identity);

  const main = document.createElement('main');
  main.className = 'stage stage-markdown';
  ensureUploadButton(bar);
  document.body.replaceChildren(bar, main);

  if (!SERVICE_DOCUMENTS.includes(path)) {
    main.appendChild(notice('This document does not exist.'));
    return;
  }

  let source: string;
  try {
    const response = await deps.fetch(`${deps.serviceOrigin}${path}`, {
      headers: { accept: 'text/markdown' },
    });
    if (!response.ok) throw new Error(`status ${response.status}`);
    source = await response.text();
  } catch {
    main.appendChild(notice('This document could not be loaded.'));
    return;
  }

  const heading = /^#\s+(.+)$/m.exec(source)?.[1]?.trim();
  if (heading !== undefined && heading.length > 0) {
    title.textContent = heading;
    document.title = `${heading} · Relik`;
  }
  main.appendChild(renderMarkdownSource(source, `${heading ?? 'document'}.md`));
}

export { localStorageKeyVault };

export function makeBrowserDeps(): ViewerDeps {
  return {
    serviceOrigin: SERVICE_ORIGIN,
    fetch: globalThis.fetch.bind(globalThis),
    keyVault: localStorageKeyVault(),
    takeFragment: () => window.location.hash,
    stripFragment: () => {
      window.history.replaceState(
        null,
        '',
        window.location.pathname + window.location.search
      );
    },
    locationHref: window.location.href,
    onLargeOpen: confirmLargeOpen,
  };
}

export async function boot(
  root: HTMLElement | null = typeof document !== 'undefined'
    ? document.getElementById('relic-root')
    : null,
  deps: ViewerDeps = makeBrowserDeps()
): Promise<void> {
  const viewMarker = root?.dataset['view'];
  const relicId = root?.dataset['relicId'] ?? '';
  const usercontentOrigin = root?.dataset['usercontentOrigin'] ?? '';

  // First, because this page strips its fragment before doing anything else.
  // Imported lazily, as the private reader is, so the shell carries no key code.
  if (viewMarker === 'authorize-browser') {
    const { mountAuthorizeBrowser } = await import(
      './private/authorize-browser.ts'
    );
    await mountAuthorizeBrowser(deps);
    return;
  }

  // An authorized browser is signed in before any page asks who is reading.
  // Everybody else pays one storage read and loads nothing.
  if (
    viewMarker !== 'document' &&
    (deps.browserKeys?.marker() ?? browserMarker()) === 'active'
  ) {
    const { announceRemoved, ensureBrowserSession } = await import(
      './private/browser-key.ts'
    );
    // Offline or switched off: the page opens signed out, as for anybody.
    const session = await ensureBrowserSession(deps).catch(() => undefined);
    if (session?.kind === 'removed') announceRemoved();
  }

  if (root?.dataset['relicAccess'] === 'private') {
    // A dynamic import is the code-split point: the private reader is a lazy
    // chunk so the shell never carries its copy or its key handling.
    const { mountPrivateReader } = await import('./private/reader.ts');
    await mountPrivateReader({
      relicId,
      usercontentOrigin,
      deps,
      renderReady,
      renderDead,
    });
    return;
  }
  if (viewMarker === 'dashboard') {
    await renderDashboard(deps);
    // The private-share sections are a lazy chunk. A signed-out visitor never
    // loads it, and the module makes no identity request for them.
    if (root !== null) {
      const { mountPrivateDashboard } = await import('./private/reader.ts');
      await mountPrivateDashboard(deps);
    }
    return;
  }

  if (viewMarker === 'publish') {
    // A lazy chunk: only a visitor who came to publish loads it.
    const { mountPublish } = await import('./publish-view.ts');
    await mountPublish(document.body);
    return;
  }

  if (viewMarker === 'document') {
    await renderDocument(deps, root?.dataset['document'] ?? '');
    return;
  }

  // What the shell already knows about this id changes how it opens.
  const openDeps: ViewerDeps = {
    ...deps,
    ...(root?.dataset['relicAccess'] === 'public-copy'
      ? { publicCopy: true as const }
      : root?.dataset['relicState'] === 'gone'
        ? { gone: true as const }
        : {}),
  };

  const runOpen = async (resume?: LoadResume): Promise<void> => {
    const thisOpen = ++openGeneration;
    const plate = adoptOrMountPlate(relicId);
    let state: ViewerState;
    try {
      state = await load(relicId, openDeps, (p) => plate.paint(p), resume);
    } catch {
      if (thisOpen !== openGeneration) return;
      plate.remove();
      renderDead(
        {
          headline: 'This relik could not be opened',
          detail: 'Something went wrong reaching the service.',
          action: 'retry',
          code: 'service_unreachable',
        },
        relicId,
        usercontentOrigin,
        openDeps,
        undefined,
        () => void runOpen()
      );
      return;
    }
    // A newer open has started (a second Retry, say): this result must not
    // repaint over it.
    if (thisOpen !== openGeneration) return;

    if (
      state.kind === 'dead' &&
      (state.jsxCompilerUnavailable === true ||
        state.dead.code === 'unsupported_format')
    ) {
      const reloading = await healForRelic(
        relicId,
        openDeps,
        () => thisOpen === openGeneration
      );
      if (reloading || thisOpen !== openGeneration) return;
    }
    try {
      if (state.kind === 'ready') {
        plate.remove();
        renderReady(state.view, relicId, usercontentOrigin, openDeps);
      } else if (state.kind === 'dead') {
        plate.remove();
        const deadResume = state.resume;
        renderDead(
          state.dead,
          relicId,
          usercontentOrigin,
          openDeps,
          state.cachedPrefix,
          () => void runOpen(deadResume)
        );
      }
    } catch (error) {
      reportViewerError(error);
      plate.remove();
      renderDead(
        {
          headline: 'This relik could not be opened',
          detail: 'Something went wrong rendering the document.',
          action: 'retry',
          code: 'render_failed',
        },
        relicId,
        usercontentOrigin,
        openDeps,
        undefined,
        () => void runOpen()
      );
    }
  };

  await runOpen();
}

if (typeof document !== 'undefined') {
  // register-sw.js reads this once the page has loaded: a viewer module whose
  // graph failed to fetch never reaches this line.
  document.documentElement.dataset['viewerBooted'] = '1';
  installErrorReporter(
    window,
    document.getElementById('relic-root'),
    (...args) => window.fetch(...args)
  );
  void boot();
  // Any page that runs this bundle takes a dropped file, or a file chosen with
  // the bar's Upload button, as a new relic. The publish page is left out
  // because its own drop zone and button are the target there.
  if (document.getElementById('relic-root')?.dataset['view'] !== 'publish') {
    armFileDrop(openPublisher);
    armUploadButtons(openPublisher);
  }
}
