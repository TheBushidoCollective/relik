/**
 * Opening a private relik by a sharing link, in a real headless browser: the
 * real viewer bundle and the real format code against stubbed service routes.
 * Every request the page makes is recorded, so the tests can prove that no
 * link secret left the page and that a view link asks for no comments.
 */

import { afterAll, beforeAll, expect, test as bunTest } from 'bun:test';
import { resolve } from 'node:path';

import { encodeKey, encryptRelic, linkUrl } from '@relic/format';
import { keyToMnemonic } from '@relic/format/mnemonic';
import {
  deriveLinkSecrets,
  encodeBase64url,
  encryptLinkBundle,
  generateIdentityKeys,
  generateLinkSecret,
  type IdentityKeys,
  identityIdOf,
  keyCommitment,
  signStatement,
  statementBytes,
  wrapVersionKey,
} from '@relic/format/private';
import { deriveStateKeys, sealState } from '@relic/format/state';
import {
  launchChrome,
  type RunningChrome,
} from '../../relic-mcp/src/cover/chrome.ts';
import { taskItems } from '../src/state/tasks.ts';
import {
  assertHeadlessChrome,
  chromeRequired,
  findHeadlessShell,
} from './headless-shell.ts';

const shell = findHeadlessShell();
const test = bunTest.skipIf(!shell && !chromeRequired);

const MARKDOWN = '# Intake form\n\nChanges for January.\n\n- [ ] Ring Sam\n';
const COMMENTER = 'bea@example.test';

interface LinkWorld {
  readonly relicId: string;
  readonly secret: Uint8Array;
  readonly proof: string;
  readonly open: unknown;
  readonly key: unknown;
  readonly ciphertext: Uint8Array;
  readonly stateEpochs: unknown[];
  revoked: boolean;
  expired: boolean;
}

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly headers: string;
  readonly proof: string | null;
  readonly body: string;
}

async function sign(keys: IdentityKeys, bytes: Uint8Array): Promise<string> {
  return signStatement(
    async (message) =>
      new Uint8Array(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          keys.sig.privateKey,
          new Uint8Array(message)
        )
      ),
    bytes
  );
}

/** One sealed version, and one link to it at `level`. */
async function linkWorld(
  relicId: string,
  level: 'view' | 'comment'
): Promise<LinkWorld> {
  const owner = await generateIdentityKeys();
  const ownerId = await identityIdOf(owner.kemPublicKey, owner.sigPublicKey);
  const secret = generateLinkSecret();
  const derived = await deriveLinkSecrets(secret, relicId);
  const linkKeys = await generateIdentityKeys();
  const key = crypto.getRandomValues(new Uint8Array(16));
  const ciphertext = await encryptRelic({
    content: new TextEncoder().encode(MARKDOWN),
    filename: 'intake.md',
    mimetype: 'text/markdown',
    key,
  });
  const digest = Array.from(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', new Uint8Array(ciphertext))
    ),
    (byte) => byte.toString(16).padStart(2, '0')
  ).join('');
  const wrap = await wrapVersionKey({
    recipientPublicKey: linkKeys.kemPublicKey,
    relicId,
    version: 1,
    key,
  });
  const seal = {
    access_epoch: 0,
    at: Date.now(),
    ciphertext_sha256: digest,
    key_commitment: await keyCommitment({ relicId, version: 1, key }),
    owner_epoch: 0,
    recipient_key_ids: [wrap.recipientKeyId],
    relic_id: relicId,
    signer_id: ownerId,
    version: 1,
  };
  const grant = {
    at: Date.now(),
    expires_at: null,
    kem_public_key: encodeBase64url(linkKeys.kemPublicKey),
    level,
    link_id: derived.linkId,
    owner_identity_id: ownerId,
    relic_id: relicId,
    sig_public_key: encodeBase64url(linkKeys.sigPublicKey),
    signer_id: ownerId,
    versions: [1],
  };
  const ownerPublic = {
    identity_id: ownerId,
    kem_public_key: encodeBase64url(owner.kemPublicKey),
    sig_public_key: encodeBase64url(owner.sigPublicKey),
  };
  // One saved tick, as the service lists it to a reader of either level.
  const item = taskItems(MARKDOWN, '')[0]!;
  const saved = await sealState(
    await deriveStateKeys(key),
    { relicId, epoch: 1 },
    { v: 1, ...item.identity, value: true, base: false }
  );
  const stateEpochs = [
    {
      epoch: 1,
      rev: 1,
      complete: true,
      entries: {
        [saved.slot]: {
          rev: 1,
          author: level === 'view' ? null : 'sam@example.test',
          updatedAt: Date.UTC(2026, 11, 1),
          version: 1,
          ciphertext: saved.ciphertext,
        },
      },
    },
  ];
  return {
    relicId,
    secret,
    proof: `${derived.linkId}.${encodeBase64url(derived.linkAuth)}`,
    ciphertext,
    stateEpochs,
    revoked: false,
    expired: false,
    open: {
      relic_id: relicId,
      link: {
        statement: grant,
        signature: await sign(owner, statementBytes('link_grant', grant)),
        signer: { kind: 'identity' },
      },
      level,
      encrypted_bundle: await encryptLinkBundle({
        relicId,
        linkId: derived.linkId,
        ownerIdentityId: ownerId,
        kek: derived.linkKek,
        keys: linkKeys,
      }),
      expires_at: null,
      readable_versions: [1],
      sealed_version: 1,
      owner: ownerPublic,
      settings: {
        suggestions: true,
        comments: true,
        decisions: true,
        signing: true,
        notifications: true,
        changed_at: null,
        changed_by: null,
        expires_at: null,
      },
    },
    key: {
      relic_id: relicId,
      version: 1,
      wrap: {
        recipient_key_id: wrap.recipientKeyId,
        version: 1,
        enc: wrap.enc,
        ct: wrap.ct,
      },
      seal: {
        statement: seal,
        signature: await sign(owner, statementBytes('seal', seal)),
        signer_kind: 'identity',
      },
      signer: { kind: 'identity' },
      owner: {
        email: null,
        identity: {
          ...ownerPublic,
          email: null,
          created_at: '2026-11-01T00:00:00Z',
          retired_at: null,
        },
      },
    },
  };
}

const commentRelic = '00000000000000000000000001';
const viewRelic = '00000000000000000000000002';
const seen: Seen[] = [];
const comments: unknown[] = [];
const worlds = new Map<string, LinkWorld>();
let origin = '';
let server: { stop(force: boolean): void } | undefined;
let browser: RunningChrome | undefined;
/** While set, passkey sign-in options are not answered until it resolves. */
let passkeyOptionsHeld: Promise<void> | undefined;

function json(
  value: unknown,
  status = 200,
  headers: HeadersInit = {}
): Response {
  return Response.json(value, { status, headers });
}

async function answer(request: Request, path: string): Promise<Response> {
  const body = request.method === 'GET' ? '' : await request.text();
  seen.push({
    method: request.method,
    path: path + new URL(request.url).search,
    headers: JSON.stringify([...request.headers]),
    proof: request.headers.get('x-relic-link'),
    body,
  });
  const signedIn =
    request.headers.get('cookie')?.includes('session=1') === true;
  if (path === '/api/auth/session')
    return json({ email: signedIn ? COMMENTER : null });
  if (path === '/api/auth/request') return json({}, 202);
  if (path === '/api/auth/code')
    return json({ email: COMMENTER }, 200, {
      'set-cookie': 'session=1; Path=/; HttpOnly; SameSite=Lax',
    });
  if (path === '/api/identity') return json({ identity: null, passkeys: [] });
  const relic = /^\/api\/relics\/([^/]+)\/(.+)$/.exec(path);
  const world = relic === null ? undefined : worlds.get(relic[1]!);
  if (relic === null || world === undefined) return json({}, 404);
  if (request.headers.get('x-relic-link') !== world.proof)
    return json({ code: 'link_not_found' }, 404);
  if (world.revoked) return json({ code: 'link_revoked' }, 410);
  if (world.expired) return json({ code: 'link_expired' }, 410);
  switch (relic[2]) {
    case 'links/open':
      return json(world.open);
    case 'versions/1/key':
      return json(world.key);
    case 'mint':
      return json({
        url: `${origin}/ct/${world.relicId}`,
        url_expires_at: new Date(Date.now() + 600_000).toISOString(),
        relic_expires_at: null,
        object_length: world.ciphertext.length,
        object_crc32c: 'AAAAAA==',
        mints_remaining: 9,
        version: 1,
        current_version: 1,
      });
    case 'comments': {
      if (request.method === 'GET') return json(comments);
      const posted = JSON.parse(body) as { ciphertext: string };
      comments.push({
        comment_id: 'c1',
        author: COMMENTER,
        created_at: new Date().toISOString(),
        version: 1,
        ciphertext: posted.ciphertext,
      });
      return json({ author: COMMENTER, comment_id: 'c1' }, 201);
    }
    case 'state/list':
      return json({
        current_version: 1,
        reset: 0,
        older_hidden: false,
        can_write: signedIn && world.relicId === commentRelic,
        epochs: world.stateEpochs,
        cursor: '1',
      });
    case 'decisions/list':
      return json({ current_version: 1, decisions: [] });
    default:
      return json({}, 404);
  }
}

beforeAll(async () => {
  if (!shell) return;
  const built = await Bun.build({
    entrypoints: [resolve(import.meta.dir, '../src/main.ts')],
    target: 'browser',
    format: 'esm',
    splitting: true,
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [
      {
        name: 'frame-text-stubs',
        setup(builder) {
          builder.onLoad(
            { filter: /\/src\/frame-(docx|epub)-text\.ts$/ },
            () => ({ contents: "export default '';", loader: 'ts' })
          );
        },
      },
    ],
  });
  if (!built.success) throw new Error(built.logs.map(String).join('\n'));
  const assets = new Map<string, Blob>(
    built.outputs.map((output) => [
      `/${output.path.replace(/^\.?\//, '')}`,
      output,
    ])
  );
  worlds.set(commentRelic, await linkWorld(commentRelic, 'comment'));
  worlds.set(viewRelic, await linkWorld(viewRelic, 'view'));
  const serving = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      const asset = assets.get(path);
      if (asset !== undefined)
        return new Response(asset, {
          headers: { 'content-type': 'text/javascript' },
        });
      if (path.startsWith('/api/')) {
        if (path.endsWith('/passkeys/sign-in/options'))
          await passkeyOptionsHeld;
        return answer(request, path);
      }
      const ciphertext = worlds.get(path.slice('/ct/'.length))?.ciphertext;
      if (path.startsWith('/ct/') && ciphertext)
        return new Response(new Uint8Array(ciphertext));
      const id = path.slice(1);
      if (worlds.has(id))
        return new Response(
          `<!doctype html><meta charset="utf-8"><body><div id="relic-root" data-relic-id="${id}" data-relic-access="private" data-usercontent-origin="${origin}"></div><script type="module" src="/main.js"></script></body>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } }
        );
      return new Response('not found', { status: 404 });
    },
  });
  server = serving;
  origin = `http://localhost:${serving.port}`;
  browser = await launchChrome(shell, {
    startupTimeoutMs: 10_000,
    extraArgs: [
      '--enable-automation',
      '--no-sandbox',
      '--proxy-bypass-list=localhost;127.0.0.1',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
    ],
  });
  await assertHeadlessChrome(browser);
}, 60_000);

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

async function openPage() {
  const cdp = browser!.cdp;
  const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const attached = await cdp.send('Target.attachToTarget', {
    targetId: created['targetId'] as string,
    flatten: true,
  });
  const session = attached['sessionId'] as string;
  await cdp.send('Page.enable', {}, session);
  const evaluate = async <T>(expression: string): Promise<T> => {
    const result = await cdp.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      session
    );
    if (result['exceptionDetails'])
      throw new Error(JSON.stringify(result['exceptionDetails']));
    // The protocol's answer to `returnByValue`, which holds the value itself.
    const remote = result['result'] as { value: T };
    return remote.value;
  };
  const until = async (expression: string): Promise<void> => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      // A real browser over CDP: there is no clock to fake and no event for
      // "the page now shows this", so the DOM is asked until it does.
      // A navigation in flight destroys the context the question was put in.
      const ready = await evaluate<boolean>(`!!(${expression})`).catch(
        () => false
      );
      if (ready) return;
      if (Date.now() > deadline) {
        const text = await evaluate<string>('document.body.innerText');
        throw new Error(`timed out: ${expression}\n${text.slice(0, 1500)}`);
      }
      await Bun.sleep(25);
    }
  };
  return {
    evaluate,
    until,
    async goto(url: string) {
      await cdp.send('Page.navigate', { url }, session);
    },
    async reload() {
      await evaluate('window.__gone = true');
      await cdp.send('Page.reload', {}, session);
      await until('window.__gone === undefined');
    },
    async signOut() {
      await cdp.send('Network.clearBrowserCookies', {}, session);
    },
    // A form submits itself; the code box sends once six digits are in it.
    submit: (selector: string, value: string) =>
      evaluate(
        `(() => { const input = document.querySelector(${JSON.stringify(selector)}); input.value = ${JSON.stringify(value)}; input.dispatchEvent(new Event('input', { bubbles: true })); input.form?.requestSubmit(); })()`
      ),
  };
}

const rendered = `document.querySelector('.prose')?.textContent.includes('Changes for January')`;
const strip = `document.querySelector('#ready-strip')?.textContent`;
const to = (relicId: string): Seen[] =>
  seen.filter((request) => request.path.startsWith(`/api/relics/${relicId}/`));

/** No request carried the secret, in any of the forms a link gives it. */
function expectNoSecret(world: LinkWorld): void {
  const all = JSON.stringify(seen);
  expect(all).not.toContain(encodeKey(world.secret));
  expect(all).not.toContain(keyToMnemonic(world.secret).join(' '));
}

test('a signed-out reader opens a comment link, reloads, signs in by code and comments', async () => {
  const world = worlds.get(commentRelic)!;
  const page = await openPage();
  await page.goto(linkUrl(origin, commentRelic, world.secret));
  await page.until(rendered);
  expect(await page.evaluate<string>('location.href')).toBe(
    `${origin}/${commentRelic}`
  );
  expect(await page.evaluate<string>(strip)).toBe(
    'Private. You opened this with a link that lets you comment.'
  );
  // Copy link hands on the link the reader came by, secret and all.
  await page.evaluate(
    `navigator.clipboard.writeText = (text) => { window.copied = text; return Promise.resolve(); }`
  );
  await page.evaluate(
    `document.querySelector('[data-action="copy-link"]').click()`
  );
  await page.until('window.copied');
  expect(await page.evaluate<string>('window.copied')).toBe(
    linkUrl(origin, commentRelic, world.secret)
  );
  // Every call to this relik carried the proof; the session probe did not.
  expect(to(commentRelic).every((r) => r.proof === world.proof)).toBe(true);
  expect(
    seen.filter((r) => r.path === '/api/auth/session').every((r) => !r.proof)
  ).toBe(true);
  // No Share control for a link reader, and no settings.
  expect(
    await page.evaluate<boolean>(
      `!!document.querySelector('.action-share, [data-action="open-settings"]')`
    )
  ).toBe(false);

  await page.reload();
  await page.until(rendered);
  expect(
    to(commentRelic).filter((r) => r.path.endsWith('/links/open'))
  ).toHaveLength(2);

  const email = '#comment-thread input[type="email"]';
  await page.until(`document.querySelector('${email}')`);
  await page.submit(email, COMMENTER);
  const code = '#comment-thread input[autocomplete="one-time-code"]';
  await page.until(`document.querySelector('${code}')`);
  await page.submit(code, '482913');
  const box = '#comment-thread .compose-textarea';
  await page.until(`document.querySelector('${box}')`);
  await page.submit(box, 'The 4th is closed. Make it the 11th.');
  await page.until(
    `document.querySelector('#comment-thread').textContent.includes('Make it the 11th')`
  );
  const posted = to(commentRelic).filter(
    (r) => r.method === 'POST' && r.path.endsWith('/comments')
  );
  expect(posted).toHaveLength(1);
  expect(posted[0]!.proof).toBe(world.proof);
  expect(posted[0]!.headers).toContain('session=1');
  expectNoSecret(world);
}, 60_000);

test('a view link shows the file and saved ticks, and asks for no comments or decisions', async () => {
  const world = worlds.get(viewRelic)!;
  const page = await openPage();
  await page.goto(linkUrl(origin, viewRelic, world.secret));
  await page.until(rendered);
  expect(await page.evaluate<string>(strip)).toBe(
    'Private. You opened this with a link that lets you view.'
  );
  // The saved tick shows, without its author, and cannot be changed.
  await page.until(`document.querySelector('li.task input').checked`);
  expect(
    await page.evaluate<boolean>(
      `document.querySelector('li.task input').disabled`
    )
  ).toBe(true);
  expect(
    await page.evaluate<string>(`document.querySelector('li.task').textContent`)
  ).not.toContain('@');
  expect(
    await page.evaluate<boolean>(
      `!!document.querySelector('#comment-thread, .action-comments, .action-share, .action-history, [data-decision-open], [data-action="open-settings"], [data-action="open-signing"], .link-confirm')`
    )
  ).toBe(false);
  const paths = to(viewRelic).map((r) => r.path.split(`${viewRelic}/`)[1]);
  expect(paths.filter((p) => /^(comments|decisions|signing)/.test(p!))).toEqual(
    []
  );
  expect(paths.filter((p) => p!.startsWith('state/'))).not.toContain('state');
  expectNoSecret(world);
}, 60_000);

test('a link turned off shows its card, is forgotten, and offers to ask for access', async () => {
  const world = worlds.get(commentRelic)!;
  const page = await openPage();
  // The comment link is still remembered from the first test.
  await page.goto(`${origin}/${commentRelic}`);
  await page.until(rendered);
  world.revoked = true;
  await page.reload();
  await page.until(
    `document.querySelector('#relic-private[data-private-state="link-dead"]')`
  );
  expect(
    await page.evaluate<string>(
      `document.querySelector('[data-link-dead-title]').textContent`
    )
  ).toBe('This link was turned off');
  expect(
    await page.evaluate<string | null>(
      `localStorage.getItem('relic:link:${commentRelic}')`
    )
  ).toBeNull();
  expect(
    await page.evaluate<string>(
      `document.querySelector('#link-dead-email').value`
    )
  ).toBe(COMMENTER);
  world.revoked = false;
}, 60_000);

test('an expired link and a fragment that is not a link each say so', async () => {
  const world = worlds.get(commentRelic)!;
  const page = await openPage();
  const card = `document.querySelector('#relic-private[data-private-state="link-dead"]')`;
  const title = `document.querySelector('[data-link-dead-title]').textContent`;

  await page.goto(`${origin}/${commentRelic}#s1short`);
  await page.until(card);
  expect(await page.evaluate<string>(title)).toBe('This link does not open');
  expect(await page.evaluate<string>('location.hash')).toBe('');

  world.expired = true;
  await page.goto(`${origin}/${viewRelic}`);
  await page.goto(linkUrl(origin, commentRelic, world.secret));
  await page.until(card);
  expect(await page.evaluate<string>(title)).toBe('This link expired');
  world.expired = false;
}, 60_000);

test('passkey autofill that fails late leaves the emailed code box alone', async () => {
  const world = worlds.get(commentRelic)!;
  const page = await openPage();
  const held = Promise.withResolvers<void>();
  passkeyOptionsHeld = held.promise;
  try {
    await page.signOut();
    await page.goto(linkUrl(origin, commentRelic, world.secret));
    await page.until(rendered);
    const email = '#comment-thread input[type="email"]';
    await page.until(`document.querySelector('${email}')`);
    await page.submit(email, COMMENTER);
    const code = '#comment-thread input[autocomplete="one-time-code"]';
    await page.until(`document.querySelector('${code}')`);
    // This service has no passkey route, so preparing autofill fails.
    held.resolve();
    await page.until(
      `document.querySelector('#comment-thread [data-passkey-sign-in-host][data-state="failed"]')`
    );
    expect(
      await page.evaluate<boolean>(`!!document.querySelector('${code}')`)
    ).toBe(true);
  } finally {
    held.resolve();
    passkeyOptionsHeld = undefined;
  }
}, 60_000);

test('the keyless page opens by the 12 words, and says when they are wrong', async () => {
  const world = worlds.get(viewRelic)!;
  const page = await openPage();
  await page.goto(`${origin}/${viewRelic}`);
  await page.until(rendered);
  await page.evaluate('localStorage.clear()');
  await page.signOut();
  await page.reload();
  const input = '#relic-private [data-for="signin"] [data-link-entry] input';
  await page.until(`document.querySelector('${input}')`);

  await page.submit(input, keyToMnemonic(generateLinkSecret()).join(' '));
  await page.until(
    `document.querySelector('#relic-private [data-for="signin"] .ceremony-note')?.textContent.includes('does not open this relik')`
  );

  await page.submit(input, keyToMnemonic(world.secret).join(' '));
  await page.until(rendered);
  expectNoSecret(world);
}, 60_000);
