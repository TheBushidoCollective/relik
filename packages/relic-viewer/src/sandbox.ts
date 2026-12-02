/**
 * The usercontent origin's page.
 *
 * This runs on a different registrable domain from the service. That
 * separation is the control, not a detail: the service origin holds the
 * fragment, and untrusted HTML must never execute anywhere that can reach it.
 * Google's own pattern is separate isolated origins, and they treat XSS inside
 * a sandbox domain as an invalid bug report, which shows how completely the
 * origin boundary is doing the work.
 *
 * The parent frames this page with `sandbox` and without `allow-same-origin`,
 * so the document lands in an opaque origin. It cannot read `parent.location`,
 * it cannot touch this origin's storage, and it has no credentials to leak.
 *
 * It receives markup, or transpiled component code. It never receives the
 * key, and there is deliberately no code in this bundle that could do
 * anything with one.
 *
 * Rendered content here cannot make HTTP requests. The page's CSP names no
 * remote source, so fetch, image, script, style, font and media loads from
 * author content are refused. WebRTC is not governed by CSP, so the in-realm
 * containment is a backstop, not a boundary (docs/spec/viewer.md, section 4).
 * The JSX path carries its own dependencies for the same reason: React and
 * ReactDOM are bundled into this script, and the build inlines that script
 * into the page. An opaque origin cannot fetch even its own origin's assets,
 * so inlining is the only channel through which the frame can receive code.
 */
// React and ReactDOM are bundled into this file rather than fetched: the
// frame is not allowed to reach the network, and an opaque origin cannot
// fetch same-origin assets even when they are offered. One bundled copy
// also settles the instance question hooks depend on: the `React` global
// the component resolves and the `createRoot` that mounts it are the same
// module by construction.
// First, so the WebRTC constructors are gone before any other module runs.
import './rtc-guard.ts';
import type { AnchorRect } from '@relic/format';
import {
  COMMENT_ANCHOR_CONTEXT_LIMIT_BYTES,
  COMMENT_ANCHOR_QUOTE_LIMIT_BYTES,
} from '@relic/format';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import {
  FRAME_SELECTION_TEXT_LIMIT_BYTES,
  type FrameMarkPayload,
  type FrameMarkRectMessage,
  type FramePointMessage,
  type FrameRect,
  type FrameRegionMessage,
  type FrameSelectionMessage,
  isActiveMarkMessage,
  isArmPointingMessage,
  isClearMarkMessage,
  isClearMarksMessage,
  isFrameVisibilityMessage,
  isPaintMarkMessage,
  isPaintMarksMessage,
  isQuietMarksMessage,
  isRevealMarkMessage,
  isTrackMarkMessage,
  normaliseFrameExternalLink,
  type RevealMarkMessage,
  takeHeadUtf8,
  takeTailUtf8,
} from './annotate-frame.ts';
import {
  type DocumentBlockSnapshot,
  type DocumentModule,
  type DocumentRenderHooks,
  isDocumentBlocksMessage,
  isDocumentStateMessage,
  isRenderDocumentMessage,
  type RenderDocumentMessage,
} from './frame-document-protocol.ts';
import { announceUnclaimedFileDrags } from './frame-file-drag.ts';
import { isSetScrollMessage } from './frame-scroll.ts';
import { scrubFrameHtml } from './frame-html-scrub.ts';
import { reemitAuthorScripts } from './frame-scripts.ts';
import {
  CONCEALMENT_CSS,
  type ConcealableMark,
  type Concealment,
  concealMarks,
  createScrollportWatch,
  isRendered,
} from './mark-visibility.ts';
import {
  type Anchor,
  applyAnchors,
  applyMarks,
  captureTree,
  HIGHLIGHT_CSS,
  isAnnotateMessage,
  isRevealChangeMessage,
  type Mark,
} from './rendered-tree.ts';
import {
  landmarkScrollDelta,
  nearestScrollLandmark,
  type ScrollPosition,
} from './scroll-landmark.ts';

export interface RenderMessage {
  readonly type: 'relic:render';
  readonly html: string;
  readonly cover?: boolean;
}

export function isRenderMessage(data: unknown): data is RenderMessage {
  return (
    typeof data === 'object' &&
    data !== null &&
    'type' in data &&
    'html' in data &&
    data.type === 'relic:render' &&
    typeof data.html === 'string'
  );
}

export interface RenderJsxMessage {
  readonly type: 'relic:render-jsx';
  readonly code: string;
  readonly cover?: boolean;
}

export function isRenderJsxMessage(data: unknown): data is RenderJsxMessage {
  return (
    typeof data === 'object' &&
    data !== null &&
    'type' in data &&
    'code' in data &&
    data.type === 'relic:render-jsx' &&
    typeof data.code === 'string'
  );
}

export interface FrameInteractionHandler {
  setArmed(armed: boolean): void;
  onPaintMark(mark: FrameMarkPayload): boolean;
  onPaintMarks(marks: readonly FrameMarkPayload[]): boolean;
  onClearMark(id: string): void;
  onClearMarks(): void;
  onRevealMark(msg: RevealMarkMessage): void;
  onPairMark(id: string, active: boolean): void;
  onTrackMark?(id: string | null): void;
  onFrameVisibility?(visible: boolean): void;
  onActiveMark?(id: string | null): void;
  onQuietMarks?(ids: readonly string[]): void;
  onRevealChange?(changeId: string, top: number): void;
  onSetScroll?(position: ScrollPosition): void;
}

export interface FrameInteraction extends FrameInteractionHandler {
  requestExternalLink(event: MouseEvent, href: string | null): void;
  isArmed(): boolean;
  onTrackMark(id: string | null): void;
  onFrameVisibility(visible: boolean): void;
  onActiveMark(id: string | null): void;
  onQuietMarks(ids: readonly string[]): void;
  onRevealChange(changeId: string, top: number): void;
  dispose(): void;
}

/**
 * Constant stylesheet injected into the frame for comment marks and pointing.
 * Isolated from service-origin styles, so it provides its own visual tokens.
 * Every declaration carries `!important` because the frame's document is
 * author-owned untrusted content: whatever stylesheet or inline style that
 * content ships must never be able to hide or restyle a mark, which is how a
 * commented passage would stop being findable.
 *
 * A commented passage is visible at rest: a reader must see what carries a
 * comment without touching it. Active is stronger than at rest, because it
 * marks the one comment the reader is looking at right now. Resolved is
 * deliberately quiet: settled feedback should stop shouting.
 */
export const FRAME_MARK_CSS = `
.relic-text-mark {
  background: rgba(180, 140, 60, 0.28) !important;
  border-bottom: 2px solid rgba(180, 140, 60, 0.85) !important;
  color: inherit !important;
  cursor: pointer !important;
  padding: 0.1em 0 !important;
}
.relic-text-mark:hover {
  background: rgba(180, 140, 60, 0.4) !important;
}
[data-relic-change-id].is-current-change {
  outline: 3px solid rgba(180, 140, 60, 0.95) !important;
  outline-offset: 3px !important;
}
.relic-text-mark.is-active {
  background: rgba(180, 140, 60, 0.5) !important;
  outline: 2px solid rgba(180, 140, 60, 0.9) !important;
}
.relic-text-mark.is-resolved {
  background: rgba(140, 140, 140, 0.14) !important;
  border-bottom-color: rgba(140, 140, 140, 0.4) !important;
}
.relic-text-mark.is-pending {
  background: rgba(180, 140, 60, 0.16) !important;
  border-bottom: 2px dashed rgba(180, 140, 60, 0.85) !important;
}
.relic-text-mark.is-paired {
  background: rgba(180, 140, 60, 0.42) !important;
  outline: 2px solid rgba(180, 140, 60, 0.85) !important;
}
.relic-region-mark {
  position: absolute !important;
  box-sizing: border-box !important;
  background: rgba(180, 140, 60, 0.22) !important;
  border: 2px solid rgba(180, 140, 60, 0.85) !important;
  border-radius: 3px !important;
  cursor: pointer !important;
  pointer-events: auto !important;
}
.relic-region-mark:hover {
  background: rgba(180, 140, 60, 0.34) !important;
}
.relic-region-mark.is-active {
  background: rgba(180, 140, 60, 0.42) !important;
  box-shadow: 0 0 0 2px rgba(180, 140, 60, 0.9) !important;
}
.relic-region-mark.is-resolved {
  background: rgba(140, 140, 140, 0.1) !important;
  border-color: rgba(140, 140, 140, 0.45) !important;
}
.relic-region-mark.is-pending {
  background: rgba(180, 140, 60, 0.12) !important;
  border: 2px dashed rgba(180, 140, 60, 0.85) !important;
  pointer-events: none !important;
}
.relic-region-mark.is-paired {
  background: rgba(180, 140, 60, 0.38) !important;
  box-shadow: 0 0 0 2px rgba(180, 140, 60, 0.85) !important;
}
.relic-region-mark.is-drawing {
  pointer-events: none !important;
  cursor: crosshair !important;
}
.relic-pin-mark {
  position: absolute !important;
  box-sizing: border-box !important;
  width: 20px !important;
  height: 20px !important;
  margin: 0 !important;
  padding: 0 !important;
  border: 2px solid #fff !important;
  border-radius: 999px !important;
  background: rgba(180, 140, 60, 0.95) !important;
  box-shadow: 0 0 0 1px rgba(60, 45, 20, 0.5), 0 1px 3px rgba(0, 0, 0, 0.3) !important;
  transform: translate(-50%, -50%) !important;
  cursor: pointer !important;
  pointer-events: auto !important;
}
.relic-pin-mark:hover {
  box-shadow: 0 0 0 4px rgba(180, 140, 60, 0.35) !important;
}
.relic-pin-mark.is-active,
.relic-pin-mark.is-paired {
  outline: 2px solid rgba(180, 140, 60, 0.9) !important;
  outline-offset: 2px !important;
}
.relic-pin-mark.is-resolved {
  background: rgba(140, 140, 140, 0.7) !important;
}
.relic-pin-mark.is-pending {
  background: rgba(180, 140, 60, 0.18) !important;
  border: 2px dashed rgba(180, 140, 60, 0.95) !important;
  box-shadow: none !important;
  pointer-events: none !important;
  cursor: default !important;
}
.relic-image-layer { position: fixed !important; inset: 0 !important; z-index: 2147483646 !important; pointer-events: none !important; }
.relic-image-row {
  position: absolute !important; box-sizing: border-box !important;
  display: flex !important; align-items: flex-start !important; gap: 10px !important;
  padding: 6px !important; margin: 0 !important; max-height: 56px !important;
  overflow-x: auto !important; overflow-y: hidden !important; scrollbar-width: thin !important;
  pointer-events: none !important; overscroll-behavior: contain !important;
}
.relic-image-row.has-marks { pointer-events: auto !important; }
.relic-image-mark, .relic-image-control {
  position: relative !important; box-sizing: border-box !important; flex: 0 0 28px !important;
  display: flex !important; align-items: center !important; justify-content: center !important;
  width: 28px !important; height: 28px !important; padding: 0 !important; margin: 0 !important;
  border: 2px solid white !important; border-radius: 50% !important;
  background: #806026 !important; color: white !important;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.45) !important;
  cursor: pointer !important; pointer-events: auto !important;
}
.relic-image-control {
  opacity: 0 !important; pointer-events: none !important;
  transition: opacity 0.12s ease !important;
}
.relic-image-control svg, .relic-image-mark svg { display: block !important; width: 14px !important; height: 14px !important; fill: currentColor !important; pointer-events: none !important; }
.relic-image-control.is-shown, .relic-image-control:focus-visible { opacity: 1 !important; pointer-events: auto !important; }
.relic-image-mark.is-active, .relic-image-mark.is-paired { outline: 3px solid #806026 !important; outline-offset: 2px !important; }
.relic-image-control:focus-visible, .relic-image-mark:focus-visible { outline: 3px solid #222 !important; outline-offset: 2px !important; }
.relic-image-mark.is-resolved { background: #777 !important; }
.relic-image-mark.is-pending { pointer-events: none !important; opacity: .6 !important; border-style: dashed !important; }
.relic-image-outline { position: absolute !important; box-sizing: border-box !important; border: 2px solid #b48c3c !important; pointer-events: none !important; }
.relic-image-control[hidden], .relic-image-row[hidden] { display: none !important; }
.relic-pointing-active, .relic-pointing-active * {
  cursor: crosshair !important;
}
`;

export function ensureFrameStyles(doc: Document): void {
  if (doc.getElementById('relic-frame-styles')) return;
  const style = doc.createElement('style');
  style.id = 'relic-frame-styles';
  style.textContent = FRAME_MARK_CSS + CONCEALMENT_CSS;
  doc.head?.appendChild(style);
}

/**
 * A mark's bounding box in the frame's own client coordinates, or undefined
 * when the element cannot be measured. Guarded because the frame interaction
 * tests drive a DOM-less stub whose elements carry no geometry, and because
 * an element not in the rendered tree has no box to measure.
 */
function markFrameRect(el: Element): FrameRect | undefined {
  const getter = (el as HTMLElement).getBoundingClientRect;
  if (typeof getter !== 'function') return undefined;
  try {
    const box = getter.call(el) as {
      left: number;
      top: number;
      width: number;
      height: number;
    };
    if (!box) return undefined;
    for (const value of [box.left, box.top, box.width, box.height]) {
      if (typeof value !== 'number' || !Number.isFinite(value))
        return undefined;
    }
    return {
      left: box.left,
      top: box.top,
      width: box.width,
      height: box.height,
    };
  } catch {
    return undefined;
  }
}

/**
 * Wire a painted mark to report clicks and hover to the parent.
 *
 * Geometry is measured at event time, not when the mark is painted: a mark
 * scrolled or resized after painting would otherwise report where it used to
 * be. Only geometry crosses this boundary, never comment text: the parent
 * owns the popover precisely so plaintext stays out of an origin that runs
 * the relic's own code.
 */
function wireFrameMark(mark: Element, id: string, doc: Document): void {
  mark.addEventListener('click', (e) => {
    (e as MouseEvent).stopPropagation?.();
    const rect = markFrameRect(mark);
    doc.defaultView?.parent?.postMessage(
      {
        type: 'relic:frame-mark-click',
        id,
        ...(rect === undefined ? {} : { rect }),
      },
      '*'
    );
  });
  mark.addEventListener('mouseenter', () => {
    const rect = markFrameRect(mark);
    doc.defaultView?.parent?.postMessage(
      {
        type: 'relic:frame-mark-hover',
        id,
        ...(rect === undefined ? {} : { rect }),
      },
      '*'
    );
  });
  mark.addEventListener('mouseleave', () => {
    doc.defaultView?.parent?.postMessage(
      { type: 'relic:frame-mark-hover', id: null },
      '*'
    );
  });
}

/**
 * Wrap an occurrence of a text quote in the frame DOM with a mark element.
 *
 * Uses `document.createElement('mark')` and DOM text node splitting.
 * Never uses `innerHTML`, ensuring author markup or hostile quote text
 * cannot inject executable HTML.
 */
export function wrapFrameQuote(
  root: HTMLElement,
  exact: string,
  prefix?: string,
  suffix?: string,
  id = ''
): boolean {
  if (exact.length === 0) return false;
  const doc = root.ownerDocument;
  if (!doc) return false;
  ensureFrameStyles(doc);

  const textNodes: Text[] = [];
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = (node as Text).parentElement;
      if (
        parent?.closest(
          'mark.relic-text-mark, script, style, #relic-frame-overlay, [data-relic-page-chrome]'
        )
      ) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let curr = walker.nextNode();
  while (curr !== null) {
    textNodes.push(curr as Text);
    curr = walker.nextNode();
  }
  if (textNodes.length === 0) return false;

  type Candidate = {
    node: Text;
    index: number;
    score: number;
  };
  const candidates: Candidate[] = [];

  for (const node of textNodes) {
    let startPos = 0;
    while (startPos < node.data.length) {
      const index = node.data.indexOf(exact, startPos);
      if (index === -1) break;
      let score = 0;
      if (prefix && prefix.length > 0) {
        const preceding = node.data.slice(0, index);
        if (preceding.endsWith(prefix) || prefix.endsWith(preceding)) {
          score += Math.min(preceding.length, prefix.length);
        }
      }
      if (suffix && suffix.length > 0) {
        const following = node.data.slice(index + exact.length);
        if (following.startsWith(suffix) || suffix.startsWith(following)) {
          score += Math.min(following.length, suffix.length);
        }
      }
      candidates.push({ node, index, score });
      startPos = index + 1;
    }
  }

  if (candidates.length === 0) {
    let fullText = '';
    const spans: { node: Text; start: number; end: number }[] = [];
    for (const node of textNodes) {
      const start = fullText.length;
      fullText += node.data;
      spans.push({ node, start, end: fullText.length });
    }

    const multiCandidates: { start: number; end: number; score: number }[] = [];
    let startPos = 0;
    while (startPos < fullText.length) {
      const idx = fullText.indexOf(exact, startPos);
      if (idx === -1) break;
      let score = 0;
      if (prefix && prefix.length > 0) {
        const preceding = fullText.slice(Math.max(0, idx - prefix.length), idx);
        if (preceding === prefix) score += prefix.length;
      }
      if (suffix && suffix.length > 0) {
        const following = fullText.slice(
          idx + exact.length,
          idx + exact.length + suffix.length
        );
        if (following === suffix) score += suffix.length;
      }
      multiCandidates.push({ start: idx, end: idx + exact.length, score });
      startPos = idx + 1;
    }

    if (multiCandidates.length === 0) return false;

    multiCandidates.sort((a, b) => b.score - a.score);
    const chosen = multiCandidates[0];
    if (!chosen) return false;
    for (const span of spans) {
      if (span.end <= chosen.start || span.start >= chosen.end) continue;
      const nodeStart = Math.max(0, chosen.start - span.start);
      const nodeEnd = Math.min(span.node.data.length, chosen.end - span.start);
      const matchLen = nodeEnd - nodeStart;
      if (matchLen <= 0) continue;

      let target = span.node;
      if (nodeStart > 0) {
        target = target.splitText(nodeStart);
      }
      if (target.data.length > matchLen) {
        target.splitText(matchLen);
      }

      const mark = doc.createElement('mark');
      mark.className = `relic-text-mark${id === 'pending:target' ? ' is-pending' : ''}`;
      mark.dataset.commentId = id;
      target.parentNode?.insertBefore(mark, target);
      mark.appendChild(target);
      wireFrameMark(mark, id, doc);
    }
    return true;
  }

  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best) return false;
  let target = best.node;
  if (best.index > 0) {
    target = target.splitText(best.index);
  }
  if (target.data.length > exact.length) {
    target.splitText(exact.length);
  }

  const mark = doc.createElement('mark');
  mark.className = `relic-text-mark${id === 'pending:target' ? ' is-pending' : ''}`;
  mark.dataset.commentId = id;
  target.parentNode?.insertBefore(mark, target);
  mark.appendChild(target);
  wireFrameMark(mark, id, doc);
  return true;
}

export function unwrapFrameQuotes(root: HTMLElement, id?: string): void {
  const selector =
    id !== undefined
      ? `mark.relic-text-mark[data-comment-id="${id}"]`
      : 'mark.relic-text-mark';
  for (const mark of Array.from(root.querySelectorAll(selector))) {
    const parent = mark.parentNode;
    if (parent === null) continue;
    while (mark.firstChild !== null) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
    parent.normalize();
  }
}

/** The scrolling document's size in pixels, or undefined before it has one. */
function documentSize(
  doc: Document
): { readonly width: number; readonly height: number } | undefined {
  const width = Math.max(
    doc.documentElement.scrollWidth,
    doc.body?.scrollWidth ?? 0
  );
  const height = Math.max(
    doc.documentElement.scrollHeight,
    doc.body?.scrollHeight ?? 0
  );
  if (width <= 0 || height <= 0) return undefined;
  return { width, height };
}

// Authored elements cannot claim ownership by copying a class or attribute.
const frameOwnedNodes = new WeakSet<Node>();
const frameRegionOverlays = new WeakMap<Document, HTMLElement>();

/** The element a mark is about, recorded at paint so the mark can follow it. */
const markSubjects = new WeakMap<Element, Element>();

function isFrameOwned(node: Node | null): boolean {
  for (let current = node; current; current = current.parentNode) {
    if (frameOwnedNodes.has(current)) return true;
  }
  return false;
}

/**
 * The smallest element under a point of the scrolling document, or undefined
 * when none is. Measured from boxes rather than by hit testing, because a
 * point scrolled out of the viewport has no hit test but still has a box.
 * Overlay nodes are skipped, so a mark never becomes its own subject.
 */
function subjectAt(doc: Document, x: number, y: number): Element | undefined {
  const body = doc.body;
  if (!body || typeof body.getElementsByTagName !== 'function')
    return undefined;
  const scrollX = doc.defaultView?.scrollX ?? 0;
  const scrollY = doc.defaultView?.scrollY ?? 0;
  let best: Element | undefined;
  let bestArea = Number.POSITIVE_INFINITY;
  for (const el of Array.from(body.getElementsByTagName('*'))) {
    if (isFrameOwned(el) || typeof el.getBoundingClientRect !== 'function') {
      continue;
    }
    const box = el.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) continue;
    const left = box.left + scrollX;
    const top = box.top + scrollY;
    if (x < left || x > left + box.width || y < top || y > top + box.height) {
      continue;
    }
    const area = box.width * box.height;
    // Ties go to the later element, which is the deeper one in document order.
    if (area <= bestArea) {
      best = el;
      bestArea = area;
    }
  }
  return best;
}

/**
 * The layer every box and pin is drawn on, sized to the scrolling document,
 * together with that size. Undefined before the document has a body or a
 * size, which is a mark with nowhere to land rather than an error.
 */
function frameOverlay(doc: Document):
  | {
      readonly overlay: HTMLElement;
      readonly docWidth: number;
      readonly docHeight: number;
    }
  | undefined {
  if (!doc.body) return undefined;
  ensureFrameStyles(doc);
  const size = documentSize(doc);
  if (size === undefined) return undefined;

  let overlay = frameRegionOverlays.get(doc);
  if (!overlay || !overlay.isConnected) {
    overlay = doc.createElement('div');
    frameOwnedNodes.add(overlay);
    frameRegionOverlays.set(doc, overlay);
    overlay.id = 'relic-frame-overlay';
    overlay.style.cssText =
      'position: absolute; left: 0; top: 0; pointer-events: none; z-index: 99999;';
    doc.body.appendChild(overlay);
  }
  overlay.style.width = `${size.width}px`;
  overlay.style.height = `${size.height}px`;
  return { overlay, docWidth: size.width, docHeight: size.height };
}

export function paintFrameRegion(
  root: HTMLElement,
  rect: AnchorRect,
  id: string
): HTMLElement | undefined {
  const doc = root.ownerDocument;
  const layer = doc ? frameOverlay(doc) : undefined;
  if (!doc || layer === undefined) return undefined;
  const { overlay, docWidth, docHeight } = layer;
  clearFrameRegions(doc.body, id);

  const div = doc.createElement('div');
  div.className = `relic-region-mark${id === 'pending:target' ? ' is-pending' : ''}`;
  div.dataset.commentId = id;
  div.style.left = `${rect.x * docWidth}px`;
  div.style.top = `${rect.y * docHeight}px`;
  div.style.width = `${rect.w * docWidth}px`;
  div.style.height = `${rect.h * docHeight}px`;

  wireFrameMark(div, id, doc);
  const subject = subjectAt(
    doc,
    (rect.x + rect.w / 2) * docWidth,
    (rect.y + rect.h / 2) * docHeight
  );
  if (subject) markSubjects.set(div, subject);

  overlay.appendChild(div);
  return div;
}

/**
 * Draw a point at a share of the scrolling document.
 *
 * Positioned by share and sized in pixels, so it is the same small marker on
 * a one-screen page and on a document eleven thousand pixels long. Drawing
 * it as a share-sized box is what made a point on a long document a strip
 * hundreds of pixels tall.
 */
export function paintFramePin(
  root: HTMLElement,
  point: { readonly x: number; readonly y: number },
  id: string
): HTMLElement | undefined {
  const doc = root.ownerDocument;
  const layer = doc ? frameOverlay(doc) : undefined;
  if (!doc || layer === undefined) return undefined;
  clearFrameRegions(doc.body, id);

  const pending = id === 'pending:target';
  const pin = doc.createElement('div');
  pin.className = `relic-pin-mark${pending ? ' is-pending' : ''}`;
  pin.dataset.commentId = id;
  pin.style.left = `${point.x * layer.docWidth}px`;
  pin.style.top = `${point.y * layer.docHeight}px`;
  const subject = subjectAt(
    doc,
    point.x * layer.docWidth,
    point.y * layer.docHeight
  );
  if (subject) markSubjects.set(pin, subject);
  // A point nobody has commented on yet has no comment to open.
  if (!pending) wireFrameMark(pin, id, doc);

  layer.overlay.appendChild(pin);
  return pin;
}

/**
 * How far, in the frame's own pixels, a pressed pointer travels before the
 * gesture is a drag rather than a click, and the smallest side a dragged box
 * keeps.
 *
 * Pixels and never a share of the document. A share of an eleven-thousand
 * pixel document is tens of pixels, and measuring it that way turned every
 * drag across a single line of text into a point.
 */
export const FRAME_DRAG_MIN_PX = 4;

export type FrameGesture =
  | { readonly kind: 'point'; readonly x: number; readonly y: number }
  | { readonly kind: 'region'; readonly rect: AnchorRect };

/**
 * What a press and a release at two document positions placed, in unit
 * coordinates of the scrolling document.
 *
 * Positions are document pixels (`pageX`/`pageY`), so a mark placed while
 * scrolled stays on the element it was placed on after scrolling elsewhere.
 */
export function frameGestureTarget(
  start: { readonly x: number; readonly y: number },
  end: { readonly x: number; readonly y: number },
  docWidth: number,
  docHeight: number
): FrameGesture | undefined {
  if (!(docWidth > 0) || !(docHeight > 0)) return undefined;
  const clamp = (value: number, size: number): number =>
    Math.min(Math.max(value, 0), size);
  const x0 = clamp(start.x, docWidth);
  const y0 = clamp(start.y, docHeight);
  const x1 = clamp(end.x, docWidth);
  const y1 = clamp(end.y, docHeight);

  if (Math.hypot(x1 - x0, y1 - y0) < FRAME_DRAG_MIN_PX) {
    return { kind: 'point', x: x0 / docWidth, y: y0 / docHeight };
  }

  // A flat drag along a line of text is still a box the reader drew, so its
  // thin side is widened to the minimum rather than the drag thrown away.
  const width = Math.min(
    Math.max(Math.abs(x1 - x0), FRAME_DRAG_MIN_PX),
    docWidth
  );
  const height = Math.min(
    Math.max(Math.abs(y1 - y0), FRAME_DRAG_MIN_PX),
    docHeight
  );
  const x = Math.min(x0, x1, docWidth - width) / docWidth;
  const y = Math.min(y0, y1, docHeight - height) / docHeight;
  // Clamped again in unit space: the format refuses a box whose far edge
  // passes 1, and dividing back out of pixels can overshoot by a rounding
  // error.
  return {
    kind: 'region',
    rect: {
      x,
      y,
      w: Math.min(width / docWidth, 1 - x),
      h: Math.min(height / docHeight, 1 - y),
    },
  };
}

export function clearFrameRegions(root: HTMLElement, id?: string): void {
  const overlay = frameRegionOverlays.get(root.ownerDocument);
  if (!overlay) return;
  if (id !== undefined) {
    for (const el of Array.from(
      overlay.querySelectorAll(`[data-comment-id="${id}"]`)
    )) {
      el.remove();
    }
  } else {
    overlay.replaceChildren();
  }
}

/**
 * Setup pointer, selection, and mark manipulation listeners inside the frame.
 */
/** How far down its travel the document in a window sits, or null when it cannot move. */
export function documentScrollFraction(
  doc: Document,
  win: Window
): number | null {
  const el = doc.scrollingElement ?? doc.documentElement;
  if (!el) return null;
  const scrollHeight = Math.max(
    el.scrollHeight ?? 0,
    doc.body?.scrollHeight ?? 0
  );
  const clientHeight = win.innerHeight || el.clientHeight || 0;
  const travel = scrollHeight - clientHeight;
  if (!(travel > 0)) return null;
  const scrollTop = win.scrollY || el.scrollTop || doc.body?.scrollTop || 0;
  const clamped = Math.min(Math.max(scrollTop, 0), travel);
  return clamped / travel;
}

/** Put the document in a window at a fraction of its travel. */
function documentScrollTop(doc: Document, win: Window): number {
  const el = doc.scrollingElement ?? doc.documentElement;
  return win.scrollY || el?.scrollTop || doc.body?.scrollTop || 0;
}

function applyDocumentScrollTop(
  doc: Document,
  win: Window,
  target: number
): void {
  const el = doc.scrollingElement ?? doc.documentElement;
  if (!el) return;
  const scrollHeight = Math.max(
    el.scrollHeight ?? 0,
    doc.body?.scrollHeight ?? 0
  );
  const clientHeight = win.innerHeight || el.clientHeight || 0;
  const travel = Math.max(scrollHeight - clientHeight, 0);
  const bounded = Math.round(Math.min(Math.max(target, 0), travel));
  const current = documentScrollTop(doc, win);
  if (Math.abs(current - bounded) <= 1) return;
  if (typeof win.scrollTo === 'function') {
    try {
      win.scrollTo({ top: bounded, behavior: 'instant' as ScrollBehavior });
    } catch {
      win.scrollTo(0, bounded);
    }
  }
  if (el.scrollTop !== bounded) el.scrollTop = bounded;
  if (doc.body && doc.body.scrollTop !== bounded) doc.body.scrollTop = bounded;
}

/** The frame's exact paired reference plus the proportional fallback. */
export function documentScrollPosition(
  doc: Document,
  win: Window
): ScrollPosition | null {
  const fraction = documentScrollFraction(doc, win);
  if (fraction === null) return null;
  const landmark = nearestScrollLandmark(doc);
  return {
    fraction,
    ...(landmark === undefined ? {} : { landmark }),
  };
}

/** Put a document at a paired mark when it has one, otherwise by fraction. */
export function applyDocumentScrollPosition(
  doc: Document,
  win: Window,
  position: ScrollPosition
): void {
  if (position.landmark !== undefined) {
    const delta = landmarkScrollDelta(doc, position.landmark);
    if (delta !== null) {
      const el = doc.scrollingElement ?? doc.documentElement;
      const scrollHeight = Math.max(
        el?.scrollHeight ?? 0,
        doc.body?.scrollHeight ?? 0
      );
      const clientHeight = win.innerHeight || el?.clientHeight || 0;
      const travel = Math.max(scrollHeight - clientHeight, 0);
      const exactTarget = documentScrollTop(doc, win) + delta;
      if (exactTarget >= 0 && exactTarget <= travel) {
        applyDocumentScrollTop(doc, win, exactTarget);
        return;
      }
    }
  }
  applyDocumentScrollFraction(doc, win, position.fraction);
}

export function applyDocumentScrollFraction(
  doc: Document,
  win: Window,
  fraction: number
): void {
  const el = doc.scrollingElement ?? doc.documentElement;
  if (!el) return;
  const scrollHeight = Math.max(
    el.scrollHeight ?? 0,
    doc.body?.scrollHeight ?? 0
  );
  const clientHeight = win.innerHeight || el.clientHeight || 0;
  const travel = scrollHeight - clientHeight;
  if (!(travel > 0)) return;
  const bounded = Math.min(Math.max(fraction, 0), 1);
  applyDocumentScrollTop(doc, win, bounded * travel);
}

export interface ImageIdentitySource {
  readonly settled: Promise<void>;
  digest(img: HTMLImageElement): Promise<string>;
}

export function createImageIdentitySource(): {
  readonly source: ImageIdentitySource;
  readonly hooks: DocumentRenderHooks;
  seal(): void;
} {
  const identities = new Map<string, Promise<string>>();
  let registered = false;
  let sealed = false;
  const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
  const hooks: DocumentRenderHooks = {
    registerImageIdentities(entries) {
      if (registered || sealed) return;
      registered = true;
      for (const [url, identity] of entries) {
        const digest = Promise.resolve(identity);
        // A digest may fail before an image is inspected.
        void digest.catch(() => {});
        identities.set(url, digest);
      }
    },
  };
  return {
    source: {
      settled,
      async digest(img) {
        await settled;
        const url = img.getAttribute('src');
        const parent = img.parentElement;
        if (
          !url?.startsWith('blob:') ||
          img.hasAttribute('srcset') ||
          img.hasAttribute('sizes') ||
          (parent?.tagName.toLowerCase() === 'picture' &&
            Array.from(parent.children).some(
              (child) => child.tagName.toLowerCase() === 'source'
            ))
        ) {
          throw new Error('Image has no stable identity');
        }
        const identity = identities.get(url);
        if (!identity) throw new Error('Image has no stable identity');
        const digest = await identity;
        if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest))
          throw new Error('Invalid image identity');
        return digest;
      },
    },
    hooks,
    seal() {
      if (sealed) return;
      sealed = true;
      settle();
    },
  };
}

type ImagePath = readonly { readonly tag: string; readonly index: number }[];
type ImageFrameMark = {
  readonly id: string;
  readonly kind: 'image';
  readonly path: ImagePath;
  readonly source_sha256: string;
  readonly requestId: number;
};

/**
 * Font Awesome Pro 7.3.1 "comment" and "comment-plus" (solid).
 * Obtained from the configured bcb2ad36f1 Pro kit's v7.3.1/svgs/solid assets.
 * Inline because this frame makes no remote requests under its closed CSP.
 * https://fontawesome.com License https://fontawesome.com/license
 * (Commercial License) Copyright 2026 Fonticons, Inc.
 */
const COMMENT_PLUS_PATH =
  'M256 480c141.4 0 256-107.5 256-240S397.4 0 256 0 0 107.5 0 240c0 54.3 19.2 104.3 51.6 144.5L2.8 476.8c-4.8 9-3.3 20 3.6 27.5s17.8 9.8 27.1 5.8l118.4-50.7C183.7 472.6 218.9 480 256 480zm0-336c13.3 0 24 10.7 24 24l0 48 48 0c13.3 0 24 10.7 24 24s-10.7 24-24 24l-48 0 0 48c0 13.3-10.7 24-24 24s-24-10.7-24-24l0-48-48 0c-13.3 0-24-10.7-24-24s10.7-24 24-24l48 0 0-48c0-13.3 10.7-24 24-24z';
const COMMENT_PATH =
  'M512 240c0 132.5-114.6 240-256 240-37.1 0-72.3-7.4-104.1-20.7L33.5 510.1c-9.4 4-20.2 1.7-27.1-5.8S-2 485.8 2.8 476.8l48.8-92.2C19.2 344.3 0 294.3 0 240 0 107.5 114.6 0 256 0S512 107.5 512 240z';

function imageCommentIcon(doc: Document, add = false): SVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 512 512');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.appendChild(
    doc.createComment(
      '! Font Awesome Pro 7.3.1 by @fontawesome - https://fontawesome.com License - https://fontawesome.com/license (Commercial License) Copyright 2026 Fonticons, Inc.'
    )
  );
  const path = doc.createElementNS(ns, 'path');
  path.setAttribute('d', add ? COMMENT_PLUS_PATH : COMMENT_PATH);
  svg.appendChild(path);
  return svg;
}

function setupImageMarks(
  doc: Document,
  win: Window,
  post: (msg: object) => void,
  tracked: () => string | null,
  enabled: boolean,
  inParent: () => boolean,
  identitySource?: ImageIdentitySource
) {
  type Entry = {
    mark: ImageFrameMark;
    badge?: HTMLButtonElement;
    outline?: HTMLElement;
    image?: HTMLImageElement;
    declaration?: string;
    serial: number;
    reported?: string;
  };
  const entries = new Map<string, Entry>();
  const controls = new Map<HTMLImageElement, HTMLButtonElement>();
  const rows = new Map<HTMLImageElement, HTMLElement>();
  const hashes = new WeakMap<
    HTMLImageElement,
    { source: string; hash: Promise<string> }
  >();
  type IdentityState = {
    declaration: string;
    status: 'pending' | 'ready' | 'unavailable';
  };
  const imageIdentities = new WeakMap<HTMLImageElement, IdentityState>();
  let identitySettled = identitySource === undefined;
  let layer: HTMLElement | undefined;
  let scheduled = false;
  let serial = 0;
  const pairedIds = new Set<string>();
  let resizeObserver: ResizeObserver | undefined;
  let disposed = false;
  let activeId: string | null = null;
  let quietIds = new Set<string>();
  let mutationObserver: MutationObserver | undefined;

  const isOwned = (node: Node | null): boolean => {
    while (node) {
      if (frameOwnedNodes.has(node)) return true;
      node = node.parentNode;
    }
    return false;
  };
  const source = (img: HTMLImageElement): string =>
    JSON.stringify([
      img.getAttribute('src'),
      img.getAttribute('srcset'),
      img.getAttribute('sizes'),
      img.parentElement?.tagName.toLowerCase() === 'picture'
        ? Array.from(img.parentElement.children)
            .filter((el) => el.tagName.toLowerCase() === 'source')
            .map((el) => [
              el.getAttribute('srcset'),
              el.getAttribute('sizes'),
              el.getAttribute('media'),
              el.getAttribute('type'),
            ])
        : [],
    ]);
  const fingerprint = (img: HTMLImageElement): Promise<string> => {
    if (identitySource) return identitySource.digest(img);
    const value = source(img);
    const cached = hashes.get(img);
    if (cached?.source === value) return cached.hash;
    const hash = Promise.resolve()
      .then(() =>
        win.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
      )
      .then((bytes) =>
        Array.from(new Uint8Array(bytes), (byte) =>
          byte.toString(16).padStart(2, '0')
        ).join('')
      );
    hashes.set(img, { source: value, hash });
    return hash;
  };
  const hasInvalidTagCharacter = (tag: string): boolean => {
    for (const character of tag) {
      const code = character.charCodeAt(0);
      if (code <= 31 || code === 127 || /[\s<>/]/u.test(character)) return true;
    }
    return false;
  };
  const pathFor = (img: HTMLImageElement): ImagePath | undefined => {
    const path: { tag: string; index: number }[] = [];
    let node: Element | null = img;
    while (node && node !== doc.body) {
      const parent: Element | null = node.parentElement;
      const tag = node.tagName.toLowerCase();
      if (
        !parent ||
        isOwned(node) ||
        tag.length === 0 ||
        tag.length > 64 ||
        hasInvalidTagCharacter(tag)
      )
        return undefined;
      let index = 0;
      for (const sibling of Array.from(parent.children)) {
        if (sibling === node) break;
        if (!isOwned(sibling) && sibling.tagName.toLowerCase() === tag) index++;
      }
      path.unshift({ tag, index });
      if (path.length > 64 || index > 0xffffffff) return undefined;
      node = parent;
    }
    return node === doc.body ? path : undefined;
  };
  const resolve = (path: ImagePath): HTMLImageElement | undefined => {
    let node: Element | null = doc.body;
    if (!node || !Array.isArray(path) || path.length === 0 || path.length > 64)
      return undefined;
    for (const step of path) {
      if (
        !step ||
        typeof step.tag !== 'string' ||
        step.tag.length === 0 ||
        step.tag.length > 64 ||
        step.tag !== step.tag.toLowerCase() ||
        hasInvalidTagCharacter(step.tag) ||
        !Number.isInteger(step.index) ||
        step.index < 0 ||
        step.index > 0xffffffff
      )
        return undefined;
      const matches: Element[] = Array.from(node.children).filter(
        (el) => !isOwned(el) && el.tagName.toLowerCase() === step.tag
      );
      node = matches[step.index] ?? null;
      if (!node) return undefined;
    }
    return node.tagName.toLowerCase() === 'img'
      ? (node as HTMLImageElement)
      : undefined;
  };
  const visible = (img: HTMLImageElement): FrameRect | undefined => {
    if (!inParent()) return undefined;
    // A closed details keeps its image's box, so the box alone says nothing.
    if (!isRendered(img)) return undefined;
    if (
      !img.isConnected ||
      !img.complete ||
      img.naturalWidth === 0 ||
      isOwned(img)
    )
      return undefined;
    const rect = markFrameRect(img);
    if (!rect || rect.width <= 0 || rect.height <= 0) return undefined;
    let left = Math.max(rect.left, 0);
    let top = Math.max(rect.top, 0);
    let right = Math.min(rect.left + rect.width, win.innerWidth);
    let bottom = Math.min(rect.top + rect.height, win.innerHeight);
    for (let node: Element | null = img; node; node = node.parentElement) {
      const style = win.getComputedStyle(node);
      if (
        style.display === 'none' ||
        style.visibility !== 'visible' ||
        Number(style.opacity) === 0
      )
        return undefined;
      // Root overflow, and body overflow propagated to a visible root, clip
      // to the viewport already intersected above.
      if (node === img || node === doc.documentElement) continue;
      if (node === doc.body) {
        const rootStyle = win.getComputedStyle(doc.documentElement);
        if (
          rootStyle.overflowX === 'visible' &&
          rootStyle.overflowY === 'visible'
        )
          continue;
      }
      const clipX = /^(hidden|clip|scroll|auto)$/.test(style.overflowX);
      const clipY = /^(hidden|clip|scroll|auto)$/.test(style.overflowY);
      if (!clipX && !clipY) continue;
      const box = markFrameRect(node);
      if (!box) return undefined;
      const element = node as HTMLElement;
      const scaleX = element.offsetWidth ? box.width / element.offsetWidth : 1;
      const scaleY = element.offsetHeight
        ? box.height / element.offsetHeight
        : 1;
      if (clipX) {
        const edge = box.left + element.clientLeft * scaleX;
        left = Math.max(left, edge);
        right = Math.min(right, edge + element.clientWidth * scaleX);
      }
      if (clipY) {
        const edge = box.top + element.clientTop * scaleY;
        top = Math.max(top, edge);
        bottom = Math.min(bottom, edge + element.clientHeight * scaleY);
      }
    }
    return right > left && bottom > top
      ? { left, top, width: right - left, height: bottom - top }
      : undefined;
  };
  const getLayer = (): HTMLElement | undefined => {
    if (!doc.body) return undefined;
    if (layer?.isConnected) return layer;
    if (layer) {
      for (const image of controls.keys()) resizeObserver?.unobserve(image);
      controls.clear();
      rows.clear();
      for (const entry of entries.values()) remove(entry);
    }
    ensureFrameStyles(doc);
    layer = doc.createElement('div');
    frameOwnedNodes.add(layer);
    layer.className = 'relic-image-layer';
    // The comparison snapshot walks body; keep shim UI outside authored content.
    doc.documentElement.appendChild(layer);
    return layer;
  };
  const remove = (entry: Entry): void => {
    const image = entry.image;
    entry.badge?.remove();
    entry.outline?.remove();
    delete entry.badge;
    delete entry.outline;
    delete entry.image;
    delete entry.declaration;
    if (image) layoutRow(image);
  };

  /**
   * Not drawn is not the same as not placeable. The image is still in the
   * document and its mark returns when it is shown again, so the parent is
   * told why, once, rather than told the image is unavailable.
   */
  const reportConcealed = (
    entry: Entry,
    mark: ImageFrameMark,
    img: HTMLImageElement
  ): void => {
    const concealment: Concealment = isRendered(img) ? 'offscreen' : 'hidden';
    const key = `concealed:${concealment}`;
    if (entry.reported === key) return;
    entry.reported = key;
    post({
      type: 'relic:frame-image-placement',
      id: mark.id,
      requestId: mark.requestId,
      status: 'concealed',
      concealment,
    });
  };
  const CONTROL_SIZE = 28;
  const ROW_GAP = 10;
  const ROW_PADDING = 6;
  // One row, never a wrapped stack of dots. Overflow remains scrollable and
  // keyboard focus scrolls each full-size button into view. Small/clipped
  // images borrow viewport space rather than squeezing circles into ovals.
  const layoutRow = (img: HTMLImageElement): void => {
    const row = rows.get(img);
    const rect = visible(img);
    if (!row) return;
    row.hidden = !rect;
    if (!rect) return;
    const count = row.children.length;
    const fullWidth =
      count * CONTROL_SIZE + (count - 1) * ROW_GAP + ROW_PADDING * 2;
    const width = Math.min(fullWidth, Math.max(rect.width, 78), win.innerWidth);
    const roomy = rect.width >= 56 && rect.height >= 56;
    const right =
      rect.left + rect.width + (roomy ? -8 : CONTROL_SIZE / 2) + ROW_PADDING;
    const top = rect.top + (roomy ? 8 : -CONTROL_SIZE / 2) - ROW_PADDING;
    row.style.width = `${width}px`;
    row.style.left = `${Math.max(0, Math.min(right - width, win.innerWidth - width))}px`;
    row.style.top = `${Math.max(0, Math.min(top, win.innerHeight - 56))}px`;
    row.classList.toggle('has-marks', count > 1);
    row.style.setProperty('scroll-padding-inline', `${ROW_PADDING}px`);
  };
  const revealButton = (row: HTMLElement, button: HTMLElement): void => {
    const box = button.getBoundingClientRect();
    const viewport = row.getBoundingClientRect();
    if (box.left < viewport.left + ROW_PADDING)
      row.scrollLeft -= viewport.left + ROW_PADDING - box.left;
    else if (box.right > viewport.right - ROW_PADDING)
      row.scrollLeft += box.right - viewport.right + ROW_PADDING;
  };
  const revealBadge = (entry: Entry): void => {
    const row = entry.image && rows.get(entry.image);
    if (row && entry.badge) revealButton(row, entry.badge);
  };
  const reportRows = (): void => {
    if (disposed) return;
    for (const entry of entries.values()) {
      if (
        !entry.badge ||
        !entry.image ||
        entry.declaration !== source(entry.image) ||
        (identitySource !== undefined && !visible(entry.image))
      )
        continue;
      const row = rows.get(entry.image);
      const box = markFrameRect(entry.badge);
      const clip = row && markFrameRect(row);
      if (!box || !clip || row?.hidden) continue;
      const id = entry.mark.id;
      if (
        box.left < clip.left + ROW_PADDING - 0.5 ||
        box.left + box.width > clip.left + clip.width - ROW_PADDING + 0.5
      ) {
        if (entry.reported !== 'concealed:offscreen') {
          entry.reported = 'concealed:offscreen';
          post({
            type: 'relic:frame-image-placement',
            id,
            requestId: entry.mark.requestId,
            status: 'concealed',
            concealment: 'offscreen',
          });
        }
        continue;
      }
      entry.reported = 'placed';
      post({
        type: 'relic:frame-image-placement',
        id,
        requestId: entry.mark.requestId,
        status: 'placed',
        rect: box,
      });
      if (tracked() === id)
        post({ type: 'relic:frame-mark-rect', id, rect: box });
    }
  };
  let rowReportScheduled = false;
  const scheduleRowReport = (): void => {
    if (rowReportScheduled) return;
    rowReportScheduled = true;
    queueMicrotask(() => {
      rowReportScheduled = false;
      if (!disposed) reportRows();
    });
  };
  // The control only appears while the pointer is over its image (or the
  // control itself). Without a hover-capable pointer there is nothing to
  // reveal it with, so it stays visible there.
  let pointer: { x: number; y: number } | undefined;
  const updateHover = (): void => {
    const always = win.matchMedia?.('(hover: none)').matches ?? false;
    let target: HTMLImageElement | undefined;
    let targetArea = Number.POSITIVE_INFINITY;
    if (pointer && !always) {
      const { x, y } = pointer;
      const inside = (r: {
        left: number;
        top: number;
        width: number;
        height: number;
      }): boolean =>
        x >= r.left &&
        x <= r.left + r.width &&
        y >= r.top &&
        y <= r.top + r.height;
      for (const [img, button] of controls) {
        if (button.hidden) continue;
        const rect = visible(img);
        const box = (rows.get(img) ?? button).getBoundingClientRect();
        if (!(rect && inside(rect)) && !inside(box)) continue;
        const area = rect ? rect.width * rect.height : 0;
        if (area <= targetArea) {
          target = img;
          targetArea = area;
        }
      }
    }
    for (const [img, button] of controls)
      button.classList.toggle('is-shown', always || img === target);
  };
  const onPointerMove = (event: Event): void => {
    const { clientX, clientY } = event as PointerEvent;
    pointer = { x: clientX, y: clientY };
    updateHover();
  };
  // `mouseout` with no related target is the pointer leaving the frame.
  const onPointerLeave = (event: Event): void => {
    if ((event as MouseEvent).relatedTarget !== null) return;
    pointer = undefined;
    updateHover();
  };
  const schedule = (): void => {
    if (!enabled) return;
    if (disposed) return;
    if (scheduled) return;
    scheduled = true;
    const run = (): void => {
      scheduled = false;
      if (!disposed) refresh();
    };
    if (typeof win.requestAnimationFrame === 'function')
      win.requestAnimationFrame(run);
    else setTimeout(run, 0);
  };
  const identify = (img: HTMLImageElement): IdentityState => {
    const declaration = source(img);
    const cached = imageIdentities.get(img);
    if (cached?.declaration === declaration) return cached;
    const state: IdentityState = { declaration, status: 'pending' };
    imageIdentities.set(img, state);
    void fingerprint(img).then(
      () => {
        if (disposed || imageIdentities.get(img) !== state) return;
        if (source(img) !== declaration) imageIdentities.delete(img);
        else state.status = 'ready';
        schedule();
      },
      () => {
        if (disposed || imageIdentities.get(img) !== state) return;
        if (source(img) !== declaration) imageIdentities.delete(img);
        else state.status = 'unavailable';
        schedule();
      }
    );
    return state;
  };
  const dropControl = (img: HTMLImageElement): void => {
    rows.get(img)?.remove();
    rows.delete(img);
    controls.delete(img);
    resizeObserver?.unobserve(img);
  };
  const refresh = (): void => {
    if (!identitySettled) return;
    const host = getLayer();
    if (!host || !doc.body) return;
    const images = Array.from(doc.body.querySelectorAll('img')).filter(
      (img) => !isOwned(img)
    );
    const live = new Set(images);
    for (const img of controls.keys()) {
      if (!live.has(img)) dropControl(img);
    }
    for (const img of images) {
      if (
        identitySource &&
        (identify(img).status !== 'ready' ||
          (img.complete && img.naturalWidth === 0))
      ) {
        dropControl(img);
        continue;
      }
      let button = controls.get(img);
      if (!button) {
        button = doc.createElement('button');
        button.type = 'button';
        button.className = 'relic-image-control';
        button.setAttribute('aria-label', 'Comment on image');
        button.appendChild(imageCommentIcon(doc, true));
        const row = doc.createElement('div');
        row.className = 'relic-image-row';
        row.appendChild(button);
        row.addEventListener('scroll', reportRows);
        button.addEventListener('focus', () => {
          revealButton(row, button!);
          reportRows();
        });
        rows.set(img, row);
        host.appendChild(row);
        controls.set(img, button);
        resizeObserver?.observe(img);
        const control = button;
        button.addEventListener('click', (event) => {
          event.stopPropagation();
          if (!event.isTrusted) return;
          const path = pathFor(img);
          const before = source(img);
          if (!path || !visible(img)) return;
          void fingerprint(img)
            .then((digest) => {
              const anchor = {
                kind: 'image' as const,
                path,
                source_sha256: digest,
              };
              const box = markFrameRect(control);
              if (
                disposed ||
                !box ||
                !visible(img) ||
                source(img) !== before ||
                resolve(path) !== img ||
                new TextEncoder().encode(JSON.stringify(anchor)).length > 1536
              )
                return;
              post({ type: 'relic:frame-image', anchor, box });
            })
            .catch(() => {});
        });
      }
      const rect = visible(img);
      button.hidden = !rect;
      layoutRow(img);
    }
    updateHover();
    for (const entry of entries.values()) {
      const mark = entry.mark;
      const generation = ++entry.serial;
      const img = resolve(mark.path);
      const rect = img && visible(img);
      const declaration = img && source(img);
      if (
        !img ||
        !declaration ||
        !/^[0-9a-f]{64}$/.test(mark.source_sha256) ||
        new TextEncoder().encode(
          JSON.stringify({
            kind: 'image',
            path: mark.path,
            source_sha256: mark.source_sha256,
          })
        ).length > 1536
      ) {
        remove(entry);
        post({
          type: 'relic:frame-image-placement',
          id: mark.id,
          requestId: mark.requestId,
          status: 'unavailable',
        });
        continue;
      }
      if (identitySource) {
        const identity = identify(img);
        if (identity.status === 'pending') {
          remove(entry);
          continue;
        }
        if (
          identity.status === 'unavailable' ||
          (img.complete && img.naturalWidth === 0)
        ) {
          remove(entry);
          post({
            type: 'relic:frame-image-placement',
            id: mark.id,
            requestId: mark.requestId,
            status: 'unavailable',
          });
          continue;
        }
      }
      if (!rect) {
        // Not drawn is not the same as not placeable: the image is still in the
        // document, so the parent is told why rather than told it is gone.
        remove(entry);
        reportConcealed(entry, mark, img);
        continue;
      }
      if (
        entry.badge &&
        (entry.image !== img || entry.declaration !== declaration)
      )
        remove(entry);
      void fingerprint(img)
        .then((digest) => {
          if (
            disposed ||
            entries.get(mark.id) !== entry ||
            entry.serial !== generation
          )
            return;
          const currentRect = visible(img);
          if (
            digest !== mark.source_sha256 ||
            source(img) !== declaration ||
            resolve(mark.path) !== img
          ) {
            remove(entry);
            post({
              type: 'relic:frame-image-placement',
              id: mark.id,
              requestId: mark.requestId,
              status: 'unavailable',
            });
            return;
          }
          if (!currentRect) {
            remove(entry);
            reportConcealed(entry, mark, img);
            return;
          }
          const created = !entry.badge;
          if (!entry.badge) {
            entry.outline = doc.createElement('div');
            entry.outline.className = 'relic-image-outline';
            host.appendChild(entry.outline);
            entry.badge = doc.createElement('button');
            entry.badge.type = 'button';
            entry.badge.className = 'relic-image-mark';
            entry.badge.dataset.commentId = mark.id;
            entry.badge.setAttribute('aria-label', 'Open image comment');
            entry.badge.appendChild(imageCommentIcon(doc));
            if (mark.id === 'pending:target') {
              entry.badge.classList.add('is-pending');
              entry.badge.disabled = true;
            }
            entry.badge.classList.toggle('is-active', mark.id === activeId);
            entry.badge.classList.toggle('is-paired', pairedIds.has(mark.id));
            entry.badge.classList.toggle('is-resolved', quietIds.has(mark.id));
            rows.get(img)?.insertBefore(entry.badge, controls.get(img) ?? null);
            wireFrameMark(entry.badge, mark.id, doc);
            entry.badge.addEventListener('focus', () => {
              revealBadge(entry);
              reportRows();
            });
          }
          entry.image = img;
          entry.declaration = declaration;
          Object.assign(entry.outline!.style, {
            left: `${currentRect.left}px`,
            top: `${currentRect.top}px`,
            width: `${currentRect.width}px`,
            height: `${currentRect.height}px`,
          });
          layoutRow(img);
          if (created) {
            // Keep the add control and newly created/pending comment visible.
            const row = rows.get(img);
            if (row) row.scrollLeft = row.scrollWidth;
          }
          if (created && (mark.id === activeId || mark.id === tracked()))
            revealBadge(entry);
          scheduleRowReport();
        })
        .catch(() => {
          if (
            disposed ||
            entries.get(mark.id) !== entry ||
            entry.serial !== generation
          )
            return;
          remove(entry);
          post({
            type: 'relic:frame-image-placement',
            id: mark.id,
            requestId: mark.requestId,
            status: 'unavailable',
          });
        });
    }
  };
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(schedule);
    if (doc.documentElement) resizeObserver.observe(doc.documentElement);
  }
  if (typeof MutationObserver !== 'undefined' && doc.nodeType === 9) {
    mutationObserver = new MutationObserver((records) => {
      if (
        records.some(
          (record) =>
            !isOwned(record.target) &&
            (record.type !== 'childList' ||
              Array.from(record.addedNodes).some((node) => !isOwned(node)) ||
              Array.from(record.removedNodes).some(
                (node) => node === layer || !isOwned(node)
              ))
        )
      )
        schedule();
    });
    mutationObserver.observe(doc, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
  }
  doc.addEventListener('pointermove', onPointerMove, true);
  doc.addEventListener('mouseout', onPointerLeave);
  doc.addEventListener('load', schedule, true);
  doc.addEventListener('error', schedule, true);
  doc.addEventListener('scroll', schedule, true);
  doc.addEventListener('DOMContentLoaded', schedule);
  win.addEventListener?.('resize', schedule);
  win.addEventListener?.('scroll', schedule, { passive: true });
  if (identitySource) {
    void identitySource.settled.then(() => {
      if (disposed) return;
      identitySettled = true;
      schedule();
    });
  }
  schedule();
  return {
    dispose(): void {
      disposed = true;
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
      doc.removeEventListener('pointermove', onPointerMove, true);
      doc.removeEventListener('mouseout', onPointerLeave);
      doc.removeEventListener('load', schedule, true);
      doc.removeEventListener('error', schedule, true);
      doc.removeEventListener('scroll', schedule, true);
      doc.removeEventListener('DOMContentLoaded', schedule);
      win.removeEventListener?.('resize', schedule);
      win.removeEventListener?.('scroll', schedule);
      entries.clear();
      controls.clear();
      rows.clear();
      layer?.remove();
    },
    active(id: string | null): void {
      activeId = id;
      for (const entry of entries.values())
        entry.badge?.classList.toggle('is-active', entry.mark.id === id);
      const entry = id && entries.get(id);
      if (entry) revealBadge(entry);
      reportRows();
    },
    rect(id: string): FrameMarkRectMessage | undefined {
      const entry = entries.get(id);
      if (!entry) return undefined;
      const message = { type: 'relic:frame-mark-rect' as const, id };
      if (
        !entry.badge ||
        !entry.image ||
        entry.declaration !== source(entry.image)
      )
        return message;
      const row = rows.get(entry.image);
      const box = markFrameRect(entry.badge);
      const clip = row && markFrameRect(row);
      if (!visible(entry.image) || !box || !clip || row?.hidden)
        return {
          ...message,
          concealed: isRendered(entry.image) ? 'offscreen' : 'hidden',
        };
      if (
        box.left < clip.left + ROW_PADDING - 0.5 ||
        box.left + box.width > clip.left + clip.width - ROW_PADDING + 0.5
      )
        return { ...message, concealed: 'offscreen' };
      return { ...message, rect: box };
    },
    repaint(): void {
      if (!enabled || disposed) return;
      refresh();
    },
    quiet(ids: readonly string[]): void {
      quietIds = new Set(ids);
      for (const entry of entries.values())
        entry.badge?.classList.toggle(
          'is-resolved',
          quietIds.has(entry.mark.id)
        );
    },
    pair(id: string, active: boolean): void {
      if (active) pairedIds.add(id);
      else pairedIds.delete(id);
      entries.get(id)?.badge?.classList.toggle('is-paired', active);
    },
    paint(mark: ImageFrameMark): void {
      if (!enabled) {
        post({
          type: 'relic:frame-image-placement',
          id: mark.id,
          requestId: mark.requestId,
          status: 'unavailable',
        });
        return;
      }
      const old = entries.get(mark.id);
      if (old) remove(old);
      entries.set(mark.id, { mark, serial: ++serial });
      schedule();
    },
    clear(id: string): void {
      const entry = entries.get(id);
      if (entry) {
        remove(entry);
        entries.delete(id);
      }
      schedule();
    },
    clearAll(): void {
      for (const entry of entries.values()) remove(entry);
      entries.clear();
      schedule();
    },
    reveal(id: string): boolean {
      const entry = entries.get(id);
      if (!entry) return false;
      const img = resolve(entry.mark.path);
      if (img?.isConnected) {
        const declaration = source(img);
        void fingerprint(img)
          .then((digest) => {
            if (
              disposed ||
              entries.get(id) !== entry ||
              digest !== entry.mark.source_sha256 ||
              source(img) !== declaration ||
              resolve(entry.mark.path) !== img ||
              !img.isConnected
            )
              return;
            img.scrollIntoView({ behavior: 'smooth', block: 'center' });
            revealBadge(entry);
            schedule();
          })
          .catch(() => {});
      }
      schedule();
      return true;
    },
  };
}

export function setupFrameInteraction(
  doc: Document,
  win: Window,
  postOutward: (msg: object) => void,
  imageControlsEnabled = true,
  imageIdentitySource?: ImageIdentitySource
): FrameInteraction {
  let disposed = false;
  const post = (message: object): void => {
    if (!disposed) postOutward(message);
  };
  let armed = false;
  let startX = 0;
  let startY = 0;
  let isDown = false;
  // The box being drawn, shown while the pointer is down so the reader sees
  // what they are about to point at. Never carries a comment id, so nothing
  // that clears, pairs or lights marks can mistake it for one.
  let drawing: HTMLElement | undefined;
  const stopDrawing = (): void => {
    isDown = false;
    drawing?.remove();
    drawing = undefined;
  };
  let suppressScroll = false;
  let scrollResetTimer: number | undefined;
  // True from the moment a nonempty selection is reported until the frame
  // observes it collapse. The cleared message exists for the parent's open
  // popover, so it is sent only on the transition, never on every event
  // that merely happens while nothing is selected.
  let selectionLive = false;
  let trackedId: string | null = null;
  let trackRaf: number | undefined;
  // A mark is drawn only while its thing is rendered and inside the frame's
  // viewport, and only while the parent has the frame in view. The rule lives
  // in mark-visibility.ts. Recomputed once per frame, because a scroll can
  // fire many times in one frame and each change would otherwise repaint.
  let parentVisible = true;
  let concealScheduled = false;
  let concealedIds: ReadonlyMap<string, Concealment> = new Map();
  let trackedConcealment: Concealment | undefined;
  const conceal = (): void => {
    concealScheduled = false;
    if (disposed) return;
    if (!doc.body || typeof doc.body.querySelectorAll !== 'function') return;
    const marks: ConcealableMark[] = [];
    const overlay = frameRegionOverlays.get(doc);
    if (overlay) {
      for (const node of Array.from(
        overlay.querySelectorAll('[data-comment-id]')
      )) {
        marks.push({ node, subject: markSubjects.get(node) ?? node });
      }
    }
    for (const node of Array.from(
      doc.body.querySelectorAll('mark.relic-text-mark[data-comment-id]')
    )) {
      marks.push({ node, subject: node });
    }
    concealedIds = concealMarks(marks, watch, parentVisible);
    const next = trackedId === null ? undefined : concealedIds.get(trackedId);
    if (next !== trackedConcealment) {
      trackedConcealment = next;
      reportTracked();
    }
  };
  const scheduleConceal = (): void => {
    if (disposed || concealScheduled) return;
    concealScheduled = true;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(conceal);
    } else {
      setTimeout(conceal, 0);
    }
  };
  const watch = createScrollportWatch(scheduleConceal);
  const imageMarks = setupImageMarks(
    doc,
    win,
    post,
    () => trackedId,
    imageControlsEnabled,
    () => parentVisible,
    imageIdentitySource
  );

  const reportMarkRect = (
    document: Document,
    id: string
  ): FrameMarkRectMessage => {
    const image = imageMarks.rect(id);
    if (image) return image;
    const concealed = concealedIds.get(id);
    if (concealed !== undefined) {
      return { type: 'relic:frame-mark-rect', id, concealed };
    }
    if (!document.body) {
      return { type: 'relic:frame-mark-rect', id };
    }
    const matching: HTMLElement[] = [];
    for (const el of Array.from(
      document.body.querySelectorAll('[data-comment-id]')
    )) {
      if ((el as HTMLElement).dataset?.commentId === id) {
        matching.push(el as HTMLElement);
      }
    }

    const candidates: { el: HTMLElement; rects: DOMRect[] }[] = [];
    for (const el of matching) {
      let clientRects: DOMRect[] = [];
      try {
        clientRects = Array.from(el.getClientRects?.() ?? []).filter(
          (r) => r.width > 0 || r.height > 0
        );
      } catch {
        clientRects = [];
      }
      if (clientRects.length > 0) {
        candidates.push({ el, rects: clientRects });
      } else {
        try {
          const b = el.getBoundingClientRect?.();
          if (b && (b.width > 0 || b.height > 0)) {
            candidates.push({ el, rects: [b as DOMRect] });
          }
        } catch {
          // ignore
        }
      }
    }

    if (candidates.length === 0) {
      return { type: 'relic:frame-mark-rect', id };
    }

    const isMark = candidates.some((c) => c.el.tagName === 'MARK');
    if (isMark) {
      const allRects: DOMRect[] = [];
      for (const c of candidates) {
        allRects.push(...c.rects);
      }
      const firstRect = allRects[0]!;
      const minLeft = Math.min(...allRects.map((r) => r.left));
      const minTop = Math.min(...allRects.map((r) => r.top));
      const maxRight = Math.max(
        ...allRects.map((r) => r.right ?? r.left + r.width)
      );
      const maxBottom = Math.max(
        ...allRects.map((r) => r.bottom ?? r.top + r.height)
      );
      const unionRect: FrameRect = {
        left: minLeft,
        top: minTop,
        width: maxRight - minLeft,
        height: maxBottom - minTop,
      };
      const first: FrameRect = {
        left: firstRect.left,
        top: firstRect.top,
        width: firstRect.width,
        height: firstRect.height,
      };
      return {
        type: 'relic:frame-mark-rect',
        id,
        rect: unionRect,
        first,
      };
    }

    const firstEl = candidates[0]!.el;
    const b = firstEl.getBoundingClientRect();
    return {
      type: 'relic:frame-mark-rect',
      id,
      rect: {
        left: b.left,
        top: b.top,
        width: b.width,
        height: b.height,
      },
    };
  };

  const reportTracked = (): void => {
    if (trackedId === null) return;
    const report = reportMarkRect(doc, trackedId);
    post(report);
  };

  const scheduleTrackReport = (): void => {
    if (disposed) return;
    scheduleConceal();
    if (trackedId === null) return;
    if (typeof requestAnimationFrame === 'function') {
      if (trackRaf !== undefined) cancelAnimationFrame(trackRaf);
      trackRaf = requestAnimationFrame(() => {
        trackRaf = undefined;
        reportTracked();
      });
    } else {
      reportTracked();
    }
  };
  const readSelection = (): Selection | null => {
    return typeof win.getSelection === 'function'
      ? (win.getSelection() as Selection | null)
      : null;
  };

  const hasLiveSelection = (sel: Selection | null): sel is Selection => {
    return (
      sel !== null &&
      !sel.isCollapsed &&
      sel.rangeCount > 0 &&
      sel.toString().trim().length > 0
    );
  };

  /** Take down the parent's popover exactly once, on the falling edge. */
  const reportSelectionCleared = (): void => {
    if (!selectionLive) return;
    selectionLive = false;
    post({ type: 'relic:frame-selection-cleared' });
  };

  const handleScroll = (): void => {
    if (suppressScroll) return;
    const position = documentScrollPosition(doc, win);
    if (position === null) return;
    post({ type: 'relic:frame-scroll', ...position });
  };

  // Guarded because this function is called with a stub window in the frame
  // interaction tests, which predate scroll syncing and supply only the
  // members they exercise. An unguarded call threw there and took two tests
  // with it, which is the signal that the stub is the contract this function
  // has always had.
  if (typeof win.addEventListener === 'function') {
    win.addEventListener('scroll', handleScroll, { passive: true });
    win.addEventListener('scroll', () => scheduleTrackReport(), {
      passive: true,
    });
    win.addEventListener('resize', () => scheduleTrackReport());
  }
  if (typeof doc.addEventListener === 'function') {
    // Element scrolls and details toggles never reach the window, so they are
    // caught on the way down, at the document.
    doc.addEventListener('scroll', scheduleConceal, true);
    doc.addEventListener('toggle', scheduleConceal, true);
  }
  const markObserver =
    typeof MutationObserver === 'function' && doc.nodeType === 9
      ? new MutationObserver(scheduleConceal)
      : undefined;
  markObserver?.observe(doc, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['class', 'hidden', 'open', 'style'],
  });
  scheduleConceal();
  const requestExternalLink = (event: MouseEvent, rawHref: string | null) => {
    event.preventDefault();
    if (armed || !event.isTrusted) return;
    const href = normaliseFrameExternalLink(rawHref);
    if (href !== undefined) post({ type: 'relic:open-link', href });
  };
  doc.addEventListener('click', (event: MouseEvent) => {
    let node = event.target as Element | null;
    if (node?.nodeType !== 1) node = node?.parentElement ?? null;
    while (node !== null && node.tagName.toLowerCase() !== 'a') {
      node = node.parentElement;
    }
    if (node === null) return;

    // Authored links and reader footnotes share the same pointing-mode gate.
    requestExternalLink(event, node.getAttribute('href'));
  });

  // A selection collapses by more paths than mouseup: clicking elsewhere,
  // a new armed drag, or the parent replacing the document. selectionchange
  // is the one event that covers all of them.
  doc.addEventListener('selectionchange', () => {
    if (hasLiveSelection(readSelection())) return;
    reportSelectionCleared();
  });

  doc.addEventListener('mousedown', (event: MouseEvent) => {
    if (!armed) return;
    // A posted mark is a control: pressing it opens its comment rather than
    // placing a new one on top of it.
    const target = event.target as Element | null;
    if (
      typeof target?.closest === 'function' &&
      target.closest(
        '.relic-region-mark, .relic-pin-mark, .relic-image-row'
      ) !== null
    ) {
      return;
    }
    // Pointing, not selecting. Left to the browser, a drag across text
    // paints a text selection over the box being drawn, which reads as a
    // selection the reader never asked for.
    event.preventDefault?.();
    isDown = true;
    startX = event.pageX;
    startY = event.pageY;
  });

  doc.addEventListener('mousemove', (event: MouseEvent) => {
    if (!armed || !isDown) return;
    // Released outside the frame, where this document never hears the
    // mouseup. The next move with no button down ends the drag.
    if (typeof event.buttons === 'number' && (event.buttons & 1) === 0) {
      stopDrawing();
      return;
    }
    const layer = frameOverlay(doc);
    if (layer === undefined) return;
    const gesture = frameGestureTarget(
      { x: startX, y: startY },
      { x: event.pageX, y: event.pageY },
      layer.docWidth,
      layer.docHeight
    );
    if (gesture?.kind !== 'region') {
      if (drawing !== undefined) drawing.style.display = 'none';
      return;
    }
    // Repainting the marks empties the overlay, and the box with it.
    if (drawing === undefined || drawing.isConnected === false) {
      drawing = doc.createElement('div');
      drawing.className = 'relic-region-mark is-pending is-drawing';
      layer.overlay.appendChild(drawing);
    }
    const { rect } = gesture;
    drawing.style.display = 'block';
    drawing.style.left = `${rect.x * layer.docWidth}px`;
    drawing.style.top = `${rect.y * layer.docHeight}px`;
    drawing.style.width = `${rect.w * layer.docWidth}px`;
    drawing.style.height = `${rect.h * layer.docHeight}px`;
  });

  function handleSelection(): void {
    const sel = readSelection();
    if (!hasLiveSelection(sel)) {
      reportSelectionCleared();
      return;
    }
    const range = sel.getRangeAt(0);
    const hasPageChrome = Boolean(
      doc.querySelector('[data-relic-page-chrome]')
    );
    const rangeText = (part: Range): string => {
      if (!hasPageChrome) return part.toString();
      const fragment = part.cloneContents();
      fragment
        .querySelectorAll('[data-relic-page-chrome]')
        .forEach((node) => node.remove());
      return fragment.textContent ?? '';
    };
    const raw = (hasPageChrome ? rangeText(range) : sel.toString()).trim();
    if (raw.length === 0) {
      reportSelectionCleared();
      return;
    }

    const exact = takeHeadUtf8(raw, COMMENT_ANCHOR_QUOTE_LIMIT_BYTES);
    if (exact.length === 0) {
      reportSelectionCleared();
      return;
    }

    let prefix = '';
    let suffix = '';
    try {
      if (doc.body) {
        const preRange = doc.createRange();
        preRange.selectNodeContents(doc.body);
        preRange.setEnd(range.startContainer, range.startOffset);
        prefix = takeTailUtf8(
          rangeText(preRange),
          COMMENT_ANCHOR_CONTEXT_LIMIT_BYTES
        );

        const postRange = doc.createRange();
        postRange.selectNodeContents(doc.body);
        postRange.setStart(range.endContainer, range.endOffset);
        suffix = takeHeadUtf8(
          rangeText(postRange),
          COMMENT_ANCHOR_CONTEXT_LIMIT_BYTES
        );
      }
    } catch {
      // If range computation throws in an edge-case DOM state, proceed without context
    }

    // Geometry is measured now, while the selection is on screen; guarded
    // because stub ranges in the frame interaction tests carry no box.
    let rect: FrameRect | undefined;
    try {
      const getter = (range as Range).getBoundingClientRect;
      if (typeof getter === 'function') {
        const box = getter.call(range) as {
          left: number;
          top: number;
          width: number;
          height: number;
        };
        if (
          box &&
          [box.left, box.top, box.width, box.height].every(
            (value) => typeof value === 'number' && Number.isFinite(value)
          )
        ) {
          rect = {
            left: box.left,
            top: box.top,
            width: box.width,
            height: box.height,
          };
        }
      }
    } catch {
      // A selection that cannot be measured is still a selection worth
      // aiming a comment at, so proceed without the box.
    }

    // Copy gets the reader's whole selection, capped only at the transport
    // limit the parent's guard enforces. A selection past the cap arrives
    // flagged, so the parent can decline Copy rather than hand back a
    // truncated string without saying so.
    const byteLength = new TextEncoder().encode(raw).length;
    const truncated = byteLength > FRAME_SELECTION_TEXT_LIMIT_BYTES;
    const text = truncated
      ? takeHeadUtf8(raw, FRAME_SELECTION_TEXT_LIMIT_BYTES)
      : raw;

    const message: FrameSelectionMessage = {
      type: 'relic:frame-selection',
      exact,
      ...(prefix.length > 0 ? { prefix } : {}),
      ...(suffix.length > 0 ? { suffix } : {}),
      ...(rect === undefined ? {} : { rect }),
      ...(text.length > 0 ? { text } : {}),
      ...(truncated ? { truncated } : {}),
    };
    selectionLive = true;
    post(message);
  }

  doc.addEventListener('mouseup', (event: MouseEvent) => {
    if (!armed) {
      // When pointing is disarmed, reading clicks pass through normally.
      // Check whether text was selected instead.
      handleSelection();
      return;
    }
    if (!isDown) return;
    let regionBox: FrameRect | undefined;
    if (drawing !== undefined) {
      try {
        const b = drawing.getBoundingClientRect?.();
        if (
          b &&
          Number.isFinite(b.left) &&
          Number.isFinite(b.top) &&
          Number.isFinite(b.width) &&
          Number.isFinite(b.height) &&
          b.width >= 0 &&
          b.height >= 0
        ) {
          regionBox = {
            left: b.left,
            top: b.top,
            width: b.width,
            height: b.height,
          };
        }
      } catch {
        // ignore
      }
    }
    stopDrawing();
    event.preventDefault?.();
    event.stopPropagation?.();

    const size = documentSize(doc);
    if (size === undefined) return;
    const gesture = frameGestureTarget(
      { x: startX, y: startY },
      { x: event.pageX, y: event.pageY },
      size.width,
      size.height
    );
    if (gesture === undefined) return;
    if (gesture.kind === 'region') {
      const msg: FrameRegionMessage = {
        type: 'relic:frame-region',
        rect: gesture.rect,
        ...(regionBox !== undefined ? { box: regionBox } : {}),
      };
      post(msg);
    } else {
      const clientX = event.clientX ?? event.pageX ?? 0;
      const clientY = event.clientY ?? event.pageY ?? 0;
      const pointBox: FrameRect = {
        left: clientX - 10,
        top: clientY - 10,
        width: 20,
        height: 20,
      };
      const msg: FramePointMessage = {
        type: 'relic:frame-point',
        x: gesture.x,
        y: gesture.y,
        box: pointBox,
      };
      post(msg);
    }
  });

  return {
    requestExternalLink,
    setArmed(nextArmed: boolean) {
      armed = nextArmed;
      if (!armed) stopDrawing();
      if (doc.documentElement) {
        doc.documentElement.classList.toggle('relic-pointing-active', armed);
      }
    },

    isArmed() {
      return armed;
    },

    onPaintMark(mark: FrameMarkPayload): boolean {
      if (mark.kind === 'image') {
        imageMarks.paint(mark);
        return true;
      }
      if (!doc.body) return false;
      let placed = false;
      if (mark.kind === 'quote') {
        unwrapFrameQuotes(doc.body, mark.id);
        placed = wrapFrameQuote(
          doc.body,
          mark.exact,
          mark.prefix,
          mark.suffix,
          mark.id
        );
      } else if (mark.kind === 'region') {
        placed = paintFrameRegion(doc.body, mark.rect, mark.id) !== undefined;
      } else if (mark.kind === 'pin') {
        placed = paintFramePin(doc.body, mark, mark.id) !== undefined;
      }
      scheduleTrackReport();
      return placed;
    },

    onPaintMarks(marks: readonly FrameMarkPayload[]): boolean {
      let allPlaced = true;
      for (const mark of marks) {
        const placed = this.onPaintMark(mark);
        if (!placed) allPlaced = false;
      }
      scheduleTrackReport();
      return allPlaced;
    },

    onClearMark(id: string) {
      imageMarks.clear(id);
      if (!doc.body) return;
      unwrapFrameQuotes(doc.body, id);
      clearFrameRegions(doc.body, id);
      scheduleTrackReport();
    },

    onClearMarks() {
      imageMarks.clearAll();
      if (!doc.body) return;
      unwrapFrameQuotes(doc.body);
      clearFrameRegions(doc.body);
      scheduleTrackReport();
    },

    onRevealMark(msg: RevealMarkMessage) {
      if (!doc.body) return;
      if (msg.id && imageMarks.reveal(msg.id)) return;
      if (msg.id) {
        const target = doc.body.querySelector(`[data-comment-id="${msg.id}"]`);
        if (target instanceof HTMLElement) {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
          return;
        }
      }
      if (msg.kind === 'quote' && msg.exact) {
        const quoteMark = doc.body.querySelector('mark.relic-text-mark');
        if (quoteMark instanceof HTMLElement) {
          quoteMark.scrollIntoView({ behavior: 'smooth', block: 'center' });
          return;
        }
      }
      if (msg.kind === 'region' && msg.rect) {
        const docHeight = Math.max(
          doc.documentElement.scrollHeight,
          doc.body.scrollHeight
        );
        win.scrollTo({
          top: msg.rect.y * docHeight,
          behavior: 'smooth',
        });
      }
      if (msg.kind === 'pin' && msg.point) {
        const size = documentSize(doc);
        if (size === undefined) return;
        // Centred: a point at the very top edge of the window reads as the
        // window's edge rather than as a place in the document.
        win.scrollTo({
          top: Math.max(
            0,
            msg.point.y * size.height - (win.innerHeight || 0) / 2
          ),
          behavior: 'smooth',
        });
      }
    },

    onPairMark(id: string, active: boolean) {
      imageMarks.pair(id, active);
      if (!doc.body) return;
      const targets = doc.body.querySelectorAll(`[data-comment-id="${id}"]`);
      for (const target of Array.from(targets)) {
        target.classList.toggle('is-paired', active);
      }
    },

    onRevealChange(changeId: string, top: number) {
      if (!doc.body) return;
      // Compared through `dataset` rather than matched in a selector, for
      // the same reason the active mark is: an id never gets interpolated
      // into a query this frame runs.
      let found: HTMLElement | undefined;
      for (const node of doc.body.querySelectorAll('[data-relic-change-id]')) {
        const element = node as HTMLElement;
        element.classList.remove('is-current-change');
        if (element.dataset?.['relicChangeId'] === changeId) found = element;
      }
      if (found === undefined) return;
      const current = win.scrollY ?? doc.documentElement?.scrollTop ?? 0;
      const offset = found.getBoundingClientRect().top;
      win.scrollTo?.({ top: Math.max(0, current + offset - top) });
      // Lit as well as scrolled to, because a reader sent to the eighth of
      // forty marked nodes cannot tell which one they were sent to.
      found.classList.add('is-current-change');
    },

    onQuietMarks(ids: readonly string[]) {
      imageMarks.quiet(ids);
      if (!doc.body) return;
      const settled = new Set(ids);
      for (const mark of doc.body.querySelectorAll('[data-comment-id]')) {
        const id = (mark as HTMLElement).dataset?.commentId;
        mark.classList.toggle(
          'is-resolved',
          id !== undefined && settled.has(id)
        );
      }
    },
    onTrackMark(id: string | null) {
      trackedId = id;
      if (trackedId !== null) {
        reportTracked();
      } else {
        if (trackRaf !== undefined) {
          if (typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(trackRaf);
          }
          trackRaf = undefined;
        }
      }
    },

    onActiveMark(id: string | null) {
      imageMarks.active(id);
      if (!doc.body) return;
      if (id !== null) {
        const report = reportMarkRect(doc, id);
        post(report);
      }
      for (const mark of Array.from(
        doc.body.querySelectorAll('[data-comment-id]')
      )) {
        const active =
          id !== null && (mark as HTMLElement).dataset?.commentId === id;
        mark.classList.toggle('is-active', active);
      }
    },

    onSetScroll(position: ScrollPosition) {
      suppressScroll = true;
      clearTimeout(scrollResetTimer);
      applyDocumentScrollPosition(doc, win, position);
      scrollResetTimer = win.setTimeout(() => {
        suppressScroll = false;
      }, 50) as unknown as number;
    },
    onFrameVisibility(visible: boolean) {
      parentVisible = visible;
      imageMarks.repaint();
      conceal();
    },
    dispose() {
      disposed = true;
      if (trackRaf !== undefined && typeof cancelAnimationFrame === 'function')
        cancelAnimationFrame(trackRaf);
      clearTimeout(scrollResetTimer);
      imageMarks.dispose();
      if (typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('scroll', scheduleConceal, true);
        doc.removeEventListener('toggle', scheduleConceal, true);
      }
      watch.disconnect();
      markObserver?.disconnect();
    },
  };
}

/**
 * Build the message handler.
 *
 * `write` is injected so the guard logic is testable without a DOM, and so
 * the one call that actually renders untrusted markup sits in a single named
 * place rather than inline in an event listener. `writeJsx` is injected for
 * the same reason: the guard does not care how a render lands, only that it
 * lands once. `annotate` is injected for the same reason again, and carries a
 * default so every existing call site keeps working.
 *
 * `interaction` handles comment mark painting, point/region arming, and reveal
 * requests once the frame has rendered.
 */
export function createSandboxHandler(
  write: (html: string, imageControlsEnabled: boolean) => void,
  writeJsx: (code: string) => void,
  annotate: (
    marks: readonly Mark[],
    anchors?: readonly Anchor[]
  ) => void = () => {},
  interaction?: FrameInteractionHandler,
  writeDocument: (message: RenderDocumentMessage) => void = () => {}
): (data: unknown) => boolean {
  let rendered = false;
  let annotated = false;
  let cover = false;

  return (data: unknown): boolean => {
    if (!rendered) {
      if (isRenderMessage(data)) {
        rendered = true;
        cover = data.cover === true;
        write(data.html, !cover);
        return true;
      }
      if (isRenderJsxMessage(data)) {
        rendered = true;
        cover = data.cover === true;
        writeJsx(data.code);
        return true;
      }
      if (isRenderDocumentMessage(data)) {
        rendered = true;
        writeDocument(data);
        return true;
      }
      return false;
    }

    if (cover) return false;

    if (!annotated && isAnnotateMessage(data)) {
      annotated = true;
      annotate(data.marks, data.anchors);
      return true;
    }

    if (isArmPointingMessage(data)) {
      interaction?.setArmed(data.armed);
      return true;
    }

    if (isPaintMarkMessage(data)) {
      return interaction?.onPaintMark(data.mark) ?? true;
    }

    if (isPaintMarksMessage(data)) {
      return interaction?.onPaintMarks(data.marks) ?? true;
    }

    if (isClearMarkMessage(data)) {
      interaction?.onClearMark(data.id);
      return true;
    }

    if (isClearMarksMessage(data)) {
      interaction?.onClearMarks();
      return true;
    }

    if (isRevealMarkMessage(data)) {
      interaction?.onRevealMark(data);
      return true;
    }
    if (isTrackMarkMessage(data)) {
      interaction?.onTrackMark?.(data.id);
      return true;
    }
    if (isFrameVisibilityMessage(data)) {
      interaction?.onFrameVisibility?.(data.visible);
      return true;
    }

    if (isActiveMarkMessage(data)) {
      interaction?.onActiveMark?.(data.id);
      return true;
    }
    if (isQuietMarksMessage(data)) {
      interaction?.onQuietMarks?.(data.ids);
      return true;
    }

    if (isRevealChangeMessage(data)) {
      interaction?.onRevealChange?.(data.changeId, data.top);
      return true;
    }

    if (isSetScrollMessage(data)) {
      interaction?.onSetScroll?.({
        fraction: data.fraction,
        ...(data.landmark === undefined ? {} : { landmark: data.landmark }),
      });
      return true;
    }
    return false;
  };
}

async function mountComponent(code: string): Promise<void> {
  const root = document.createElement('div');
  root.id = 'relic-root';
  document.body.replaceChildren(root);

  try {
    const sandboxGlobal = globalThis as { React?: typeof React };
    sandboxGlobal.React = React;
    const url = URL.createObjectURL(
      new Blob([code], { type: 'text/javascript' })
    );
    const module = await import(url);
    const component = module.default;
    if (typeof component !== 'function') {
      throw new Error('module has no default export to mount');
    }
    createRoot(root).render(React.createElement(component));
  } catch {
    const failure = document.createElement('div');
    failure.style.cssText =
      'font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;' +
      'padding: 2rem; color: #333;';
    failure.textContent = 'This component could not be rendered.';
    root.replaceChildren(failure);
  }
}

/**
 * The document a comparison render left on screen. Its annotations go to the
 * module that drew it, which knows which element each block is.
 */
export interface ComparedDocument {
  annotate(marks: readonly Mark[], anchors: readonly Anchor[]): void;
}

export interface Annotator {
  annotate(marks: readonly Mark[], anchors?: readonly Anchor[]): void;
  adopt(compared: ComparedDocument): void;
}

/**
 * Routes `relic:annotate` for this frame. A comparison document is marked by
 * the module that drew it, never by `markTree`, which paints the rendered tree.
 * Every other frame is marked through `markTree`, as before.
 */
export function createAnnotator(
  markTree: (marks: readonly Mark[], anchors?: readonly Anchor[]) => void
): Annotator {
  let compared: ComparedDocument | undefined;
  return {
    annotate(marks, anchors) {
      if (compared === undefined) markTree(marks, anchors);
      else compared.annotate(marks, anchors ?? []);
    },
    adopt(next) {
      compared = next;
    },
  };
}

/**
 * Posts the blocks this frame read, once and after ready. A reader that throws
 * or reports nothing posts `null`, and so does a message the validator would
 * refuse. The snapshot is returned only when blocks were posted, so annotations
 * reach nothing this frame did not send.
 */
function postBlocks(
  frame: Partial<DocumentModule>,
  root: HTMLElement
): DocumentBlockSnapshot | undefined {
  let snapshot: DocumentBlockSnapshot | null | undefined;
  try {
    snapshot = frame.blocks?.(root);
  } catch {
    snapshot = undefined;
  }
  const message = {
    type: 'relic:document-blocks',
    blocks: snapshot?.blocks ?? null,
  };
  if (!isDocumentBlocksMessage(message)) {
    window.parent.postMessage(
      { type: 'relic:document-blocks', blocks: null },
      '*'
    );
    return undefined;
  }
  window.parent.postMessage(message, '*');
  return snapshot ?? undefined;
}

export async function mountDocument(
  message: RenderDocumentMessage,
  initInteraction: (
    imageControlsEnabled: boolean,
    imageIdentitySource?: ImageIdentitySource
  ) => FrameInteraction,
  adopt?: (compared: ComparedDocument) => void,
  adoptSigning?: (
    layer:
      | { handle(message: unknown): boolean | void; destroy(): void }
      | undefined
  ) => void
): Promise<void> {
  const comparing = message.compare === true;
  const identity =
    message.format === 'docx' ? createImageIdentitySource() : undefined;
  let url: string | undefined;
  let frame: Partial<DocumentModule> | undefined;
  let blocks: DocumentBlockSnapshot | undefined;
  if (comparing) {
    // Adopted before anything awaits, so no annotation can reach the rendered
    // tree while the comparison is still loading.
    adopt?.({
      annotate(marks, anchors) {
        if (blocks !== undefined) frame?.annotate?.(blocks, marks, anchors);
      },
    });
  }
  try {
    const root = document.createElement('div');
    root.id = 'relic-document';
    document.body.replaceChildren(root);
    // A comparison paints no comment badges on images. The thread is off the
    // page while versions are compared, so there is nothing to attach them to.
    const interaction = identity
      ? initInteraction(!comparing, identity.source)
      : initInteraction(!comparing);
    url = URL.createObjectURL(
      new Blob([message.module], { type: 'text/javascript' })
    );
    // The parent supplies our selected renderer as text for this opaque frame.
    const module: Partial<DocumentModule> = await import(url);
    if (typeof module.render !== 'function')
      throw new Error('Missing renderer');
    frame = module;
    const input = {
      entries: new Map(message.entries),
      requestExternalLink: interaction.requestExternalLink,
      ...(message.book === undefined ? {} : { book: message.book }),
    };
    const outcome = identity
      ? await module.render(root, input, identity.hooks)
      : await module.render(root, input);
    const state = { ...outcome, type: 'relic:document-state' };
    if (!isDocumentStateMessage(state))
      throw new Error('Invalid renderer outcome');
    if (!comparing && message.format === 'docx' && outcome.state === 'ready') {
      adoptSigning?.(
        module.createSigningLayer?.(root, (data) =>
          window.parent.postMessage(data, '*')
        )
      );
    }
    identity?.seal();
    window.parent.postMessage(state, '*');
    if (comparing && outcome.state === 'ready')
      blocks = postBlocks(module, root);
  } catch {
    identity?.seal();
    window.parent.postMessage(
      { type: 'relic:document-state', state: 'failed', reason: 'corrupt' },
      '*'
    );
  } finally {
    if (url !== undefined) URL.revokeObjectURL(url);
  }
}

/**
 * Tell the parent what this frame ended up rendering.
 */
function reportTree(): void {
  window.parent.postMessage(
    { type: 'relic:tree', tree: captureTree(document.body) },
    '*'
  );
}

function scheduleReport(): void {
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => requestAnimationFrame(reportTree));
    return;
  }
  window.setTimeout(reportTree, 0);
}

/**
 * Known-weak backstop: a single-pass deletion of frame markup, not a parser. It
 * can splice a frame start tag, since the text on either side of a removed tag
 * joins and is never examined again (`<i<iframe>frame` becomes `<iframe`).
 * An unterminated quote removes the rest of the input. It is not a boundary.
 * See docs/spec/viewer.md, section 4.
 *
 * The argument is converted to a string once, here, and that string is the one
 * checked and parsed, so a value converted late cannot return markup the check
 * never saw.
 */
export function sanitizeFrameHtml(rawHtml: unknown): string {
  return scrubFrameHtml(String(rawHtml));
}

/**
 * Backstop, not a boundary. Author script shares this realm, so every guard
 * here is ordinary JavaScript that the relic can reach and overwrite. The
 * guards remove the WebRTC constructors and their prototype methods, neutralise
 * Worker and SharedWorker, override contentWindow and contentDocument on frame
 * and object elements, and wrap the DOM entry points that create frames.
 *
 * Routes these guards do not stop, each reproduced in
 * packages/relic-mcp/test/frame-egress-path.ts as an open case: overwriting
 * Function.prototype.call or apply exposes the native createElement and
 * appendChild; overwriting String.prototype.toLowerCase defeats the name and
 * tag checks; an x:iframe element in the XHTML namespace passes the
 * qualified-name checks; and a frame tag split across document.write calls is
 * checked one argument at a time. Each reaches a nested realm with
 * RTCPeerConnection. Navigation to a javascript: URL is not covered, and was
 * not measurable in the probe. See docs/spec/viewer.md, section 4.
 */
export function installSandboxContainment(win: Window, _doc?: Document): void {
  const winRecord = win as unknown as Record<string, unknown>;
  if (!win || winRecord['__relicSandboxContained'] === true) {
    return;
  }
  try {
    Object.defineProperty(win, '__relicSandboxContained', {
      value: true,
      configurable: false,
      writable: false,
    });
  } catch {
    winRecord['__relicSandboxContained'] = true;
  }
  const rtcProps = [
    'RTCPeerConnection',
    'webkitRTCPeerConnection',
    'RTCIceGatherer',
    'RTCIceTransport',
    'RTCDtlsTransport',
    'RTCSctpTransport',
    'RTCSessionDescription',
    'RTCIceCandidate',
    'RTCDataChannel',
    'RTCRtpSender',
    'RTCRtpReceiver',
    'RTCPeerConnectionIceEvent',
  ] as const;

  for (const name of [
    'RTCPeerConnection',
    'webkitRTCPeerConnection',
    'RTCIceGatherer',
    'RTCIceTransport',
    'RTCDtlsTransport',
    'RTCSctpTransport',
    'RTCSessionDescription',
    'RTCIceCandidate',
    'RTCDataChannel',
    'RTCRtpSender',
    'RTCRtpReceiver',
  ] as const) {
    const cls = winRecord[name];
    if (typeof cls === 'function' && cls.prototype) {
      try {
        const proto = cls.prototype as Record<string, unknown>;
        proto.createOffer = () =>
          Promise.reject(new Error('WebRTC is disabled'));
        proto.setLocalDescription = () =>
          Promise.reject(new Error('WebRTC is disabled'));
        proto.createDataChannel = () => {
          throw new Error('WebRTC is disabled');
        };
        proto.addIceCandidate = () =>
          Promise.reject(new Error('WebRTC is disabled'));
      } catch {}
    }
  }

  const visited = new Set<unknown>();
  const collectChain = (start: unknown): unknown[] => {
    const chain: unknown[] = [];
    let cur = start;
    while (cur && (typeof cur === 'object' || typeof cur === 'function')) {
      if (visited.has(cur)) break;
      visited.add(cur);
      chain.push(cur);
      try {
        cur = Object.getPrototypeOf(cur);
      } catch {
        break;
      }
    }
    return chain;
  };

  const winWindow = winRecord['Window'] as
    | { prototype?: Record<string, unknown> }
    | undefined;

  // `win` is the frame's own global (both callers pass `window`, which is
  // globalThis there), so its chain plus Window.prototype's covers the realm.
  // Walking the caller's globalThis separately added nothing in the frame and
  // only contained the wrong realm when a caller passed another window.
  const targets: unknown[] = [
    ...collectChain(win),
    ...collectChain(winWindow?.prototype),
  ];

  // Lock each name on the global (the shadow every identifier lookup hits
  // first) and on any chain object that actually owns it. Prototypes that
  // merely inherit the name, such as Object.prototype or EventTarget.prototype,
  // are left alone: a non-writable value there makes every strict-mode
  // assignment of that property name on an ordinary object or DOM node throw.
  const hasOwn = Object.prototype.hasOwnProperty;
  const lockName = (record: Record<string, unknown>, prop: string) => {
    try {
      delete record[prop];
    } catch {}
    try {
      Object.defineProperty(record, prop, {
        value: undefined,
        writable: false,
        configurable: false,
      });
    } catch {}
  };
  for (const target of targets) {
    const record = target as Record<string, unknown>;
    const isGlobal = target === win;
    for (const prop of [...rtcProps, 'Worker', 'SharedWorker']) {
      if (isGlobal || hasOwn.call(record, prop)) lockName(record, prop);
    }
  }

  const nullGetter = {
    get() {
      return null;
    },
    set() {},
    configurable: true,
    enumerable: false,
  };

  const iframeCtor = winRecord['HTMLIFrameElement'] as
    | { prototype: Record<string, unknown> }
    | undefined;
  if (iframeCtor?.prototype) {
    try {
      Object.defineProperty(iframeCtor.prototype, 'contentWindow', nullGetter);
      Object.defineProperty(
        iframeCtor.prototype,
        'contentDocument',
        nullGetter
      );
    } catch {}
  }

  const frameCtor = winRecord['HTMLFrameElement'] as
    | { prototype: Record<string, unknown> }
    | undefined;
  if (frameCtor?.prototype) {
    try {
      Object.defineProperty(frameCtor.prototype, 'contentWindow', nullGetter);
      Object.defineProperty(frameCtor.prototype, 'contentDocument', nullGetter);
    } catch {}
  }

  const objectCtor = winRecord['HTMLObjectElement'] as
    | { prototype: Record<string, unknown> }
    | undefined;
  if (objectCtor?.prototype) {
    try {
      Object.defineProperty(objectCtor.prototype, 'contentWindow', nullGetter);
      Object.defineProperty(
        objectCtor.prototype,
        'contentDocument',
        nullGetter
      );
    } catch {}
  }

  const embedCtor = winRecord['HTMLEmbedElement'] as
    | { prototype: Record<string, unknown> }
    | undefined;
  if (embedCtor?.prototype) {
    try {
      Object.defineProperty(embedCtor.prototype, 'getSVGDocument', {
        value() {
          return null;
        },
        configurable: false,
        writable: false,
      });
    } catch {}
  }
  const BLOCKED_TAGS: Record<string, true> = {
    iframe: true,
    frame: true,
    object: true,
    embed: true,
    portal: true,
    fencedframe: true,
  };
  const BLOCKED_SELECTOR = 'iframe, frame, object, embed, portal, fencedframe';

  const nodeCtor = winRecord['Node'] as
    | { prototype: Node; ELEMENT_NODE: number; DOCUMENT_FRAGMENT_NODE?: number }
    | undefined;
  const elementNodeType = nodeCtor?.ELEMENT_NODE ?? 1;
  const fragmentNodeType = nodeCtor?.DOCUMENT_FRAGMENT_NODE ?? 11;

  // A frame element, or any node holding one below it. A fragment has no tag,
  // so it is judged by its contents: inserting a fragment is how a frame
  // slipped past a check that looked only at elements.
  const isBlockedNode = (node: Node | null): boolean => {
    if (!node) return false;
    if (node.nodeType === fragmentNodeType) {
      return (
        (node as DocumentFragment).querySelector?.(BLOCKED_SELECTOR) != null
      );
    }
    if (node.nodeType !== elementNodeType) return false;
    const tag = ((node as Element).tagName || '').toLowerCase();
    if (BLOCKED_TAGS[tag]) return true;
    return (node as Element).querySelector?.(BLOCKED_SELECTOR) != null;
  };
  const docCtor = winRecord['Document'] as { prototype: Document } | undefined;
  if (docCtor?.prototype) {
    const origCreateElement = docCtor.prototype.createElement;
    docCtor.prototype.createElement = function (
      this: Document,
      tagName: string,
      options?: ElementCreationOptions
    ): HTMLElement {
      // Coerced once and checked, so the name checked is the name created. An
      // object whose toString returns "iframe" is refused like the string.
      const name = String(tagName);
      if (BLOCKED_TAGS[name.toLowerCase()]) {
        throw new DOMException(
          `Frame creation is blocked: ${name}`,
          'SecurityError'
        );
      }
      return origCreateElement.call(this, name, options);
    };

    const origCreateElementNS = docCtor.prototype.createElementNS;
    docCtor.prototype.createElementNS = function (
      this: Document,
      ns: string | null,
      tagName: string,
      options?: ElementCreationOptions | string
    ): Element {
      const name = String(tagName);
      if (BLOCKED_TAGS[name.toLowerCase()]) {
        throw new DOMException(
          `Frame creation is blocked: ${name}`,
          'SecurityError'
        );
      }
      return origCreateElementNS.call(
        this,
        ns as unknown as 'http://www.w3.org/1999/xhtml',
        name,
        options
      );
    } as typeof docCtor.prototype.createElementNS;
    const origDocWrite = docCtor.prototype.write;
    docCtor.prototype.write = function (
      this: Document,
      ...text: string[]
    ): void {
      origDocWrite.apply(
        this,
        text.map((t) => sanitizeFrameHtml(t)) as string[]
      );
    };

    const origDocWriteln = docCtor.prototype.writeln;
    docCtor.prototype.writeln = function (
      this: Document,
      ...text: string[]
    ): void {
      origDocWriteln.apply(
        this,
        text.map((t) => sanitizeFrameHtml(t)) as string[]
      );
    };

    const origAdoptNode = docCtor.prototype.adoptNode;
    if (origAdoptNode) {
      docCtor.prototype.adoptNode = function <T extends Node>(
        this: Document,
        node: T
      ): T {
        if (isBlockedNode(node)) {
          throw new DOMException(
            'Node adoption blocked: frame element',
            'SecurityError'
          );
        }
        return origAdoptNode.call(this, node) as T;
      };
    }

    const origImportNode = docCtor.prototype.importNode;
    if (origImportNode) {
      docCtor.prototype.importNode = function <T extends Node>(
        this: Document,
        node: T,
        deep?: boolean
      ): T {
        if (isBlockedNode(node)) {
          throw new DOMException(
            'Node import blocked: frame element',
            'SecurityError'
          );
        }
        return origImportNode.call(this, node, deep) as T;
      };
    }
  }

  const elCtor = winRecord['Element'] as { prototype: Element } | undefined;
  if (elCtor?.prototype) {
    const origInnerHtmlDesc = Object.getOwnPropertyDescriptor(
      elCtor.prototype,
      'innerHTML'
    );
    if (origInnerHtmlDesc?.set) {
      Object.defineProperty(elCtor.prototype, 'innerHTML', {
        get() {
          return origInnerHtmlDesc.get?.call(this);
        },
        set(val: string) {
          origInnerHtmlDesc.set?.call(this, sanitizeFrameHtml(val));
        },
        configurable: true,
        enumerable: true,
      });
    }

    const origOuterHtmlDesc = Object.getOwnPropertyDescriptor(
      elCtor.prototype,
      'outerHTML'
    );
    if (origOuterHtmlDesc?.set) {
      Object.defineProperty(elCtor.prototype, 'outerHTML', {
        get() {
          return origOuterHtmlDesc.get?.call(this);
        },
        set(val: string) {
          origOuterHtmlDesc.set?.call(this, sanitizeFrameHtml(val));
        },
        configurable: true,
        enumerable: true,
      });
    }

    const origInsertAdjacentHTML = elCtor.prototype.insertAdjacentHTML;
    elCtor.prototype.insertAdjacentHTML = function (
      this: Element,
      pos: InsertPosition,
      text: string
    ): void {
      origInsertAdjacentHTML.call(this, pos, sanitizeFrameHtml(text));
    };
    if ('append' in elCtor.prototype) {
      const origAppend = elCtor.prototype.append;
      elCtor.prototype.append = function (...nodes: (Node | string)[]): void {
        for (const n of nodes) {
          if (typeof n !== 'string' && isBlockedNode(n)) {
            throw new DOMException(
              'Node insertion blocked: frame element',
              'SecurityError'
            );
          }
        }
        origAppend.apply(this, nodes);
      };
    }

    if ('prepend' in elCtor.prototype) {
      const origPrepend = elCtor.prototype.prepend;
      elCtor.prototype.prepend = function (...nodes: (Node | string)[]): void {
        for (const n of nodes) {
          if (typeof n !== 'string' && isBlockedNode(n)) {
            throw new DOMException(
              'Node insertion blocked: frame element',
              'SecurityError'
            );
          }
        }
        origPrepend.apply(this, nodes);
      };
    }

    if ('replaceChildren' in elCtor.prototype) {
      const origReplaceChildren = elCtor.prototype.replaceChildren;
      elCtor.prototype.replaceChildren = function (
        ...nodes: (Node | string)[]
      ): void {
        for (const n of nodes) {
          if (typeof n !== 'string' && isBlockedNode(n)) {
            throw new DOMException(
              'Node insertion blocked: frame element',
              'SecurityError'
            );
          }
        }
        origReplaceChildren.apply(this, nodes);
      };
    }

    if ('insertAdjacentElement' in elCtor.prototype) {
      const origInsertAdjElem = elCtor.prototype.insertAdjacentElement;
      elCtor.prototype.insertAdjacentElement = function (
        where: InsertPosition,
        element: Element
      ): Element | null {
        if (isBlockedNode(element)) {
          throw new DOMException(
            'Node insertion blocked: frame element',
            'SecurityError'
          );
        }
        return origInsertAdjElem.call(this, where, element);
      };
    }
  }

  const rangeCtor = winRecord['Range'] as { prototype: Range } | undefined;
  if (rangeCtor?.prototype) {
    const origContextualFrag = rangeCtor.prototype.createContextualFragment;
    rangeCtor.prototype.createContextualFragment = function (
      this: Range,
      fragment: string
    ): DocumentFragment {
      return origContextualFrag.call(this, sanitizeFrameHtml(fragment));
    };
  }

  if (nodeCtor?.prototype) {
    const origAppendChild = nodeCtor.prototype.appendChild;
    nodeCtor.prototype.appendChild = function <T extends Node>(
      this: Node,
      child: T
    ): T {
      if (isBlockedNode(child)) {
        throw new DOMException('Node insertion blocked', 'SecurityError');
      }
      return origAppendChild.call(this, child) as T;
    };

    const origInsertBefore = nodeCtor.prototype.insertBefore;
    nodeCtor.prototype.insertBefore = function <T extends Node>(
      this: Node,
      newNode: T,
      refNode: Node | null
    ): T {
      if (isBlockedNode(newNode)) {
        throw new DOMException('Node insertion blocked', 'SecurityError');
      }
      return origInsertBefore.call(this, newNode, refNode) as T;
    };

    const origReplaceChild = nodeCtor.prototype.replaceChild;
    nodeCtor.prototype.replaceChild = function <T extends Node>(
      this: Node,
      newChild: Node,
      oldChild: T
    ): T {
      if (isBlockedNode(newChild)) {
        throw new DOMException('Node insertion blocked', 'SecurityError');
      }
      return origReplaceChild.call(this, newChild, oldChild) as T;
    };
  }

  // Entry points the patches above do not reach. Each one parses author markup,
  // which is sanitized after coercion, or connects nodes, which are checked for
  // frame elements at any depth. A method the browser lacks is skipped. The
  // egress probe in packages/relic-mcp/test/frame-egress-path.ts runs one channel
  // per entry point, so a path that gets past one of these fails there.
  const wrapHtmlArgument = (target: object | undefined, name: string): void => {
    const record = target as Record<string, unknown> | undefined;
    const original = record?.[name];
    if (record === undefined || typeof original !== 'function') return;
    record[name] = function (this: unknown, html: unknown, ...rest: unknown[]) {
      return original.call(this, sanitizeFrameHtml(html), ...rest);
    };
  };
  const wrapNodeArguments = (
    target: object | undefined,
    name: string
  ): void => {
    const record = target as Record<string, unknown> | undefined;
    const original = record?.[name];
    if (record === undefined || typeof original !== 'function') return;
    record[name] = function (this: unknown, ...nodes: unknown[]) {
      for (const node of nodes) {
        if (typeof node !== 'string' && isBlockedNode(node as Node)) {
          throw new DOMException(
            'Node insertion blocked: frame element',
            'SecurityError'
          );
        }
      }
      return original.apply(this, nodes);
    };
  };
  const wrapHtmlProperty = (target: object | undefined, name: string): void => {
    if (target === undefined) return;
    const descriptor = Object.getOwnPropertyDescriptor(target, name);
    const set = descriptor?.set;
    if (descriptor === undefined || set === undefined) return;
    const replacement: PropertyDescriptor = {
      set(this: unknown, value: unknown) {
        set.call(this, sanitizeFrameHtml(value));
      },
      configurable: true,
      enumerable: descriptor.enumerable === true,
    };
    if (descriptor.get !== undefined) replacement.get = descriptor.get;
    Object.defineProperty(target, name, replacement);
  };

  const shadowCtor = winRecord['ShadowRoot'] as
    | { prototype: object }
    | undefined;
  const fragmentCtor = winRecord['DocumentFragment'] as
    | { prototype: object }
    | undefined;
  const charDataCtor = winRecord['CharacterData'] as
    | { prototype: object }
    | undefined;
  const doctypeCtor = winRecord['DocumentType'] as
    | { prototype: object }
    | undefined;
  const domParserCtor = winRecord['DOMParser'] as
    | { prototype: object }
    | undefined;

  // Markup a browser parses from a string.
  wrapHtmlProperty(shadowCtor?.prototype, 'innerHTML');
  for (const target of [elCtor?.prototype, shadowCtor?.prototype]) {
    wrapHtmlArgument(target, 'setHTMLUnsafe');
    wrapHtmlArgument(target, 'setHTML');
  }
  wrapHtmlArgument(docCtor, 'parseHTMLUnsafe');
  wrapHtmlArgument(domParserCtor?.prototype, 'parseFromString');

  // Nodes connected by methods the patches above do not cover.
  for (const target of [
    elCtor?.prototype,
    charDataCtor?.prototype,
    doctypeCtor?.prototype,
  ]) {
    wrapNodeArguments(target, 'before');
    wrapNodeArguments(target, 'after');
    wrapNodeArguments(target, 'replaceWith');
  }
  for (const target of [fragmentCtor?.prototype, docCtor?.prototype]) {
    wrapNodeArguments(target, 'append');
    wrapNodeArguments(target, 'prepend');
    wrapNodeArguments(target, 'replaceChildren');
  }
  wrapNodeArguments(elCtor?.prototype, 'moveBefore');
  wrapNodeArguments(rangeCtor?.prototype, 'insertNode');
  wrapNodeArguments(rangeCtor?.prototype, 'surroundContents');
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  installSandboxContainment(window, document);
  let interaction: FrameInteraction | undefined;
  let signingLayer:
    | { handle(message: unknown): boolean | void; destroy(): void }
    | undefined;

  function initInteraction(
    imageControlsEnabled: boolean,
    imageIdentitySource?: ImageIdentitySource
  ): FrameInteraction {
    interaction?.dispose();
    interaction = setupFrameInteraction(
      document,
      window,
      (msg) => {
        window.parent.postMessage(msg, '*');
      },
      imageControlsEnabled,
      imageIdentitySource
    );
    return interaction;
  }

  // A comparison document is marked by the module that drew it. Only the
  // rendered tree is marked through `applyMarks`.
  const annotator = createAnnotator((marks, anchors) => {
    const style = document.createElement('style');
    style.textContent = HIGHLIGHT_CSS;
    document.head.appendChild(style);
    applyMarks(document.body, marks);
    // After the marks, never before: `applyMarks` clears every authored
    // copy of the id attribute first, and anchors written ahead of that
    // sweep would be wiped by it.
    if (anchors !== undefined) applyAnchors(document.body, anchors);
  });
  const handle = createSandboxHandler(
    (html, imageControlsEnabled) => {
      // Author scripts are re-emitted as blob scripts first, so the policy never
      // sees an inline one. The markup is parsed here and not in the live document.
      const markup = reemitAuthorScripts(sanitizeFrameHtml(html));
      document.open();
      installSandboxContainment(window, document);
      // `document.open()` erased every listener on the window, this one
      // included. It goes back before the author's markup is written, so it is
      // still first on the window when the relic's own scripts run.
      announceUnclaimedFileDrags(window);
      // Install the capture listener before authored inline scripts execute
      // during document.write. A script-triggered anchor click must never win
      // the race and replace the rendered relic before interaction is wired.
      initInteraction(imageControlsEnabled);
      document.write(markup);
      document.close();
      listen();
      scheduleReport();
      // A re-emitted script runs once its blob loads, which can be after the
      // report above. The load event follows every script the parser ran.
      window.addEventListener('load', scheduleReport, { once: true });
    },
    (code) => {
      // React render and effects may run before the mount promise settles.
      initInteraction(false);
      void mountComponent(code).then(scheduleReport, scheduleReport);
    },
    annotator.annotate,
    {
      setArmed: (armed) => interaction?.setArmed(armed),
      onPaintMark: (mark) => interaction?.onPaintMark(mark) ?? false,
      onPaintMarks: (marks) => interaction?.onPaintMarks(marks) ?? false,
      onClearMark: (id) => interaction?.onClearMark(id),
      onClearMarks: () => interaction?.onClearMarks(),
      onRevealMark: (msg) => interaction?.onRevealMark(msg),
      onPairMark: (id, active) => interaction?.onPairMark(id, active),
      onTrackMark: (id) => interaction?.onTrackMark?.(id),
      onFrameVisibility: (visible) => interaction?.onFrameVisibility?.(visible),
      onActiveMark: (id) => interaction?.onActiveMark?.(id),
      onQuietMarks: (ids) => interaction?.onQuietMarks?.(ids),
      onRevealChange: (changeId, top) =>
        interaction?.onRevealChange?.(changeId, top),
      onSetScroll: (fraction) => interaction?.onSetScroll?.(fraction),
    },
    (message) => {
      void mountDocument(message, initInteraction, annotator.adopt, (layer) => {
        signingLayer?.destroy();
        signingLayer = layer;
      });
    }
  );

  const onMessage = (event: MessageEvent): void => {
    if (event.source !== window.parent) return;
    if (signingLayer?.handle(event.data)) return;
    handle(event.data);
  };

  function listen(): void {
    window.addEventListener('message', onMessage);
  }
  listen();
  // Registered before the relic's own script exists, so the shim is first on
  // the window and the relic's listeners run after it.
  announceUnclaimedFileDrags(window);

  window.parent.postMessage({ type: 'relic:sandbox-ready' }, '*');
}
