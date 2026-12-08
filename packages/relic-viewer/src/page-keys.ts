export function mountPageKeys(
  surface: HTMLElement,
  label: string,
  turn: (direction: -1 | 1) => boolean,
  options: { pageKeys?: boolean; signal?: AbortSignal } = {}
): void {
  surface.tabIndex = 0;
  surface.setAttribute('role', 'region');
  surface.setAttribute('aria-label', label);
  surface.addEventListener(
    'keydown',
    (event) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.target !== surface ||
        surface.ownerDocument.getSelection()?.isCollapsed === false
      )
        return;
      const direction =
        event.key === 'ArrowLeft' ||
        (options.pageKeys && event.key === 'PageUp')
          ? -1
          : event.key === 'ArrowRight' ||
              (options.pageKeys && event.key === 'PageDown')
            ? 1
            : 0;
      if (direction !== 0 && turn(direction)) event.preventDefault();
    },
    options.signal ? { signal: options.signal } : undefined
  );
}

export function turnVisiblePage(
  pages: readonly HTMLElement[],
  direction: -1 | 1
): boolean {
  if (pages.length < 2) return false;
  const reference = window.innerHeight * 0.25;
  let current = 0;
  let aligned = -1;
  for (let i = 0; i < pages.length; i++) {
    const top = pages[i]!.getBoundingClientRect().top;
    if (top <= reference) current = i;
    if (aligned === -1 && Math.abs(top) <= 1) aligned = i;
  }
  const scroller = pages[0]!.ownerDocument.scrollingElement;
  // Closely spaced markers can both be inside the reference band. Prefer the
  // marker aligned by the previous turn, and the first page at document start.
  if (scroller && scroller.scrollTop <= 1) current = 0;
  else if (aligned !== -1) current = aligned;
  // The last page may be too short to reach the reference line when scrolling
  // is clamped at the document's end. Treat its visible marker as the current
  // page so another forward key hits the bound and Back returns to the prior page.
  if (
    scroller &&
    scroller.scrollHeight > scroller.clientHeight &&
    scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1 &&
    pages[pages.length - 1]!.getBoundingClientRect().top < window.innerHeight
  )
    current = pages.length - 1;
  const destination = pages[current + direction];
  if (!destination) return false;
  destination.scrollIntoView({ block: 'start' });
  return true;
}
