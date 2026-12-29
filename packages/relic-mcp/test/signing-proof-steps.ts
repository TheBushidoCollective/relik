import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeKey, openAnyRelic } from '@relic/format';
import type { MemoryStorage } from '@relic/server/src/storage.ts';
import type { RunningProofBrowser } from './decision-proof-steps.ts';
import { click, goto, poll, type Actor } from './private-shares-steps.ts';
import { docxV1 } from './version-compare-fixtures.ts';

/* A real virtual-authenticator assertion over the supplied challenge. */
export async function pageSigningAssertion(args: {
  challenge: string;
  rpId: string;
  allowCredentials: Array<{ id: string }>;
}) {
  const bytes = (text: string) =>
    Uint8Array.from(
      atob(
        text.replace(/-/g, '+').replace(/_/g, '/') +
          '='.repeat((4 - (text.length % 4)) % 4)
      ),
      (c) => c.charCodeAt(0)
    );
  const encode = (data: ArrayBuffer | null) => {
    if (data === null) return null;
    return btoa(String.fromCharCode(...new Uint8Array(data)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  };
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: bytes(args.challenge),
      rpId: args.rpId,
      allowCredentials: args.allowCredentials.map((c) => ({
        type: 'public-key',
        id: bytes(c.id),
      })),
      userVerification: 'required',
    },
  })) as PublicKeyCredential;
  if (!credential) throw new Error('passkey assertion cancelled');
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: encode(credential.rawId),
    type: 'public-key',
    response: {
      clientDataJSON: encode(response.clientDataJSON),
      authenticatorData: encode(response.authenticatorData),
      signature: encode(response.signature),
      userHandle: encode(response.userHandle),
    },
  };
}

type McpCall = (
  name: string,
  args: Record<string, unknown>
) => Promise<Record<string, unknown>>;

interface ProofLayout {
  v: number;
  member?: string | null;
  boxes: Array<{
    page: number;
    signer: number;
    rect: { x: number; y: number; w: number; h: number };
    anchor?: { block: number; offset: number; sha256: string };
  }>;
}

interface SigningRead {
  requests: Array<{
    status: string;
    layout: ProofLayout;
    signers: Array<{ email: string; name: string | null; status: string }>;
  }>;
}

interface PlacementProofInput {
  origin: string;
  scratch: string;
  statePath: string;
  storage: MemoryStorage;
  owner: Actor;
  reader: Actor;
  ownerIdentityId: string;
  mcp: McpCall;
}

function stringValue(value: unknown): string {
  assert.equal(typeof value, 'string');
  return value as string;
}

async function clickText(
  browser: RunningProofBrowser,
  selector: string,
  text: string
) {
  await poll(`enabled ${text}`, 25000, async () =>
    (await browser.evaluate<boolean>(`Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
      .some(b => b.textContent.trim() === ${JSON.stringify(text)} && !b.disabled)`))
      ? true
      : undefined
  );
  await browser.evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(selector)}))
    .find(b => b.textContent.trim() === ${JSON.stringify(text)} && !b.disabled).click()`);
}

async function currentRequest(mcp: McpCall, relicId: string) {
  const read = (await mcp('relic_read_signing', {
    relic_id: relicId,
  })) as unknown as SigningRead;
  assert.equal(read.requests.length, 1);
  return read.requests[0]!;
}

async function startComposer(
  browser: RunningProofBrowser,
  url: string,
  email: string,
  readySelector: string
) {
  await goto(browser, url);
  await browser.waitForSelector(readySelector, 30000);
  await click(browser, '[data-action="open-signing"]');
  await browser.waitForSelector('.signing-panel input[type=email]', 25000);
  await browser.evaluate(`(() => {
    const field = document.querySelector('.signing-panel input[type=email]');
    field.value = ${JSON.stringify(email)};
    field.dispatchEvent(new Event('input', {bubbles:true}));
  })()`);
}

async function sendComposer(browser: RunningProofBrowser) {
  await poll('one placed signing box', 25000, async () =>
    (await browser.evaluate<boolean>(
      `document.querySelector('.signing-panel .row-meta')?.textContent.trim() === '1 box'`
    ))
      ? true
      : undefined
  );
  await clickText(browser, '.signing-panel button', 'Review and send');
  await clickText(browser, '.signing-panel button', 'Send with passkey');
}

async function signAsReader(browser: RunningProofBrowser, name: string) {
  await browser.waitForSelector(
    '.signing-panel input:not([type=checkbox])',
    25000
  );
  await browser.evaluate(`(() => {
    const panel = document.querySelector('.signing-panel');
    const field = panel.querySelector('input:not([type=checkbox])');
    field.value = ${JSON.stringify(name)};
    field.dispatchEvent(new Event('input', {bubbles:true}));
    panel.querySelector('input[type=checkbox]').click();
  })()`);
  await click(browser, '.signing-panel .sign-row button.primary');
}

async function completedRequest(mcp: McpCall, relicId: string) {
  return poll('completed placed signature', 25000, async () => {
    const request = await currentRequest(mcp, relicId);
    return request.status === 'complete' ? request : undefined;
  });
}

async function checkCertificate(
  input: PlacementProofInput,
  relicId: string,
  file: string,
  certificateName: string
) {
  const certificate = join(input.scratch, certificateName);
  const saved = (await input.mcp('relic_read_signing', {
    relic_id: relicId,
    save_certificate_to: certificate,
  })) as unknown as SigningRead;
  assert.equal(saved.requests[0]?.status, 'complete');
  const verification = await input.mcp('relic_verify_certificate', {
    certificate_path: certificate,
    file_path: file,
    trusted_owner_identity_id: input.ownerIdentityId,
  });
  assert.equal(verification.valid, true, JSON.stringify(verification));
  assert.equal(verification.content, 'match');
  const checks = verification.checks as Array<{ id: string; ok: boolean }>;
  assert.ok(checks.some((check) => check.id === 'appearance' && check.ok));
}

interface FrameTree {
  frame: { id: string };
  childFrames?: FrameTree[];
}

interface DocxWorld {
  readonly sessionId: string;
  readonly contextId: number;
}

async function docxWorld(browser: RunningProofBrowser): Promise<DocxWorld> {
  let diagnostic: Record<string, unknown> = {};
  const frame = await poll('DOCX sandbox frame', 25000, async () => {
    const document = (await browser.cdp.send(
      'DOM.getDocument',
      { depth: 0 },
      browser.sessionId
    )) as { root: { nodeId: number } };
    const selected = (await browser.cdp.send(
      'DOM.querySelector',
      { nodeId: document.root.nodeId, selector: '.doc-document iframe' },
      browser.sessionId
    )) as { nodeId: number };
    if (!selected.nodeId) {
      diagnostic = { iframe: 'missing' };
      return undefined;
    }
    const described = (await browser.cdp.send(
      'DOM.describeNode',
      { nodeId: selected.nodeId },
      browser.sessionId
    )) as { node: { frameId?: string } };
    const frameId = described.node.frameId;
    if (!frameId) {
      diagnostic = { iframe: 'present', frameId: 'missing' };
      return undefined;
    }
    const tree = (await browser.cdp.send(
      'Page.getFrameTree',
      {},
      browser.sessionId
    )) as { frameTree: FrameTree };
    const frameIds: string[] = [];
    const collect = (node: FrameTree): void => {
      frameIds.push(node.frame.id);
      node.childFrames?.forEach(collect);
    };
    collect(tree.frameTree);
    if (frameIds.includes(frameId))
      return { frameId, sessionId: browser.sessionId };

    // A cross-site iframe can be hosted in a separate renderer target, which
    // is intentionally absent from the parent target's Page.getFrameTree.
    const targets = (await browser.cdp.send('Target.getTargets')) as {
      targetInfos: Array<{ targetId: string; type: string }>;
    };
    const iframes = targets.targetInfos.filter(
      (target) => target.type === 'iframe'
    );
    diagnostic = {
      iframe: 'present',
      frameId,
      parentFrameIds: frameIds,
      iframeTargetIds: iframes.map((target) => target.targetId),
    };
    if (!iframes.some((target) => target.targetId === frameId))
      return undefined;
    const attached = (await browser.cdp.send('Target.attachToTarget', {
      targetId: frameId,
      flatten: true,
    })) as { sessionId: string };
    await browser.cdp.send('Page.enable', {}, attached.sessionId);
    return { frameId, sessionId: attached.sessionId };
  }).catch((error: unknown) => {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}: ${JSON.stringify(diagnostic)}`
    );
  });
  const world = (await browser.cdp.send(
    'Page.createIsolatedWorld',
    {
      frameId: frame.frameId,
      worldName: 'signing-placement-proof',
    },
    frame.sessionId
  )) as { executionContextId: number };
  console.log(
    `SIGNING_PATH_DOCX_FRAME mode=${frame.sessionId === browser.sessionId ? 'in-process' : 'out-of-process'}`
  );
  return { sessionId: frame.sessionId, contextId: world.executionContextId };
}
async function frameValue<T>(
  browser: RunningProofBrowser,
  world: DocxWorld,
  expression: string
): Promise<T> {
  const result = (await browser.cdp.send(
    'Runtime.evaluate',
    {
      contextId: world.contextId,
      expression,
      awaitPromise: true,
      returnByValue: true,
    },
    world.sessionId
  )) as {
    result: { value: T };
    exceptionDetails?: unknown;
  };
  if (result.exceptionDetails)
    throw new Error(
      `DOCX frame evaluation: ${JSON.stringify(result.exceptionDetails)}`
    );
  return result.result.value;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function dragBox(browser: RunningProofBrowser, rect: Rect) {
  const from = { x: rect.x + rect.width * 0.15, y: rect.y + rect.height * 0.2 };
  const to = { x: rect.x + rect.width * 0.45, y: rect.y + rect.height * 0.28 };
  const viewport = await browser.evaluate<{ width: number; height: number }>(
    '({width:innerWidth,height:innerHeight})'
  );
  assert.ok(
    from.x >= 0 &&
      from.y >= 0 &&
      to.x < viewport.width &&
      to.y < viewport.height,
    `placement is outside the viewport: ${JSON.stringify({ from, to, viewport })}`
  );
  await browser.cdp.send(
    'Input.dispatchMouseEvent',
    {
      type: 'mouseMoved',
      ...from,
    },
    browser.sessionId
  );
  await browser.cdp.send(
    'Input.dispatchMouseEvent',
    {
      type: 'mousePressed',
      ...from,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    },
    browser.sessionId
  );
  await browser.cdp.send(
    'Input.dispatchMouseEvent',
    {
      type: 'mouseMoved',
      ...to,
      button: 'left',
      buttons: 1,
    },
    browser.sessionId
  );
  await browser.cdp.send(
    'Input.dispatchMouseEvent',
    {
      type: 'mouseReleased',
      ...to,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    },
    browser.sessionId
  );
}

async function docxPageRect(
  browser: RunningProofBrowser,
  world: DocxWorld
): Promise<Rect> {
  await browser.evaluate(
    `document.querySelector('.doc-document iframe').scrollIntoView({block:'start'})`
  );
  const page = await frameValue<Rect>(
    browser,
    world,
    `(() => {
    const page = document.querySelector('section.docx');
    page.scrollIntoView({block:'start'});
    const r = page.getBoundingClientRect();
    return {x:r.x,y:r.y,width:r.width,height:r.height};
  })()`
  );
  const frame = await browser.evaluate<Rect>(`(() => {
    const r = document.querySelector('.doc-document iframe').getBoundingClientRect();
    return {x:r.x,y:r.y,width:r.width,height:r.height};
  })()`);
  return { ...page, x: frame.x + page.x, y: frame.y + page.y };
}

interface DocxMark {
  anchor: string;
  name: string;
  caption: string;
  rect: { x: number; y: number; w: number; h: number };
}

async function docxMark(browser: RunningProofBrowser, world: DocxWorld) {
  return poll(
    'anchored DOCX mark',
    25000,
    async () =>
      (await frameValue<DocxMark | null>(
        browser,
        world,
        `(() => {
      const page = document.querySelector('section.docx');
      const host = page?.querySelector('[data-relic-page-chrome]');
      const box = host?.shadowRoot?.querySelector('[data-relic-signing-box="0"]');
      const svg = box?.querySelector('svg text');
      if (!page || !box || !svg) return null;
      const p = page.getBoundingClientRect(), r = box.getBoundingClientRect();
      return {anchor:box.dataset.anchor, name:svg.textContent, caption:box.querySelector('span')?.textContent,
        rect:{x:(r.x-p.x)/p.width,y:(r.y-p.y)/p.height,w:r.width/p.width,h:r.height/p.height}};
    })()`
      )) ?? undefined
  );
}

function assertRectClose(
  actual: ProofLayout['boxes'][number]['rect'],
  expected: ProofLayout['boxes'][number]['rect']
) {
  for (const key of ['x', 'y', 'w', 'h'] as const)
    assert.ok(
      Math.abs(actual[key] - expected[key]) < 0.015,
      `${key}: ${actual[key]} != ${expected[key]}`
    );
}

function pdfFixture(label: string): Uint8Array {
  const stream = `BT /F1 24 Tf 100 700 Td (${label}) Tj ET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets)
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

/** Place and sign through the real viewer; read and verify via the selected MCP bundle. */
export async function runSigningPlacementProof(input: PlacementProofInput) {
  const { owner, reader, mcp } = input;
  for (const actor of [owner, reader])
    await actor.browser.cdp.send(
      'Emulation.setDeviceMetricsOverride',
      {
        width: 1440,
        height: 1200,
        deviceScaleFactor: 1,
        mobile: false,
      },
      actor.browser.sessionId
    );

  const docxFile = join(input.scratch, 'signing-placement.docx');
  await Bun.write(docxFile, await docxV1());
  const docx = await mcp('relic_publish', { path: docxFile, cover: false });
  const docxId = stringValue(docx.relic_id);
  await mcp('relic_settings', { relic_id: docxId, signing: true });
  const docxUrl = stringValue(docx.url);
  await startComposer(
    owner.browser,
    docxUrl,
    reader.email,
    '.doc-document[data-render-state="ready"]'
  );
  const ownerWorld = await docxWorld(owner.browser);
  await poll('armed DOCX signing layer', 25000, async () =>
    (await frameValue<boolean>(
      owner.browser,
      ownerWorld,
      `(() => {
      const host = document.querySelector('[data-relic-page-chrome]');
      return !!host?.shadowRoot && getComputedStyle(host).pointerEvents === 'auto';
    })()`
    ))
      ? true
      : undefined
  );
  await dragBox(owner.browser, await docxPageRect(owner.browser, ownerWorld));
  await sendComposer(owner.browser);
  const docxRequest = await poll('created DOCX request', 25000, async () => {
    const read = (await mcp('relic_read_signing', {
      relic_id: docxId,
    })) as unknown as SigningRead;
    return read.requests[0];
  });
  assert.equal(docxRequest.layout.v, 2);
  assert.equal(docxRequest.layout.member, null);
  assert.equal(docxRequest.layout.boxes.length, 1);
  const docxBox = docxRequest.layout.boxes[0]!;
  assert.equal(docxBox.page, 1);
  assert.equal(docxBox.signer, 0);
  assert.ok(docxBox.anchor);
  assert.match(docxBox.anchor.sha256, /^[0-9a-f]{64}$/);
  assertRectClose(docxBox.rect, { x: 0.15, y: 0.2, w: 0.3, h: 0.08 });

  await goto(reader.browser, docxUrl);
  await reader.browser.waitForSelector(
    '.doc-document[data-render-state="ready"]',
    30000
  );
  const readerWorld = await docxWorld(reader.browser);
  await poll('DOCX signer box', 25000, async () =>
    (await frameValue<boolean>(
      reader.browser,
      readerWorld,
      `!!document.querySelector('[data-relic-page-chrome]')?.shadowRoot?.querySelector('[data-relic-signing-box="0"][data-anchor="confirmed"]')`
    ))
      ? true
      : undefined
  );
  await frameValue(
    reader.browser,
    readerWorld,
    `document.querySelector('[data-relic-page-chrome]').shadowRoot.querySelector('[data-relic-signing-box="0"]').click()`
  );
  await signAsReader(reader.browser, 'Ana Signer');
  const signedDocx = await completedRequest(mcp, docxId);
  assert.equal(signedDocx.signers[0]?.name, 'Ana Signer');
  assert.equal(signedDocx.signers[0]?.email, reader.email);
  const placed = await docxMark(reader.browser, readerWorld);
  assert.equal(placed.anchor, 'confirmed');
  assert.equal(placed.name, 'Ana Signer');
  assert.ok(placed.caption.includes(reader.email), placed.caption);
  assertRectClose(placed.rect, docxBox.rect);
  await checkCertificate(
    input,
    docxId,
    docxFile,
    'docx-signing-certificate.json'
  );
  console.log('SIGNING_PATH_DOCX_V2_OK');

  const folder = join(input.scratch, 'signing-folder');
  await mkdir(folder);
  await Bun.write(join(folder, 'A.pdf'), pdfFixture('Document A'));
  await Bun.write(join(folder, 'B.pdf'), pdfFixture('Document B'));
  const publishedFolder = await mcp('relic_publish', {
    path: folder,
    open_first: 'A.pdf',
    cover: false,
  });
  const folderId = stringValue(publishedFolder.relic_id);
  await mcp('relic_settings', { relic_id: folderId, signing: true });
  const folderUrl = stringValue(publishedFolder.url);
  await startComposer(
    owner.browser,
    folderUrl,
    reader.email,
    '.folder-row[title="A.pdf"][aria-current="true"]'
  );
  await owner.browser.waitForSelector('canvas.relic-page', 30000);
  await poll('editable PDF signing layer', 25000, async () =>
    (await owner.browser.evaluate<boolean>(
      '!!document.querySelector(".signing-box-overlay.is-editable")'
    ))
      ? true
      : undefined
  );
  // The canvas and signing overlay exist before PDF.js sizes the first page.
  // Measure only after the renderer has assigned its final page dimensions.
  await poll('rendered PDF page dimensions', 25000, async () =>
    (await owner.browser.evaluate<boolean>(`(() => {
      const canvas = document.querySelector('canvas.relic-page');
      const indicator = document.querySelector('.pdf-page-indicator');
      return !!canvas?.style.width && !!canvas?.style.height &&
        /^Page 1 of \\d+$/.test(indicator?.textContent ?? '');
    })()`))
      ? true
      : undefined
  );
  const pdfRect = await owner.browser.evaluate<Rect>(`(() => {
    const canvas = document.querySelector('canvas.relic-page');
    canvas.scrollIntoView({block:'start'});
    const r = canvas.getBoundingClientRect();
    return {x:r.x,y:r.y,width:r.width,height:r.height};
  })()`);
  await dragBox(owner.browser, pdfRect);
  await sendComposer(owner.browser);
  const folderRequest = await poll(
    'created folder request',
    25000,
    async () => {
      const read = (await mcp('relic_read_signing', {
        relic_id: folderId,
      })) as unknown as SigningRead;
      return read.requests[0];
    }
  );
  assert.equal(folderRequest.layout.v, 2);
  assert.equal(folderRequest.layout.member, 'A.pdf');
  assert.equal(folderRequest.layout.boxes.length, 1);
  assert.equal(folderRequest.layout.boxes[0]?.anchor, undefined);
  assertRectClose(folderRequest.layout.boxes[0]!.rect, {
    x: 0.15,
    y: 0.2,
    w: 0.3,
    h: 0.08,
  });

  await goto(reader.browser, folderUrl);
  await reader.browser.waitForSelector(
    '.folder-row[title="A.pdf"][aria-current="true"]',
    30000
  );
  await reader.browser.waitForSelector(
    '.signing-box-overlay .signing-box',
    30000
  );
  await click(reader.browser, '.signing-box-overlay .signing-box');
  await signAsReader(reader.browser, 'Ana Signer');
  const signedFolder = await completedRequest(mcp, folderId);
  assert.equal(signedFolder.layout.member, 'A.pdf');
  assert.equal(signedFolder.signers[0]?.name, 'Ana Signer');
  await poll('signed mark on folder A', 25000, async () =>
    (await reader.browser.evaluate<boolean>(`(() => {
      const box = document.querySelector('.signing-box-overlay .signing-box');
      return box?.querySelector('svg text')?.textContent === 'Ana Signer' &&
        box.textContent.includes(${JSON.stringify(reader.email)});
    })()`))
      ? true
      : undefined
  );
  await click(reader.browser, '.folder-row[title="B.pdf"]');
  await poll('folder B without in-page marks', 25000, async () =>
    (await reader.browser.evaluate<boolean>(`!!document.querySelector('.folder-row[title="B.pdf"][aria-current="true"]') &&
      !!document.querySelector('.sig-block')?.textContent.includes(${JSON.stringify(reader.email + ': Signed')}) &&
      !document.querySelector('.signing-box-overlay .signing-box') &&
      !Array.from(document.querySelectorAll('button')).some(b => b.textContent === 'Print with signatures')`))
      ? true
      : undefined
  );
  await click(reader.browser, '[data-action="open-signing"]');
  await poll('folder B placement notice', 25000, async () =>
    (await reader.browser.evaluate<boolean>(
      `!!document.querySelector('.signing-panel')?.textContent.includes('Boxes in A')`
    ))
      ? true
      : undefined
  );
  await click(reader.browser, '.signing-panel .panel-close');
  await click(reader.browser, '.folder-row[title="A.pdf"]');
  await poll('signed mark restored on folder A', 25000, async () =>
    (await reader.browser.evaluate<boolean>(`!!document.querySelector('.folder-row[title="A.pdf"][aria-current="true"]') &&
      document.querySelector('.signing-box-overlay .signing-box svg text')?.textContent === 'Ana Signer'`))
      ? true
      : undefined
  );

  const state = JSON.parse(await readFile(input.statePath, 'utf8')) as {
    relics: Record<string, { key: string }>;
  };
  const encrypted = await input.storage.read(folderId);
  assert.ok(encrypted);
  const opened = await openAnyRelic(
    encrypted,
    decodeKey(state.relics[folderId]!.key),
    { admitted: [1, 2] }
  );
  const folderContent = join(input.scratch, 'folder-signing-content.bin');
  await Bun.write(folderContent, opened.content);
  await checkCertificate(
    input,
    folderId,
    folderContent,
    'folder-signing-certificate.json'
  );
  console.log('SIGNING_PATH_FOLDER_MEMBER_OK');
}
