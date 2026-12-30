/**
 * What the page lets a rendered frame read and save: the real shared state
 * page and frame host over the real service, with the browser's activation
 * stood in for. No DOM: nothing here attaches the chrome.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  deriveStateKeys,
  openState,
  sealState,
  type StateRecord,
} from '@relic/format/state';
import { createApp } from '../../relic-server/src/app.ts';
import { DEFAULT_CONFIG } from '../../relic-server/src/config.ts';
import { sha256Hex } from '../../relic-server/src/gcs.ts';
import { MemoryStorage } from '../../relic-server/src/storage.ts';
import { MemoryStore } from '../../relic-server/src/store.ts';
import {
  NOW,
  relic,
  RELIC_ID,
} from '../../relic-server/test/private-fixtures.ts';
import { createConfirmPrefs, readerConfirmed } from '../src/confirm-prefs.ts';
import { decisionShareProof } from '../src/decisions.ts';
import { createSharedState } from '../src/state/ui.ts';
import type { ReadyView, ViewerDeps } from '../src/viewer.ts';

const ORIGIN = new URL(DEFAULT_CONFIG.serviceOrigin).origin;
const KEY = new Uint8Array(16).fill(9);
const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';

// Bun has no window; the frame host only needs its timers.
const globals = globalThis as { window?: unknown };
const activation = Object.getOwnPropertyDescriptor(navigator, 'userActivation');
let windowBefore: unknown;

beforeAll(() => {
  windowBefore = globals.window;
  globals.window = { setTimeout, clearTimeout };
  Object.defineProperty(navigator, 'userActivation', {
    value: { isActive: true },
    configurable: true,
  });
});

afterAll(() => {
  if (windowBefore === undefined) delete globals.window;
  else globals.window = windowBefore;
  if (activation) {
    Object.defineProperty(navigator, 'userActivation', activation);
  } else Reflect.deleteProperty(navigator, 'userActivation');
});

/** Real time: the client's send timer and the channel between tabs drive this. */
async function until(done: () => unknown): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error('timed out');
    await Bun.sleep(10);
  }
}

interface Values {
  readonly type: string;
  readonly full?: boolean;
  readonly writable?: boolean;
  readonly entries?: readonly { readonly json: string }[];
}

async function page() {
  const store = new MemoryStore();
  const storage = new MemoryStorage();
  storage.put(RELIC_ID, new Uint8Array([1]));
  const app = createApp({ store, storage, now: () => NOW });
  const proof = await decisionShareProof(KEY);
  await store.putRelic(
    relic({ shareVerifier: await sha256Hex(Buffer.from(proof, 'base64url')) })
  );

  let signedIn = ALICE;
  /** Session reads answered, by who was asked about. */
  const sessionReads: string[] = [];
  for (const email of [ALICE, BOB]) {
    await store.putSession({
      tokenHash: await sha256Hex(`session-${email}`),
      email,
      createdAt: NOW,
      expiresAt: NOW + 3_600_000,
    });
  }
  const deps = {
    serviceOrigin: ORIGIN,
    fetch: async (url: string, init?: RequestInit) => {
      const who = signedIn;
      const reply = await app.fetch(
        new Request(new URL(url, ORIGIN), {
          ...init,
          headers: {
            ...(init?.headers as object),
            origin: ORIGIN,
            cookie: `relic_session=session-${who}`,
          },
        })
      );
      if (url.endsWith('/api/auth/session')) sessionReads.push(who);
      return reply;
    },
  } as unknown as ViewerDeps;

  const prefs = createConfirmPrefs(undefined);
  const shared = createSharedState({
    relicId: RELIC_ID,
    view: {
      route: 'sandboxed-html',
      content: { size: 1 },
      document: { bytes: new Uint8Array(0) },
      access: 'link',
      version: 1,
      currentVersion: 1,
      keyFor: async () => KEY,
    } as unknown as ReadyView,
    deps,
    prefs: () => prefs,
    signIn: () => [],
    toast: () => {},
    openCurrentVersion: () => {},
  });
  const view = shared.open({
    route: 'sandboxed-html',
    content: { size: 1 },
    document: { bytes: new Uint8Array(0) },
    access: 'link',
    version: 1,
    currentVersion: 1,
  } as unknown as ReadyView);

  const posted: Values[] = [];
  view.frame!.bind((message) => posted.push(message as Values));
  view.frame!.onMessage({ type: 'relic:state-uses' });
  await until(() => posted.length > 0);

  let ops = 0;
  return {
    store,
    shared,
    posted,
    prefs,
    agree(account: string) {
      prefs.remember(readerConfirmed({ isTrusted: true } as Event), {
        kind: 'save-state',
        relicId: RELIC_ID,
        version: 1,
        account,
      });
    },
    set(value: string) {
      view.frame!.onMessage({
        type: 'relic:state-set',
        op: ++ops,
        kind: 'state',
        key: 'vote',
        json: JSON.stringify(value),
      });
    },
    /** Signs in as another tab would, and waits for this page to hear. */
    async signIn(email: string) {
      signedIn = email;
      const channel = new BroadcastChannel('relic:auth');
      channel.postMessage('signed-in');
      channel.close();
      await until(() => sessionReads.includes(email));
    },
    async saved(): Promise<readonly [string, unknown] | undefined> {
      const doc = await store.readState(RELIC_ID, 0);
      const [slot, row] = Object.entries(doc?.entries ?? {})[0] ?? [];
      if (slot === undefined || row === undefined) return undefined;
      const record = await openState(
        await deriveStateKeys(KEY),
        { relicId: RELIC_ID, epoch: 0, slot },
        row.ciphertext
      );
      return [row.author, record.value];
    },
  };
}

describe('what a rendered page is given and may save', () => {
  test("one account's agreement does not save another's changes", async () => {
    const app = await page();
    app.agree(ALICE);
    app.set('from alice');
    await until(async () => (await app.saved()) !== undefined);
    expect(await app.saved()).toEqual([ALICE, 'from alice']);

    await app.signIn(BOB);
    app.set('typed while bob is signed in');
    // Nothing answers a change that waits to be agreed to, so this can only
    // wait out the client's one write a second and see that none happened.
    await Bun.sleep(1300);
    expect(await app.saved()).toEqual([ALICE, 'from alice']);
    app.shared.dispose();
  });

  test('a superseded frame is given nothing from the newer version', async () => {
    const app = await page();
    const row = await app.store.getRelic(RELIC_ID);
    await app.store.putRelic({ ...row!, version: 2 });
    const newer: StateRecord = {
      v: 1,
      kind: 'state',
      key: 'vote',
      value: 'saved on version 2',
    };
    const { slot, ciphertext } = await sealState(
      await deriveStateKeys(KEY),
      { relicId: RELIC_ID, epoch: 0 },
      newer
    );
    await app.store.mergeState(RELIC_ID, 0, () => ({
      relicId: RELIC_ID,
      epoch: 0,
      rev: NOW,
      complete: true,
      entries: {
        [slot]: {
          rev: NOW,
          author: BOB,
          updatedAt: NOW,
          version: 2,
          ciphertext,
        },
      },
    }));

    // The poll that finds the newer version.
    await app.shared.summary();
    const last = app.posted.at(-1)!;
    expect(last).toMatchObject({ full: false, writable: false, entries: [] });
    expect(JSON.stringify(app.posted)).not.toContain('saved on version 2');
    app.shared.dispose();
  });
});
