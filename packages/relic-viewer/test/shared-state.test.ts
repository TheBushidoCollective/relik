import { describe, expect, test } from 'bun:test';
import { encodeKey } from '@relic/format';
import { canonicalStateKey, type StateRecord } from '@relic/format/state';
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
import { decisionShareProof } from '../src/decisions.ts';
import { renderMarkdown } from '../src/markdown.ts';
import { renderMarkdownWithSource } from '../src/markdown-source.ts';
import { createStateClient, type StateClient } from '../src/state/client.ts';
import { matchTasks, type TaskItem, taskItems } from '../src/state/tasks.ts';

const ORIGIN = new URL(DEFAULT_CONFIG.serviceOrigin).origin;
const KEY = new Uint8Array(16).fill(9);

async function service() {
  const store = new MemoryStore();
  const storage = new MemoryStorage();
  storage.put(RELIC_ID, new Uint8Array([1]));
  const app = createApp({ store, storage, now: () => NOW });
  const proof = await decisionShareProof(KEY);
  await store.putRelic(
    relic({
      shareVerifier: await sha256Hex(Buffer.from(proof, 'base64url')),
    })
  );

  /** A browser: its own cookie, or none for a signed-out reader. */
  const reader = async (email?: string): Promise<StateClient> => {
    const headers: Record<string, string> = { origin: ORIGIN };
    if (email !== undefined) {
      const token = `session-${email}`;
      await store.putSession({
        tokenHash: await sha256Hex(token),
        email,
        createdAt: NOW,
        expiresAt: NOW + 3_600_000,
      });
      headers['cookie'] = `relic_session=${token}`;
    }
    const fetch = (async (url: string, init?: RequestInit) =>
      app.fetch(
        new Request(url, {
          ...init,
          headers: { ...(init?.headers as object), ...headers },
        })
      )) as typeof globalThis.fetch;
    const client = createStateClient({
      relicId: RELIC_ID,
      deps: { fetch, serviceOrigin: ORIGIN },
      private: false,
      version: 1,
      keyFor: async () => KEY,
    });
    await client.load();
    return client;
  };
  return { store, reader };
}

const tick = (item: TaskItem, value: boolean): StateRecord => ({
  v: 1,
  ...item.identity,
  value,
  base: item.source,
});

const [first] = taskItems('- [ ] Do X', '');
const ITEM = first as TaskItem;
const KEY_OF_ITEM = canonicalStateKey(ITEM.identity);

describe('shared state client', () => {
  test('a tick reaches a second reader on its next read, with who saved it', async () => {
    const app = await service();
    const alice = await app.reader('alice@example.com');
    const bob = await app.reader('bob@example.com');

    expect(await alice.save(tick(ITEM, true), { retryConflict: true })).toEqual(
      { status: 'saved' }
    );
    await bob.load();

    const seen = bob.snapshot().values.get(KEY_OF_ITEM);
    expect(seen?.record.value).toBe(true);
    expect(seen?.author).toBe('alice@example.com');
    expect([...bob.snapshot().changed]).toEqual([KEY_OF_ITEM]);
    alice.dispose();
    bob.dispose();
  });

  test('a tick beaten by another is sent again, a text change is not', async () => {
    const app = await service();
    const alice = await app.reader('alice@example.com');
    const bob = await app.reader('bob@example.com');
    const carol = await app.reader('carol@example.com');

    await alice.save(tick(ITEM, true), { retryConflict: true });
    const unasked = await carol.save(tick(ITEM, false), {
      retryConflict: false,
    });
    expect(unasked.status).toBe('conflict');
    expect(
      unasked.status === 'conflict' ? unasked.theirs?.author : undefined
    ).toBe('alice@example.com');

    expect(await bob.save(tick(ITEM, false), { retryConflict: true })).toEqual({
      status: 'saved',
    });
    await alice.load();
    expect(alice.snapshot().values.get(KEY_OF_ITEM)?.record.value).toBe(false);
    expect([...alice.snapshot().changed]).toEqual([KEY_OF_ITEM]);
    for (const client of [alice, bob, carol]) client.dispose();
  });

  test('a signed-out reader saves nothing', async () => {
    const app = await service();
    const visitor = await app.reader();
    expect(visitor.snapshot().canWrite).toBe(false);
    expect(
      await visitor.save(tick(ITEM, true), { retryConflict: true })
    ).toEqual({ status: 'local' });
    expect(await app.store.readState(RELIC_ID, 0)).toBeUndefined();
    visitor.dispose();
  });

  test('nothing is saved once a newer version is published', async () => {
    const app = await service();
    const alice = await app.reader('alice@example.com');
    const row = await app.store.getRelic(RELIC_ID);
    await app.store.putRelic({ ...row!, version: 2 });

    expect(await alice.save(tick(ITEM, true), { retryConflict: true })).toEqual(
      { status: 'local' }
    );
    expect(alice.snapshot().currentVersion).toBe(2);
    expect(await app.store.readState(RELIC_ID, 0)).toBeUndefined();
    alice.dispose();
  });

  test('what the service holds names no item', async () => {
    const app = await service();
    const alice = await app.reader('alice@example.com');
    await alice.save(tick(ITEM, true), { retryConflict: true });
    expect(
      JSON.stringify(await app.store.readState(RELIC_ID, 0))
    ).not.toContain('Do X');
    alice.dispose();
  });

  test('the share proof is derived from the key, which never leaves', async () => {
    expect(await decisionShareProof(KEY)).not.toBe(encodeKey(KEY));
  });
});

describe('task identity across versions', () => {
  const saved = (items: readonly TaskItem[]) =>
    new Map(
      items.map((item) => [
        canonicalStateKey(item.identity),
        {
          record: tick(item, true),
          author: 'alice@example.com',
          updatedAt: 1,
          version: 1,
          epoch: 0,
          rev: 1,
        },
      ])
    );

  test('a moved item keeps its tick and a reworded one does not', () => {
    const before = taskItems(
      '## Before\n- [ ] Print the sheet\n- [ ] Order 300 sheets',
      ''
    );
    const after = taskItems(
      '## Press room\n- [ ] Order 400 sheets\n- [ ] Print the sheet',
      ''
    );
    const { byItem, orphans } = matchTasks(after, saved(before), '');
    expect(byItem.map((value) => value?.record.value)).toEqual([
      undefined,
      true,
    ]);
    expect(orphans.map((value) => value.record)).toEqual([
      expect.objectContaining({ text: 'Order 300 sheets' }),
    ]);
  });

  test('two items with one text are never guessed between', () => {
    const before = taskItems('## A\n- [ ] Lock up', '');
    const after = taskItems('## B\n- [ ] Lock up\n## C\n- [ ] Lock up', '');
    expect(matchTasks(after, saved(before), '').byItem).toEqual([
      undefined,
      undefined,
    ]);
  });

  test('identity is the text a reader sees, counted within its section', () => {
    const items = taskItems(
      '# Day\n- [x] Call **Dana** at [the desk](notes.md)\n- [ ] Call Dana at the desk\n- not a task\n> - [ ] quoted',
      'a.md'
    );
    expect(
      items.map((item) => [item.identity.text, item.identity.nth])
    ).toEqual([
      ['Call Dana at the desk', 0],
      ['Call Dana at the desk', 1],
      ['quoted', 0],
    ]);
    expect(items[0]?.source).toBe(true);
    expect(items[0]?.identity.section).toBe('Day');
  });
});

describe('task markup', () => {
  const SOURCE = '- [ ] Do **X**\n- [x] Done\n- [ ](u) link\n- [ ]';

  test('the marker stays in the text, so quotes keep their place', () => {
    const html = renderMarkdown('- [ ] Do X');
    expect(html).toBe(
      '<ul><li class="task"><input type="checkbox" disabled aria-label="Do X">' +
        '<span class="task-mark" aria-hidden="true">[ ] </span>Do X</li></ul>'
    );
  });

  test('both renderers draw the same items, with the source offsets intact', () => {
    const mapped = renderMarkdownWithSource(SOURCE);
    expect(mapped.html.replace(/<span data-seg="\d+">|<\/span>/g, '')).toBe(
      renderMarkdown(SOURCE).replace(/<\/span>/g, '')
    );
    expect(mapped.html.match(/class="task"/g)).toHaveLength(2);
    for (const segment of mapped.segments) {
      if (segment.kind === 'text') {
        expect(SOURCE.slice(segment.start, segment.end)).toBe(segment.text);
      }
    }
    expect(mapped.segments.map((segment) => segment.text).join('')).toContain(
      '[ ] Do X'
    );
  });
});
