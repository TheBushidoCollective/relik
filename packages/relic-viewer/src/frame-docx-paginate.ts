import { collectBlocks } from './document-blocks.ts';
import type { DocumentBlockSnapshot } from './frame-document-protocol.ts';

/** Pagination adds DOM outside docx-preview's bounded element factory. */
export class DocxPaginationLimitError extends Error {}

export interface PaginationResult {
  readonly count: number;
  readonly continued: boolean;
  readonly extended: boolean;
  readonly limited: boolean;
  readonly unmeasurable: boolean;
  readonly defaultPageSize: boolean;
  readonly restored: boolean;
}

interface Move {
  readonly node: Node;
  readonly parent: Node;
  readonly next: Node | null;
}

interface TableCut {
  readonly table: HTMLTableElement;
  readonly rows: readonly HTMLTableRowElement[];
  readonly index: number;
}

interface Cut {
  readonly article?: HTMLElement;
  readonly index: number;
  readonly table?: TableCut;
}

const number = (value: string): number => Number.parseFloat(value) || 0;

function withoutIds(element: Element): void {
  element.removeAttribute('id');
  for (const child of element.querySelectorAll('[id]'))
    child.removeAttribute('id');
}

/** Wait for layout-affecting resources, without letting a broken image stall a document. */
export async function waitForDocxLayout(root: HTMLElement): Promise<boolean> {
  const pending: Promise<unknown>[] = [];
  if (document.fonts) pending.push(document.fonts.ready);
  for (const image of root.querySelectorAll<HTMLImageElement>('img')) {
    if (!image.complete && typeof image.decode === 'function') {
      pending.push(image.decode().catch(() => undefined));
    }
  }
  if (pending.length === 0) return true;
  const { promise: timedOut, resolve } = Promise.withResolvers<false>();
  const timer = setTimeout(() => resolve(false), 3000);
  try {
    return await Promise.race([
      Promise.all(pending).then(
        () => true,
        () => false
      ),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Rows are moved only at a boundary that does not cut through a rowspan. */
function tableGroups(table: HTMLTableElement): {
  rows: HTMLTableRowElement[];
  starts: number[];
} | null {
  const rows: HTMLTableRowElement[] = [];
  for (const child of Array.from(table.children)) {
    if (child.tagName === 'COLGROUP') continue;
    if (child.tagName === 'TR') {
      rows.push(child as HTMLTableRowElement);
    } else if (/^(?:THEAD|TBODY|TFOOT)$/.test(child.tagName)) {
      for (const row of Array.from(child.children)) {
        if (row.tagName !== 'TR') return null;
        rows.push(row as HTMLTableRowElement);
      }
    } else {
      return null;
    }
  }
  if (rows.length === 0) return null;
  const starts = [0];
  let through = 0;
  for (let i = 0; i < rows.length; i++) {
    for (const cell of Array.from(rows[i]!.cells)) {
      const span = cell.rowSpan;
      through = Math.max(through, span === 0 ? rows.length - 1 : i + span - 1);
    }
    if (i >= through && i + 1 < rows.length) starts.push(i + 1);
  }
  return { rows, starts };
}
function sameBlocks(
  left: DocumentBlockSnapshot | null,
  right: DocumentBlockSnapshot | null
): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.blocks.length === right.blocks.length &&
    left.blocks.every((block, i) => {
      const other = right.blocks[i];
      return (
        other !== undefined &&
        block.kind === other.kind &&
        block.text === other.text &&
        block.part === other.part
      );
    })
  );
}

/**
 * Lay out pages without splitting text blocks. Oversize blocks and structures
 * that cannot be split safely extend the sheet instead of being clipped.
 */
export function paginateDocx(
  root: HTMLElement,
  maxElements: number,
  maxPages: number,
  maxMoves = 500_000
): PaginationResult {
  // Page zoom scales page margins; the reading gutter must stay unscaled.
  for (const wrapper of root.querySelectorAll<HTMLElement>('.docx-wrapper'))
    wrapper.style.paddingBottom = '3rem';
  const originals = Array.from(
    root.querySelectorAll<HTMLElement>('.docx-wrapper > section.docx')
  );
  const before = collectBlocks(root, 'docx');
  const moves: Move[] = [];
  const created: Node[] = [];
  const recorded = new WeakSet<Node>();
  const initial = document.createTreeWalker(root, NodeFilter.SHOW_ALL);
  let nodes = 0;
  while (initial.nextNode()) {
    if (++nodes > maxElements) throw new DocxPaginationLimitError();
  }
  let count = originals.length;
  let continued = false;
  let extended = false;
  let limited = false;
  let moveCount = 0;
  let unmeasurable = false;
  let defaultPageSize = false;
  if (count > maxPages) throw new DocxPaginationLimitError();

  function clone<T extends Element>(element: T, deep: boolean): T {
    let added = 1;
    if (deep) {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_ALL);
      while (walker.nextNode()) {
        if (nodes + ++added > maxElements) throw new DocxPaginationLimitError();
      }
    }
    if (nodes + added > maxElements) throw new DocxPaginationLimitError();
    nodes += added;
    const result = element.cloneNode(deep) as T;
    withoutIds(result);
    created.push(result);
    return result;
  }

  function move(node: Node, parent: Node, next: Node | null = null): void {
    if (!node.parentNode) throw new Error('Missing DOCX node parent');
    if (!recorded.has(node)) {
      recorded.add(node);
      moves.push({ node, parent: node.parentNode, next: node.nextSibling });
    }
    parent.insertBefore(node, next);
  }

  function chrome(element: HTMLElement): HTMLElement {
    const result = clone(element, true);
    result.setAttribute('data-relic-page-chrome', '');
    result.setAttribute('aria-hidden', 'true');
    return result;
  }

  function tableTail(cut: TableCut): HTMLTableElement {
    const result = clone(cut.table, false);
    for (const child of Array.from(cut.table.children)) {
      if (child.tagName === 'COLGROUP') result.appendChild(clone(child, true));
    }
    let oldGroup: Element | null = null;
    let newGroup: Element | null = null;
    for (let i = cut.index; i < cut.rows.length; i++) {
      const row = cut.rows[i]!;
      const group = row.parentElement!;
      if (group === cut.table) {
        move(row, result);
      } else {
        if (oldGroup !== group) {
          oldGroup = group;
          newGroup = clone(group, false);
          result.appendChild(newGroup);
        }
        move(row, newGroup!);
      }
    }
    return result;
  }

  function continuePage(page: HTMLElement, cut: Cut): HTMLElement | null {
    const siblings = Array.from(page.children) as HTMLElement[];
    const footer = siblings.find((child) => child.tagName === 'FOOTER');
    const start = cut.article ? siblings.indexOf(cut.article) + 1 : cut.index;
    const following = siblings.slice(start).filter((child) => child !== footer);
    const children = cut.article ? Array.from(cut.article.children) : [];
    const tail = children.slice(cut.index);
    if (!cut.table && tail.length === 0 && following.length === 0) return null;
    const needed =
      tail.length +
      following.length +
      (cut.table ? cut.table.rows.length - cut.table.index : 0) +
      (footer ? 1 : 0);
    if (needed > maxMoves - moveCount) {
      limited = true;
      return null;
    }
    moveCount += needed;
    if (++count > maxPages) throw new DocxPaginationLimitError();
    const next = clone(page, false);
    page.parentNode!.insertBefore(next, page.nextSibling);
    const header = siblings.find((child) => child.tagName === 'HEADER');
    if (header) next.appendChild(chrome(header));
    if (cut.article && (cut.table || tail.length > 0)) {
      const article = clone(cut.article, false);
      next.appendChild(article);
      if (cut.table) article.appendChild(tableTail(cut.table));
      for (const child of tail) move(child, article);
    }
    for (const child of following) move(child, next);
    if (footer) {
      const copy = chrome(footer);
      move(footer, next);
      page.appendChild(copy);
    }
    continued = true;
    return next;
  }

  for (const original of originals) {
    if (!original.style.width) {
      original.style.width = '8.5in';
      defaultPageSize = true;
    }
    if (!original.style.minHeight) {
      original.style.minHeight = '11in';
      defaultPageSize = true;
    }
    original.style.height = original.style.minHeight;
    original.style.overflow = 'visible';
    let page: HTMLElement | null = original;
    while (page) {
      if (page.clientWidth === 0 || page.clientHeight === 0) {
        page.style.height = 'auto';
        unmeasurable = true;
        break;
      }
      const pageRect = page.getBoundingClientRect();
      const style = getComputedStyle(page);
      const children = Array.from(page.children) as HTMLElement[];
      const footer = children.find((child) => child.tagName === 'FOOTER');
      const footerStyle = footer ? getComputedStyle(footer) : null;
      const footerHeight =
        footer && footerStyle
          ? footer.getBoundingClientRect().height +
            number(footerStyle.marginTop) +
            number(footerStyle.marginBottom)
          : 0;
      const bottom =
        pageRect.top +
        page.clientHeight -
        number(style.paddingBottom) -
        footerHeight;
      let hasContent = false;
      let cut: Cut | undefined;
      let oversized = false;
      for (let i = 0; i < children.length && !cut; i++) {
        const child = children[i]!;
        if (child.tagName === 'HEADER' || child.tagName === 'FOOTER') continue;
        if (child.tagName !== 'ARTICLE') {
          if (child.getBoundingClientRect().bottom > bottom + 1) {
            oversized = !hasContent;
            cut = { index: oversized ? i + 1 : i };
          }
          hasContent = true;
          continue;
        }
        const article = child;
        const articleStyle = getComputedStyle(article);
        const multiColumn =
          articleStyle.columnCount !== 'auto' &&
          articleStyle.columnCount !== '1';
        const looseText = Array.from(article.childNodes).some(
          (node) =>
            node.nodeType === Node.TEXT_NODE && !!node.textContent?.trim()
        );
        const blocks = Array.from(article.children) as HTMLElement[];
        if (multiColumn || looseText || blocks.length === 0) {
          if (article.getBoundingClientRect().bottom > bottom + 1) {
            oversized = !hasContent;
            cut = { index: oversized ? i + 1 : i };
          }
          hasContent = true;
          continue;
        }
        for (let j = 0; j < blocks.length; j++) {
          const block = blocks[j]!;
          const rect = block.getBoundingClientRect();
          const blockBottom =
            rect.bottom +
            Math.max(0, number(getComputedStyle(block).marginBottom));
          if (blockBottom <= bottom + 1) {
            hasContent = true;
            continue;
          }
          if (block.tagName === 'TABLE') {
            const table = block as HTMLTableElement;
            const groups = tableGroups(table);
            if (groups) {
              const firstOverflow = groups.rows.findIndex(
                (row) => row.getBoundingClientRect().bottom > bottom + 1
              );
              if (firstOverflow >= 0) {
                const split =
                  groups.starts
                    .filter((start) => start <= firstOverflow)
                    .at(-1) ?? 0;
                if (split > 0) {
                  cut = {
                    article,
                    index: j + 1,
                    table: { table, rows: groups.rows, index: split },
                  };
                  break;
                }
                if (!hasContent) {
                  const afterGroup = groups.starts[1];
                  oversized = true;
                  cut =
                    afterGroup === undefined
                      ? { article, index: j + 1 }
                      : {
                          article,
                          index: j + 1,
                          table: {
                            table,
                            rows: groups.rows,
                            index: afterGroup,
                          },
                        };
                  break;
                }
              }
            }
          }
          oversized = !hasContent;
          cut = { article, index: oversized ? j + 1 : j };
          break;
        }
      }
      if (!cut) {
        if (page.scrollHeight > page.clientHeight + 1) {
          page.style.height = 'auto';
          extended = true;
        }
        break;
      }
      const next = continuePage(page, cut);
      if (oversized || !next || page.scrollHeight > page.clientHeight + 1) {
        page.style.height = 'auto';
        extended = true;
      }
      page = next;
    }
  }

  if (!sameBlocks(before, collectBlocks(root, 'docx'))) {
    for (let i = moves.length - 1; i >= 0; i--) {
      const { node, parent, next } = moves[i]!;
      parent.insertBefore(node, next?.parentNode === parent ? next : null);
    }
    for (let i = created.length - 1; i >= 0; i--)
      created[i]!.parentNode?.removeChild(created[i]!);
    for (const page of originals) page.style.height = 'auto';
    return {
      count: originals.length,
      continued: false,
      extended: true,
      limited,
      unmeasurable,
      defaultPageSize,
      restored: true,
    };
  }
  return {
    count,
    continued,
    extended,
    limited,
    unmeasurable,
    defaultPageSize,
    restored: false,
  };
}
