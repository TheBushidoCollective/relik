import { sha256Hex } from '../../relic-format/src/sha256.ts';
import { contentFromBytes } from '../src/content.ts';
import { selectDocxParts } from '../src/document-payload-docx.ts';
import { readDocumentParts } from '../src/document-route.ts';
import {
  bindFrameChannel,
  createFrameSlot,
  frameChannel,
} from '../src/frame-channel.ts';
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
  console.debug('DOCX test: fixture loaded');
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
  const firstPrint = Promise.withResolvers<void>();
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
      assert(event.source, 'Print report has no source');
      prints.push(event.data as Record<string, unknown>);
      (event.source as Window).postMessage({ type: 'test:print-ack' }, '*');
      firstPrint.resolve();
    }
    if (event.data.type === 'test:exploit') exploits.push(event.data);
  });

  await printDocx({
    usercontentOrigin: origin,
    content,
    boxes: [box],
    summary,
  });
  console.debug('DOCX test: first print completed');
  await firstPrint.promise;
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
    `Tampered anchor was not rejected: ${refused || '(no error)'}`
  );
  console.debug('DOCX test: tampered placement rejected');
  assert(prints.length === 1, 'A tampered placement reached print');

  const selection = await readDocumentParts(content, 'docx', selectDocxParts);
  assert(selection.ok, 'DOCX fixture could not be read');
  const iframe = document.createElement('iframe');
  iframe.setAttribute('sandbox', 'allow-scripts allow-modals');
  iframe.setAttribute('referrerpolicy', 'no-referrer');
  iframe.style.cssText = 'position:fixed;left:-200vw;width:1200px;height:900px';
  iframe.src = `${origin}/sandbox.html/document`;
  const mount = createFrameSlot(iframe);
  const ready = Promise.withResolvers<void>();
  const channel = bindFrameChannel({
    frame: iframe,
    role: 'print',
    readyType: 'relic:docx-print-ready',
    onBound: () => ready.resolve(),
  });
  const placed = Promise.withResolvers<Record<string, unknown>>();
  const printed = Promise.withResolvers<Record<string, unknown>>();
  const deadline = Promise.withResolvers<never>();
  // These are cross-origin browser messages; fake timers cannot bound a stalled frame.
  const timer = setTimeout(
    () => deadline.reject(new Error('DOCX print frame handshake timed out')),
    15000
  );
  const unsubscribe = channel.subscribe((data: unknown) => {
    if (typeof data !== 'object' || data === null || !('type' in data)) return;
    if (data.type === 'relic:docx-print-placements')
      placed.resolve(data as Record<string, unknown>);
    if (data.type === 'relic:docx-print-failed')
      placed.reject(
        new Error(`Frame rejected valid DOCX: ${JSON.stringify(data)}`)
      );
  });
  const receive = (event: MessageEvent<unknown>): void => {
    if (
      event.source === iframe.contentWindow &&
      event.origin === 'null' &&
      typeof event.data === 'object' &&
      event.data !== null &&
      'type' in event.data &&
      event.data.type === 'test:print-called'
    )
      printed.resolve(event.data as Record<string, unknown>);
  };
  window.addEventListener('message', receive);
  document.body.appendChild(mount);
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
    // A forged window render must not compete with the authenticated port.
    iframe.contentWindow!.postMessage(
      { ...legitimate, summary: { ...summary, version: 8 } },
      '*'
    );
    const windowAttempt = Promise.withResolvers<void>();
    setTimeout(windowAttempt.resolve, 0);
    await windowAttempt.promise;
    const executable = `parent.postMessage({type:'test:exploit'},'*')`;
    channel.post({
      type: 'relic:render',
      html: `<script>${executable}</script>`,
    });
    channel.post({ type: 'relic:render-jsx', code: executable });
    channel.post({
      type: 'relic:render-document',
      format: 'docx',
      module: executable,
      entries: selection.entries,
    });
    channel.post({
      ...legitimate,
      summary: { ...summary, version: 8 },
      module: executable,
    });
    channel.post(legitimate);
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
    channel.post({ type: 'relic:docx-print-go' });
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
    console.debug('DOCX test: hostile payloads rejected');
  } finally {
    clearTimeout(timer);
    window.removeEventListener('message', receive);
    unsubscribe();
    channel.dispose();
    mount.remove();
  }

  const replacementMessages: unknown[] = [];
  const onReplacementMessage = (event: MessageEvent<unknown>): void => {
    if (
      event.origin === 'null' &&
      typeof event.data === 'object' &&
      event.data !== null &&
      'type' in event.data &&
      event.data.type === 'test:replacement-message'
    )
      replacementMessages.push(event.data);
  };
  window.addEventListener('message', onReplacementMessage);
  const navigation: {
    frame?: HTMLIFrameElement;
    unsubscribe?: () => void;
  } = {};
  const observer = new MutationObserver(() => {
    const candidate = document.querySelector<HTMLIFrameElement>(
      'iframe[title="Document print"]'
    );
    if (!candidate || navigation.frame) return;
    const candidateChannel = frameChannel(candidate);
    assert(candidateChannel, 'print frame was inserted before its channel');
    navigation.frame = candidate;
    const navigate = (): void => {
      candidate.src = `${origin}/sandbox.html/document?replacement=1`;
    };
    navigation.unsubscribe = candidateChannel.onState((state) => {
      if (state === 'bound') navigate();
    });
    if (candidateChannel.state === 'bound') navigate();
    observer.disconnect();
  });
  observer.observe(document.body, { childList: true });
  try {
    let error = '';
    try {
      await printDocx({
        usercontentOrigin: origin,
        content,
        boxes: [box],
        summary,
      });
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    assert(
      error.includes('navigated before printing'),
      'print frame navigation was not rejected'
    );
    assert(
      navigation.frame && !navigation.frame.isConnected,
      'navigated print frame was not removed'
    );
    console.debug(
      `DOCX test: navigation rejected, visibility=${document.visibilityState}`
    );
    const tick = Promise.withResolvers<void>();
    requestAnimationFrame(() => requestAnimationFrame(() => tick.resolve()));
    await tick.promise;
    console.debug('DOCX test: animation frames completed');
    assert(
      replacementMessages.length === 0,
      'replacement received a print render over the window'
    );
    assert(
      Number(prints.length) === 2,
      'navigated print frame opened a print dialog'
    );
  } finally {
    observer.disconnect();
    navigation.unsubscribe?.();
    window.removeEventListener('message', onReplacementMessage);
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
