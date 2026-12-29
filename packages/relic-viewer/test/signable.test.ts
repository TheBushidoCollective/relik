import { expect, test } from 'bun:test';
import { mayRequestSignatures } from '../src/signing/signable.ts';
import type { ReadyView } from '../src/viewer.ts';

const offered = (view: Record<string, unknown>) =>
  mayRequestSignatures({
    manage: true,
    settings: { signing: true },
    ...view,
  } as unknown as ReadyView);
const folder = (...paths: string[]) => ({
  route: 'download',
  folder: { manifest: { entries: paths.map((path) => ({ path })) } },
});

test('only PDF, Word and Markdown documents can be signed', () => {
  expect(offered({ route: 'pdf' })).toBe(true);
  expect(offered({ route: 'markdown' })).toBe(true);
  expect(offered({ route: 'sandboxed-document', documentKind: 'docx' })).toBe(
    true
  );
  for (const route of ['media', 'image', 'sandboxed-html', 'code', 'otio'])
    expect(offered({ route })).toBe(false);
  expect(offered({ route: 'sandboxed-document', documentKind: 'epub' })).toBe(
    false
  );
  expect(offered(folder('clip.mp4', 'terms.DOCX'))).toBe(true);
  expect(offered(folder('clip.mp4', 'index.html'))).toBe(false);
});

test('a request is offered only to an owner who turned signing on', () => {
  expect(offered({ route: 'pdf', settings: { signing: false } })).toBe(false);
  expect(offered({ route: 'pdf', settings: undefined })).toBe(false);
  expect(offered({ route: 'pdf', manage: false })).toBe(false);
});
