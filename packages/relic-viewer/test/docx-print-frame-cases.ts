import { sha256Hex } from '../../relic-format/src/sha256.ts';
import { contentFromBytes } from '../src/content.ts';
import { selectDocxParts } from '../src/document-payload-docx.ts';
import { readDocumentParts } from '../src/document-route.ts';
import type { SigningFrameBox } from '../src/signing/frame-protocol.ts';
import { printDocx } from '../src/signing/print-docx.ts';

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function run(): Promise<void> {
  const origin = document.documentElement.dataset['usercontent'];
  assert(origin, 'Missing usercontent origin');
  const bytes = new Uint8Array(
    await (await fetch('/fixture.docx')).arrayBuffer()
  );
  const content = contentFromBytes(bytes);
  const box: SigningFrameBox = {
    index: 0,
    signer: 0,
    page: 1,
    rect: { x: 0.1, y: 0.25, w: 0.4, h: 0.1 },
    anchor: {
      block: 0,
      offset: 0,
      sha256: sha256Hex(new TextEncoder().encode('Signer approval line')),
    },
    state: 'signed',
    mark: { name: 'Alice Example', strokes: null },
    caption: 'Alice Example',
  };
  const summary = {
    version: 7,
    ciphertextSha256: 'a'.repeat(64),
    member: 'agreements/<b>example.docx',
    signers: [
      {
        email: 'alice+<b>@example.test',
        state: 'signed' as const,
        signedAt: 1767225600000,
      },
    ],
  };
  const prints: Record<string, unknown>[] = [];
  const exploits: unknown[] = [];
  window.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (
      typeof event.data !== 'object' ||
      event.data === null ||
      !('type' in event.data)
    )
      return;
    if (event.data.type === 'test:print-called') {
      assert(event.origin === 'null', 'Print frame was not opaque');
      prints.push(event.data as Record<string, unknown>);
    }
    if (event.data.type === 'test:exploit') exploits.push(event.data);
  });

  await printDocx({
    usercontentOrigin: origin,
    content,
    boxes: [box],
    summary,
  });
  assert(prints.length === 1, 'Accepted placement did not invoke print once');
  const first = prints[0]!;
  assert(first['pageCount'] === 1, 'Expected one rendered DOCX page');
  assert(first['anchor'] === 'confirmed', 'Box anchor was not confirmed');
  assert(
    first['signature'] === 'Alice Example',
    'Verified mark was not rendered'
  );
  assert(first['withinBox'] === true, 'Signature was outside its box');
  assert(
    typeof first['summary'] === 'string' &&
      first['summary'].includes('Version 7') &&
      first['summary'].includes('a'.repeat(64)) &&
      first['summary'].includes('File: agreements/<b>example.docx') &&
      first['summary'].includes('alice+<b>@example.test') &&
      first['summary'].includes('Signed') &&
      first['summary'].includes('2026-01-01 00:00 UTC'),
    'Structured summary was not appended'
  );
  assert(first['summaryHasMarkup'] === false, 'Summary text became markup');
  assert(
    first['hasPrintStyles'] === true,
    'Print page rules were not installed'
  );

  let refused = '';
  try {
    await printDocx({
      usercontentOrigin: origin,
      content,
      boxes: [{ ...box, anchor: { ...box.anchor!, sha256: 'b'.repeat(64) } }],
      summary,
    });
  } catch (error) {
    refused = error instanceof Error ? error.message : String(error);
  }
  assert(
    refused.includes('could not be matched'),
    'Tampered anchor was not rejected'
  );
  assert(prints.length === 1, 'A tampered placement reached print');

  const selection = await readDocumentParts(content, 'docx', selectDocxParts);
  assert(selection.ok, 'DOCX fixture could not be read');
  const iframe = document.createElement('iframe');
  iframe.setAttribute('sandbox', 'allow-scripts allow-modals');
  iframe.setAttribute('referrerpolicy', 'no-referrer');
  iframe.style.cssText = 'position:fixed;left:-200vw;width:1200px;height:900px';
  iframe.src = `${origin}/sandbox.html/document`;
  const ready = Promise.withResolvers<void>();
  const placed = Promise.withResolvers<Record<string, unknown>>();
  const printed = Promise.withResolvers<Record<string, unknown>>();
  const deadline = Promise.withResolvers<never>();
  // These are cross-origin browser messages; fake timers cannot bound a stalled frame.
  const timer = setTimeout(
    () => deadline.reject(new Error('DOCX print frame handshake timed out')),
    15000
  );
  const receive = (event: MessageEvent<unknown>): void => {
    if (event.source !== iframe.contentWindow || event.origin !== 'null')
      return;
    if (
      typeof event.data !== 'object' ||
      event.data === null ||
      !('type' in event.data)
    )
      return;
    if (event.data.type === 'relic:docx-print-ready') ready.resolve();
    if (event.data.type === 'relic:docx-print-placements')
      placed.resolve(event.data as Record<string, unknown>);
    if (event.data.type === 'test:print-called')
      printed.resolve(event.data as Record<string, unknown>);
    if (event.data.type === 'relic:docx-print-failed')
      placed.reject(
        new Error(`Frame rejected valid DOCX: ${JSON.stringify(event.data)}`)
      );
  };
  window.addEventListener('message', receive);
  document.body.appendChild(iframe);
  try {
    await Promise.race([ready.promise, deadline.promise]);
    const layer = {
      type: 'relic:signing-layer',
      generation: 0,
      editable: false,
      signer: 0,
      boxes: [box],
    };
    const legitimate = {
      type: 'relic:docx-print-render',
      entries: selection.entries,
      layer,
      summary,
    };
    const executable = `parent.postMessage({type:'test:exploit'},'*')`;
    iframe.contentWindow!.postMessage(
      { type: 'relic:render', html: `<script>${executable}</script>` },
      '*'
    );
    iframe.contentWindow!.postMessage(
      { type: 'relic:render-jsx', code: executable },
      '*'
    );
    iframe.contentWindow!.postMessage(
      {
        type: 'relic:render-document',
        format: 'docx',
        module: executable,
        entries: selection.entries,
      },
      '*'
    );
    iframe.contentWindow!.postMessage(
      {
        ...legitimate,
        summary: { ...summary, version: 8 },
        module: executable,
      },
      '*'
    );
    iframe.contentWindow!.postMessage(legitimate, '*');
    const message = await Promise.race([placed.promise, deadline.promise]);
    assert(
      message['pageCount'] === 1,
      'Valid DOCX did not render after hostile payloads'
    );
    const results = message['results'];
    assert(
      Array.isArray(results) && results.length === 1,
      'Placement response did not contain the requested box'
    );
    assert(
      results[0]?.index === 0 && results[0]?.anchored === true,
      'Accepted placement did not match box 0'
    );
    iframe.contentWindow!.postMessage({ type: 'relic:docx-print-go' }, '*');
    const rendered = await Promise.race([printed.promise, deadline.promise]);
    assert(
      typeof rendered['summary'] === 'string' &&
        rendered['summary'].includes('Version 7') &&
        !rendered['summary'].includes('Version 8'),
      'A module-bearing payload was accepted'
    );
    assert(exploits.length === 0, 'An HTML, JSX or module payload executed');
    assert(
      Number(prints.length) === 2,
      'Print occurred outside the two approved handshakes'
    );
  } finally {
    clearTimeout(timer);
    window.removeEventListener('message', receive);
    iframe.remove();
  }
}

try {
  await run();
  await fetch('/result', { method: 'POST', body: 'ok' });
} catch (error) {
  await fetch('/result', {
    method: 'POST',
    body:
      error instanceof Error ? (error.stack ?? error.message) : String(error),
  });
}
