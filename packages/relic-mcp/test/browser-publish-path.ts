/**
 * Loopback proof for publishing from the /publish page.
 *
 *   bun run --cwd packages/relic-viewer build
 *   RELIC_CHROME_PATH="$(command -v google-chrome)" bun packages/relic-mcp/test/browser-publish-path.ts
 *
 * Serves the real app on loopback with in-memory state, opens /publish in an
 * owned headless Chrome with a throwaway profile, drops a real file, and
 * follows the link it hands back. Every write targets the in-memory service.
 *
 * Not proven here: the upload is same-origin on loopback, so the browser's
 * cross-origin preflight to the real bucket is not exercised. That leg is the
 * post-deploy check named in PATH.md.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '@relic/server/src/app.ts';
import { diskAssets } from '@relic/server/src/assets.ts';
import { MemoryStorage } from '@relic/server/src/storage.ts';
import { MemoryStore } from '@relic/server/src/store.ts';
import { discoverChrome } from '../src/cover/chrome.ts';
import { launchProofBrowser } from './decision-proof-steps.ts';
import { seedSession } from './enrolled-device.ts';

const viewerDist =
  process.env['RELIC_PUBLISH_VIEWER_DIST'] ??
  fileURLToPath(new URL('../../relic-viewer/dist/', import.meta.url));

const scratch = await mkdtemp(join(tmpdir(), 'relic-publish-path-'));
async function resolveChrome(): Promise<string> {
  const fromEnv = process.env['RELIC_CHROME_PATH'];
  if (fromEnv && fromEnv !== 'none') return fromEnv;
  const found = await discoverChrome(undefined);
  if (found.kind === 'found') return found.path;
  throw new Error(
    'RELIC_CHROME_PATH must be set to an executable Chrome binary or headless shell'
  );
}

const chromePath = await resolveChrome();

const store = new MemoryStore();
/** Set to move the session to this address as its next grant arrives. */
let switchOnGrant: string | undefined;
let handler: ((request: Request) => Promise<Response>) | undefined;
const service = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    return handler
      ? handler(request)
      : new Response('Not ready', { status: 503 });
  },
});
const serviceOrigin = `http://localhost:${service.port}`;
const storage = new MemoryStorage(`${serviceOrigin}/__storage`);
const app = createApp({
  // A different host from the service, as in production, so the frame is a
  // real cross-origin document that loopback can still reach.
  config: {
    serviceOrigin,
    usercontentOrigin: `http://127.0.0.1:${service.port}`,
    publishIdentity: 'required',
  },
  store,
  storage,
  now: () => Date.now(),
  assets: diskAssets(viewerDist),
});
handler = async (request) => {
  const url = new URL(request.url);
  if (
    url.pathname.startsWith('/__storage/upload/') &&
    request.method === 'PUT'
  ) {
    storage.put(
      url.pathname.slice('/__storage/upload/'.length),
      new Uint8Array(await request.arrayBuffer())
    );
    return new Response(null, { status: 200 });
  }
  if (url.pathname.startsWith('/__storage/o/') && request.method === 'GET') {
    const bytes = await storage.read(
      url.pathname.slice('/__storage/o/'.length)
    );
    return bytes
      ? new Response(Buffer.from(bytes))
      : new Response('Not found', { status: 404 });
  }
  if (url.pathname === '/api/grant' && switchOnGrant !== undefined) {
    const token = /relic_session=([^;]+)/.exec(
      request.headers.get('cookie') ?? ''
    )![1]!;
    await store.putSession({
      tokenHash: createHash('sha256').update(token).digest('hex'),
      email: switchOnGrant,
      createdAt: Date.now(),
      expiresAt: Date.now() + 86_400_000,
    });
    switchOnGrant = undefined;
  }
  return app.fetch(request);
};

/** The part of Network.requestWillBeSent this proof reads. */
interface RequestWillBeSent {
  readonly request?: {
    readonly url?: string;
    readonly method?: string;
    readonly postData?: string;
  };
}

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly body: string;
}
const seen: Seen[] = [];

const browser = await launchProofBrowser(chromePath, serviceOrigin, {
  extraArgs: ['--site-per-process'],
});
browser.cdp.onEvent((event) => {
  if (
    event.method !== 'Network.requestWillBeSent' ||
    event.sessionId !== browser.sessionId
  ) {
    return;
  }
  // CDP event params arrive untyped; this names the one shape read below.
  const params = event.params as RequestWillBeSent;
  const request = params.request;
  if (request?.url === undefined || request.method === undefined) return;
  seen.push({
    method: request.method,
    url: request.url,
    body: request.postData ?? '',
  });
});

/** Keeps a screenshot when RELIC_PUBLISH_SHOTS_DIR is set, as the other proofs do. */
const shot = async (name: string): Promise<void> => {
  const dir = process.env['RELIC_PUBLISH_SHOTS_DIR'];
  if (dir === undefined) return;
  const taken = (await browser.cdp.send(
    'Page.captureScreenshot',
    { format: 'png' },
    browser.sessionId
  )) as { data: string };
  await Bun.write(join(dir, `${name}.png`), Buffer.from(taken.data, 'base64'));
};

const goto = async (url: string): Promise<void> => {
  await browser.cdp.send('Page.navigate', { url }, browser.sessionId);
};

const waitForText = async (text: string, timeoutMs = 20000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await browser
      .evaluate<boolean>(
        `document.body.innerText.includes(${JSON.stringify(text)})`
      )
      .catch(() => false);
    if (found) return;
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for text: ${text}`);
};

/** A real drop event over the zone, carrying a real File. */
const dropFile = (name: string, text: string, size?: number): Promise<void> =>
  browser.evaluate<void>(`(() => {
    const file = new File([${JSON.stringify(text)}], ${JSON.stringify(name)});
    ${size === undefined ? '' : `Object.defineProperty(file, 'size', { value: ${size} });`}
    const dt = new DataTransfer();
    dt.items.add(file);
    document.querySelector('.pub-drop').dispatchEvent(
      new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })
    );
  })()`);

const apiRequests = (): Seen[] =>
  seen.filter((request) => new URL(request.url).pathname.startsWith('/api/'));

/**
 * Before a publish is confirmed the page asks only who is signed in, and
 * nothing it sends names the file.
 */
const assertNothingSent = (label: string, ...names: string[]): void => {
  for (const request of apiRequests()) {
    const path = new URL(request.url).pathname;
    assert.ok(
      path.startsWith('/api/auth/') || path === '/api/identity',
      `${label}: ${request.method} ${path}`
    );
    for (const name of names)
      assert.ok(
        !request.url.includes(name) && !request.body.includes(name),
        `${label}: ${request.method} ${path} names ${name}`
      );
  }
};

try {
  const publisher = 'web-publisher@example.test';
  await browser.cdp.send(
    'Network.setCookie',
    {
      name: 'relic_session',
      value: await seedSession(store, publisher),
      url: serviceOrigin,
      httpOnly: true,
      sameSite: 'Lax',
    },
    browser.sessionId
  );

  // 1. The page is the publish view and carries the terms before anything is dropped.
  await goto(`${serviceOrigin}/publish`);
  await browser.waitForSelector('.pub-drop');
  const terms = await browser.evaluate<string>(
    `document.querySelector('.pub-terms').innerText`
  );
  assert.match(terms, /contains the decryption key/);
  assert.match(terms, /cannot be updated later/);
  console.log('PUBLISH_STEP_1_PAGE terms=shown');

  // 2. A drop reviews the file and sends nothing.
  const content = '# Dropped notes\n\nEncrypted in the page, then uploaded.\n';
  await dropFile('dropped-notes.md', content);
  await browser.waitForSelector('.pub-title');
  const titleDefault = await browser.evaluate<string>(
    `document.querySelector('.pub-title').value`
  );
  assert.equal(titleDefault, 'dropped-notes.md');
  await browser.evaluate<void>(`(() => {
    const name = document.querySelector('.pub-filename');
    name.value = 'private-internal-name.md';
    name.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  assert.equal(
    await browser.evaluate<string>(
      `document.querySelector('.pub-title').value`
    ),
    'dropped-notes.md',
    'editing the encrypted name must not change the public title'
  );
  await waitForText(`Publishing as ${publisher}`);
  assertNothingSent(
    'a drop must not send the file',
    'dropped-notes',
    'private-internal-name'
  );
  console.log('PUBLISH_STEP_2_REVIEW title=filename requests=sign_in_only');

  // 2b. Another tab switches accounts between the confirmation and the grant:
  // nothing is published for either, and the review asks again.
  const confirmed = await seedSession(store, publisher);
  const setSession = async (value: string): Promise<void> => {
    await browser.cdp.send(
      'Network.setCookie',
      { name: 'relic_session', value, url: serviceOrigin },
      browser.sessionId
    );
  };
  await setSession(confirmed);
  switchOnGrant = 'other-tab@example.test';
  seen.length = 0;
  await browser.clickSelector('.pub-row .action.primary:not(:disabled)');
  await waitForText('Your signed-in address changed. Nothing was uploaded.');
  await waitForText('Publishing as other-tab@example.test');
  assert.ok(
    apiRequests().some((r) => r.url.endsWith('/api/grant')),
    'the switch must be caught by the grant, not the confirmation'
  );
  assert.ok(
    !seen.some((r) => r.method === 'PUT'),
    'a switched account must upload nothing'
  );
  console.log('PUBLISH_STEP_2B_SWITCHED_ACCOUNT upload=none review=restored');
  await setSession(await seedSession(store, publisher));
  await goto(`${serviceOrigin}/publish`);
  await browser.waitForSelector('.pub-drop');
  await dropFile('dropped-notes.md', content);
  await browser.waitForSelector('.pub-title');
  await browser.evaluate<void>(`(() => {
    const name = document.querySelector('.pub-filename');
    name.value = 'private-internal-name.md';
    name.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await waitForText(`Publishing as ${publisher}`);
  seen.length = 0;

  // 3. Publishing runs challenge, grant, the PUT and complete, and hands back a link.
  await browser.clickSelector('.pub-row .action.primary:not(:disabled)');
  await browser.waitForSelector('.pub-link');
  const link = await browser.evaluate<string>(
    `document.querySelector('.pub-link').value`
  );
  const url = new URL(link);
  assert.equal(url.origin, serviceOrigin);
  const relicId = url.pathname.slice(1);
  const encodedKey = url.hash.slice(1 + 'r1'.length);
  const calls = seen.map((r) => `${r.method} ${new URL(r.url).pathname}`);
  for (const expected of [
    'POST /api/challenge',
    'POST /api/grant',
    `PUT /__storage/upload/${relicId}`,
    `POST /api/relics/${relicId}/complete`,
  ]) {
    assert.ok(calls.includes(expected), `missing request: ${expected}`);
  }
  const grantBody = seen.find((r) => r.url.endsWith('/api/grant'))?.body ?? '';
  assert.match(grantBody, /"title":"dropped-notes\.md"/);
  assert.match(grantBody, /"share_verifier":"[0-9a-f]{64}"/);
  assert.match(grantBody, /"publishing_client":"relik-web"/);
  assert.doesNotMatch(grantBody, /private-internal-name/);
  for (const request of seen) {
    assert.ok(
      !request.body.includes(encodedKey) && !request.url.includes(encodedKey),
      `the key reached the service in ${request.method} ${request.url}`
    );
  }
  const row = await store.getRelic(relicId);
  assert.equal(row?.title, 'dropped-notes.md');
  assert.equal(row?.publishingClient, 'relik-web');
  assert.equal(row?.ownerAddress, publisher);
  const stored = await storage.read(relicId);
  assert.ok(stored && stored.length > 0);
  assert.ok(
    !Buffer.from(stored).includes('Encrypted in the page'),
    'the stored object holds plaintext'
  );
  console.log(
    `PUBLISH_STEP_3_PUBLISHED relic_id=${relicId} key_in_requests=false plaintext_at_rest=false`
  );

  // 4. The link opens, in the same browser, to the file that was dropped.
  await goto(link);
  await waitForText('Dropped notes');
  await waitForText('Encrypted in the page, then uploaded.');
  console.log('PUBLISH_STEP_4_OPENS content=decrypted');

  // 5. A cleared title sends no title and no filename.
  await goto(`${serviceOrigin}/publish`);
  await browser.waitForSelector('.pub-drop');
  seen.length = 0;
  await dropFile('payroll-2026.csv', 'name,amount\nA,1\n');
  await browser.waitForSelector('.pub-title');
  await browser.evaluate<void>(
    `(() => { const t = document.querySelector('.pub-title'); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); })()`
  );
  await browser.clickSelector('.pub-row .action.primary:not(:disabled)');
  await browser.waitForSelector('.pub-link');
  for (const request of seen) {
    assert.ok(
      !request.body.includes('payroll'),
      `the filename reached the service in ${request.method} ${request.url}`
    );
  }
  const cleared = new URL(
    await browser.evaluate<string>(`document.querySelector('.pub-link').value`)
  );
  assert.equal(
    (await store.getRelic(cleared.pathname.slice(1)))?.title,
    undefined
  );
  console.log(
    'PUBLISH_STEP_5_CLEARED_TITLE filename_sent=false title_stored=false'
  );

  // 6. Refusals happen before anything is read or granted.
  await goto(`${serviceOrigin}/publish`);
  await browser.waitForSelector('.pub-drop');
  seen.length = 0;
  await dropFile('huge.bin', 'x', 101 * 1024 * 1024);
  await browser.waitForSelector('.pub-title');
  await browser.clickSelector('.pub-row .action.primary:not(:disabled)');
  await browser.waitForSelector('.notice');
  const oversize = await browser.evaluate<string>(
    `document.querySelector('.notice').innerText`
  );
  assert.match(oversize, /This page publishes files up to 100\.0 MB/);
  assert.ok(
    !apiRequests().some((r) => r.url.endsWith('/api/grant')),
    'an oversize file must not reach the grant'
  );
  // The review stays open after validation so the publisher can correct it.
  await browser.clickSelector('.pub-row .action:not(.primary)');
  await browser.waitForSelector('.pub-drop');

  seen.length = 0;
  await browser.evaluate<void>(`(() => {
    const file = new File(['# Report'], 'README.md');
    const child = { name: 'README.md', isFile: true, isDirectory: false, file: done => done(file) };
    const entry = { name: 'reports', isDirectory: true, isFile: false, createReader() {
      let read = false;
      return { readEntries(done) { done(read ? [] : [child]); read = true; } };
    } };
    const event = new DragEvent('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', {
      value: { files: [file], items: [{ webkitGetAsEntry: () => entry }] },
    });
    document.querySelector('.pub-drop').dispatchEvent(event);
  })()`);
  await waitForText('Opens first: README.md');
  assertNothingSent('a folder review must not send the files', 'README.md');
  await browser.clickSelector('.pub-row .action:not(.primary)');
  await browser.waitForSelector('.pub-drop');
  await browser.evaluate<void>(`(() => {
    window.__originalBlobRead = Blob.prototype.arrayBuffer;
    window.__zipReads = [];
    Blob.prototype.arrayBuffer = function() {
      const {promise, resolve} = Promise.withResolvers();
      window.__zipReads.push(resolve);
      return promise;
    };
    const dt = new DataTransfer();
    dt.items.add(new File(['x'.repeat(64)], 'original.zip'));
    document.querySelector('.pub-drop').dispatchEvent(
      new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })
    );
  })()`);
  await waitForText('Checking folder entries on this device.');
  await browser.evaluate<void>(`(() => {
    const name = document.querySelector('.pub-filename');
    name.value = 'private-renamed.zip';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    const zip = document.querySelector('.pub-expand');
    zip.checked = false;
    zip.dispatchEvent(new Event('change', { bubbles: true }));
    zip.checked = true;
    zip.dispatchEvent(new Event('change', { bubbles: true }));
    zip.checked = false;
    zip.dispatchEvent(new Event('change', { bubbles: true }));
    Blob.prototype.arrayBuffer = window.__originalBlobRead;
    for (const resolve of window.__zipReads) resolve(new ArrayBuffer(64));
  })()`);
  assert.equal(
    await browser.evaluate<string>(
      `document.querySelector('.pub-title').value`
    ),
    'original.zip',
    'ZIP toggling must never turn the edited encrypted filename into a public title'
  );
  await browser.evaluate<void>(
    `(() => { const {promise, resolve} = Promise.withResolvers(); setTimeout(resolve, 0); return promise; })()`
  );
  assert.equal(
    await browser.evaluate<boolean>(
      `document.body.innerText.includes('Could not expand this ZIP')`
    ),
    false,
    'cancelled ZIP enumeration must not report a failure'
  );
  await browser.clickSelector('.pub-row .action:not(.primary)');
  await browser.waitForSelector('.pub-drop');
  await browser.evaluate<void>(`(() => {
    const file = new File(['# Report'], 'README.md');
    const entry = { name: 'slow', isDirectory: true, isFile: false, createReader() {
      return { readEntries(done) { window.__finishDirectory = done; } };
    } };
    const event = new DragEvent('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', {
      value: { files: [file], items: [{ webkitGetAsEntry: () => entry }] },
    });
    document.querySelector('.pub-drop').dispatchEvent(event);
  })()`);
  await waitForText('Reading files for review.');
  await browser.clickSelector('.pub-card .action');
  await browser.waitForSelector('.pub-drop');
  await browser.evaluate<void>(`window.__finishDirectory?.([])`);
  await browser.evaluate<void>(
    `(() => { const {promise, resolve} = Promise.withResolvers(); setTimeout(resolve, 0); return promise; })()`
  );
  assert.equal(
    await browser.evaluate<boolean>(
      `document.body.innerText.includes('could not be read')`
    ),
    false,
    'cancelled directory enumeration must not report a failure'
  );
  assertNothingSent('a cancelled review must not send the files', 'README.md');
  console.log(
    'PUBLISH_REVIEW_SAFETY title=original zip_cancel=ok directory_cancel=ok'
  );
  console.log(
    'PUBLISH_STEP_6_REFUSALS oversize=refused folder=reviewed grants=0'
  );

  // 7. A file dropped on any other page opens the same publisher over it.
  await goto(link);
  await waitForText('Encrypted in the page, then uploaded.');
  seen.length = 0;
  const curtainFor = (file: boolean): Promise<boolean> =>
    browser.evaluate<boolean>(`(() => {
      const dt = new DataTransfer();
      ${file ? "dt.items.add(new File(['x'], 'dragged.md'));" : "dt.setData('text/plain', 'just text');"}
      window.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }));
      return Boolean(document.querySelector('[data-file-curtain]'));
    })()`);
  assert.equal(
    await curtainFor(false),
    false,
    'a text drag raised the curtain'
  );
  assert.equal(
    await curtainFor(true),
    true,
    'a file drag did not raise the curtain'
  );
  await browser.evaluate<void>(`(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['# From a relik page\\n\\nDropped over another relik.\\n'], 'second.md'));
    document.body.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  })()`);
  await browser.waitForSelector('dialog.pub-dialog .pub-title');
  await shot('dialog-over-relic');
  assert.equal(
    await browser.evaluate<boolean>(
      `!document.querySelector('[data-file-curtain]')`
    ),
    true,
    'the curtain outlived the drop'
  );
  assertNothingSent('a drop over a relik must not send the file', 'second.md');
  await browser.clickSelector(
    'dialog.pub-dialog .pub-row .action.primary:not(:disabled)'
  );
  await browser.waitForSelector('dialog.pub-dialog .pub-link');
  const second = new URL(
    await browser.evaluate<string>(
      `document.querySelector('dialog.pub-dialog .pub-link').value`
    )
  );
  assert.notEqual(
    second.pathname.slice(1),
    relicId,
    'the drop did not make a new relik'
  );
  await browser.clickSelector('dialog.pub-dialog .pub-card > .action');
  await Bun.sleep(150);
  assert.equal(
    await browser.evaluate<boolean>(
      `!document.querySelector('dialog.pub-dialog')`
    ),
    true,
    'the dialog did not close'
  );
  await waitForText('Encrypted in the page, then uploaded.');
  console.log(
    `PUBLISH_STEP_7_DROP_ANYWHERE text_drag=ignored file_drag=curtain dialog=opened new_relic=${second.pathname.slice(1)} page_behind=kept`
  );

  // 8. A real drag over a relic that fills the page with a sandboxed frame,
  //    which the page cannot see on its own.
  /**
   * Publishes an HTML relik, opens it, and waits until a pointer in the middle of
   * its frame reaches the frame's own document.
   *
   * The frame is another process, and Chrome routes input by what the compositor
   * has been told about. A frame that has loaded and run its scripts but not yet
   * reached the compositor is not there to it: a drag over it goes to the page
   * behind, which leaves a ready frame alone, and the frame never hears of it. A
   * hand keeps dragging and the next move lands. A CDP drag is sent once, so it
   * must not be sent before the frame can receive it.
   */
  const openHtmlRelic = async (name: string, html: string): Promise<void> => {
    await goto(`${serviceOrigin}/publish`);
    await browser.waitForSelector('.pub-drop');
    // After the relik's own scripts, so theirs have run once this one answers.
    await dropFile(
      name,
      `${html}<script>addEventListener('mousemove', e => e.isTrusted && parent.postMessage({ type: 'relic-pointer' }, '*'))</script>`
    );
    await browser.waitForSelector('.pub-title');
    await browser.clickSelector('.pub-row .action.primary:not(:disabled)');
    await browser.waitForSelector('.pub-link');
    await goto(
      await browser.evaluate<string>(
        `document.querySelector('.pub-link').value`
      )
    );
    await browser.waitForSelector('iframe');
    await browser.waitForSelector(
      'iframe.usercontent-frame[data-file-drag-ready]'
    );
    await browser.evaluate<void>(`(() => {
      window.__pointerInFrame = false;
      window.addEventListener('message', e => {
        if (e.data?.type === 'relic-pointer' &&
            e.source === document.querySelector('iframe.usercontent-frame')?.contentWindow)
          window.__pointerInFrame = true;
      });
    })()`);
    const { x, y } = await frameCentre();
    const deadline = Date.now() + 15000;
    for (
      let move = 0;
      !(await browser.evaluate<boolean>('window.__pointerInFrame'));
      move++
    ) {
      assert.ok(
        Date.now() < deadline,
        `pointer input never reached the frame of ${name}`
      );
      await browser.cdp.send(
        'Input.dispatchMouseEvent',
        { type: 'mouseMoved', x: x + (move % 2), y },
        browser.sessionId
      );
      await Bun.sleep(20);
    }
  };
  const frameCentre = (): Promise<{ x: number; y: number }> =>
    browser.evaluate<{ x: number; y: number }>(`(() => {
      const r = document.querySelector('iframe').getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`);
  const sendDrag = async (
    type: string,
    x: number,
    y: number,
    path: string
  ): Promise<void> => {
    await browser.cdp.send(
      'Input.dispatchDragEvent',
      {
        type,
        x,
        y,
        data: { items: [], files: [path], dragOperationsMask: 1 },
      },
      browser.sessionId
    );
  };
  /**
   * Resolves once the page has finished loading, which is after every module
   * script has run. The homepage and the relic's loading bar draw their Upload
   * link in the HTML, so the link is on screen before the script that arms it,
   * and a drop or a click in that gap goes to nothing.
   */
  const waitLoaded = (): Promise<void> =>
    browser.evaluate<void>(`new Promise((resolve) => {
      if (document.readyState === 'complete') resolve();
      else window.addEventListener('load', () => resolve(), { once: true });
    })`);
  const waitInPage = (selector: string): Promise<void> =>
    browser.evaluate<void>(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 15000;
      const look = () => {
        if (document.querySelector(${JSON.stringify(selector)})) return resolve();
        if (Date.now() > deadline) return reject(new Error('timed out waiting for ' + ${JSON.stringify(selector)}));
        setTimeout(look, 50);
      };
      look();
    })`);
  const draggedFile = async (name: string): Promise<string> => {
    const path = join(scratch, name);
    await Bun.write(path, '# A real drag\n\nFrom the operating system.\n');
    return path;
  };
  /** Drops a real file, waiting for the curtain between moves as a hand would. */
  const realDrag = async (
    name: string,
    x: number,
    y: number,
    fromFrame = false
  ): Promise<void> => {
    const path = await draggedFile(name);
    if (fromFrame)
      await browser.evaluate<void>(`(() => {
      window.__proofFrameDrag = false;
      const frame = document.querySelector('iframe.usercontent-frame');
      frame.addEventListener('relic:frame-file-drag', e => {
        if (e.target === frame && e.detail?.type === 'relic:file-drag') window.__proofFrameDrag = true;
      });
    })()`);
    await sendDrag('dragEnter', x, y, path);
    await sendDrag('dragOver', x, y, path);
    await waitInPage('[data-file-curtain]');
    if (fromFrame) {
      await browser.evaluate<void>(`new Promise((resolve, reject) => {
        const deadline = Date.now() + 15000;
        const look = () => {
          const curtain = document.querySelector('[data-file-curtain]');
          const hit = document.elementFromPoint(${x}, ${y});
          if (window.__proofFrameDrag && curtain && (hit === curtain || curtain.contains(hit))) return resolve();
          if (Date.now() > deadline) return reject(new Error('iframe drag signal or curtain hit target missing'));
          requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      })`);
      // CDP does not synthesize the native widget-entry transition when the
      // iframe raises a parent-window curtain during an existing drag.
      await sendDrag('dragEnter', x, y, path);
    }
    await sendDrag('dragOver', x, y, path);
    await sendDrag('drop', x, y, path);
  };
  const dialogTitle = (): Promise<string | undefined> =>
    browser.evaluate<string | undefined>(
      `document.querySelector('dialog.pub-dialog .pub-title')?.value`
    );
  const dialogClosed = async (): Promise<void> => {
    await browser.clickSelector(
      'dialog.pub-dialog .pub-row .action:not(.primary)'
    );
    // Real time: the dialog removes itself on its close event.
    await Bun.sleep(150);
  };

  await openHtmlRelic(
    'framed.html',
    '<!doctype html><title>Framed</title><body style="margin:0"><h1>Framed page</h1></body>'
  );
  const frame = await frameCentre();

  // The control: a real drag over the page's own bar. If this does not open
  // the dialog the drag mechanism is what failed, not the frame.
  await realDrag('over-the-bar.md', 300, 20);
  await waitInPage('dialog.pub-dialog .pub-title').catch((error) => {
    throw new Error(`real drag over bar: ${String(error)}`);
  });
  assert.equal(await dialogTitle(), 'over-the-bar.md');
  await dialogClosed();

  await realDrag('over-the-frame.md', frame.x, frame.y, true);
  await waitInPage('dialog.pub-dialog .pub-title').catch((error) => {
    throw new Error(`real drag over iframe: ${String(error)}`);
  });
  assert.equal(await dialogTitle(), 'over-the-frame.md');
  console.log(
    'PUBLISH_STEP_8_REAL_DRAG over_bar=caught over_sandboxed_frame=caught'
  );

  // 9. A relic that takes file drops itself keeps them: the page does not
  //    raise its curtain over a drag the relic claimed.
  await openHtmlRelic(
    'claims-drops.html',
    `<!doctype html><title>Claims</title><body style="margin:0"><h1>Drop a file here</h1><script>
      window.addEventListener('dragenter', e => parent.postMessage({ type:'relic-drag-enter', trusted:e.isTrusted }, '*'));
      window.addEventListener('dragover', e => { e.preventDefault(); parent.postMessage({ type:'relic-drag-over', trusted:e.isTrusted, types:[...e.dataTransfer.types], prevented:e.defaultPrevented }, '*'); });
      window.addEventListener('drop', e => { e.preventDefault(); parent.postMessage({ type:'relic-got-file', trusted:e.isTrusted, files:[...e.dataTransfer.files].map(f=>f.name) }, '*'); });
    </script></body>`
  );
  const claimed = await frameCentre();
  await browser.evaluate<void>(`(() => {
    window.__claimEvents = [];
    window.addEventListener('message', e => {
      if (e.source === document.querySelector('iframe.usercontent-frame')?.contentWindow &&
          typeof e.data?.type === 'string' && e.data.type.startsWith('relic-'))
        window.__claimEvents.push(e.data);
    });
    window.__claimCurtains = 0;
    new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes)
        if (node instanceof HTMLElement &&
            (node.hasAttribute('data-file-curtain') || node.querySelector('[data-file-curtain]')))
          window.__claimCurtains++;
    }).observe(document.body, { childList:true, subtree:true });
  })()`);
  const claimedPath = await draggedFile('claimed.md');
  const initialHit = await browser.evaluate<boolean>(
    `document.elementFromPoint(${claimed.x}, ${claimed.y}) === document.querySelector('iframe.usercontent-frame')`
  );
  assert.ok(initialHit, 'claimed drag must start over the rendered iframe');
  await sendDrag('dragEnter', claimed.x, claimed.y, claimedPath);
  await sendDrag('dragOver', claimed.x, claimed.y, claimedPath);
  // A CDP drag command can return before a remote renderer has dispatched the
  // event. Do not send drop until the frame has actually cancelled dragover.
  await browser.evaluate<void>(`(() => {
    const {promise, resolve, reject} = Promise.withResolvers();
    const deadline = Date.now() + 15000;
    const look = () => {
      const events = window.__claimEvents;
      if (events.some(e => e.type === 'relic-drag-over' && e.trusted && e.prevented && e.types.includes('Files'))) return resolve();
      if (window.__claimCurtains) return reject(new Error('curtain appeared before frame claimed drag: ' + JSON.stringify(events)));
      if (Date.now() > deadline) return reject(new Error('frame never claimed trusted file drag: ' + JSON.stringify(events)));
      setTimeout(look, 20);
    };
    look();
    return promise;
  })()`);
  const beforeDrop = await browser.evaluate<unknown>(`(() => {
    const target = document.elementFromPoint(${claimed.x}, ${claimed.y});
    const frame = document.querySelector('iframe.usercontent-frame');
    return { events: window.__claimEvents, curtains: window.__claimCurtains,
      hitFrame: target === frame, hit: target?.outerHTML.slice(0, 300), ready: frame?.hasAttribute('data-file-drag-ready') };
  })()`);
  await sendDrag('drop', claimed.x, claimed.y, claimedPath);
  // The relik's message crosses postMessage asynchronously. A fixed sleep was
  // too short on loaded runners (main's deploy failed here three times), so
  // poll for the message up to a bound instead.
  let received = false;
  for (let attempt = 0; attempt < 50 && !received; attempt++) {
    received = await browser.evaluate<boolean>(
      `window.__claimEvents.some(event => event.type === 'relic-got-file')`
    );
    if (!received) await Bun.sleep(100);
  }
  const claimTrace = await browser.evaluate<{
    events: Array<{
      type: string;
      trusted: boolean;
      files?: string[];
      types?: string[];
      prevented?: boolean;
    }>;
    curtains: number;
  }>('({ events: window.__claimEvents, curtains: window.__claimCurtains })');
  assert.ok(
    received,
    `the relik did not receive its own drop: ${JSON.stringify({ claimed, beforeDrop, claimTrace })}`
  );
  assert.ok(
    claimTrace.events.some(
      (event) =>
        event.type === 'relic-drag-over' &&
        event.trusted &&
        event.prevented &&
        event.types?.includes('Files')
    ),
    `the frame did not claim a trusted file drag: ${JSON.stringify(claimTrace)}`
  );
  assert.ok(
    claimTrace.events.some(
      (event) =>
        event.type === 'relic-got-file' &&
        event.trusted &&
        event.files?.includes('claimed.md')
    ),
    `the frame did not receive the expected trusted file drop: ${JSON.stringify(claimTrace)}`
  );
  assert.equal(
    claimTrace.curtains,
    0,
    'a curtain appeared during the claimed drag'
  );
  assert.equal(
    await browser.evaluate<boolean>(
      `!document.querySelector('[data-file-curtain]')`
    ),
    true,
    'the page took a drag the relik had claimed'
  );
  assert.equal(
    await browser.evaluate<boolean>(
      `!document.querySelector('dialog.pub-dialog')`
    ),
    true,
    'a publish dialog opened over a relik that took the file'
  );
  console.log(
    'PUBLISH_STEP_9_RELIC_CLAIMS curtain=none relic_got_drop=true dialog=none'
  );

  // 10. The homepage, which loads no viewer, takes a drop and shows a styled dialog.
  await goto(`${serviceOrigin}/`);
  await waitForText('Share a file we can');
  await waitLoaded();
  const homeScripts = await browser.evaluate<string[]>(
    `[...document.querySelectorAll('script')].map((s) => s.getAttribute('src'))`
  );
  assert.deepEqual(homeScripts, ['/assets/landing.js']);
  seen.length = 0;
  await browser.evaluate<void>(`(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['# From the homepage\\n\\nDropped on /.\\n'], 'home-drop.md'));
    document.body.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  })()`);
  await waitInPage('dialog.pub-dialog .pub-title');
  assert.equal(await dialogTitle(), 'home-drop.md');
  await shot('dialog-on-homepage');
  assertNothingSent('a drop on the homepage sent the file', 'home-drop');
  // The homepage has none of the viewer's stylesheet, so a dialog that looks
  // like a button only does because the base sheet came with it.
  const homeButton = await browser.evaluate<{
    background: string;
    padding: string;
  }>(`(() => {
    const s = getComputedStyle(document.querySelector('dialog.pub-dialog .pub-row .action.primary'));
    return { background: s.backgroundColor, padding: s.paddingLeft };
  })()`);
  assert.notEqual(
    homeButton.background,
    'rgba(0, 0, 0, 0)',
    'the dialog button has no fill'
  );
  assert.notEqual(
    homeButton.padding,
    '0px',
    'the dialog button has no padding'
  );
  await browser.clickSelector(
    'dialog.pub-dialog .pub-row .action.primary:not(:disabled)'
  );
  await waitInPage('dialog.pub-dialog .pub-link');
  const homeLink = new URL(
    await browser.evaluate<string>(
      `document.querySelector('dialog.pub-dialog .pub-link').value`
    )
  );
  assert.equal(homeLink.origin, serviceOrigin);
  const homeKey = homeLink.hash.slice(1 + 'r1'.length);
  assert.ok(
    seen.every((r) => !r.body.includes(homeKey) && !r.url.includes(homeKey)),
    'the key reached the service from the homepage'
  );
  console.log(
    `PUBLISH_STEP_10_HOMEPAGE scripts=1 dialog=styled published=${homeLink.pathname.slice(1)} key_in_requests=false`
  );

  // 11. The Upload button opens a real file chooser, from a real click.
  const chooserNodes: number[] = [];
  browser.cdp.onEvent((event) => {
    if (
      event.method === 'Page.fileChooserOpened' &&
      event.sessionId === browser.sessionId
    ) {
      const node = event.params['backendNodeId'];
      if (typeof node === 'number') chooserNodes.push(node);
    }
  });
  await browser.cdp.send(
    'Page.setInterceptFileChooserDialog',
    { enabled: true },
    browser.sessionId
  );
  /** A click the browser treats as the visitor's own, which a chooser requires. */
  const trustedClick = async (selector: string): Promise<void> => {
    const at = await browser.evaluate<{ x: number; y: number }>(`(() => {
      const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await browser.cdp.send(
        'Input.dispatchMouseEvent',
        { type, x: at.x, y: at.y, button: 'left', clickCount: 1 },
        browser.sessionId
      );
    }
  };
  const chooseViaUpload = async (
    selector: string,
    name: string
  ): Promise<void> => {
    const before = chooserNodes.length;
    await trustedClick(selector);
    const deadline = Date.now() + 10000;
    while (chooserNodes.length === before && Date.now() < deadline) {
      await Bun.sleep(50);
    }
    assert.ok(
      chooserNodes.length > before,
      `no file chooser opened from ${selector}`
    );
    await browser.cdp.send(
      'DOM.setFileInputFiles',
      {
        files: [await draggedFile(name)],
        backendNodeId: chooserNodes[chooserNodes.length - 1],
      },
      browser.sessionId
    );
  };
  await goto(`${serviceOrigin}/`);
  await waitForText('Share a file we can');
  await waitLoaded();
  await chooseViaUpload('header a[data-upload]', 'chosen-on-home.md');
  await waitInPage('dialog.pub-dialog .pub-title');
  assert.equal(await dialogTitle(), 'chosen-on-home.md');
  await dialogClosed();

  await goto(link);
  await waitForText('Encrypted in the page, then uploaded.');
  await waitInPage('header.bar .action-upload');
  await waitLoaded();
  await chooseViaUpload('header.bar .action-upload', 'chosen-on-relic.md');
  await waitInPage('dialog.pub-dialog .pub-title');
  assert.equal(await dialogTitle(), 'chosen-on-relic.md');
  await dialogClosed();
  console.log(
    'PUBLISH_STEP_11_UPLOAD_BUTTON chooser=opened homepage=dialog relic_page=dialog'
  );

  // 12. Every page's bar ends in Upload, and it stays on the row down to 320px.
  const lastAction = (): Promise<string | null> =>
    browser.evaluate<string | null>(`(() => {
      const row = document.querySelector('header.bar .actions');
      return row && row.lastElementChild ? (row.lastElementChild.getAttribute('aria-label') || row.lastElementChild.textContent.trim()) : null;
    })()`);
  const pages: ReadonlyArray<readonly [string, string, string]> = [
    ['relic', link, 'header.bar .action-upload'],
    ['dashboard', `${serviceOrigin}/dashboard`, 'header.bar .action-upload'],
    ['policy', `${serviceOrigin}/policy`, 'header.bar .action-upload'],
    ['publish', `${serviceOrigin}/publish`, 'header.bar .actions .action'],
    ['unopenable', `${serviceOrigin}/${relicId}`, 'header.bar .action-upload'],
  ];
  const fit: string[] = [];
  for (const width of [1280, 390, 320]) {
    await browser.cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width, height: 800, deviceScaleFactor: 1, mobile: false },
      browser.sessionId
    );
    for (const [name, url, selector] of pages) {
      await goto(url);
      await waitInPage(selector);
      assert.match(
        (await lastAction()) ?? '',
        /Upload/,
        `${name} at ${width}px does not end its bar with Upload`
      );
      const box = await browser.evaluate<{
        right: number;
        width: number;
        scroll: number;
      }>(`(() => {
        const r = document.querySelector('header.bar .actions').lastElementChild.getBoundingClientRect();
        return { right: Math.round(r.right), width: window.innerWidth, scroll: document.documentElement.scrollWidth };
      })()`);
      assert.ok(
        box.right <= box.width,
        `${name} at ${width}px: the Upload button is off the right edge (${box.right} > ${box.width})`
      );
      assert.ok(
        box.scroll <= box.width,
        `${name} at ${width}px scrolls sideways (${box.scroll} > ${box.width})`
      );
      await shot(`${name}-${width}`);
    }
    fit.push(String(width));
  }
  await browser.cdp.send(
    'Emulation.clearDeviceMetricsOverride',
    {},
    browser.sessionId
  );
  console.log(
    `PUBLISH_STEP_12_EVERY_BAR pages=${pages.map(([n]) => n).join(',')} last_action=Upload widths=${fit.join(',')} overflow=none`
  );

  // The review selections must affect the published relic, not just its form.
  await goto(`${serviceOrigin}/publish`);
  await browser.waitForSelector('.pub-drop');
  await dropFile('source.txt', 'Options selected on the review form.');
  await browser.waitForSelector('.pub-filename');
  await browser.evaluate<void>(`(() => {
    const name = document.querySelector('.pub-filename');
    name.value = 'selected-name.txt';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    const title = document.querySelector('.pub-title');
    title.value = '';
    title.dispatchEvent(new Event('input', { bubbles: true }));
    const ttl = document.querySelector('.pub-ttl');
    ttl.value = '7';
    ttl.dispatchEvent(new Event('input', { bubbles: true }));
    const decisions = document.querySelector('.pub-decisions');
    decisions.checked = true;
    decisions.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const beforePublish = Date.now();
  await browser.clickSelector('.pub-row .action.primary:not(:disabled)');
  await browser.waitForSelector('.pub-link');
  const optionsLink = await browser.evaluate<string>(
    `document.querySelector('.pub-link').value`
  );
  const optionsId = new URL(optionsLink).pathname.slice(1);
  const optionsRow = await store.getRelic(optionsId);
  assert.equal(optionsRow?.decisionsOpen, true);
  assert.equal(optionsRow?.title, undefined);
  assert.ok(
    optionsRow?.expiresAt !== undefined &&
      optionsRow.expiresAt >= beforePublish + 7 * 86400_000
  );
  await goto(optionsLink);
  await waitForText('Options selected on the review form.');
  assert.equal(
    await browser.evaluate<string>(
      `document.querySelector('.filename').textContent`
    ),
    'selected-name.txt'
  );
  console.log(
    'PUBLISH_STEP_13_OPTIONS filename=encrypted ttl=7 decisions=open title=omitted'
  );

  // The public image shown for approval must be the image served without a key.
  await goto(`${serviceOrigin}/`);
  await waitLoaded();
  await browser.evaluate<void>(`(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['# Approved cover\\n\\nPreview this text.'], 'cover.md'));
    document.body.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  })()`);
  await waitInPage('dialog.pub-dialog .pub-cover');
  await browser.evaluate<void>(`(() => {
    const control = document.querySelector('dialog.pub-dialog .pub-cover');
    control.checked = true;
    control.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitInPage('dialog.pub-dialog .pub-preview img');
  await browser.evaluate<void>(`new Promise((resolve, reject) => {
    const image = document.querySelector('dialog.pub-dialog .pub-preview img');
    if (image.complete && image.naturalWidth > 0) return resolve();
    image.addEventListener('load', resolve, { once: true });
    image.addEventListener('error', reject, { once: true });
  })`);
  const approvedPixels = await browser.evaluate<string>(`(async () => {
    const image = document.querySelector('dialog.pub-dialog .pub-preview img');
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    const digest = await crypto.subtle.digest('SHA-256', ctx.getImageData(0, 0, canvas.width, canvas.height).data);
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  })()`);
  await browser.clickSelector(
    'dialog.pub-dialog .pub-row .action.primary:not(:disabled)'
  );
  await browser.waitForSelector('dialog.pub-dialog .pub-link');
  const coverLink = await browser.evaluate<string>(
    `document.querySelector('dialog.pub-dialog .pub-link').value`
  );
  const coverRow = await store.getRelic(new URL(coverLink).pathname.slice(1));
  assert.ok(coverRow?.cover);
  const coverUrl = `${serviceOrigin}/${coverRow.id}/cover/${coverRow.cover.sha256}.${coverRow.cover.type === 'image/png' ? 'png' : 'jpg'}`;
  const servedCover = await fetch(coverUrl);
  assert.equal(servedCover.status, 200);
  const servedHash = await crypto.subtle.digest(
    'SHA-256',
    await servedCover.arrayBuffer()
  );
  assert.equal(Buffer.from(servedHash).toString('hex'), coverRow.cover.sha256);
  const servedPixels = await browser.evaluate<string>(`(async () => {
    const image = new Image();
    const loaded = new Promise((resolve, reject) => { image.onload = resolve; image.onerror = reject; });
    image.src = ${JSON.stringify(coverUrl)};
    await loaded;
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    const digest = await crypto.subtle.digest('SHA-256', ctx.getImageData(0, 0, canvas.width, canvas.height).data);
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  })()`);
  assert.equal(servedPixels, approvedPixels);
  console.log('PUBLISH_STEP_14_COVER approved=served_without_key');

  console.log('BROWSER_PUBLISH_PATH_OK');
} finally {
  await browser.close().catch(() => {});
  service.stop();
  await rm(scratch, { recursive: true, force: true }).catch(() => {});
}
