import assert from 'node:assert/strict';
import { join } from 'node:path';
import { sha256Hex } from '@relic/format';
import { callMcp } from './decision-proof-steps.ts';
import {
  click,
  FILE_NAME,
  goto,
  inPage,
  launchActor,
  poll,
  sessionCookieParams,
  setField,
  signCountTotal,
  stepEight,
  stepSeven,
  stepsFourAndFive,
  stepsOneToThree,
  submitForm,
  waitForOpened,
  waitForState,
  type Actor,
  type PrivateShareEnv,
} from './private-shares-steps.ts';

/** Runs inside an owned proof browser, against its own origin's IndexedDB. */
async function cacheOperation(args: {
  identityId: string;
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
    const key = JSON.stringify([args.identityId]);
    const request = store.get(key);
    let valid = false;
    request.onsuccess = () => {
      const record = request.result as
        | {
            identityId?: string;
            localKey?: CryptoKey;
            ciphertext?: ArrayBuffer;
          }
        | undefined;
      if (record === undefined) return;
      valid =
        record.identityId === args.identityId &&
        record.localKey?.extractable === false &&
        record.ciphertext instanceof ArrayBuffer;
      if (args.action === 'corrupt') {
        store.put({ ...record, ciphertext: new Uint8Array([1]).buffer });
      } else if (args.action === 'delete') {
        store.delete(key);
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

const SEED_PATH = '/api/identity/read-resume';

/** Change loopback state immediately before a reader's next authorization. */
async function interceptResume(
  actor: Actor,
  origin: string,
  path: string,
  change: () => Promise<void>
): Promise<() => Promise<void>> {
  let matched = false;
  let changeError: unknown;
  const off = actor.browser.cdp.onEvent((event) => {
    if (
      event.sessionId !== actor.browser.sessionId ||
      event.method !== 'Fetch.requestPaused'
    )
      return;
    const params = event.params;
    if (
      params === null ||
      typeof params !== 'object' ||
      !('requestId' in params) ||
      typeof params.requestId !== 'string'
    )
      return;
    const requestId = params.requestId;
    void (async () => {
      if (!matched) {
        matched = true;
        await change();
      }
      await actor.browser.cdp.send(
        'Fetch.continueRequest',
        { requestId },
        actor.browser.sessionId
      );
    })().catch(async (error: unknown) => {
      changeError = error;
      await actor.browser.cdp.send(
        'Fetch.failRequest',
        { requestId, errorReason: 'Failed' },
        actor.browser.sessionId
      );
    });
  });
  await actor.browser.cdp.send(
    'Fetch.enable',
    {
      patterns: [
        {
          urlPattern: `${origin}${path}`,
          requestStage: 'Request',
        },
      ],
    },
    actor.browser.sessionId
  );
  return async () => {
    off();
    await actor.browser.cdp.send('Fetch.disable', {}, actor.browser.sessionId);
    if (changeError !== undefined) throw changeError;
    assert.equal(matched, true, `the ${path} request was not intercepted`);
  };
}

export async function runPrivateResume(env: PrivateShareEnv): Promise<void> {
  assert.ok(env.store, 'private resume proof requires the loopback store');
  const docPath = join(env.scratchDir, FILE_NAME);
  await Bun.write(docPath, 'First private version.\n');
  const owner = await launchActor(env, 'owner', env.owner, true);
  const reader = await launchActor(env, 'reader', env.reader, true);
  let other: Actor | undefined;
  try {
    let delayedSaveScript = '';
    const first = await stepsOneToThree(env, owner, docPath, async () => {
      const script = (await owner.browser.cdp.send(
        'Page.addScriptToEvaluateOnNewDocument',
        {
          source: `(() => {
            window.__resumeDelayCount = 0;
            const original = window.fetch;
            window.fetch = function(input, ...rest) {
              if (String(input).includes(${JSON.stringify(SEED_PATH)})) {
                window.__resumeDelayCount++;
                return new Promise(resolve => setTimeout(resolve, 600))
                  .then(() => original.call(this, input, ...rest));
              }
              return original.call(this, input, ...rest);
            };
          })()`,
        },
        owner.browser.sessionId
      )) as { identifier: string };
      delayedSaveScript = script.identifier;
    });
    await owner.browser.cdp.send(
      'Page.removeScriptToEvaluateOnNewDocument',
      { identifier: delayedSaveScript },
      owner.browser.sessionId
    );
    assert.equal(
      await owner.browser.evaluate<number>('window.__resumeDelayCount'),
      1,
      'the first-open test did not delay the resume seed request'
    );
    const cache = (action: 'inspect' | 'corrupt' | 'delete') =>
      inPage(owner.browser, cacheOperation, {
        identityId: first.ownerKeys.identityId,
        action,
      });
    const waitForCache = () =>
      poll('encrypted resume record', 15000, async () =>
        (await cache('inspect')) ? true : undefined
      );

    const warmCount = await signCountTotal(owner.browser);
    await goto(owner.browser, first.relicUrl);
    await waitForOpened(
      owner.browser,
      'immediate same-version remembered open'
    );
    assert.equal(
      await cache('inspect'),
      true,
      'the immediate reopen did not retain the saved resume record'
    );
    assert.equal(
      await signCountTotal(owner.browser),
      warmCount,
      'same-version reopen used a passkey'
    );

    // One unlock covers every relik: this one was never opened in the browser.
    const secondMarker = 'A second private relik, never opened before.';
    const secondPath = join(env.scratchDir, 'second.md');
    await Bun.write(secondPath, `${secondMarker}\n`);
    const second = await callMcp(
      env.mcpCommand,
      env.scratchDir,
      env.statePath,
      env.serviceOrigin,
      'relic_publish',
      { path: secondPath, private: true }
    );
    const secondId = second['relic_id'];
    const secondUrl = second['url'];
    assert.ok(typeof secondId === 'string' && typeof secondUrl === 'string');
    await goto(owner.browser, secondUrl);
    await poll('second relik content', 15000, async () =>
      (await owner.browser.evaluate<boolean>(
        `document.body.innerText.includes(${JSON.stringify(secondMarker)})`
      ))
        ? true
        : undefined
    );
    await goto(owner.browser, `${env.serviceOrigin}/dashboard`);
    const reveal = '[data-reveal-fingerprint="identity"]';
    await owner.browser.waitForSelector(reveal, 15000);
    await click(owner.browser, reveal);
    await poll('dashboard fingerprint', 15000, async () =>
      (await owner.browser.evaluate<boolean>(
        `document.querySelector(${JSON.stringify(reveal)}).hidden`
      ))
        ? true
        : undefined
    );
    assert.equal(
      await signCountTotal(owner.browser),
      warmCount,
      'the second relik or the dashboard used a passkey'
    );
    const disabledRestore = await owner.browser.evaluate<string>(`(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      const visibility = document.documentElement.style.visibility;
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      return visibility;
    })()`);
    assert.notEqual(
      disabledRestore,
      'hidden',
      'the default-off restore gate ran'
    );

    const beforeCookie = await owner.browser.getCookies();
    const oldToken = beforeCookie.find(
      (c) => c.name === 'relic_session'
    )?.value;
    assert.ok(oldToken, 'owner session cookie missing');
    const tokenHash = sha256Hex(new TextEncoder().encode(oldToken));
    const oldSession = await env.store.getSession(tokenHash);
    assert.ok(oldSession, 'owner session row missing');
    await env.store.putSession({ ...oldSession, expiresAt: Date.now() - 1 });
    const refused = await fetch(
      `${env.serviceOrigin}/api/relics/${first.relicId}/access`,
      { headers: { cookie: `relic_session=${oldToken}` } }
    );
    assert.equal(refused.status, 401, 'old session remained authorized');
    await owner.browser.cdp.send(
      'WebAuthn.setAutomaticPresenceSimulation',
      { authenticatorId: owner.browser.authenticatorId, enabled: false },
      owner.browser.sessionId
    );
    await goto(owner.browser, first.relicUrl);
    await waitForState(
      owner.browser,
      ['signin'],
      'expired session requires sign-in',
      5000
    ).catch(async (error: unknown) => {
      const page = await owner.browser.evaluate<string>(
        `JSON.stringify({state:document.querySelector('#relic-private')?.getAttribute('data-private-state'), text:document.body.innerText.slice(0,700), url:location.href})`
      );
      throw new Error(`${String(error)}; page=${page}`);
    });
    assert.equal(
      await cache('inspect'),
      true,
      'sign-out erased the saved unlock'
    );
    assert.equal(await signCountTotal(owner.browser), warmCount);

    const since = env.mailbox.mark();
    await setField(owner.browser, '#signin-email', owner.email);
    await submitForm(owner.browser, '#signin-email-form');
    const mail = await env.mailbox.await(
      owner.email,
      since,
      (message) => message.code !== undefined,
      'new browser session sign-in code'
    );
    await poll('sign-in code form', 15000, async () =>
      (await owner.browser.evaluate<boolean>(
        `!document.querySelector('#signin-code-form').hidden`
      ))
        ? true
        : undefined
    );
    await setField(owner.browser, '#signin-code', mail.code ?? '');
    await submitForm(owner.browser, '#signin-code-form');
    await waitForOpened(owner.browser, 'remembered open after new sign-in');
    assert.equal(
      await signCountTotal(owner.browser),
      warmCount,
      'new sign-in reopened with a passkey'
    );

    const newToken = (await owner.browser.getCookies()).find(
      (cookie) => cookie.name === 'relic_session'
    )?.value;
    assert.ok(newToken);
    assert.notEqual(newToken, oldToken, 'browser retained the expired session');
    const newCookie = `relic_session=${newToken}`;
    const newHash = sha256Hex(new TextEncoder().encode(newToken));
    const newSession = await env.store.getSession(newHash);
    assert.ok(newSession);
    const stopSessionInterception = await interceptResume(
      owner,
      env.serviceOrigin,
      SEED_PATH,
      async () => {
        await env.store!.putSession({
          ...newSession,
          expiresAt: Date.now() - 1,
        });
      }
    );
    try {
      await goto(owner.browser, first.relicUrl);
      await waitForState(
        owner.browser,
        ['signin'],
        'session expires at resume gate'
      );
      assert.equal(
        await cache('inspect'),
        true,
        '401 at resume erased the cache'
      );
    } finally {
      await stopSessionInterception();
      await env.store.putSession(newSession);
    }
    await goto(owner.browser, first.relicUrl);
    await waitForOpened(owner.browser, 'resume after session recovery');
    assert.equal(await signCountTotal(owner.browser), warmCount);

    const stopMintInterception = await interceptResume(
      owner,
      env.serviceOrigin,
      `/api/relics/${first.relicId}/mint`,
      async () => {
        await env.store!.putSession({
          ...newSession,
          expiresAt: Date.now() - 1,
        });
      }
    );
    try {
      await goto(owner.browser, first.relicUrl);
      await waitForState(owner.browser, ['signin'], 'session expires at mint');
      assert.equal(
        await cache('inspect'),
        true,
        '401 at mint erased the cache'
      );
    } finally {
      await stopMintInterception();
      await env.store.putSession(newSession);
    }
    await goto(owner.browser, first.relicUrl);
    await waitForOpened(owner.browser, 'resume after mint session recovery');
    await owner.browser.cdp.send(
      'WebAuthn.setAutomaticPresenceSimulation',
      { authenticatorId: owner.browser.authenticatorId, enabled: true },
      owner.browser.sessionId
    );

    await owner.browser.cdp.send(
      'Network.setBlockedURLs',
      {
        urls: [`${env.serviceOrigin}${SEED_PATH}`],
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
        identityId: readerIdentity.identityId,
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

    const beforeDeletion = await env.store.getRelic(first.relicId);
    assert.ok(beforeDeletion);
    const stopDeletionInterception = await interceptResume(
      reader,
      env.serviceOrigin,
      SEED_PATH,
      async () => {
        await env.store!.putRelic({
          ...beforeDeletion,
          deletedVersions: [...(beforeDeletion.deletedVersions ?? []), 2],
        });
      }
    );
    try {
      await goto(reader.browser, first.relicUrl);
      await poll('older readable version after deletion', 25000, async () =>
        (await reader.browser.evaluate<boolean>(
          `document.body.innerText.includes('First private version.')`
        ))
          ? true
          : undefined
      );
      assert.equal(
        await inPage(reader.browser, cacheOperation, {
          identityId: readerIdentity.identityId,
          action: 'inspect',
        }),
        true,
        'a deleted version erased the identity-wide saved unlock'
      );
      assert.equal(await signCountTotal(reader.browser), readerCount);
    } finally {
      await stopDeletionInterception();
      await env.store.putRelic(beforeDeletion);
    }

    await stepEight(env, owner, reader, first.relicId, first.relicUrl);
    assert.equal(
      await inPage(reader.browser, cacheOperation, {
        identityId: readerIdentity.identityId,
        action: 'inspect',
      }),
      true,
      'reader record disappeared before revoked-open test'
    );
    const beforeRevoked = await signCountTotal(reader.browser);
    // The remembered unlock opens nothing the reader was never granted.
    await goto(reader.browser, secondUrl);
    await waitForState(
      reader.browser,
      ['request'],
      'never-granted reader is refused'
    );
    assert.equal(await signCountTotal(reader.browser), beforeRevoked);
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

    // Asking is signed with a tap. Seeing your own fingerprint afterwards is not.
    await goto(reader.browser, secondUrl);
    await waitForState(reader.browser, ['request'], 'reader can ask');
    await click(reader.browser, '[data-action="private-request"]');
    await waitForState(reader.browser, ['requested'], 'reader asked');
    const afterRequest = await signCountTotal(reader.browser);
    await goto(reader.browser, secondUrl);
    await waitForState(
      reader.browser,
      ['requested'],
      'requested fingerprint without a tap'
    );
    assert.equal(await signCountTotal(reader.browser), afterRequest);
    assert.equal(afterRequest, beforeRevoked + 1, 'asking took one tap');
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
      'PRIVATE_RESUME_OK cold=passkey delayed-save=complete immediate-reload=no-passkey second-relik=no-passkey dashboard-fingerprint=no-passkey never-granted=refused requested-fingerprint=no-passkey signed-out=signin gate-401=signin mint-401=signin new-session=no-passkey offline=denied new-profile=passkey storage-unavailable=passkey corrupt=passkey missing=passkey new-version=no-passkey version-deleted=older-version revoked=denied expired=denied'
    );
  } finally {
    await other?.browser.close().catch(() => {});
    await reader.browser.close().catch(() => {});
    await owner.browser.close().catch(() => {});
  }
}
