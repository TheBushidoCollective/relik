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
  for (let i = 0; i < pages.length; i++) {
    if (pages[i]!.getBoundingClientRect().top <= reference) current = i;
  }
  const destination = pages[current + direction];
  if (!destination) return false;
  destination.scrollIntoView({ block: 'start' });
  return true;
}
