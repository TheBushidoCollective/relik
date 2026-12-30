/**
 * Loopback path for publishing only with a verified owner (`docs/plans/owned-publish`
 * section 6, steps 1 to 4).
 *
 *   bun run --cwd packages/relic-viewer build
 *   bun run --cwd packages/relic-mcp build
 *   RELIC_CHROME_PATH=<owned headless shell> bun packages/relic-mcp/test/owned-publish-path.ts
 *
 * One origin serves the real server twice over one store: once with
 * `publishIdentity: 'required'` and once with it off, which is the deployment
 * an older relik was published to and the negative control for every refusal.
 * The built relic-mcp talks to it over stdio, and isolated headless browsers
 * with PRF virtual authenticators drive the viewer. Ends with
 * OWNED_PUBLISH_PATH_OK.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encryptedSize, generateRelicId } from '@relic/format';
import { createApp } from '@relic/server/src/app.ts';
import { diskAssets } from '@relic/server/src/assets.ts';
import { MemoryStorage } from '@relic/server/src/storage.ts';
import { MemoryStore } from '@relic/server/src/store.ts';
import { privateRelic } from '@relic/server/test/private-fixtures.ts';
import { discoverChrome } from '../src/cover/chrome.ts';
import {
  launchProofBrowser,
  type RunningProofBrowser,
} from './decision-proof-steps.ts';
import { seedEnrolledDevice } from './enrolled-device.ts';
import {
  callMcpRaw,
  type McpRaw,
  click,
  goto,
  poll,
  setField,
  stringAt,
} from './private-shares-steps.ts';

const viewerDist = fileURLToPath(
  new URL('../../relic-viewer/dist/', import.meta.url)
);
const bundle = fileURLToPath(new URL('../dist/relic-mcp.js', import.meta.url));

async function resolveChrome(): Promise<string> {
  const fromEnv = process.env['RELIC_CHROME_PATH'];
  if (fromEnv && fromEnv !== 'none') return fromEnv;
  const found = await discoverChrome(undefined);
  if (found.kind === 'found') return found.path;
  throw new Error('RELIC_CHROME_PATH must name an owned headless shell');
}
const chromePath = await resolveChrome();

const scratch = await mkdtemp(join(tmpdir(), 'relic-owned-publish-path-'));
const store = new MemoryStore();
const codes = new Map<string, string>();
let handler: ((request: Request) => Promise<Response>) | undefined;
const service = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: (request) =>
    handler ? handler(request) : new Response('not ready', { status: 503 }),
});
const origin = `http://localhost:${service.port}`;
const storage = new MemoryStorage(`${origin}/__storage`);

const serve = (publishIdentity: 'off' | 'required') =>
  createApp({
    config: {
      serviceOrigin: origin,
      usercontentOrigin: `http://127.0.0.1:${service.port}`,
      publishIdentity,
      publishRateLimit: { limit: 1000, windowSeconds: 60 },
    },
    store,
    storage,
    now: () => Date.now(),
    assets: diskAssets(viewerDist),
    mailer: {
      send: async (to, _link, code) => {
        if (code !== undefined) codes.set(to, code);
      },
      sendMail: async () => {},
    },
  });
const required = serve('required');
const off = serve('off');
let serving = required;
let uploads = 0;
handler = async (request) => {
  const url = new URL(request.url);
  if (
    url.pathname.startsWith('/__storage/upload/') &&
    request.method === 'PUT'
  ) {
    uploads += 1;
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
      : new Response('not found', { status: 404 });
  }
  return serving.fetch(request);
};

interface Machine {
  readonly statePath: string;
  readonly keysPath: string;
  call(tool: string, args: Record<string, unknown>): Promise<McpRaw>;
  file(filename: string, text: string): Promise<string>;
}

/** One MCP machine: its own publish state and device keys under one directory. */
const machine = async (name: string): Promise<Machine> => {
  const dir = await mkdtemp(join(scratch, `${name}-`));
  const env = {
    mcpCommand: ['node', bundle],
    scratchDir: dir,
    statePath: join(dir, 'publish-state.json'),
    serviceOrigin: origin,
  };
  return {
    statePath: env.statePath,
    keysPath: join(dir, 'device-keys.json'),
    call: (tool, args) => callMcpRaw(env, tool, args),
    async file(filename, text) {
      const path = join(dir, filename);
      await writeFile(path, text);
      return path;
    },
  };
};

async function succeed(
  from: Machine,
  tool: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const result = await from.call(tool, args);
  assert.equal(result.isError, false, `${tool}: ${result.text}`);
  return result.structured;
}

/** An old client's requests: a link grant, a link republish, a private republish. */
const post = async (
  path: string,
  body: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const response = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
};
const SIZE = 100;
const metadata = {
  renderer_class: 'markdown',
  declared_size_bytes: SIZE,
  declared_ciphertext_bytes: encryptedSize(SIZE),
};
async function oldGrant(relicId: string) {
  const challenge = await post('/api/challenge', {});
  return post('/api/grant', {
    ...metadata,
    challenge_nonce: challenge.body['challenge_nonce'],
    relic_id: relicId,
    publishing_client: 'relic-mcp/0.25.0',
  });
}
const oldRepublish = (relicId: string, publishToken: string) =>
  post(`/api/relics/${relicId}/republish`, {
    ...metadata,
    publish_token: publishToken,
  });

const browsers: RunningProofBrowser[] = [];
const browse = async (): Promise<RunningProofBrowser> => {
  const browser = await launchProofBrowser(chromePath, origin, {
    hasPrf: true,
  });
  browsers.push(browser);
  return browser;
};
const sees = (browser: RunningProofBrowser, text: string): Promise<true> =>
  poll(`page text ${text}`, 25000, async () =>
    (await browser.evaluate<boolean>(
      `document.body.innerText.includes(${JSON.stringify(text)})`
    ))
      ? true
      : undefined
  );
/** Clicks the button with this label once it is enabled. */
const press = (browser: RunningProofBrowser, label: string): Promise<true> =>
  poll(`button ${label}`, 25000, async () =>
    (await browser.evaluate<boolean>(`(() => {
      const found = [...document.querySelectorAll('button')].find(
        (b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled
      );
      found?.click();
      return found !== undefined;
    })()`))
      ? true
      : undefined
  );
const emailedCode = (email: string): Promise<string> =>
  poll(`sign-in code for ${email}`, 20000, async () => codes.get(email));

try {
  // 1. A client that sends no evidence is refused, told the whole way through,
  //    and changes nothing. The same requests succeed with the flag off.
  const privateOwner = await seedEnrolledDevice({
    store,
    origin,
    keysPath: join(scratch, 'private-owner-keys.json'),
    email: 'private-owner@example.test',
  });
  const token = 'owned-path-publish-token';
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const privateId = generateRelicId();
  await store.createRelic(
    privateRelic({
      id: privateId,
      ownerIdentityId: privateOwner.identityId,
      publishTokenHash: tokenHash,
      grantedAt: Date.now(),
      expiresAt: Date.now() + 86_400_000,
    })
  );
  const linkId = generateRelicId();
  await store.createRelic({
    ...privateRelic({ id: linkId, publishTokenHash: tokenHash }),
    access: undefined,
    ownerIdentityId: undefined,
    accessEpoch: undefined,
    expiresAt: undefined,
    grantedAt: Date.now(),
  });
  const before = {
    link: await store.getRelic(linkId),
    private: await store.getRelic(privateId),
  };
  const refusedId = generateRelicId();
  for (const [name, answer] of [
    ['grant', await oldGrant(refusedId)],
    ['republish', await oldRepublish(linkId, token)],
    ['private republish', await oldRepublish(privateId, token)],
  ] as const) {
    assert.equal(answer.status, 401, `${name}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body['code'], 'publish_identity_required', name);
    const detail = stringAt(answer.body, 'detail', name);
    for (const step of ['relic_enroll_device', 'relic_confirm_device'])
      assert.ok(detail.includes(step), `${name} detail lacks ${step}`);
    assert.equal(answer.body['upload_url'], undefined, name);
  }
  assert.equal(await store.getRelic(refusedId), undefined);
  assert.deepEqual(await store.getRelic(linkId), before.link);
  assert.deepEqual(await store.getRelic(privateId), before.private);
  console.log('OWNED_STEP_1_OLD_CLIENT grant=401 republish=401 private=401');

  serving = off;
  const controlId = generateRelicId();
  for (const [name, answer] of [
    ['grant', await oldGrant(controlId)],
    ['republish', await oldRepublish(linkId, token)],
    ['private republish', await oldRepublish(privateId, token)],
  ] as const) {
    assert.ok(
      answer.status < 300,
      `control ${name}: ${JSON.stringify(answer.body)}`
    );
    assert.equal(typeof answer.body['upload_url'], 'string', name);
  }
  assert.notEqual(await store.getRelic(controlId), undefined);
  console.log('OWNED_STEP_1_CONTROL_OFF grant=ok republish=ok private=ok');

  // An older relik, published while nothing asked who published it.
  const old = await machine('old');
  const oldRelik = await succeed(old, 'relic_publish', {
    path: await old.file('old.md', '# Before owners\n'),
    cover: false,
  });
  const oldId = stringAt(oldRelik, 'relic_id', 'old publish');
  const oldUrl = stringAt(oldRelik, 'url', 'old publish');
  assert.equal((await store.getRelic(oldId))?.ownerIdentityId, undefined);
  serving = required;

  // 2. An unenrolled machine is refused; a person with no account approves it
  //    in the browser, and the same publish goes through, owned.
  const laptop = await machine('laptop');
  const doc = await laptop.file('owned.md', '# Owned from the start\n');
  const uploadsBefore = uploads;
  const unenrolled = await laptop.call('relic_publish', {
    path: doc,
    cover: false,
  });
  assert.equal(unenrolled.isError, true, unenrolled.text);
  assert.match(unenrolled.text, /relic_enroll_device/);
  assert.equal(uploads, uploadsBefore, 'a refused publish uploaded');
  const enrollment = await succeed(laptop, 'relic_enroll_device', {
    label: 'owned publish path',
  });
  const approver = await browse();
  const person = 'new-person@example.test';
  assert.equal((await store.getRelic(oldId))?.ownerIdentityId, undefined);
  await goto(approver, stringAt(enrollment, 'approve_url', 'enrollment'));
  await sees(approver, 'Approve a device');
  await setField(
    approver,
    '.compose-identity-dashboard input[type=email]',
    person
  );
  await press(approver, 'Email me a code');
  await setField(
    approver,
    '[data-sign-in-code-input]',
    await emailedCode(person)
  );
  // Six digits submit on their own; the reload shows the signed-in page.
  await sees(approver, 'First set up your private-share key');
  await press(approver, 'Add a passkey and set up private key');
  await setField(
    approver,
    '[data-device-fingerprint-input]',
    stringAt(enrollment, 'device_fingerprint', 'enrollment')
  );
  await click(approver, '[data-action="approve-device"]');
  const ownerFingerprint = await poll('owner fingerprint', 25000, async () => {
    const shown = await approver.evaluate<string>(
      `document.querySelector('[data-fingerprint="owner-for-device"]')?.textContent ?? ''`
    );
    return shown === '' ? undefined : shown;
  });
  await succeed(laptop, 'relic_confirm_device', {
    owner_fingerprint: ownerFingerprint,
  });
  const published = await succeed(laptop, 'relic_publish', {
    path: doc,
    cover: false,
  });
  const row = await store.getRelic(
    stringAt(published, 'relic_id', 'owned publish')
  );
  assert.ok(row?.ownerIdentityId, 'the publish recorded no owner');
  assert.equal((await store.getIdentity(row.ownerIdentityId))?.email, person);
  console.log(
    'OWNED_STEP_2_ENROLLED refused=no_upload person=new owner=recorded'
  );

  // 3. The enrolled person republishes the ownerless relik with its token, which
  //    binds it; its original link still opens. A second owner holding a copy of
  //    that token is refused.
  const rebind = await machine('rebind');
  await copyFile(old.statePath, rebind.statePath);
  await copyFile(laptop.keysPath, rebind.keysPath);
  await succeed(rebind, 'relic_republish', {
    relic_id: oldId,
    path: await rebind.file('old.md', '# After owners\n'),
    cover: false,
  });
  const bound = await store.getRelic(oldId);
  assert.equal(bound?.version, 2);
  assert.equal(bound.ownerIdentityId, row.ownerIdentityId);
  const reader = await browse();
  await goto(reader, oldUrl);
  await sees(reader, 'After owners');
  const other = await machine('other');
  await seedEnrolledDevice({
    store,
    origin,
    keysPath: other.keysPath,
    email: 'someone-else@example.test',
  });
  await copyFile(rebind.statePath, other.statePath);
  const stolen = await other.call('relic_republish', {
    relic_id: oldId,
    path: await other.file('old.md', '# Taken over\n'),
    cover: false,
  });
  assert.equal(stolen.isError, true, stolen.text);
  assert.match(stolen.text, /different owner/);
  assert.deepEqual(await store.getRelic(oldId), bound);
  console.log(
    'OWNED_STEP_3_REBIND version=2 original_link=opens second_owner=refused'
  );

  // 4. A web publish by email code records the address; setting up a passkey
  //    claims it, and the owner can then change its settings.
  const web = await browse();
  const webPerson = 'web-person@example.test';
  await goto(web, `${origin}/publish`);
  await web.waitForSelector('.pub-drop');
  await web.evaluate<void>(`(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['# Published from the page\\n'], 'web.md'));
    document.querySelector('.pub-drop').dispatchEvent(
      new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true })
    );
  })()`);
  await setField(web, '.account-setup input[type=email]', webPerson);
  await press(web, 'Email me a code');
  await setField(
    web,
    '.account-setup input[autocomplete="one-time-code"]',
    await emailedCode(webPerson)
  );
  await press(web, 'Sign in');
  await sees(web, `Publishing as ${webPerson}`);
  await click(web, '.pub-row .action.primary');
  await web.waitForSelector('.pub-link', 25000);
  const webUrl = await web.evaluate<string>(
    `document.querySelector('.pub-link').value`
  );
  const webId = new URL(webUrl).pathname.slice(1);
  const unclaimed = await store.getRelic(webId);
  assert.equal(unclaimed?.ownerAddress, webPerson);
  assert.equal(unclaimed.ownerIdentityId, undefined);
  await goto(web, `${origin}/dashboard`);
  await press(web, 'Add a passkey and set up private key');
  const claimed = await poll('claimed relik', 25000, async () => {
    const current = await store.getRelic(webId);
    return current?.ownerIdentityId === undefined ? undefined : current;
  });
  assert.equal(claimed.ownerAddress, undefined);
  await goto(web, webUrl);
  await sees(web, 'Published from the page');
  await click(web, '[data-action="open-settings"]');
  await web.evaluate<void>(
    `document.querySelector('#settings-panel input[role="switch"]').click()`
  );
  await click(web, '#settings-panel button[type="submit"]');
  await poll('settings saved', 25000, async () =>
    (
      await web.evaluate<string>(
        `document.querySelector('#settings-panel form > [role="status"]')?.textContent ?? ''`
      )
    ).includes('Saved')
      ? true
      : undefined
  );
  assert.equal((await store.getRelic(webId))?.settingsChangedBy, 'owner');
  console.log('OWNED_STEP_4_WEB address=recorded claimed=yes settings=saved');

  console.log('OWNED_PUBLISH_PATH_OK');
} finally {
  for (const browser of browsers) await browser.close().catch(() => {});
  service.stop(true);
  await rm(scratch, { recursive: true, force: true }).catch(() => {});
}
