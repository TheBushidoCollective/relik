import { renderAsync } from 'docx-preview';
import { walkContentTextNodes } from '../src/comments.ts';
import { collectBlocks } from '../src/document-blocks.ts';
import { XmlReadBudget } from '../src/document-xml-budget.ts';
import { boundedRenderFactory, render } from '../src/frame-docx.ts';
import {
  DocxPaginationLimitError,
  paginateDocx,
  waitForDocxLayout,
} from '../src/frame-docx-paginate.ts';
import { ImageBudget } from '../src/frame-zip-entries.ts';
import { isSigningFrameMessage } from '../src/signing/frame-protocol.ts';

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function quoteText(root: HTMLElement): string {
  return walkContentTextNodes(root)
    .map((node) => node.data)
    .join('');
}

async function fixture(kind: string): Promise<Map<string, Uint8Array>> {
  const response = await fetch(`/fixture/${kind}`);
  const entries = (await response.json()) as [string, number[]][];
  return new Map(entries.map(([path, bytes]) => [path, new Uint8Array(bytes)]));
}

async function unpaged(entries: Map<string, Uint8Array>) {
  const root = document.createElement('div');
  const styles = document.createElement('div');
  document.body.appendChild(root);
  document.head.appendChild(styles);
  const archive = {
    entries,
    budget: new ImageBudget(),
    xmlBudget: new XmlReadBudget(),
  };
  await renderAsync(archive as unknown as Blob, root, styles, {
    renderAltChunks: false,
    trimXmlDeclaration: false,
    useBase64URL: true,
    h: boundedRenderFactory(),
    renderComments: false,
    renderChanges: false,
    experimental: false,
  });
  await waitForDocxLayout(root);
  return { root, styles };
}

export async function docxPaginationCases() {
  const entries = await fixture('large');
  const { root, styles } = await unpaged(entries);
  const beforeBlocks = JSON.stringify(collectBlocks(root, 'docx')?.blocks);
  const beforeQuote = quoteText(root);
  const result = paginateDocx(root, 250_000, 2_000);
  const pages = Array.from(
    root.querySelectorAll<HTMLElement>('.docx-wrapper > section.docx')
  );
  check(
    result.count >= 3 && result.count === pages.length,
    `expected multiple pages, got ${result.count}`
  );
  const wrapper = root.querySelector<HTMLElement>('.docx-wrapper');
  check(wrapper, 'missing DOCX wrapper');
  check(
    wrapper.getBoundingClientRect().bottom -
      pages[pages.length - 1]!.getBoundingClientRect().bottom >=
      48,
    'last page has no fixed bottom reading space'
  );
  check(
    !result.restored && !result.extended,
    `normal document did not fit pages: ${JSON.stringify(result)}`
  );
  check(
    JSON.stringify(collectBlocks(root, 'docx')?.blocks) === beforeBlocks,
    'block snapshot changed'
  );
  check(quoteText(root) === beforeQuote, 'quote text changed');
  check(
    root.querySelectorAll('table tr').length === 40,
    'table rows lost or duplicated'
  );
  for (const [index, page] of pages.entries()) {
    check(
      page.querySelector(':scope > header'),
      `page ${index + 1} has no header`
    );
    check(
      page.querySelector(':scope > footer'),
      `page ${index + 1} has no footer`
    );
    check(
      page.scrollHeight <= page.clientHeight + 1,
      `page ${index + 1} overflows: ${page.scrollHeight}/${page.clientHeight}`
    );
    check(
      Math.abs(page.getBoundingClientRect().height - 1056) < 1,
      `page ${index + 1} is not letter height`
    );
  }
  const merged = root.querySelector<HTMLTableCellElement>('td[rowspan="3"]');
  check(merged, 'missing vertically merged cell');
  const rows = Array.from(root.querySelectorAll('table tr'));
  const mergedRow = merged.closest('tr');
  const rowIndex = rows.indexOf(mergedRow!);
  check(
    rowIndex >= 0 &&
      rows[rowIndex + 2]?.closest('section.docx') ===
        merged.closest('section.docx'),
    'rowspan crossed a page boundary'
  );
  root.remove();
  styles.remove();

  const pageMessage = Promise.withResolvers<{
    count: number;
    current: number;
  }>();
  const real = document.createElement('div');
  document.body.appendChild(real);
  const outcome = await render(real, {
    entries,
    post(message) {
      if ('type' in message && message.type === 'relic:document-pages') {
        if (
          isSigningFrameMessage(message, result.count, 0) &&
          message.type === 'relic:document-pages'
        )
          pageMessage.resolve(message);
        else pageMessage.reject(new Error('Invalid DOCX page message'));
      }
    },
  });
  check(
    outcome.state === 'ready',
    `renderer failed: ${JSON.stringify(outcome)}`
  );
  const pageTimer = setTimeout(
    () =>
      pageMessage.reject(
        new Error('DOCX did not report pages through input.post')
      ),
    5_000
  );
  let announced: { count: number; current: number };
  try {
    announced = await pageMessage.promise;
  } finally {
    clearTimeout(pageTimer);
  }
  check(
    announced.count === result.count && announced.current === 1,
    'the frame did not report its page count'
  );
  check(
    real.querySelectorAll('.docx-wrapper > section.docx').length ===
      result.count,
    'frame did not use pagination'
  );
  check(
    JSON.stringify(collectBlocks(real, 'docx')?.blocks) === beforeBlocks,
    'frame changed blocks'
  );

  const tall = await unpaged(await fixture('oversize'));
  const tallBefore = quoteText(tall.root);
  const extended = paginateDocx(tall.root, 250_000, 2_000);
  check(extended.extended, 'oversize paragraph was not disclosed');
  check(quoteText(tall.root) === tallBefore, 'oversize paragraph lost content');
  const tallPages = Array.from(
    tall.root.querySelectorAll<HTMLElement>('.docx-wrapper > section.docx')
  );
  check(
    tallPages.every((page) => getComputedStyle(page).overflow === 'visible'),
    'oversize content clipped'
  );
  check(
    tallPages.some((page) => page.getBoundingClientRect().height > 1056),
    'oversize page did not extend'
  );
  tall.root.remove();
  tall.styles.remove();

  const row = await unpaged(await fixture('row'));
  const rowText = quoteText(row.root);
  const rowResult = paginateDocx(row.root, 250_000, 2_000);
  check(rowResult.extended, 'oversize table row was not disclosed');
  check(quoteText(row.root) === rowText, 'oversize row lost content');
  check(
    Array.from(
      row.root.querySelectorAll<HTMLElement>('.docx-wrapper > section.docx')
    ).some((page) => page.getBoundingClientRect().height > 1056),
    'oversize row page did not extend'
  );
  row.root.remove();
  row.styles.remove();

  const explicit = await unpaged(await fixture('breaks'));
  const explicitBlocks = JSON.stringify(
    collectBlocks(explicit.root, 'docx')?.blocks
  );
  const explicitQuote = quoteText(explicit.root);
  const explicitBefore = explicit.root.querySelectorAll(
    '.docx-wrapper > section.docx'
  ).length;
  const explicitResult = paginateDocx(explicit.root, 250_000, 2_000);
  check(
    explicitBefore === 3 && explicitResult.count === 3,
    'explicit page breaks changed'
  );
  check(
    JSON.stringify(collectBlocks(explicit.root, 'docx')?.blocks) ===
      explicitBlocks,
    'explicit page blocks changed'
  );
  check(
    quoteText(explicit.root) === explicitQuote,
    'explicit page quote text changed'
  );
  explicit.root.remove();
  explicit.styles.remove();

  const hidden = await unpaged(entries);
  const hiddenBlocks = JSON.stringify(
    collectBlocks(hidden.root, 'docx')?.blocks
  );
  hidden.root.style.display = 'none';
  const hiddenResult = paginateDocx(hidden.root, 250_000, 2_000);
  check(hiddenResult.unmeasurable, 'hidden document was treated as measured');
  hidden.root.style.display = '';
  check(
    hidden.root.querySelector<HTMLElement>('section.docx')?.style.height ===
      'auto',
    'hidden document was left with a clipped fixed-height page'
  );
  check(
    JSON.stringify(collectBlocks(hidden.root, 'docx')?.blocks) === hiddenBlocks,
    'hidden document lost blocks'
  );
  hidden.root.remove();
  hidden.styles.remove();

  const nodeLimited = await unpaged(entries);
  const walker = document.createTreeWalker(
    nodeLimited.root,
    NodeFilter.SHOW_ALL
  );
  let nodes = 0;
  while (walker.nextNode()) nodes++;
  let nodesRefused = false;
  try {
    paginateDocx(nodeLimited.root, nodes, 2_000);
  } catch (error) {
    nodesRefused = error instanceof DocxPaginationLimitError;
  }
  check(nodesRefused, 'cloned nodes bypassed the DOCX size cap');
  nodeLimited.root.remove();
  nodeLimited.styles.remove();

  const workLimited = await unpaged(entries);
  const workText = quoteText(workLimited.root);
  const workResult = paginateDocx(workLimited.root, 250_000, 2_000, 10);
  check(
    workResult.limited && workResult.extended,
    'pagination work was not bounded'
  );
  check(quoteText(workLimited.root) === workText, 'work limit lost content');
  check(
    workLimited.root.querySelector<HTMLElement>('section.docx')?.style
      .height === 'auto',
    'work-limited page clipped its content'
  );
  workLimited.root.remove();
  workLimited.styles.remove();

  const limited = await unpaged(entries);
  let refused = false;
  try {
    paginateDocx(limited.root, 250_000, 1);
  } catch (error) {
    refused = error instanceof DocxPaginationLimitError;
  }
  check(refused, 'page cap did not reject excess pages');
  limited.root.remove();
  limited.styles.remove();
  return {
    pages: result.count,
    rows: rows.length,
    blockCount: JSON.parse(beforeBlocks).length,
    quoteLength: beforeQuote.length,
    oversizedPageCount: tallPages.length,
  };
}
