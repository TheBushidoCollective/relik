/** The opened mark, after its signature and ciphertext have been verified. */
export interface SignatureMarkInput {
  readonly name: string;
  /** Flat [x, y, ...] arrays in the mark pad's unit coordinates, or null for a typed mark. */
  readonly strokes: readonly (readonly number[])[] | null;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Render the signed mark without interpreting its name or points as markup. */
export function createSignatureMarkSvg(
  mark: SignatureMarkInput
): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 1000 300');
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  svg.setAttribute('aria-hidden', 'true');

  if (mark.strokes === null) {
    const text = document.createElementNS(SVG_NS, 'text');
    text.setAttribute('x', '40');
    text.setAttribute('y', '205');
    text.setAttribute('fill', 'currentColor');
    text.setAttribute('font-family', 'cursive');
    text.setAttribute('font-style', 'italic');
    text.setAttribute('font-size', '160');
    // Keep long names inside the viewBox without stretching short names to its full width.
    text.setAttribute(
      'textLength',
      String(Math.min(920, Math.max(80, Array.from(mark.name).length * 95)))
    );
    text.setAttribute('lengthAdjust', 'spacingAndGlyphs');
    text.textContent = mark.name;
    svg.appendChild(text);
  } else {
    for (const stroke of mark.strokes) {
      if (stroke.length < 2) continue;
      const path = document.createElementNS(SVG_NS, 'path');
      const startX = stroke[0]! * 1000;
      const startY = stroke[1]! * 300;
      let data = `M ${startX} ${startY}`;
      // A one-point stroke is a dot, not an invisible move command.
      if (stroke.length === 2) data += ` L ${startX} ${startY}`;
      for (let i = 2; i + 1 < stroke.length; i += 2) {
        data += ` L ${stroke[i]! * 1000} ${stroke[i + 1]! * 300}`;
      }
      path.setAttribute('d', data);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', '3.75');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(path);
    }
  }
  return svg;
}
