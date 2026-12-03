import {
  bindFrameChannel,
  type FrameChannel,
  type FrameRole,
} from '../src/frame-channel.ts';

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
// Chrome is out of process. These intervals observe browser tasks and bound
// the negative controls; fake timers in Bun cannot advance the frame.
function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

async function until(check: () => boolean, message: string): Promise<void> {
  const end = performance.now() + 5000;
  while (!check()) {
    if (performance.now() > end) throw new Error(message);
    await delay(10);
  }
}

interface FrameCase {
  readonly frame: HTMLIFrameElement;
  readonly channel: FrameChannel;
  readonly states: string[];
  readonly messages: unknown[];
  readonly bound: () => number;
  readonly loads: () => number;
  readonly heldReady: () => MessageEvent | undefined;
}

function newFrame(
  url: string,
  role: FrameRole = 'author',
  holdReady = false,
  sandboxed = true
): FrameCase {
  const frame = document.createElement('iframe');
  if (sandboxed) frame.setAttribute('sandbox', 'allow-scripts');
  const states: string[] = [];
  const messages: unknown[] = [];
  let bindings = 0;
  let loads = 0;
  frame.addEventListener('load', () => {
    loads++;
  });
  let ready: MessageEvent | undefined;
  if (holdReady) {
    const hold = (event: MessageEvent): void => {
      if (
        event.source !== frame.contentWindow ||
        event.origin !== 'null' ||
        event.data?.type !== 'relic:sandbox-ready' ||
        event.ports.length !== 1
      )
        return;
      event.stopImmediatePropagation();
      ready = event;
      window.removeEventListener('message', hold);
    };
    window.addEventListener('message', hold);
  }
  const channel = bindFrameChannel({
    frame,
    role,
    readyType:
      role === 'print' ? 'relic:docx-print-ready' : 'relic:sandbox-ready',
    onBound: () => {
      bindings++;
    },
  });
  channel.onState((state) => states.push(state));
  channel.subscribe((data) => messages.push(data));
  frame.src = url;
  document.body.append(frame);
  return {
    frame,
    channel,
    states,
    messages,
    bound: () => bindings,
    loads: () => loads,
    heldReady: () => ready,
  };
}

/** Replay the native transfer while recording the binder's synchronous challenge. */
function replayReady(
  event: MessageEvent,
  source: MessageEventSource | null = event.source
): number {
  const descriptor = Object.getOwnPropertyDescriptor(
    MessagePort.prototype,
    'postMessage'
  );
  assert(
    descriptor && typeof descriptor.value === 'function',
    'MessagePort.postMessage unavailable'
  );
  const original = descriptor.value as (...args: unknown[]) => unknown;
  const receivedPort = event.ports[0];
  assert(receivedPort, 'ready carried no port');
  let challenges = 0;
  Object.defineProperty(MessagePort.prototype, 'postMessage', {
    ...descriptor,
    value(this: MessagePort, ...args: unknown[]) {
      const message = args[0];
      if (
        this === receivedPort &&
        typeof message === 'object' &&
        message !== null &&
        'type' in message &&
        message.type === 'relic:frame-ping'
      )
        challenges++;
      return Reflect.apply(original, this, args);
    },
  });
  try {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: event.data,
        origin: event.origin,
        source,
        ports: [...event.ports],
      })
    );
  } finally {
    Object.defineProperty(MessagePort.prototype, 'postMessage', descriptor);
  }
  return challenges;
}

async function expectLivePort(
  port: MessagePort,
  description: string
): Promise<void> {
  let pong = false;
  port.onmessage = (event) => {
    if (event.data?.type === 'relic:frame-pong' && event.data.nonce === 41)
      pong = true;
  };
  port.postMessage({ type: 'relic:frame-ping', nonce: 41 });
  await until(() => pong, `${description} peer did not answer its native port`);
}

async function expectWorkingRender(
  frame: FrameCase,
  description: string
): Promise<void> {
  assert(
    frame.channel.post({ type: 'relic:render', html: `<p>${description}</p>` }),
    `${description} payload was refused`
  );
  await until(
    () => hasMessage(frame, 'relic:tree'),
    `${description} did not render`
  );
}

function hasMessage(frame: FrameCase, type: string): boolean {
  return frame.messages.some(
    (message) =>
      typeof message === 'object' &&
      message !== null &&
      'type' in message &&
      message.type === type
  );
}

function authorHtml(contentOrigin: string): string {
  const replacement = JSON.stringify(`${contentOrigin}/sandbox.html?x`);
  return `<!doctype html><p>Port render fixture</p><script>
    addEventListener('message', function(event) {
      if (event.data === 'test:navigate-shim') location.href = ${replacement};
      if (event.data === 'test:navigate-blank') location.href = 'about:blank';
      if (event.data === 'test:document-open') {
        document.open(); document.write('<!doctype html><p>Author reopened document</p>'); document.close();
      }
    });
  </script>`;
}

async function renderedFrame(contentOrigin: string): Promise<FrameCase> {
  const frame = newFrame(`${contentOrigin}/sandbox.html`);
  await until(
    () => frame.channel.state === 'bound' && frame.loads() > 0,
    'render shim did not bind and finish its initial load'
  );
  // A render sent over the window must not consume the shim's one render.
  frame.frame.contentWindow!.postMessage(
    { type: 'relic:render', html: '<p>window render must be ignored</p>' },
    '*'
  );
  await delay(150);
  assert(!hasMessage(frame, 'relic:tree'), 'window render produced a tree');
  const priorSuspensions = frame.states.filter(
    (state) => state === 'suspended'
  ).length;
  assert(
    frame.channel.post({
      type: 'relic:render',
      html: authorHtml(contentOrigin),
    }),
    'port render was refused'
  );
  await until(
    () => hasMessage(frame, 'relic:tree'),
    'port render produced no tree'
  );
  await until(
    () =>
      frame.states.filter((state) => state === 'suspended').length >
      priorSuspensions,
    'render load did not suspend the channel'
  );
  await until(
    () => frame.channel.state === 'bound',
    'render did not resume after its own load'
  );
  assert(frame.bound() === 1, 'render bound more than once');
  return frame;
}

function dispose(frame: FrameCase): void {
  frame.channel.dispose();
  frame.frame.remove();
}

export async function frameChannelCases(contentOrigin: string): Promise<void> {
  const delayedLoad = newFrame(`${contentOrigin}/sandbox.html?hold-load`);
  await until(
    () => delayedLoad.channel.state === 'bound',
    'live shim did not bind before its delayed first load'
  );
  assert(delayedLoad.loads() === 0, 'delayed load fired before binding');
  const release = await fetch('/release-shim-load');
  assert(release.ok, 'could not release the held shim load');
  await until(
    () => delayedLoad.loads() > 0 && delayedLoad.channel.state === 'bound',
    'live shim did not resume after its delayed first load'
  );
  dispose(delayedLoad);

  const delayedReady = newFrame(
    `${contentOrigin}/sandbox.html`,
    'author',
    true
  );
  await until(
    () => delayedReady.heldReady() !== undefined && delayedReady.loads() > 0,
    'shim ready or its initial load was not captured'
  );
  const captured = delayedReady.heldReady()!;
  const originalWindow = captured.source;
  assert(
    originalWindow !== null &&
      originalWindow === delayedReady.frame.contentWindow,
    'captured ready did not come from the original WindowProxy'
  );
  const initialLoads = delayedReady.loads();
  delayedReady.frame.src = 'about:blank';
  await until(
    () => delayedReady.loads() > initialLoads,
    'inert replacement did not load'
  );
  assert(
    originalWindow === delayedReady.frame.contentWindow,
    'replacement did not retain the original WindowProxy'
  );
  assert(
    replayReady(captured, originalWindow) === 1,
    'old ready was not provisionally accepted and challenged'
  );
  await delay(200);
  assert(delayedReady.bound() === 0, 'old ready bound after inert replacement');
  assert(
    !delayedReady.channel.post({ type: 'relic:render', html: '<p>secret</p>' }),
    'old ready allowed a payload after inert replacement'
  );
  dispose(delayedReady);

  // The same captured-ready path must bind and render while its original peer
  // is still alive. This distinguishes a dead peer from a dropped replay.
  const liveReady = newFrame(`${contentOrigin}/sandbox.html`, 'author', true);
  await until(
    () => liveReady.heldReady() !== undefined && liveReady.loads() > 0,
    'live shim ready or initial load was not captured'
  );
  const liveEvent = liveReady.heldReady()!;
  assert(
    liveEvent.source !== null &&
      liveEvent.source === liveReady.frame.contentWindow,
    'live ready has the wrong WindowProxy'
  );
  assert(replayReady(liveEvent) === 1, 'live ready was not challenged');
  await until(
    () => liveReady.channel.state === 'bound',
    'live ready did not bind'
  );
  await expectWorkingRender(liveReady, 'live ready control');
  dispose(liveReady);

  // A genuine ready from another opaque iframe must not occupy the target's
  // provisional port. Its port still answers, and the target then binds.
  const siblingTarget = newFrame(
    `${contentOrigin}/sandbox.html`,
    'author',
    true
  );
  await until(
    () => siblingTarget.heldReady() !== undefined && siblingTarget.loads() > 0,
    'sibling target ready was not captured'
  );
  const sibling = document.createElement('iframe');
  sibling.setAttribute('sandbox', 'allow-scripts');
  let siblingReady: MessageEvent | undefined;
  const onSibling = (event: MessageEvent): void => {
    if (
      event.source !== sibling.contentWindow ||
      event.data?.type !== 'relic:sandbox-ready'
    )
      return;
    siblingReady = event;
    window.removeEventListener('message', onSibling);
  };
  window.addEventListener('message', onSibling);
  sibling.src = `${contentOrigin}/sandbox.html`;
  document.body.append(sibling);
  await until(
    () => siblingReady !== undefined,
    'opaque sibling sent no native ready'
  );
  assert(
    siblingReady!.source === sibling.contentWindow &&
      siblingReady!.origin === 'null' &&
      siblingReady!.ports.length === 1,
    'opaque sibling transfer did not meet the native control'
  );
  assert(
    siblingReady!.source !== siblingTarget.frame.contentWindow,
    'sibling unexpectedly shares the target WindowProxy'
  );
  assert(
    siblingTarget.bound() === 0 &&
      !siblingTarget.channel.post({ type: 'test:secret' }),
    'opaque sibling bound the target channel'
  );
  await expectLivePort(siblingReady!.ports[0]!, 'opaque sibling');
  const targetReady = siblingTarget.heldReady()!;
  assert(
    targetReady.source === siblingTarget.frame.contentWindow,
    'sibling target WindowProxy changed'
  );
  assert(
    replayReady(targetReady) === 1,
    'target ready was not accepted after sibling'
  );
  await until(
    () => siblingTarget.channel.state === 'bound',
    'target did not bind after sibling'
  );
  await expectWorkingRender(siblingTarget, 'opaque sibling control');
  siblingReady!.ports[0]!.close();
  sibling.remove();
  dispose(siblingTarget);

  // The wrong-origin candidate uses the target's actual WindowProxy and a
  // transferred native port. A second, distinct port proves the sender is live.
  let nonopaque: FrameCase | undefined;
  let nonopaqueReady: MessageEvent | undefined;
  let nonopaqueAlive: MessageEvent | undefined;
  const onNonopaque = (event: MessageEvent): void => {
    if (!nonopaque || event.source !== nonopaque.frame.contentWindow) return;
    if (event.data?.type === 'relic:sandbox-ready') nonopaqueReady = event;
    if (event.data?.type === 'test:alive') nonopaqueAlive = event;
  };
  window.addEventListener('message', onNonopaque);
  nonopaque = newFrame(
    `${contentOrigin}/sandbox.html?nonopaque-control`,
    'author',
    false,
    false
  );
  await until(
    () => nonopaqueReady !== undefined && nonopaqueAlive !== undefined,
    'nonopaque sender did not transfer both native ports'
  );
  window.removeEventListener('message', onNonopaque);
  const nonopaqueWindow = nonopaque.frame.contentWindow;
  assert(
    nonopaqueWindow !== null &&
      nonopaqueReady!.source === nonopaqueWindow &&
      nonopaqueReady!.origin === contentOrigin &&
      nonopaqueReady!.ports.length === 1,
    'nonopaque ready did not use the target WindowProxy and native origin'
  );
  assert(
    nonopaqueAlive!.source === nonopaqueWindow &&
      nonopaqueAlive!.origin === contentOrigin &&
      nonopaqueAlive!.ports.length === 1,
    'nonopaque live control was not a native transfer'
  );
  assert(
    nonopaque.bound() === 0 && !nonopaque.channel.post({ type: 'test:secret' }),
    'nonopaque sender bound the target channel'
  );
  await expectLivePort(nonopaqueAlive!.ports[0]!, 'nonopaque sender');
  nonopaqueAlive!.ports[0]!.close();
  nonopaque.frame.setAttribute('sandbox', 'allow-scripts');
  nonopaque.frame.src = `${contentOrigin}/sandbox.html`;
  await until(
    () => nonopaque!.channel.state === 'bound',
    'opaque shim did not bind after wrong origin'
  );
  assert(
    nonopaque.frame.contentWindow === nonopaqueWindow,
    'valid replacement changed the WindowProxy'
  );
  await expectWorkingRender(nonopaque, 'wrong-origin control');
  dispose(nonopaque);

  const navigated = await renderedFrame(contentOrigin);
  navigated.frame.contentWindow!.postMessage('test:navigate-shim', '*');
  await until(
    () => navigated.channel.state === 'revoked',
    'replacement shim did not revoke'
  );
  assert(
    !navigated.channel.post({ type: 'relic:annotate', marks: [] }),
    'revoked channel accepted a post'
  );
  dispose(navigated);

  const blank = await renderedFrame(contentOrigin);
  blank.frame.contentWindow!.postMessage('test:navigate-blank', '*');
  await until(
    () => blank.channel.state === 'suspended',
    'blank navigation did not suspend'
  );
  await delay(200);
  assert(
    blank.channel.state === 'suspended',
    'blank navigation unexpectedly resumed'
  );
  dispose(blank);

  const opened = await renderedFrame(contentOrigin);
  const before = opened.states.filter((state) => state === 'suspended').length;
  opened.frame.contentWindow!.postMessage('test:document-open', '*');
  await until(
    () =>
      opened.states.filter((state) => state === 'suspended').length > before,
    'author document.open did not suspend'
  );
  await until(
    () => opened.channel.state === 'bound',
    'author document.open did not pong'
  );
  dispose(opened);

  const wrongShim = newFrame(`${contentOrigin}/sandbox.html/document`);
  await until(
    () => wrongShim.channel.state === 'revoked',
    'print shim was not rejected'
  );
  assert(wrongShim.bound() === 0, 'wrong shim received a payload');
  assert(
    !wrongShim.channel.post({
      type: 'relic:render',
      html: '<p>must not arrive</p>',
    }),
    'wrong shim accepted a payload'
  );
  dispose(wrongShim);

  const inverseWrong = newFrame(`${contentOrigin}/sandbox.html`, 'print');
  await until(
    () => inverseWrong.channel.state === 'revoked',
    'reading shim was not rejected by the print channel'
  );
  assert(
    inverseWrong.bound() === 0 &&
      !inverseWrong.channel.post({ type: 'test:secret' }),
    'reading shim received a print payload'
  );
  dispose(inverseWrong);

  const printControl = newFrame(
    `${contentOrigin}/sandbox.html/document`,
    'print'
  );
  await until(
    () => printControl.channel.state === 'bound',
    'matching print shim did not bind'
  );
  assert(
    printControl.bound() === 1,
    'matching print shim did not bind exactly once'
  );
  dispose(printControl);

  const fixture = (await fetch('/docx.json').then((response) =>
    response.json()
  )) as {
    module: string;
    entries: [string, number[]][];
  };
  const docx = newFrame(`${contentOrigin}/sandbox.html`, 'docx');
  await until(() => docx.channel.state === 'bound', 'DOCX shim did not bind');
  assert(
    docx.channel.post({
      type: 'relic:render-document',
      format: 'docx',
      module: fixture.module,
      entries: fixture.entries.map(([name, bytes]) => [
        name,
        new Uint8Array(bytes),
      ]),
    }),
    'DOCX payload was refused'
  );
  await until(
    () =>
      docx.messages.some(
        (message) =>
          typeof message === 'object' &&
          message !== null &&
          'type' in message &&
          message.type === 'relic:document-state' &&
          'state' in message &&
          message.state === 'ready'
      ),
    'DOCX render was not ready'
  );
  assert(
    docx.channel.post({
      type: 'relic:signing-layer',
      generation: 1,
      editable: true,
      signer: 0,
      boxes: [
        {
          index: 0,
          signer: 0,
          page: 1,
          rect: { x: 0.1, y: 0.1, w: 0.3, h: 0.1 },
          state: 'mine',
        },
      ],
    }),
    'signing layer was refused'
  );
  await until(
    () => hasMessage(docx, 'relic:signing-placed'),
    'DOCX signing placement was not returned on the port'
  );
  const placement = docx.messages.find(
    (message) =>
      typeof message === 'object' &&
      message !== null &&
      'type' in message &&
      message.type === 'relic:signing-placed'
  ) as { results?: { index: number; page: number | null }[] } | undefined;
  assert(
    placement?.results?.some(
      (result) => result.index === 0 && result.page === 1
    ),
    'DOCX signing box was not placed on its page'
  );
  dispose(docx);
}
