import type { SigningBox } from '@relic/format/signing';
import { boxFromUnit, rectFromCorners, unitFromPointer } from '../anchoring.ts';
import { createSignatureMarkSvg, type SignatureMarkInput } from './mark-svg.ts';

/** Signed marks must only be supplied after signature verification and decryption. */
export type SigningBoxAppearance =
  | {
      readonly state: 'signed';
      readonly mark: SignatureMarkInput;
      readonly caption: string;
    }
  | {
      readonly state: 'unverified' | 'withheld';
      readonly caption?: string;
    };

/** Refuse the whole request if any box names a page the PDF does not contain. */
export function signingPagesFit(
  boxes: readonly SigningBox[],
  pages: number
): boolean {
  return (
    Number.isInteger(pages) &&
    pages >= 1 &&
    boxes.every((box) => box.page <= pages)
  );
}

/** Paint boxes against the current PDF canvas, not against the scrolling stage. */
export function mountSigningBoxes(input: {
  readonly stage: HTMLElement;
  readonly boxes: () => readonly SigningBox[];
  readonly signer: () => number;
  readonly editable: boolean;
  readonly onChange: (boxes: readonly SigningBox[]) => void;
  readonly onSign?: () => void;
  readonly appearance?: (signer: number) => SigningBoxAppearance | undefined;
}): () => void {
  let overlay: HTMLElement | undefined;
  let canvas: HTMLCanvasElement | undefined;
  let origin: { x: number; y: number } | undefined;
  let selected = -1;
  const host = input.stage;
  function page(): number {
    return Number(canvas?.dataset['pageNumber'] ?? 0);
  }
  function paint(): void {
    canvas =
      host.querySelector<HTMLCanvasElement>('canvas.relic-page') ?? undefined;
    if (!canvas?.parentElement) return;
    const parent = canvas.parentElement;
    if (overlay?.parentElement !== parent) {
      overlay?.remove();
      overlay = document.createElement('div');
      overlay.className = input.editable
        ? 'signing-box-overlay is-editable'
        : 'signing-box-overlay';
      parent.appendChild(overlay);
      overlay.addEventListener('pointerdown', start);
      overlay.addEventListener('pointerup', finish);
    }
    overlay.replaceChildren();
    for (const [index, box] of input.boxes().entries()) {
      if (box.page !== page()) continue;
      const position = boxFromUnit({ host: parent, content: canvas }, box.rect);
      if (!position) continue;
      // The composer keeps the original interactive controls even if a caller
      // has appearance data; signed and withheld boxes are read-only.
      const appearance = input.editable
        ? undefined
        : input.appearance?.(box.signer);
      const element: HTMLElement = document.createElement(
        appearance ? 'div' : 'button'
      );
      if (element instanceof HTMLButtonElement) element.type = 'button';
      element.dataset['boxIndex'] = String(index);
      element.className = `signing-box signer-${box.signer % 4}${index === selected ? ' is-selected' : ''}`;
      element.style.left = `${position.left}px`;
      element.style.top = `${position.top}px`;
      element.style.width = `${position.width}px`;
      element.style.height = `${position.height}px`;
      const label = `Signature box for signer ${box.signer + 1}, page ${box.page}`;
      if (appearance?.state === 'signed') {
        element.setAttribute('role', 'img');
        element.setAttribute(
          'aria-label',
          `${label}: signed, ${appearance.caption}`
        );
        element.style.display = 'flex';
        element.style.flexDirection = 'column';
        element.style.boxSizing = 'border-box';
        element.style.padding = '2px';
        element.style.border = '0';
        element.style.background = 'transparent';
        element.style.color = '#111';
        const mark = createSignatureMarkSvg(appearance.mark);
        mark.style.display = 'block';
        mark.style.flex = '1 1 0';
        mark.style.minHeight = '0';
        mark.style.height = '0';
        const caption = document.createElement('span');
        caption.textContent = appearance.caption;
        caption.title = appearance.caption;
        caption.style.fontFamily = 'sans-serif';
        caption.style.fontWeight = 'normal';
        caption.style.lineHeight = '1.15';
        caption.style.whiteSpace = 'nowrap';
        caption.style.overflow = 'hidden';
        caption.style.fontSize = `${Math.max(1, Math.min(10, position.height * 0.2, (position.width - 4) / Math.max(1, Array.from(appearance.caption).length * 1.1)))}px`;
        element.append(mark, caption);
      } else if (appearance) {
        const status =
          appearance.state === 'withheld'
            ? 'Signed (receipt withheld)'
            : 'Signature unverified';
        element.textContent = appearance.caption
          ? `${status}: ${appearance.caption}`
          : status;
        element.setAttribute('role', 'img');
        element.setAttribute('aria-label', `${label}: ${element.textContent}`);
      } else {
        element.textContent =
          !input.editable && box.signer === input.signer()
            ? 'Sign here'
            : `Signer ${box.signer + 1}`;
        element.setAttribute('aria-label', label);
      }
      element.addEventListener('pointerdown', (event) =>
        event.stopPropagation()
      );
      element.addEventListener('click', () => {
        if (input.editable) {
          selected = index;
          paint();
          overlay
            ?.querySelector<HTMLElement>(`[data-box-index="${index}"]`)
            ?.focus();
        } else if (!appearance && box.signer === input.signer())
          input.onSign?.();
      });
      element.addEventListener('keydown', (event) => {
        selected = index;
        if (!input.editable) return;
        const boxes = [...input.boxes()];
        if (event.key === 'Delete' || event.key === 'Backspace') {
          event.preventDefault();
          boxes.splice(index, 1);
          selected = -1;
        } else {
          const step = 0.005;
          const dx =
            event.key === 'ArrowLeft'
              ? -step
              : event.key === 'ArrowRight'
                ? step
                : 0;
          const dy =
            event.key === 'ArrowUp'
              ? -step
              : event.key === 'ArrowDown'
                ? step
                : 0;
          if (dx === 0 && dy === 0) return;
          event.preventDefault();
          const rect = { ...box.rect };
          if (event.shiftKey) {
            rect.w = Math.max(0.005, Math.min(1 - rect.x, rect.w + dx));
            rect.h = Math.max(0.005, Math.min(1 - rect.y, rect.h + dy));
          } else {
            rect.x = Math.max(0, Math.min(1 - rect.w, rect.x + dx));
            rect.y = Math.max(0, Math.min(1 - rect.h, rect.y + dy));
          }
          boxes[index] = { ...box, rect };
        }
        input.onChange(boxes);
        paint();
        if (selected !== -1) {
          overlay
            ?.querySelector<HTMLElement>(`[data-box-index="${index}"]`)
            ?.focus();
        }
      });
      overlay.appendChild(element);
    }
  }
  function start(event: PointerEvent): void {
    if (!input.editable || !canvas || !overlay) return;
    origin = unitFromPointer(
      { host: overlay, content: canvas },
      event.clientX,
      event.clientY
    );
    if (origin) overlay.setPointerCapture(event.pointerId);
  }
  function finish(event: PointerEvent): void {
    if (!origin || !canvas || !overlay) return;
    const end = unitFromPointer(
      { host: overlay, content: canvas },
      event.clientX,
      event.clientY
    );
    const rect = end && rectFromCorners(origin, end);
    origin = undefined;
    if (
      !rect ||
      input.boxes().filter((box) => box.signer === input.signer()).length >= 20
    )
      return;
    input.onChange([
      ...input.boxes(),
      { signer: input.signer(), page: page(), rect },
    ]);
    paint();
  }
  const observer = new MutationObserver((records) => {
    if (records.some((record) => !overlay?.contains(record.target))) paint();
  });
  observer.observe(host, { childList: true, subtree: true });
  host.addEventListener('relic:page-changed', paint);
  const resize = new ResizeObserver(paint);
  resize.observe(host);
  paint();
  return () => {
    observer.disconnect();
    resize.disconnect();
    host.removeEventListener('relic:page-changed', paint);
    overlay?.remove();
  };
}
