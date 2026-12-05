/**
 * The scrolling document's size in pixels, or undefined before it has one.
 *
 * The frame runtime and the DOCX mark space both normalize unit coordinates by this
 * size, so a stored pin or region means the same place on both sides.
 */
export function documentSize(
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
