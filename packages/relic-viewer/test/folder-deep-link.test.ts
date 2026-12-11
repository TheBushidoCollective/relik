import { describe, expect, test } from 'bun:test';
import {
  encodeEntryPath,
  encodeFragment,
  encryptFolder,
  generateRelicId,
} from '@relic/format';
import {
  load,
  resolveEnteredKey,
  type ViewerDeps,
  type ViewerState,
} from '../src/viewer.ts';

const key = new Uint8Array(16).fill(5);
const keyFragment = encodeFragment(key);
const enc = new TextEncoder();

const entries = [
  { path: 'README.md', mimetype: 'text/markdown', body: '# Readme' },
  { path: 'data/a.json', mimetype: 'application/json', body: '{"a":1}' },
  { path: 'notes/it (v2)!.md', mimetype: 'text/markdown', body: '# Notes' },
].map(({ body, ...entry }) => ({ ...entry, bytes: enc.encode(body) }));

async function open(options: {
  /** The fragment the page was opened with, as `takeFragment` returns it. */
  hash?: string;
  /** What the key vault already holds for this relik. */
  vault?: string;
  /** Pass the fragment as a resume, the way a retry or a typed key does. */
  resume?: string;
  /** The address-bar snapshot's hash. */
  locationHash?: string;
}) {
  const bytes = await encryptFolder({
    key,
    name: 'folder',
    defaultIndex: 0,
    entries,
  });
  const id = generateRelicId();
  const mint = {
    url: 'https://example.test/object',
    url_expires_at: '2999-01-01T00:00:00Z',
    relic_expires_at: null,
    object_length: bytes.length,
    object_crc32c: '',
    mints_remaining: 1,
    version: 1,
    current_version: 1,
  };
  const remembered: string[] = [];
  let stripped = false;
  const deps: ViewerDeps = {
    serviceOrigin: 'https://example.test',
    locationHref: `https://example.test/${id}${options.locationHash ?? ''}`,
    secureContext: () => true,
    fetch: (async (input: RequestInfo | URL) =>
      String(input).endsWith('/mint')
        ? Response.json(mint)
        : new Response(
            bytes as unknown as BodyInit
          )) as unknown as typeof fetch,
    takeFragment: () => options.hash ?? '',
    stripFragment: () => {
      stripped = true;
    },
    keyVault: {
      remember(_id: string, fragment: string) {
        remembered.push(fragment);
      },
      recall: () => options.vault,
      forget() {},
    },
  };
  const state = await load(
    id,
    deps,
    undefined,
    options.resume === undefined
      ? undefined
      : { fragment: options.resume, mint }
  );
  return { state, remembered, stripped: () => stripped };
}

function selected(state: ViewerState): string | undefined {
  if (state.kind !== 'ready') throw new Error(`not ready: ${state.dead.code}`);
  const folder = state.view.folder;
  if (!folder) throw new Error('not a folder');
  return folder.manifest.entries[folder.index]?.path;
}

describe('a link that names one file of a folder', () => {
  test('opens that file instead of the default, and keeps the key alone', async () => {
    const { state, remembered } = await open({
      resume: `${keyFragment}${encodeEntryPath('data/a.json')}`,
    });
    expect(selected(state)).toBe('data/a.json');
    if (state.kind !== 'ready') return;
    // The share link is the folder's: a later version opens at the default.
    expect(new URL(state.view.shareUrl).hash).toBe(`#${keyFragment}`);
    expect(state.view.missingEntry).toBeUndefined();
    expect(remembered.length).toBeGreaterThan(0);
    for (const fragment of remembered) expect(fragment).toBe(keyFragment);
  });

  test('finds a file whose name needs escaping', async () => {
    const { state } = await open({
      resume: `${keyFragment}${encodeEntryPath('notes/it (v2)!.md')}`,
    });
    expect(selected(state)).toBe('notes/it (v2)!.md');
  });

  test('opens the default when the link names no file', async () => {
    const { state } = await open({ resume: keyFragment });
    expect(selected(state)).toBe('README.md');
  });

  test('opens the default and says so when the file is not in the folder', async () => {
    const { state } = await open({
      resume: `${keyFragment}${encodeEntryPath('gone.md')}`,
    });
    expect(selected(state)).toBe('README.md');
    if (state.kind === 'ready') expect(state.view.missingEntry).toBe('gone.md');
  });

  test('reads the fragment the page was opened with, and strips it', async () => {
    const { state, stripped } = await open({
      hash: `#${keyFragment}${encodeEntryPath('data/a.json')}`,
    });
    expect(selected(state)).toBe('data/a.json');
    expect(stripped()).toBe(true);
  });

  test('a key typed into the entry form keeps the file the page was opened at', async () => {
    const { state } = await open({
      resume: keyFragment,
      locationHash: `#${encodeEntryPath('data/a.json')}`,
    });
    expect(selected(state)).toBe('data/a.json');
  });
});

describe('a deep link pasted into the key form', () => {
  test('keeps the file, and the key opens the folder at it', async () => {
    const link = `https://example.test/abc#${keyFragment}${encodeEntryPath('data/a.json')}`;
    const resolved = await resolveEnteredKey(link);
    expect(resolved.kind).toBe('key');
    if (resolved.kind !== 'key') return;
    expect([...resolved.resolved.key]).toEqual([...key]);
    const { state } = await open({ resume: resolved.resolved.fragment });
    expect(selected(state)).toBe('data/a.json');
  });
});

describe('a link copied without its key', () => {
  test('uses the remembered key, and stays in the address bar', async () => {
    const { state, stripped } = await open({
      hash: encodeEntryPath('data/a.json'),
      vault: keyFragment,
    });
    expect(selected(state)).toBe('data/a.json');
    expect(stripped()).toBe(false);
  });

  test('asks for the key when none is remembered', async () => {
    const { state } = await open({ hash: encodeEntryPath('data/a.json') });
    expect(state.kind).toBe('dead');
    if (state.kind === 'dead') {
      expect(state.dead.code).toBe('fragment_missing');
    }
  });
});
