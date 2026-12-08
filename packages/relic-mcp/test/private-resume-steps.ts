import assert from 'node:assert/strict';
import { join } from 'node:path';
import { callMcp } from './decision-proof-steps.ts';
import {
  click,
  FILE_NAME,
  goto,
  inPage,
  launchActor,
  nodeSignIn,
  poll,
  sessionCookieParams,
  signCountTotal,
  stepEight,
  stepSeven,
  stepsFourAndFive,
  stepsOneToThree,
  waitForOpened,
  waitForState,
  type Actor,
  type PrivateShareEnv,
} from './private-shares-steps.ts';

/** Runs inside an owned proof browser, against its own origin's IndexedDB. */
async function cacheOperation(args: {
  relicId: string;
  action: 'inspect' | 'corrupt' | 'delete';
}): Promise<boolean> {
  const done = Promise.withResolvers<boolean>();
  const open = indexedDB.open('relik-private-resume', 1);
  open.onupgradeneeded = () => {
    open.result.createObjectStore('records', { keyPath: 'relicId' });
  };
  open.onerror = () => done.resolve(false);
  open.onsuccess = () => {
    const db = open.result;
    const tx = db.transaction(
      'records',
      args.action === 'inspect' ? 'readonly' : 'readwrite'
    );
    const store = tx.objectStore('records');
    const request = store.get(args.relicId);
    let valid = false;
    request.onsuccess = () => {
      const record = request.result as
        | {
            localKey?: CryptoKey;
            ciphertext?: ArrayBuffer;
          }
        | undefined;
      if (record === undefined) return;
      valid =
        record.localKey?.extractable === false &&
        record.ciphertext instanceof ArrayBuffer;
      if (args.action === 'corrupt') {
        store.put({ ...record, ciphertext: new Uint8Array([1]).buffer });
      } else if (args.action === 'delete') {
        store.delete(args.relicId);
      }
    };
    tx.oncomplete = () => {
      db.close();
      done.resolve(valid);
    };
    tx.onerror = tx.onabort = () => {
      db.close();
      done.resolve(false);
    };
  };
  return done.promise;
}

export async function runPrivateResume(env: PrivateShareEnv): Promise<void> {
  assert.ok(env.store, 'private resume proof requires the loopback store');
  const docPath = join(env.scratchDir, FILE_NAME);
  await Bun.write(docPath, 'First private version.\n');
  const owner = await launchActor(env, 'owner', env.owner, true);
  const reader = await launchActor(env, 'reader', env.reader, true);
  let other: Actor | undefined;
  try {
    const first = await stepsOneToThree(env, owner, docPath);
    const cache = (action: 'inspect' | 'corrupt' | 'delete') =>
      inPage(owner.browser, cacheOperation, { relicId: first.relicId, action });
    const waitForCache = () =>
      poll('encrypted resume record', 15000, async () =>
        (await cache('inspect')) ? true : undefined
      );
    await waitForCache();

    const warmCount = await signCountTotal(owner.browser);
    await goto(owner.browser, first.relicUrl);
    await waitForOpened(owner.browser, 'same-version remembered open');
    assert.equal(
      await signCountTotal(owner.browser),
      warmCount,
      'same-version reopen used a passkey'
    );

    const beforeCookie = await owner.browser.getCookies();
    const newCookie = await nodeSignIn(env, owner.email);
    assert.notEqual(
      newCookie.split(';')[0],
      beforeCookie.find((c) => c.name === 'relic_session') &&
        `relic_session=${beforeCookie.find((c) => c.name === 'relic_session')?.value}`
    );
    await owner.browser.cdp.send(
      'Network.setCookie',
      sessionCookieParams(env, newCookie),
      owner.browser.sessionId
    );
    await goto(owner.browser, first.relicUrl);
    await waitForOpened(owner.browser, 'remembered open after new sign-in');
    assert.equal(
      await signCountTotal(owner.browser),
      warmCount,
      'new sign-in reopened with a passkey'
    );

    await owner.browser.cdp.send(
      'Network.setBlockedURLs',
      {
        urls: [`${env.serviceOrigin}/api/relics/${first.relicId}/read-resume`],
      },
      owner.browser.sessionId
    );
    try {
      await goto(owner.browser, first.relicUrl);
      await owner.browser.waitForSelector('main.stage-dead', 15000);
      assert.equal(
        await owner.browser.evaluate<boolean>(
          `document.body.innerText.includes(${JSON.stringify(FILE_NAME)})`
        ),
        false,
        'blocked authorization opened content'
      );
      assert.equal(
        await cache('inspect'),
        true,
        'network failure removed the cached record'
      );
      assert.equal(
        await signCountTotal(owner.browser),
        warmCount,
        'network failure asked for a passkey'
      );
    } finally {
      await owner.browser.cdp.send(
        'Network.setBlockedURLs',
        { urls: [] },
        owner.browser.sessionId
      );
    }
    await goto(owner.browser, first.relicUrl);
    await waitForOpened(
      owner.browser,
      'open after authorization network recovery'
    );
    assert.equal(await signCountTotal(owner.browser), warmCount);

    other = await launchActor(env, 'fresh-profile', env.owner, true);
    await other.browser.cdp.send(
      'Network.setCookie',
      sessionCookieParams(env, newCookie),
      other.browser.sessionId
    );
    await goto(other.browser, first.relicUrl);
    await waitForState(
      other.browser,
      ['unlock'],
      'fresh profile needs a passkey'
    );

    const blockedStorage = (await owner.browser.cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      {
        source:
          "Object.defineProperty(window, 'indexedDB', { value: undefined, configurable: true })",
      },
      owner.browser.sessionId
    )) as { identifier: string };
    try {
      await goto(owner.browser, first.relicUrl);
      await waitForState(
        owner.browser,
        ['unlock'],
        'unavailable storage falls back to passkey'
      );
      const beforeTap = await signCountTotal(owner.browser);
      await click(owner.browser, '[data-action="private-unlock"]');
      await waitForOpened(owner.browser, 'open with unavailable storage');
      assert.equal(await signCountTotal(owner.browser), beforeTap + 1);
    } finally {
      await owner.browser.cdp.send(
        'Page.removeScriptToEvaluateOnNewDocument',
        { identifier: blockedStorage.identifier },
        owner.browser.sessionId
      );
    }
    await goto(owner.browser, first.relicUrl);
    await waitForOpened(owner.browser, 'open after storage returns');

    assert.equal(
      await cache('corrupt'),
      true,
      'resume record missing before corruption'
    );
    await goto(owner.browser, first.relicUrl);
    await waitForState(
      owner.browser,
      ['unlock'],
      'corrupt record falls back to passkey'
    );
    await click(owner.browser, '[data-action="private-unlock"]');
    await waitForOpened(owner.browser, 'open after corrupt record');
    await waitForCache();
    assert.equal(
      await cache('delete'),
      true,
      'resume record missing before deletion'
    );
    await goto(owner.browser, first.relicUrl);
    await waitForState(
      owner.browser,
      ['unlock'],
      'deleted record falls back to passkey'
    );
    await click(owner.browser, '[data-action="private-unlock"]');
    await waitForOpened(owner.browser, 'open after cache deletion');
    await waitForCache();

    const readerIdentity = await stepsFourAndFive(
      env,
      owner,
      reader,
      first.relicId,
      first.relicUrl,
      first.ownerKeys
    );
    await stepSeven(
      env,
      owner,
      reader,
      first.relicId,
      first.relicUrl,
      readerIdentity
    );
    await poll('reader encrypted resume record', 15000, async () =>
      (await inPage(reader.browser, cacheOperation, {
        relicId: first.relicId,
        action: 'inspect',
      }))
        ? true
        : undefined
    );
    const ownerCount = await signCountTotal(owner.browser);
    const readerCount = await signCountTotal(reader.browser);
    const marker = 'A newly authorized private iteration.';
    await Bun.write(docPath, `${marker}\n`);
    const republished = await callMcp(
      env.mcpCommand,
      env.scratchDir,
      env.statePath,
      env.serviceOrigin,
      'relic_republish',
      { relic_id: first.relicId, path: docPath }
    );
    assert.equal(
      republished['version'],
      2,
      'the updated relik did not publish version 2'
    );
    for (const actor of [owner, reader]) {
      await goto(actor.browser, first.relicUrl);
      await waitForOpened(actor.browser, `${actor.name} version 2`);
      await poll(`${actor.name} version 2 content`, 15000, async () =>
        (await actor.browser.evaluate<boolean>(
          `document.body.innerText.includes(${JSON.stringify(marker)})`
        ))
          ? true
          : undefined
      );
    }
    assert.equal(
      await signCountTotal(owner.browser),
      ownerCount,
      'owner used a passkey for version 2'
    );
    assert.equal(
      await signCountTotal(reader.browser),
      readerCount,
      'reader used a passkey for version 2'
    );

    await stepEight(env, owner, reader, first.relicId, first.relicUrl);
    assert.equal(
      await inPage(reader.browser, cacheOperation, {
        relicId: first.relicId,
        action: 'inspect',
      }),
      true,
      'reader record disappeared before revoked-open test'
    );
    const beforeRevoked = await signCountTotal(reader.browser);
    await goto(reader.browser, first.relicUrl);
    await waitForState(
      reader.browser,
      ['revoked'],
      'revoked reader is refused'
    );
    assert.equal(
      await signCountTotal(reader.browser),
      beforeRevoked,
      'revoked open asked for a passkey'
    );
    assert.equal(
      await reader.browser.evaluate<boolean>(
        `document.body.innerText.includes(${JSON.stringify(marker)})`
      ),
      false,
      'revoked reader saw the document'
    );
    assert.equal(
      await cache('inspect'),
      true,
      'owner record missing before expiry'
    );
    const relic = await env.store.getRelic(first.relicId);
    assert.ok(relic);
    await env.store.putRelic({ ...relic, expiresAt: Date.now() - 1000 });
    await goto(owner.browser, first.relicUrl);
    await owner.browser.waitForSelector('main.stage-dead', 15000);
    assert.match(
      await owner.browser.evaluate<string>('document.body.innerText'),
      /has expired/i
    );
    assert.equal(
      await owner.browser.evaluate<boolean>(
        `document.body.innerText.includes(${JSON.stringify(marker)})`
      ),
      false,
      'expired relik opened from cache'
    );
    console.log(
      'PRIVATE_RESUME_OK cold=passkey warm=no-passkey new-session=no-passkey offline=denied new-profile=passkey storage-unavailable=passkey corrupt=passkey missing=passkey new-version=no-passkey revoked=denied expired=denied'
    );
  } finally {
    await other?.browser.close().catch(() => {});
    await reader.browser.close().catch(() => {});
    await owner.browser.close().catch(() => {});
  }
}
