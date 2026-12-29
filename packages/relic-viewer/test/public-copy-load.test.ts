/**
 * Opening a public copy (`docs/plans/public-copy` 3.4): the key comes from the
 * mint, the fragment carries at most a file path, and nothing is saved.
 */

import { describe, expect, test } from 'bun:test';
import { encodeKey, encryptRelic, generateKey } from '@relic/format';
import { load, type ViewerDeps } from '../src/viewer.ts';

const ID = 'q7m2c9x4tz8hb3ka1w6pd5rn0e';
const SERVICE = 'https://relic.example';

async function copy(
  fragment: string,
  shell: Pick<ViewerDeps, 'publicCopy' | 'gone'> = { publicCopy: true },
  problem?: string
) {
  const key = generateKey();
  const saved = new Map<string, string>();
  const bytes = await encryptRelic({
    content: new TextEncoder().encode('# Public\n'),
    filename: 'a.md',
    mimetype: 'text/markdown',
    key,
  });
  let stripped = false;
  const fetch = (async (input: string | URL | Request) => {
    if (!String(input).endsWith('/mint'))
      return new Response(new Uint8Array(bytes));
    if (problem !== undefined)
      return Response.json({ code: problem }, { status: 410 });
    return Response.json({
      url: 'https://storage.example/o',
      url_expires_at: new Date(Date.now() + 600_000).toISOString(),
      relic_expires_at: null,
      object_length: bytes.length,
      object_crc32c: 'AAAAAA==',
      mints_remaining: null,
      version: 1,
      current_version: 1,
      content_key: encodeKey(key),
    });
  }) as typeof globalThis.fetch;
  const state = await load(ID, {
    serviceOrigin: SERVICE,
    fetch,
    keyVault: {
      remember: (id, value) => saved.set(id, value),
      recall: (id) => saved.get(id),
      forget: (id) => saved.delete(id),
    },
    locationHref: `${SERVICE}/${ID}${fragment}`,
    stripFragment: () => {
      stripped = true;
    },
    secureContext: () => true,
    ...shell,
  });
  return { state, saved, stripped };
}

describe('load() on a public copy', () => {
  test('a junk fragment is dropped, the mint key opens it, the vault stays empty', async () => {
    const { state, saved, stripped } = await copy('#r1notTheKeyOfThisCopy000');
    if (state.kind !== 'ready') throw new Error(JSON.stringify(state));
    expect(state.view.access).toBe('public_copy');
    expect(state.view.viewOnly).toBe(true);
    expect(state.view.shareUrl).toBe(`${SERVICE}/${ID}`);
    expect(saved.size).toBe(0);
    expect(stripped).toBe(true);
  });

  test('a refused mint leaves no key behind and says what happened', async () => {
    const expired = await copy('', { publicCopy: true }, 'relic_expired');
    if (expired.state.kind !== 'dead') throw new Error('opened');
    expect(expired.state.dead.detail).toContain('that date has passed');
    const unwrap = await copy(
      '',
      { publicCopy: true },
      'public_key_unavailable'
    );
    if (unwrap.state.kind !== 'dead') throw new Error('opened');
    expect(unwrap.state.dead.action).toBe('retry');
  });

  test('a gone page without a key says gone; a link relik without one does not', async () => {
    const gone = await copy('', { gone: true });
    const link = await copy('', {});
    if (gone.state.kind !== 'dead' || link.state.kind !== 'dead')
      throw new Error('opened');
    expect(gone.state.dead.headline).toBe('This relik is gone');
    expect(link.state.dead.code).toBe('fragment_missing');
  });
});
