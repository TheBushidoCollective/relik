/**
 * Public copies, end to end on loopback (docs/plans/public-copy/plan.md,
 * sections 8 and 10.8): a private file, a private folder and an owned link
 * relik, one passkey tap per copy, a signed-out profile that opens each copy,
 * and every way a copy dies. Memory store, memory key wrapper: real KMS is
 * proven after deploy, not here.
 *
 * RELIC_CHROME_PATH=<owned headless shell> bun packages/relic-mcp/test/public-copy-path.ts
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeKey, decryptComment, deriveCommentKey } from '@relic/format';
import { identityFingerprint } from '@relic/format/private';
import { createApp } from '@relic/server/src/app.ts';
import { diskAssets } from '@relic/server/src/assets.ts';
import { memoryKeyWrapper } from '@relic/server/src/key-wrap.ts';
import { MemoryStorage } from '@relic/server/src/storage.ts';
import { MemoryStore } from '@relic/server/src/store.ts';
import {
  callMcp,
  launchProofBrowser,
  type RunningProofBrowser,
} from './decision-proof-steps.ts';
import {
  approveDeviceFromProcess,
  bootstrapOwner,
  click,
  goto,
  inPage,
  launchActor,
  localPrivateState,
  nodeSignIn,
  pageCreatePasskey,
  poll,
  sessionCookieParams,
  signCountTotal,
  textOf,
  type CapturedMail,
  type PrivateShareEnv,
} from './private-shares-steps.ts';

const chrome = process.env['RELIC_CHROME_PATH'];
if (!chrome || chrome === 'none')
  throw new Error('RELIC_CHROME_PATH must name an owned headless shell');
const bundle = fileURLToPath(new URL('../dist/relic-mcp.js', import.meta.url));
const dist = fileURLToPath(
  new URL('../../relic-viewer/dist/', import.meta.url)
);
const scratch = await mkdtemp(join(tmpdir(), 'relik-public-copy-'));
const statePath = join(scratch, 'state.json');

let handler: ((request: Request) => Promise<Response>) | undefined;
const service = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: (request) =>
    handler ? handler(request) : new Response('not ready', { status: 503 }),
});
const origin = `http://localhost:${service.port}`;
const store = new MemoryStore();
const storage = new MemoryStorage(`${origin}/__storage`);
const mails: CapturedMail[] = [];
const OPERATOR = 'operator-proof';
const app = createApp({
  config: { serviceOrigin: origin, publicCopies: 'all' },
  store,
  storage,
  keyWrapper: memoryKeyWrapper(),
  operatorTokens: new Map([['ops', OPERATOR]]),
  now: () => Date.now(),
  assets: diskAssets(dist),
  mailer: {
    send: async (to, link, code) => {
      mails.push({
        to,
        subject: 'sign-in',
        text: link,
        link,
        ...(code === undefined ? {} : { code }),
      });
    },
    sendMail: async (to, mail) => {
      mails.push({ to, ...mail });
    },
  },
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
      : new Response(null, { status: 404 });
  }
  return app.fetch(request);
};

const env: PrivateShareEnv = {
  serviceOrigin: origin,
  scratchDir: scratch,
  statePath,
  mcpCommand: ['node', bundle],
  chromePath: chrome,
  owner: 'owner+copies@example.test',
  reader: 'reader+copies@example.test',
  third: 'third+copies@example.test',
  noPrf: 'noprf+copies@example.test',
  store,
  storage,
  mailbox: {
    mark: () => mails.length,
    all: () => mails,
    await: (to, since, match, label) =>
      poll(label, 20000, async () =>
        mails
          .slice(since)
          .find(
            (mail) => mail.to.toLowerCase() === to.toLowerCase() && match(mail)
          )
      ),
  },
  receipt: () => {},
  defect: (id, evidence) => {
    throw new Error(`DEFECT ${id}: ${evidence}`);
  },
};

const mcp = (name: string, args: Record<string, unknown>) =>
  callMcp(['node', bundle], scratch, statePath, origin, name, args);
const sha256 = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');

function text(value: unknown, label: string): string {
  assert.equal(typeof value, 'string', label);
  return value as string;
}

async function until(
  browser: RunningProofBrowser,
  expression: string,
  label: string
): Promise<void> {
  await poll(label, 30000, async () =>
    (await browser.evaluate<boolean>(expression).catch(() => false))
      ? true
      : undefined
  ).catch(async (error: unknown) => {
    const page = await browser.evaluate<string>(
      `document.body.innerText.slice(0, 2000)`
    );
    throw new Error(`${String(error)}; page=${JSON.stringify(page)}`);
  });
}

const q = JSON.stringify;
const exists = (selector: string) =>
  `Boolean(document.querySelector(${q(selector)}))`;
const says = (selector: string, needle: string) =>
  `(document.querySelector(${q(selector)})?.textContent ?? '').includes(${q(needle)})`;

/** What a preview bot reads from `/{id}`: headers, markup and the card tags. */
async function preview(id: string) {
  const response = await fetch(`${origin}/${id}`, {
    headers: { 'user-agent': 'Slackbot-LinkExpanding 1.0' },
  });
  const html = await response.text();
  const tag = (property: string): string | undefined =>
    html.match(
      new RegExp(`(?:property|name)="${property}" content="([^"]*)"`)
    )?.[1];
  return {
    status: response.status,
    robots: response.headers.get('x-robots-tag'),
    html,
    title: tag('og:title'),
    image: tag('og:image'),
  };
}

/** The anonymous mint every visitor makes. */
async function mint(id: string) {
  const response = await fetch(`${origin}/api/relics/${id}/mint`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

let downloads = 0;
/** Presses the viewer's own Download and returns the bytes Chrome saved. */
async function download(browser: RunningProofBrowser): Promise<Uint8Array> {
  const folder = join(scratch, `download-${downloads++}`);
  await mkdir(folder);
  await browser.cdp.send('Browser.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: folder,
  });
  await until(browser, exists('.action-download'), 'download control');
  await browser.evaluate<void>(
    `document.querySelector('.action-download').click()`
  );
  const name = await poll('downloaded file', 20000, async () =>
    (await readdir(folder)).find((file) => !file.endsWith('.crdownload'))
  );
  return readFile(join(folder, name));
}

const actors: RunningProofBrowser[] = [];
try {
  const owner = await launchActor(env, 'owner', env.owner, true);
  actors.push(owner.browser);
  const page = owner.browser;
  const cookie = await nodeSignIn(env, env.owner);
  await page.cdp.send(
    'Network.setCookie',
    sessionCookieParams(env, cookie),
    page.sessionId
  );
  await goto(page, `${origin}/dashboard`);
  await inPage(page, pageCreatePasskey, { prf: true });
  const ownerKeys = await bootstrapOwner(env, owner, cookie);
  const enrollment = await mcp('relic_enroll_device', {
    label: 'public copy proof',
  });
  await approveDeviceFromProcess(
    env,
    owner,
    ownerKeys,
    text(enrollment['enrollment_id'], 'enrollment_id'),
    text(enrollment['device_fingerprint'], 'device_fingerprint')
  );
  await mcp('relic_confirm_device', {
    owner_fingerprint: await identityFingerprint(
      ownerKeys.identityId,
      env.owner
    ),
  });

  // ------------------------------------------------------------- originals
  const htmlFile = join(scratch, 'quarterly-secret-name.html');
  const htmlText =
    '<!doctype html><html><head><style>body{background:#123b5a;color:#fff;font:64px sans-serif;padding:80px}</style></head><body><h1>Private HTML payload</h1></body></html>';
  await writeFile(htmlFile, htmlText);
  const folder = join(scratch, 'copy-folder');
  await mkdir(folder);
  const readme = '# Private folder payload\n';
  const second = 'second private file\n';
  await writeFile(join(folder, 'README.md'), readme);
  await writeFile(join(folder, 'second.txt'), second);
  const linkFile = join(scratch, 'link-secret-name.txt');
  const linkText = 'Owned link relik payload\n';
  await writeFile(linkFile, linkText);

  const publish = async (args: Record<string, unknown>) => {
    const made = await mcp('relic_publish', args);
    return {
      id: text(made['relic_id'], 'relic_id'),
      url: text(made['url'], 'url'),
    };
  };
  const privateFile = await publish({ path: htmlFile, private: true });
  const privateFolder = await publish({ path: folder, private: true });
  const link = await publish({ path: linkFile, title: '', cover: false });
  assert.ok(
    (await store.getRelic(link.id))?.ownerIdentityId,
    'the link relik must be owned'
  );

  const originals = [privateFile, privateFolder, link];
  for (const original of originals) {
    await mcp('relic_comment', {
      relic_id: original.id,
      body: `secret remark on ${original.id}`,
    });
    assert.equal((await store.listComments(original.id)).length, 1);
  }
  console.log(
    'PUBLIC_COPY_01_ORIGINALS private_file private_folder owned_link'
  );

  /** Opens an original in the owner's browser, unlocked if private. */
  async function openOriginal(original: { id: string; url: string }) {
    // A fragment-only change of the same URL would not load a new document.
    await goto(page, 'about:blank');
    await goto(page, original.url);
    if (original !== link) {
      // A browser that unlocked before may open the relik with no tap.
      await until(
        page,
        `${exists('[data-private-state="unlock"] [data-action="private-unlock"]')} || ${exists('[data-action="open-settings"]')}`,
        'the unlock card or the open relik'
      );
      if (
        await page.evaluate<boolean>(exists('[data-action="private-unlock"]'))
      )
        await click(page, '[data-action="private-unlock"]');
    }
    await until(page, exists('[data-action="open-settings"]'), 'Settings');
  }

  /**
   * Opens the panel that holds the public copies: Access on a private relik,
   * Settings on a link relik. Returns its selector.
   */
  async function openCopies(original: { id: string }): Promise<string> {
    const isPrivate = original !== link;
    const panel = isPrivate ? '#access-panel' : '#settings-panel';
    await click(
      page,
      `[data-action="${isPrivate ? 'open-access-panel' : 'open-settings'}"]`
    );
    await until(
      page,
      exists(`${panel} [data-action="make-public-copy"]`),
      'the Public copies section'
    );
    return panel;
  }

  /** The dialog flow. Exactly one passkey assertion may follow the submit. */
  async function makeCopy(panel: string, cover: boolean) {
    await click(page, '[data-action="make-public-copy"]');
    await until(page, exists('#make-copy #pc-make-form'), 'make-copy dialog');
    const defaults = await page.evaluate<{
      title: string;
      cover: boolean;
      indexed: boolean;
    }>(
      `({ title: document.querySelector('#pc-title-input').value, cover: document.querySelector('#pc-cover').checked, indexed: document.querySelector('#pc-index').checked })`
    );
    assert.deepEqual(defaults, { title: '', cover: false, indexed: false });
    let shown: string | undefined;
    if (cover) {
      // The page's policy refuses fetch() of a blob: URL, so keep the Blob.
      await page.evaluate<void>(`(() => {
        const make = URL.createObjectURL.bind(URL);
        window.__blobs = new Map();
        URL.createObjectURL = (blob) => { const url = make(blob); window.__blobs.set(url, blob); return url; };
      })()`);
      await page.evaluate<void>(`document.querySelector('#pc-cover').click()`);
      await until(
        page,
        exists('#make-copy .pc-preview img'),
        'the cover preview'
      );
      shown = await page.evaluate<string>(`(async () => {
        const blob = window.__blobs.get(document.querySelector('#make-copy .pc-preview img').src);
        const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
        return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
      })()`);
    }
    const before = await signCountTotal(page);
    await click(page, 'button[form="pc-make-form"]');
    await until(page, exists('#make-copy [data-link]'), 'the copy link');
    const url = await textOf(page, '#make-copy [data-link]');
    assert.equal(
      (await signCountTotal(page)) - before,
      1,
      'one passkey tap makes the copy'
    );
    assert.equal(
      await page.evaluate<boolean>(
        says('#make-copy', 'The preview image was not saved')
      ),
      false
    );
    await click(page, '#make-copy [data-action="close-make-copy"]');
    await until(page, `!${exists('#make-copy')}`, 'the dialog closes');
    assert.equal(new URL(url).hash, '');
    const id = new URL(url).pathname.slice(1);
    await until(
      page,
      exists(`${panel} a.pc-link[href="${url}"]`),
      'the copy in the list'
    );
    return { id, url, shown };
  }

  await openOriginal(privateFile);
  await click(page, '[data-action="open-settings"]');
  await page.waitForSelector('#settings-panel form', 20000);
  assert.equal(
    await page.evaluate<boolean>(
      `/public cop/i.test(document.querySelector('#settings-panel').textContent)`
    ),
    false,
    'a private relik still mentions public copies in Settings'
  );
  await click(page, '#settings-panel .panel-close');
  const filePanel = await openCopies(privateFile);
  const covered = await makeCopy(filePanel, true);
  const bare = await makeCopy(filePanel, false);
  await openOriginal(privateFolder);
  const folderCopy = await makeCopy(await openCopies(privateFolder), false);
  await openOriginal(link);
  const linkCopy = await makeCopy(await openCopies(link), false);
  console.log('PUBLIC_COPY_02_MADE copies=4 passkey_taps_each=1');

  // ------------------------------------------------- a signed-out profile
  const visitor = await launchProofBrowser(chrome, origin);
  actors.push(visitor);
  async function visit(url: string) {
    await goto(visitor, 'about:blank');
    await goto(visitor, url);
  }
  async function assertOpens(url: string, expected: string) {
    await visit(url);
    const got = await download(visitor);
    assert.equal(sha256(got), sha256(expected), `plaintext digest of ${url}`);
  }
  await assertOpens(covered.url, htmlText);
  await assertOpens(bare.url, htmlText);
  await assertOpens(linkCopy.url, linkText);
  await assertOpens(`${folderCopy.url}#/README.md`, readme);
  await assertOpens(`${folderCopy.url}#/second.txt`, second);
  await visit(linkCopy.url);
  await until(visitor, says('body', 'Owned link relik payload'), 'link copy');
  assert.deepEqual(
    await visitor.evaluate<Record<string, unknown>>(`({
      settings: ${exists('[data-action="open-settings"]')},
      comment: document.body.innerText.includes('secret remark'),
      stored: Object.keys(localStorage).length,
      publicWord: document.querySelector('.accession')?.parentElement?.textContent.includes('Public') ?? false,
    })`),
    { settings: false, comment: false, stored: 0, publicWord: true },
    'what a visitor sees on a copy'
  );
  console.log('PUBLIC_COPY_03_SIGNED_OUT digests=match key_stored=no');

  // ------------------------------- the copy's key opens nothing of the original
  const linkState = JSON.parse(await readFile(statePath, 'utf8')) as {
    relics: Record<string, { key: string }>;
  };
  const originalKeys = new Map<string, readonly string[]>([
    [privateFile.id, (await localPrivateState(env, privateFile.id)).keys],
    [privateFolder.id, (await localPrivateState(env, privateFolder.id)).keys],
    [link.id, [linkState.relics[link.id]!.key]],
  ]);
  for (const [copy, original] of [
    [covered, privateFile],
    [folderCopy, privateFolder],
    [linkCopy, link],
  ] as const) {
    const answer = await mint(copy.id);
    assert.equal(answer.status, 200);
    const copyKey = text(answer.body['content_key'], 'content_key');
    const [comment] = await store.listComments(original.id);
    assert.ok(comment);
    await assert.rejects(
      async () =>
        decryptComment(
          await deriveCommentKey(decodeKey(copyKey)),
          comment.ciphertext
        ),
      "the copy's key must not open the original's comment"
    );
    const bodies = await Promise.all(
      originalKeys.get(original.id)!.map(async (key) => {
        assert.notEqual(key, copyKey);
        return decryptComment(
          await deriveCommentKey(decodeKey(key)),
          comment.ciphertext
        ).then(
          (opened) => opened.body,
          () => undefined
        );
      })
    );
    assert.ok(
      bodies.includes(`secret remark on ${original.id}`),
      "positive control: the original's key opens its comment"
    );
    assert.equal((await store.listComments(copy.id)).length, 0);
  }
  console.log('PUBLIC_COPY_04_KEYS copy_key_opens_original_comment=no');

  // ------------------------------------------------------ preview defaults
  const fileNames = [
    'quarterly-secret-name',
    'link-secret-name',
    'copy-folder',
  ];
  const standard = (await preview(bare.id)).image;
  assert.ok(standard?.includes('card'), `standard card, got ${standard}`);
  for (const copy of [bare, folderCopy, linkCopy]) {
    const card = await preview(copy.id);
    assert.equal(card.status, 200);
    assert.match(card.robots ?? '', /noindex/);
    assert.equal(card.title, 'A public relik');
    assert.equal(card.image, standard);
    for (const name of fileNames) assert.ok(!card.html.includes(name), name);
  }
  const withCover = await preview(covered.id);
  assert.ok(withCover.image && withCover.image !== standard);
  const image = await fetch(withCover.image);
  assert.equal(image.status, 200);
  assert.equal(
    sha256(new Uint8Array(await image.arrayBuffer())),
    covered.shown,
    'og:image is the image the dialog showed'
  );
  const robots = async () => (await fetch(`${origin}/robots.txt`)).text();
  assert.equal(await robots(), 'User-agent: *\nDisallow: /\n');
  console.log(
    'PUBLIC_COPY_05_DEFAULTS noindex=yes title=absent cover=absent covered_og_image=dialog_image'
  );

  // ----------------------------------------------------------- indexing on
  await openOriginal(link);
  await openCopies(link);
  const row = `#settings-panel .pc-copy:has(a[href="${linkCopy.url}"])`;
  await until(page, exists(`${row} input[role=switch]`), 'indexing switch');
  await page.evaluate<void>(
    `document.querySelector(${q(`${row} input[role=switch]`)}).click()`
  );
  await click(page, '[data-action="confirm-index-copy"]');
  await until(
    page,
    says('#settings-panel', 'Search engines can now list it.'),
    'indexing confirmed'
  );
  assert.equal((await preview(linkCopy.id)).robots, null);
  assert.equal(
    await robots(),
    `User-agent: *\nAllow: /${linkCopy.id}$\nDisallow: /\n`
  );
  console.log('PUBLIC_COPY_06_INDEXED x_robots_tag=absent robots_allow=copy');

  // ------------------------------------------------------ dashboard labels
  await goto(page, `${origin}/dashboard`);
  await until(page, exists('#owned li'), 'owned reliks');
  const rows = await page.evaluate<Array<{ kind: string; text: string }>>(
    `[...document.querySelectorAll('#owned li')].map((li) => ({ kind: li.querySelector('.row-kind')?.textContent ?? '', text: li.textContent }))`
  );
  const rowFor = (id: string) => {
    const found = rows.find((entry) =>
      new RegExp(`^(?:(?!copy of v).)*${id}`).test(entry.text)
    );
    assert.ok(found, `no dashboard row for ${id}: ${q(rows)}`);
    return found;
  };
  const copyRow = (copy: string, original: string) => {
    const found = rows.find(
      (entry) =>
        entry.kind === 'Public' &&
        entry.text.includes(`of v1 of ${original}`) &&
        entry.text.includes(copy)
    );
    assert.ok(found, `no Public row for ${copy}: ${q(rows)}`);
  };
  assert.equal(rowFor(privateFile.id).kind, 'Private');
  assert.match(rowFor(privateFile.id).text, /2 public copies/);
  assert.equal(rowFor(privateFolder.id).kind, 'Private');
  assert.match(rowFor(privateFolder.id).text, /1 public copy/);
  assert.equal(rowFor(link.id).kind, 'Link');
  assert.match(rowFor(link.id).text, /1 public copy/);
  copyRow(covered.id, privateFile.id);
  copyRow(linkCopy.id, link.id);
  console.log('PUBLIC_COPY_07_DASHBOARD labels=Public,Link,Private');

  // ----------------------------------------------------------------- deaths
  async function assertGone(copy: { id: string; url: string }, why: string) {
    const answer = await mint(copy.id);
    assert.equal(answer.status, 410, `${why}: ${q(answer.body)}`);
    assert.equal(answer.body['code'], 'relic_removed', why);
    assert.equal(answer.body['content_key'], undefined);
    await visit(copy.url);
    await until(visitor, says('body', 'removed'), `${why}: the page says so`);
    assert.equal(
      await visitor.evaluate<boolean>(exists('.action-download')),
      false,
      why
    );
  }

  // Revoke, from the original's Access panel.
  await openOriginal(privateFile);
  const revokePanel = await openCopies(privateFile);
  const coverPath = new URL(withCover.image).pathname;
  const coverHash = covered.shown!;
  assert.ok(await store.getCoverBytes(covered.id, coverHash));
  const revokeRow = `${revokePanel} .pc-copy:has(a[href="${covered.url}"])`;
  await click(page, `${revokeRow} [data-action="revoke-copy"]`);
  await click(page, '[data-action="confirm-revoke-copy"]');
  await until(
    page,
    says(revokePanel, 'Revoked. Its link now says it was removed.'),
    'revoked'
  );
  await assertGone(covered, 'revoked');
  assert.equal((await fetch(`${origin}${coverPath}`)).status, 404);
  assert.equal(await store.getCoverBytes(covered.id, coverHash), undefined);
  assert.equal((await mint(bare.id)).status, 200, 'the other copy still opens');
  console.log('PUBLIC_COPY_08_REVOKED page=removed cover=404 key=gone');

  // Delete the original: the panel and dialog count the copies first.
  await openOriginal(link);
  await openCopies(link);
  await until(
    page,
    says('#settings-panel', '1 public copy will also be removed.'),
    'copy count in Settings'
  );
  await click(page, '#settings-panel [data-action="delete-relic"]');
  await until(
    page,
    says('#delete-copies', '1 public copy will also be removed.'),
    'copy count in the delete dialog'
  );
  await click(page, '#delete-dialog [data-action="confirm-delete"]');
  await poll('original deleted', 20000, async () =>
    (await store.getTombstone(link.id)) ? true : undefined
  );
  await assertGone(linkCopy, 'original deleted');
  assert.equal(await robots(), 'User-agent: *\nDisallow: /\n');
  console.log('PUBLIC_COPY_09_ORIGINAL_DELETED count=shown page=removed');

  // Delete one version of the original.
  await writeFile(join(folder, 'README.md'), '# Private folder, version two\n');
  await mcp('relic_republish', {
    relic_id: privateFolder.id,
    path: folder,
  });
  assert.equal((await mint(folderCopy.id)).status, 200);
  await openOriginal(privateFolder);
  await click(page, '[data-action="open-access-panel"]');
  await until(
    page,
    says('#access-panel', 'Public copies of them go too.'),
    'the access panel names the copies'
  );
  await click(page, '#access-panel [data-action="delete-relic"]');
  await until(
    page,
    exists('#delete-dialog[open] input[data-delete-version="1"]'),
    'version 1 in the delete dialog'
  );
  await page.evaluate<void>(
    `document.querySelector('#delete-dialog input[data-delete-version="1"]').click()`
  );
  await until(
    page,
    says('#delete-copies', '1 public copy of version 1 will also be removed.'),
    'copy count for the version'
  );
  await click(page, '#delete-dialog [data-action="confirm-delete"]');
  await poll('version deleted', 20000, async () =>
    (await store.getRelic(privateFolder.id))?.deletedVersions?.includes(1)
      ? true
      : undefined
  );
  await assertGone(folderCopy, 'version deleted');
  console.log('PUBLIC_COPY_10_VERSION_DELETED count=shown page=removed');

  // Takedown of a copy.
  const takedown = await fetch(`${origin}/api/relics/${bare.id}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${OPERATOR}` },
  });
  assert.equal(takedown.status, 200, await takedown.clone().text());
  await assertGone(bare, 'taken down');
  console.log('PUBLIC_COPY_11_TAKEDOWN page=removed');
  console.log('PUBLIC_COPY_PATH_OK');
} finally {
  for (const browser of actors) await browser.close().catch(() => {});
  service.stop(true);
  await rm(scratch, { recursive: true, force: true });
}
