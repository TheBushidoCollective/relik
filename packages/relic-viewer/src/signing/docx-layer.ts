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
    return {
      page: block.page,
      rect: {
        ...box.rect,
        y: Math.max(0, Math.min(1 - box.rect.h, block.top + box.anchor.offset)),
      },
      anchored: true,
    };
  }
  return {
    page: box.page <= pageCount ? box.page : null,
    rect: box.rect,
    anchored: false,
  };
}

export interface DocxSigningLayer {
  /** The host must first check event.source === window.parent and document readiness. */
  handle(data: unknown): boolean;
  isArmed(): boolean;
  destroy(): void;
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

  let editable = false;
  let currentSigner = 0;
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
    const previousPosition = page.style.position;
    if (doc.defaultView?.getComputedStyle(page).position === 'static')
      page.style.position = 'relative';
    const layer = doc.createElement('div');
    layer.className = 'relic-docx-signing-layer';
    layer.setAttribute('data-relic-page-chrome', '');
    const style = layer.style;
    const computed = doc.defaultView?.getComputedStyle(page);
    style.position = 'absolute';
    // The containing block starts inside the border; signatures use the page's
    // border box, the same rectangle used for all pointer and block geometry.
    style.left = `-${computed?.borderLeftWidth || '0px'}`;
    style.top = `-${computed?.borderTopWidth || '0px'}`;
    style.right = `-${computed?.borderRightWidth || '0px'}`;
    style.bottom = `-${computed?.borderBottomWidth || '0px'}`;
    style.zIndex = '2147483647';
    style.pointerEvents = 'none';
    page.appendChild(layer);
    return { page, layer, previousPosition };
  });

  function report(message: string, pageNumber: number): void {
    const layer = layers[pageNumber - 1]?.layer;
    if (!layer) return;
    let status = layer.querySelector<HTMLElement>(
      '[data-relic-signing-status]'
    );
    if (!status) {
      status = doc.createElement('div');
      status.dataset['relicSigningStatus'] = '';
      status.setAttribute('role', 'status');
      status.style.cssText =
        'position:absolute;left:4%;right:4%;top:2%;z-index:2;padding:.45em .6em;background:#fff;color:#742b16;border:1px solid #742b16;font:14px sans-serif;';
      layer.appendChild(status);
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
    rect: SigningFrameRect
  ): boolean {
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
      index: box.index,
      page: pageNumber,
      rect,
      anchor,
    });
    return true;
  }

  function appendBox(box: SigningFrameBox, resolved: DocxResolvedBox): void {
    if (resolved.page === null) return;
    const layer = layers[resolved.page - 1]?.layer;
    if (!layer) return;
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
      selected = box.index;
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        post({
          type: 'relic:signing-box-changed',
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
      if (changed(box, resolved.page!, rect)) paint(box.index);
    });
    button.addEventListener('pointerdown', (event) => {
      event.stopPropagation();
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
    layer.appendChild(button);
  }

  function paint(focusIndex?: number): void {
    if (destroyed) return;
    for (const { page, layer } of layers) {
      if (page.lastElementChild !== layer) page.appendChild(layer);
      layer.replaceChildren();
      layer.style.pointerEvents = editable && armed ? 'auto' : 'none';
      layer.style.cursor = editable && armed ? 'crosshair' : '';
      layer.style.touchAction = editable && armed ? 'none' : '';
    }
    const results = boxes.map((box) => {
      const result = resolve(box);
      appendBox(box, result);
      return { index: box.index, page: result.page, anchored: result.anchored };
    });
    const serialized = JSON.stringify(results);
    if (serialized !== lastResults) {
      lastResults = serialized;
      post({ type: 'relic:signing-placed', results });
    }
    if (focusIndex !== undefined) {
      for (const { layer } of layers) {
        const button = layer.querySelector<HTMLElement>(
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
      const layer = layers[drag.page - 1]?.layer;
      const rect = rectFromCorners(drag.start, end);
      if (!layer || !rect) return;
      let preview = layer.querySelector<HTMLElement>(
        '[data-relic-signing-preview]'
      );
      if (!preview) {
        preview = doc.createElement('div');
        preview.dataset['relicSigningPreview'] = '';
        preview.style.cssText =
          'position:absolute;box-sizing:border-box;pointer-events:none;border:2px dashed #1958a7;background:rgba(25,88,167,.12);';
        layer.appendChild(preview);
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
        moved = changed(active.box, active.page, {
          ...active.original,
          x: Math.max(
            0,
            Math.min(1 - active.original.w, active.original.x + dx)
          ),
          y: Math.max(
            0,
            Math.min(1 - active.original.h, active.original.y + dy)
          ),
        });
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
    post({ type: 'relic:signing-box-drawn', page: active.page, rect, anchor });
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
        case 'relic:print':
          return false;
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
      for (const { page, layer, previousPosition } of layers) {
        layer.remove();
        page.style.position = previousPosition;
      }
    },
  };
}
