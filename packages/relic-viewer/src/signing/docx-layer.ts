import { sha256Hex } from '../../../relic-format/src/sha256.ts';
import type { DocumentBlockSnapshot } from '../frame-document-protocol.ts';
import { rectFromCorners, unitFromPointer } from '../anchoring.ts';
import { createSignatureMarkSvg } from './mark-svg.ts';
import {
  type SigningFrameAnchor,
  type SigningFrameBox,
  type SigningFrameMessage,
  type SigningFrameRect,
  isSigningParentMessage,
} from './frame-protocol.ts';

/** A block's measured position in units of its page. */
export interface DocxAnchorBlock {
  readonly index: number;
  readonly top: number;
  readonly left: number;
  readonly right: number;
}

/** Prefer a horizontally overlapping preceding block, then the nearest preceding
 * block, and finally the first block on the page. Input stays in reading order. */
export function selectDocxAnchorBlock(
  rect: SigningFrameRect,
  blocks: readonly DocxAnchorBlock[]
): DocxAnchorBlock | undefined {
  let nearest: DocxAnchorBlock | undefined;
  let overlapping: DocxAnchorBlock | undefined;
  for (const block of blocks) {
    if (
      !Number.isFinite(block.top) ||
      !Number.isFinite(block.left) ||
      !Number.isFinite(block.right)
    )
      continue;
    if (block.top > rect.y) continue;
    if (nearest === undefined || block.top > nearest.top) nearest = block;
    if (
      block.right > rect.x &&
      block.left < rect.x + rect.w &&
      (overlapping === undefined || block.top > overlapping.top)
    )
      overlapping = block;
  }
  return (
    overlapping ??
    nearest ??
    blocks.find(
      (block) =>
        Number.isFinite(block.top) &&
        Number.isFinite(block.left) &&
        Number.isFinite(block.right)
    )
  );
}

export interface DocxResolvedBox {
  /** null means no matching anchor and no recorded page to fall back to. */
  readonly page: number | null;
  readonly rect: SigningFrameRect;
  readonly anchored: boolean;
}

export const DOCX_ANCHOR_TOLERANCE = 0.001;

/** Resolve by content first, never treating a recorded-page fallback as verified. */
export function resolveDocxSigningBox(
  box: Pick<SigningFrameBox, 'page' | 'rect' | 'anchor'>,
  block:
    | { readonly page: number; readonly top: number; readonly sha256: string }
    | undefined,
  pageCount: number
): DocxResolvedBox {
  if (
    box.anchor !== undefined &&
    block !== undefined &&
    Number.isInteger(block.page) &&
    block.page >= 1 &&
    block.page <= pageCount &&
    Number.isFinite(block.top) &&
    block.sha256 === box.anchor.sha256
  ) {
    const top = block.top + box.anchor.offset;
    return {
      page: block.page,
      rect: {
        ...box.rect,
        y: Math.max(0, Math.min(1 - box.rect.h, top)),
      },
      anchored:
        top >= -DOCX_ANCHOR_TOLERANCE &&
        top + box.rect.h <= 1 + DOCX_ANCHOR_TOLERANCE,
    };
  }
  return {
    page: box.page <= pageCount ? box.page : null,
    rect: box.rect,
    anchored: false,
  };
}

export interface DocxSigningLayer {
  /** The caller must first verify the parent channel and document readiness. */
  handle(data: unknown): boolean;
  isArmed(): boolean;
  destroy(): void;
}

const CONTAINER_STYLES = {
  opacity: '1',
  filter: 'none',
  'backdrop-filter': 'none',
  'clip-path': 'none',
  mask: 'none',
  'mix-blend-mode': 'normal',
  'content-visibility': 'visible',
  visibility: 'visible',
  transform: 'none',
  translate: 'none',
  rotate: 'none',
  scale: 'none',
} as const;

type InlineDeclaration = { value: string; priority: string };

function declarations(
  style: CSSStyleDeclaration
): Map<string, InlineDeclaration> {
  const result = new Map<string, InlineDeclaration>();
  for (let index = 0; index < style.length; index++) {
    const name = style.item(index);
    result.set(name, {
      value: style.getPropertyValue(name),
      priority: style.getPropertyPriority(name),
    });
  }
  return result;
}

type ContainerLock = {
  count: number;
  attribute: string | null;
  before: Map<string, InlineDeclaration>;
  changed: Set<string>;
  properties: Set<string>;
  cssText: string | null;
};

const containerLocks = new WeakMap<HTMLElement, ContainerLock>();

/** Lock the page and its ancestors without losing their existing inline styles. */
function lockContainers(pages: readonly HTMLElement[]): () => void {
  const elements = new Map<HTMLElement, Map<string, string>>();
  for (const page of pages) {
    for (
      let element: HTMLElement | null = page;
      element;
      element = element.parentElement
    ) {
      let properties = elements.get(element);
      if (!properties) {
        properties = new Map(Object.entries(CONTAINER_STYLES));
        elements.set(element, properties);
      }
      if (element === page) {
        properties.set('position', 'relative');
        properties.set('display', 'block');
      }
    }
  }
  const locked = [...elements].map(([element, properties]) => {
    let state = containerLocks.get(element);
    if (!state) {
      state = {
        count: 0,
        attribute: element.getAttribute('style'),
        before: declarations(element.style),
        changed: new Set(),
        properties: new Set(),
        cssText: element.style.cssText,
      };
      containerLocks.set(element, state);
    }
    const additions = [...properties].filter(
      ([name]) => !state!.properties.has(name)
    );
    if (additions.length > 0) {
      const unchanged =
        state.cssText !== null && element.style.cssText === state.cssText;
      const before = declarations(element.style);
      for (const [name, value] of additions) {
        // An existing inline `all: ... !important` must precede these locks.
        element.style.removeProperty(name);
        element.style.setProperty(name, value, 'important');
        state.properties.add(name);
        state.changed.add(name);
      }
      const after = declarations(element.style);
      for (const name of new Set([...before.keys(), ...after.keys()])) {
        const previous = before.get(name);
        const current = after.get(name);
        if (
          previous?.value !== current?.value ||
          previous?.priority !== current?.priority
        )
          state.changed.add(name);
      }
      state.cssText = unchanged ? element.style.cssText : null;
    }
    state.count++;
    return { element, state };
  });
  return () => {
    const restored: { element: HTMLElement; state: ContainerLock }[] = [];
    for (const { element, state } of locked) {
      if (--state.count > 0) continue;
      containerLocks.delete(element);
      restored.push({ element, state });
      const { attribute, before, changed, cssText } = state;
      if (cssText !== null && element.style.cssText === cssText) {
        if (attribute === null) element.removeAttribute('style');
        else element.setAttribute('style', attribute);
        continue;
      }
      // Preserve unrelated changes, such as page zoom updated during resize.
      const current = declarations(element.style);
      const restoredDeclarations = new Map<string, InlineDeclaration>();
      for (const [name, declaration] of before) {
        if (changed.has(name)) restoredDeclarations.set(name, declaration);
        else if (current.has(name))
          restoredDeclarations.set(name, current.get(name)!);
      }
      for (const [name, declaration] of current)
        if (!before.has(name) && !changed.has(name))
          restoredDeclarations.set(name, declaration);
      element.style.cssText = '';
      for (const [name, declaration] of restoredDeclarations)
        element.style.setProperty(
          name,
          declaration.value,
          declaration.priority
        );
      if (attribute === null && element.style.length === 0)
        element.removeAttribute('style');
    }
    for (const { element, state } of restored)
      if (state.attribute === null && element.getAttribute('style') === '')
        element.removeAttribute('style');
  };
}

/**
 * Install after pagination and block collection. Page geometry is measured in
 * the frame, while the shell owns the sealed layout and verifies signatures.
 * `post` sends only the typed frame-to-shell protocol messages.
 */
export function createDocxSigningLayer(input: {
  readonly root: HTMLElement;
  readonly snapshot: DocumentBlockSnapshot | null;
  readonly post: (message: SigningFrameMessage) => void;
}): DocxSigningLayer {
  const { root, snapshot, post } = input;
  const doc = root.ownerDocument;
  const pages = [
    ...root.querySelectorAll<HTMLElement>('.docx-wrapper > section.docx'),
  ];
  const pageNumbers = new Map<Element, number>();
  const pageBlocks = pages.map(() => [] as number[]);
  const digests = new Map<number, string>();
  const encoder = new TextEncoder();
  for (const [index, page] of pages.entries()) pageNumbers.set(page, index + 1);
  if (snapshot !== null) {
    snapshot.elements.forEach((element, index) => {
      const page = element.closest('section.docx');
      const number = page === null ? undefined : pageNumbers.get(page);
      if (number !== undefined && snapshot.blocks[index] !== undefined)
        pageBlocks[number - 1]?.push(index);
    });
  }

  const unlockContainers = lockContainers(pages);
  let editable = false;
  let currentSigner = 0;
  let generation = 0;
  let placementEpoch: number | undefined;
  let boxes: readonly SigningFrameBox[] = [];
  let armed = false;
  let selected: number | undefined;
  let focusNewBox: number | undefined;
  let lastResults: string | undefined;
  let destroyed = false;
  let drag:
    | {
        readonly kind: 'draw' | 'move';
        readonly pointer: number;
        readonly page: number;
        readonly start: { readonly x: number; readonly y: number };
        readonly generation: number;
        readonly signer: number;
        readonly button?: HTMLButtonElement;
        readonly box?: SigningFrameBox;
        readonly original?: SigningFrameRect;
        moved: boolean;
      }
    | undefined;

  function digest(index: number): string | undefined {
    const block = snapshot?.blocks[index];
    if (block === undefined) return undefined;
    let value = digests.get(index);
    if (value === undefined) {
      value = sha256Hex(encoder.encode(block.text));
      digests.set(index, value);
    }
    return value;
  }

  function measured(
    index: number,
    pageNumber: number
  ): DocxAnchorBlock | undefined {
    const element = snapshot?.elements[index];
    const page = pages[pageNumber - 1];
    if (!element || !page || element.closest('section.docx') !== page)
      return undefined;
    const p = page.getBoundingClientRect();
    const b = element.getBoundingClientRect();
    if (!(p.width > 0 && p.height > 0)) return undefined;
    return {
      index,
      top: (b.top - p.top) / p.height,
      left: (b.left - p.left) / p.width,
      right: (b.right - p.left) / p.width,
    };
  }

  function anchorFor(
    pageNumber: number,
    rect: SigningFrameRect
  ): SigningFrameAnchor | undefined {
    const positions: DocxAnchorBlock[] = [];
    for (const index of pageBlocks[pageNumber - 1] ?? []) {
      const position = measured(index, pageNumber);
      if (position !== undefined) positions.push(position);
    }
    const position = selectDocxAnchorBlock(rect, positions);
    if (!position) return undefined;
    const offset = Math.round((rect.y - position.top) * 1000) / 1000;
    const sha256 = digest(position.index);
    if (sha256 === undefined || offset < -1 || offset > 1) return undefined;
    return { block: position.index, offset, sha256 };
  }

  function resolve(box: SigningFrameBox): DocxResolvedBox {
    const index = box.anchor?.block;
    const element = index === undefined ? undefined : snapshot?.elements[index];
    const pageElement = element?.closest('section.docx');
    const pageNumber = pageElement ? pageNumbers.get(pageElement) : undefined;
    const position =
      index !== undefined && pageNumber !== undefined
        ? measured(index, pageNumber)
        : undefined;
    const hash = index === undefined ? undefined : digest(index);
    return resolveDocxSigningBox(
      box,
      position !== undefined && pageNumber !== undefined && hash !== undefined
        ? { page: pageNumber, top: position.top, sha256: hash }
        : undefined,
      pages.length
    );
  }

  const layers = pages.map((page) => {
    const layer = doc.createElement('div');
    layer.className = 'relic-docx-signing-layer';
    layer.setAttribute('data-relic-page-chrome', '');
    const computed = doc.defaultView?.getComputedStyle(page);
    const border = (value: string | undefined): string => {
      const width = Number.parseFloat(value ?? '');
      return `${Number.isFinite(width) ? -width : 0}px`;
    };
    for (const [name, value] of Object.entries({
      all: 'initial',
      display: 'block',
      position: 'absolute',
      left: border(computed?.borderLeftWidth),
      top: border(computed?.borderTopWidth),
      right: border(computed?.borderRightWidth),
      bottom: border(computed?.borderBottomWidth),
      'z-index': '2147483647',
      'pointer-events': 'none',
      cursor: 'auto',
      'touch-action': 'auto',
      direction: 'ltr',
      'unicode-bidi': 'isolate',
      'text-transform': 'none',
      'print-color-adjust': 'exact',
      '-webkit-print-color-adjust': 'exact',
    }))
      layer.style.setProperty(name, value, 'important');
    const shadow = layer.attachShadow({ mode: 'open' });
    const style = doc.createElement('style');
    style.textContent =
      '*,*::before,*::after{direction:ltr;unicode-bidi:isolate;text-transform:none}';
    const content = doc.createElement('div');
    content.style.cssText = 'position:absolute;inset:0;pointer-events:none;';
    shadow.append(style, content);
    page.appendChild(layer);
    return { page, layer, shadow, content };
  });

  function report(message: string, pageNumber: number): void {
    const content = layers[pageNumber - 1]?.content;
    if (!content) return;
    let status = content.querySelector<HTMLElement>(
      '[data-relic-signing-status]'
    );
    if (!status) {
      status = doc.createElement('div');
      status.dataset['relicSigningStatus'] = '';
      status.setAttribute('role', 'status');
      status.style.cssText =
        'position:absolute;left:4%;right:4%;top:2%;z-index:2;padding:.45em .6em;background:#fff;color:#742b16;border:1px solid #742b16;font:14px sans-serif;';
      content.appendChild(status);
    }
    status.textContent = message;
  }

  function setPosition(element: HTMLElement, rect: SigningFrameRect): void {
    element.style.left = `${rect.x * 100}%`;
    element.style.top = `${rect.y * 100}%`;
    element.style.width = `${rect.w * 100}%`;
    element.style.height = `${rect.h * 100}%`;
  }

  function changed(
    box: SigningFrameBox,
    pageNumber: number,
    rect: SigningFrameRect,
    originGeneration = generation
  ): boolean {
    if (originGeneration !== generation) return false;
    const anchor = anchorFor(pageNumber, rect);
    if (!anchor) {
      report(
        'A signature box cannot be placed on this page because its content could not be anchored.',
        pageNumber
      );
      return false;
    }
    boxes = boxes.map((item) =>
      item.index === box.index
        ? { ...item, page: pageNumber, rect, anchor }
        : item
    );
    post({
      type: 'relic:signing-box-changed',
      generation: originGeneration,
      index: box.index,
      page: pageNumber,
      rect,
      anchor,
    });
    return true;
  }

  function appendBox(box: SigningFrameBox, resolved: DocxResolvedBox): void {
    if (resolved.page === null) return;
    const target = layers[resolved.page - 1];
    if (!target) return;
    const { layer, content } = target;
    const renderGeneration = generation;
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'relic-docx-signing-box';
    button.dataset['relicSigningBox'] = String(box.index);
    button.dataset['anchor'] = resolved.anchored ? 'confirmed' : 'approximate';
    button.style.cssText =
      'position:absolute;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;justify-content:center;overflow:hidden;pointer-events:auto;touch-action:none;margin:0;padding:2px;border:2px solid #1958a7;background:rgba(255,255,255,.94);color:#163b69;font:12px sans-serif;cursor:pointer;';
    if (!resolved.anchored) {
      button.style.borderStyle = 'dashed';
      button.style.borderColor = '#a0421b';
      button.style.color = '#742b16';
    }
    if (selected === box.index && editable)
      button.style.outline = '2px solid #173f7b';
    setPosition(button, resolved.rect);
    const owner = `signer ${box.signer + 1}`;
    let label: string;
    if (!resolved.anchored) label = `Unconfirmed position for ${owner}`;
    else if (box.state === 'mine') label = 'Sign here';
    else if (box.state === 'signed') label = `Signed by ${owner}`;
    else if (box.state === 'unverified')
      label = `Unverified signature for ${owner}`;
    else if (box.state === 'withheld')
      label = `Signature withheld for ${owner}`;
    else label = `Signer ${box.signer + 1}`;
    button.setAttribute('aria-label', `${label}, page ${resolved.page}`);
    button.title = label;
    if (box.state === 'signed' && box.mark !== undefined && resolved.anchored) {
      const mark = createSignatureMarkSvg(box.mark);
      mark.style.minHeight = '0';
      mark.style.maxHeight = '100%';
      mark.style.width = '100%';
      mark.style.flex = '1 1 auto';
      button.appendChild(mark);
      if (box.caption) {
        const caption = doc.createElement('span');
        caption.style.cssText =
          'flex:none;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:10px sans-serif;';
        caption.textContent = box.caption;
        button.appendChild(caption);
      }
    } else {
      button.textContent = label;
    }
    button.addEventListener('mousedown', (event) => event.stopPropagation());
    button.addEventListener('mouseup', (event) => event.stopPropagation());
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      if (editable) {
        selected = box.index;
        paint(box.index);
      } else if (box.state === 'mine' && box.signer === currentSigner) {
        post({ type: 'relic:signing-box-activate', index: box.index });
      }
    });
    button.addEventListener('keydown', (event) => {
      if (!editable) return;
      if (renderGeneration !== generation) return;
      selected = box.index;
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        post({
          type: 'relic:signing-box-changed',
          generation: renderGeneration,
          index: box.index,
          removed: true,
        });
        boxes = boxes.filter((item) => item.index !== box.index);
        selected = undefined;
        paint();
        return;
      }
      const dx =
        event.key === 'ArrowLeft'
          ? -0.005
          : event.key === 'ArrowRight'
            ? 0.005
            : 0;
      const dy =
        event.key === 'ArrowUp'
          ? -0.005
          : event.key === 'ArrowDown'
            ? 0.005
            : 0;
      if (dx === 0 && dy === 0) return;
      event.preventDefault();
      const rect = { ...resolved.rect };
      if (event.shiftKey) {
        rect.w = Math.max(0.005, Math.min(1 - rect.x, rect.w + dx));
        rect.h = Math.max(0.005, Math.min(1 - rect.y, rect.h + dy));
      } else {
        rect.x = Math.max(0, Math.min(1 - rect.w, rect.x + dx));
        rect.y = Math.max(0, Math.min(1 - rect.h, rect.y + dy));
      }
      if (changed(box, resolved.page!, rect, renderGeneration))
        paint(box.index);
    });
    button.addEventListener('pointerdown', (event) => {
      event.stopPropagation();
      if (renderGeneration !== generation) return;
      if (!editable || event.button !== 0) return;
      const page = pages[resolved.page! - 1];
      if (!page) return;
      const start = unitFromPointer(
        { host: layer, content: page },
        event.clientX,
        event.clientY
      );
      if (!start) return;
      event.preventDefault();
      selected = box.index;
      drag = {
        kind: 'move',
        pointer: event.pointerId,
        page: resolved.page!,
        generation: renderGeneration,
        signer: currentSigner,
        start,
        button,
        box,
        original: resolved.rect,
        moved: false,
      };
      try {
        button.setPointerCapture(event.pointerId);
      } catch {
        drag = undefined;
      }
    });
    button.addEventListener('pointermove', move);
    button.addEventListener('pointerup', finish);
    button.addEventListener('pointercancel', cancel);
    button.addEventListener('lostpointercapture', cancel);
    content.appendChild(button);
  }

  function paint(focusIndex?: number): void {
    if (destroyed) return;
    for (const { page, layer, content } of layers) {
      if (page.lastElementChild !== layer) page.appendChild(layer);
      content.replaceChildren();
      layer.style.setProperty(
        'pointer-events',
        editable && armed ? 'auto' : 'none',
        'important'
      );
      layer.style.setProperty(
        'cursor',
        editable && armed ? 'crosshair' : 'auto',
        'important'
      );
      layer.style.setProperty(
        'touch-action',
        editable && armed ? 'none' : 'auto',
        'important'
      );
    }
    const results = boxes.map((box) => {
      const result = resolve(box);
      appendBox(box, result);
      return { index: box.index, page: result.page, anchored: result.anchored };
    });
    const serialized = JSON.stringify(results);
    if (serialized !== lastResults) {
      lastResults = serialized;
      post({
        type: 'relic:signing-placed',
        ...(placementEpoch === undefined ? {} : { placementEpoch }),
        results,
      });
    }
    if (focusIndex !== undefined) {
      for (const { shadow } of layers) {
        const button = shadow.querySelector<HTMLElement>(
          `[data-relic-signing-box="${focusIndex}"]`
        );
        if (button) {
          button.focus();
          break;
        }
      }
    }
  }

  function point(
    pageNumber: number,
    event: PointerEvent
  ): { readonly x: number; readonly y: number } | undefined {
    const layer = layers[pageNumber - 1]?.layer;
    const page = pages[pageNumber - 1];
    return layer && page
      ? unitFromPointer(
          { host: layer, content: page },
          event.clientX,
          event.clientY
        )
      : undefined;
  }

  function move(event: PointerEvent): void {
    if (!drag || drag.pointer !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    const end = point(drag.page, event);
    if (!end) return;
    if (drag.kind === 'move' && drag.button && drag.original) {
      const dx = end.x - drag.start.x;
      const dy = end.y - drag.start.y;
      if (Math.abs(dx) + Math.abs(dy) > 0.001) drag.moved = true;
      setPosition(drag.button, {
        ...drag.original,
        x: Math.max(0, Math.min(1 - drag.original.w, drag.original.x + dx)),
        y: Math.max(0, Math.min(1 - drag.original.h, drag.original.y + dy)),
      });
    } else {
      const content = layers[drag.page - 1]?.content;
      const rect = rectFromCorners(drag.start, end);
      if (!content || !rect) return;
      let preview = content.querySelector<HTMLElement>(
        '[data-relic-signing-preview]'
      );
      if (!preview) {
        preview = doc.createElement('div');
        preview.dataset['relicSigningPreview'] = '';
        preview.style.cssText =
          'position:absolute;box-sizing:border-box;pointer-events:none;border:2px dashed #1958a7;background:rgba(25,88,167,.12);';
        content.appendChild(preview);
      }
      setPosition(preview, rect);
    }
  }

  function finish(event: PointerEvent): void {
    if (!drag || drag.pointer !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    const active = drag;
    const end = point(active.page, event);
    drag = undefined;
    if (!end) {
      paint(active.box?.index);
      return;
    }
    if (active.kind === 'move' && active.box && active.original) {
      const dx = end.x - active.start.x;
      const dy = end.y - active.start.y;
      let moved = true;
      if (active.moved || Math.abs(dx) + Math.abs(dy) > 0.001) {
        moved = changed(
          active.box,
          active.page,
          {
            ...active.original,
            x: Math.max(
              0,
              Math.min(1 - active.original.w, active.original.x + dx)
            ),
            y: Math.max(
              0,
              Math.min(1 - active.original.h, active.original.y + dy)
            ),
          },
          active.generation
        );
      }
      paint(active.box.index);
      if (!moved)
        report(
          'A signature box cannot be placed on this page because its content could not be anchored.',
          active.page
        );
      return;
    }
    const rect = rectFromCorners(active.start, end);
    if (!rect) {
      paint();
      return;
    }
    if (boxes.filter((box) => box.signer === currentSigner).length >= 20) {
      paint();
      report('A signer can have at most 20 signature boxes.', active.page);
      return;
    }
    const anchor = anchorFor(active.page, rect);
    paint();
    if (!anchor) {
      report(
        'A signature box cannot be placed on this page because its content could not be anchored.',
        active.page
      );
      return;
    }
    focusNewBox = boxes.length;
    post({
      type: 'relic:signing-box-drawn',
      generation: active.generation,
      signer: active.signer,
      page: active.page,
      rect,
      anchor,
    });
  }

  function cancel(event: PointerEvent): void {
    if (!drag || drag.pointer !== event.pointerId) return;
    drag = undefined;
    paint();
  }

  for (const [index, { page, layer }] of layers.entries()) {
    layer.addEventListener('pointerdown', (event) => {
      if (!editable || !armed || event.button !== 0) return;
      const start = point(index + 1, event);
      if (!start) return;
      event.preventDefault();
      event.stopPropagation();
      drag = {
        kind: 'draw',
        pointer: event.pointerId,
        page: index + 1,
        generation,
        signer: currentSigner,
        start,
        moved: false,
      };
      try {
        layer.setPointerCapture(event.pointerId);
      } catch {
        drag = undefined;
      }
    });
    layer.addEventListener('pointermove', move);
    layer.addEventListener('pointerup', finish);
    layer.addEventListener('pointercancel', cancel);
    layer.addEventListener('lostpointercapture', cancel);
    // Comment pointing listens to the compatibility mouse events on document.
    // Do not let a signing gesture start or finish a comment at the same time.
    for (const name of ['mousedown', 'mousemove', 'mouseup'] as const) {
      layer.addEventListener(name, (event) => {
        if (editable && armed) event.stopPropagation();
      });
    }
    // The overlay is always the final child, even if the caller later appends chrome.
    if (page.lastElementChild !== layer) page.appendChild(layer);
  }

  const stopCommentPointer = (event: MouseEvent): void => {
    if (editable && armed) event.stopPropagation();
  };
  for (const name of ['mousedown', 'mousemove', 'mouseup'] as const)
    doc.addEventListener(name, stopCommentPointer, true);

  return {
    handle(data: unknown): boolean {
      if (destroyed || !isSigningParentMessage(data)) return false;
      switch (data.type) {
        case 'relic:signing-layer': {
          if (generation !== data.generation || currentSigner !== data.signer)
            drag = undefined;
          generation = data.generation;
          if (placementEpoch !== data.placementEpoch) lastResults = undefined;
          placementEpoch = data.placementEpoch;
          editable = data.editable;
          currentSigner = data.signer;
          boxes = data.boxes;
          if (pages.length > 0) {
            const visible = pages.findIndex(
              (page) => page.getBoundingClientRect().bottom > 0
            );
            post({
              type: 'relic:document-pages',
              count: pages.length,
              current: visible < 0 ? pages.length : visible + 1,
            });
          }
          if (!editable) armed = false;
          doc.documentElement.classList.toggle(
            'relic-signing-active',
            editable && armed
          );
          const focus = focusNewBox;
          focusNewBox = undefined;
          paint(focus);
          return true;
        }
        case 'relic:signing-arm':
          if (data.armed && !editable) return false;
          armed = data.armed;
          drag = undefined;
          doc.documentElement.classList.toggle(
            'relic-signing-active',
            editable && armed
          );
          paint();
          return true;
        case 'relic:signing-add': {
          if (
            !editable ||
            data.signer !== currentSigner ||
            data.page > pages.length
          )
            return false;
          if (boxes.filter((box) => box.signer === data.signer).length >= 20) {
            report('A signer can have at most 20 signature boxes.', data.page);
            return true;
          }
          const count = boxes.filter(
            (box) =>
              box.signer === data.signer && resolve(box).page === data.page
          ).length;
          const rect = {
            x: count % 2 === 0 ? 0.1 : 0.55,
            y: Math.min(0.9, 0.65 + Math.floor(count / 2) * 0.08),
            w: 0.3,
            h: 0.06,
          };
          const anchor = anchorFor(data.page, rect);
          if (!anchor) {
            report(
              'A signature box cannot be placed on this page because its content could not be anchored.',
              data.page
            );
            return true;
          }
          focusNewBox = boxes.length;
          post({
            type: 'relic:signing-box-drawn',
            generation,
            signer: currentSigner,
            page: data.page,
            rect,
            anchor,
          });
          return true;
        }
        case 'relic:reveal-page': {
          const page = pages[data.page - 1];
          if (!page) return false;
          page.scrollIntoView({ block: 'start' });
          return true;
        }
      }
    },
    isArmed: () => editable && armed,
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      drag = undefined;
      doc.documentElement.classList.remove('relic-signing-active');
      for (const name of ['mousedown', 'mousemove', 'mouseup'] as const)
        doc.removeEventListener(name, stopCommentPointer, true);
      for (const { layer } of layers) layer.remove();
      unlockContainers();
    },
  };
}
