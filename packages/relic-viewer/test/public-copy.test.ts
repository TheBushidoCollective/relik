/**
 * Making a public copy from its section: one passkey prompt, a key that
 * opens exactly the uploaded bytes, and nothing sent when the prompt is
 * cancelled. The service and the storage PUT are stand-ins.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { openRelic } from '@relic/format';
import {
  decodeBase64url,
  keyCommitment,
  ownerPublishBodySha256,
} from '@relic/format/private';
import type { AttestRequest, StatementDraft } from '../src/private/keys.ts';
import { PrivateRequestError } from '../src/private/keys.ts';
import {
  createPublicCopyMaker,
  type PublicCopyOptions,
} from '../src/private/public-copy.ts';
import { publicCopiesSection } from '../src/private/public-copy-panel.ts';
import { openSettingsPanel } from '../src/private/settings-panel.ts';
import type { ReadyView } from '../src/viewer.ts';

const ORIGIN_ID = 'k7f2m9qx4tbwn3hjv6yrc8dpz1';
const SERVICE = 'https://relik.example';
const NOW = Date.parse('2026-12-29T00:00:00Z');
const EXPIRES = '2027-01-28T00:00:00.000Z';

/** A file that can be read as a Blob stream, and no other way. */
function fileView(bytes: Uint8Array): ReadyView {
  const whole = () => Promise.reject(new Error('materialised the content'));
  return {
    filename: 'notes.md',
    declaredMimetype: 'text/markdown',
    route: 'markdown',
    version: 3,
    content: {
      size: bytes.length,
      head: bytes.subarray(0, 65_536),
      tail: bytes.subarray(-65_557),
      blob: (type: string) => new Blob([bytes as BlobPart], { type }),
      read: whole,
      readWhole: whole,
    },
  } as unknown as ReadyView;
}

interface Call {
  readonly route: string;
  readonly body: Record<string, unknown>;
}

function service(
  overrides: {
    uploadUrl?: string;
    statuses?: number[];
    /** Answers `complete` in place of the service; a throw is a lost answer. */
    complete?: () => Response;
    /** Whether the owner's list holds the copy. */
    listed?: boolean;
  } = {}
) {
  const calls: Call[] = [];
  const uploads: Blob[] = [];
  const drafts: StatementDraft[] = [];
  const state = { taps: 0, cancel: false, copyId: '' };
  const statuses = [...(overrides.statuses ?? [])];
  const deps = {
    serviceOrigin: SERVICE,
    now: () => NOW,
    privateKeys: {
      attest: async (_: unknown, request: AttestRequest) => {
        state.taps++;
        if (state.cancel) {
          throw new PrivateRequestError('ceremony_cancelled', 0);
        }
        drafts.push(...request.build('owner'));
        return { bundle: { nonce: 'n', statements: drafts, credential: {} } };
      },
    },
    fetch: async (input: string, init: RequestInit = {}) => {
      const path = input.startsWith(SERVICE)
        ? input.slice(SERVICE.length)
        : input;
      const method = init.method ?? 'GET';
      const route = `${method} ${path}`;
      const body =
        typeof init.body === 'string' ? JSON.parse(init.body) : ({} as never);
      calls.push({ route, body });
      if (route === `GET /api/relics/${ORIGIN_ID}/access`) {
        return Response.json({ can_make_public_copy: true, cover: null });
      }
      if (route === `GET /api/relics/${ORIGIN_ID}/public-copies`) {
        return Response.json({
          copies: overrides.listed
            ? [
                {
                  relic_id: state.copyId,
                  url: `${SERVICE}/${state.copyId}`,
                  version: 3,
                  title: null,
                  indexed: false,
                  created_at: new Date(NOW).toISOString(),
                },
              ]
            : [],
        });
      }
      if (route === `POST /api/relics/${ORIGIN_ID}/public-copies`) {
        state.copyId = body['copy_id'] as string;
        return Response.json(
          {
            relic_id: state.copyId,
            copy_token: 'token',
            upload_url:
              overrides.uploadUrl ??
              `https://storage.googleapis.com/bucket/${state.copyId}`,
            upload_method: 'PUT',
            upload_headers: {
              'content-length': String(body['declared_ciphertext_bytes']),
              'x-goog-custom-time': EXPIRES,
              'x-goog-if-generation-match': '0',
            },
            upload_expires_at: new Date(NOW + 600_000).toISOString(),
            relic_expires_at: EXPIRES,
          },
          { status: 201 }
        );
      }
      if (route === `POST /api/relics/${state.copyId}/complete`) {
        if (overrides.complete) return overrides.complete();
        return Response.json({
          relic_id: state.copyId,
          url: `${SERVICE}/${state.copyId}`,
          relic_expires_at: EXPIRES,
          indexed: false,
        });
      }
      return Response.json({ code: 'relic_not_found' }, { status: 404 });
    },
  };
  const upload = async (_url: string, body: Uint8Array | Blob) => {
    uploads.push(body as Blob);
    calls.push({ route: 'PUT storage', body: {} });
    return statuses.shift() ?? 200;
  };
  return { deps, upload, calls, uploads, drafts, state };
}

function maker(world: ReturnType<typeof service>, bytes: Uint8Array) {
  const options: PublicCopyOptions = {
    deps: world.deps as never,
    originId: ORIGIN_ID,
    view: fileView(bytes),
    title: null,
    indexed: false,
    cover: null,
    onStep: () => {},
    onUpload: () => {},
    upload: world.upload as never,
  };
  return createPublicCopyMaker(options);
}

// Three records and a tail, so record boundaries are crossed.
const bytes = new Uint8Array(200_003).map((_, index) => (index * 31) % 251);
const writes = (calls: readonly Call[]) =>
  calls.map((call) => call.route).filter((route) => !route.startsWith('GET '));

describe('making a public copy', () => {
  test('one tap, then create, PUT and complete with a key that opens the upload', async () => {
    const world = service();
    const made = await maker(world, bytes).make();
    const { copyId } = world.state;

    expect(world.state.taps).toBe(1);
    expect(made.url).toBe(`${SERVICE}/${copyId}`);
    expect(writes(world.calls)).toEqual([
      `POST /api/relics/${ORIGIN_ID}/public-copies`,
      'PUT storage',
      `POST /api/relics/${copyId}/complete`,
    ]);

    const { attestation, ...create } = world.calls[0]!.body;
    const statement = world.drafts[0]!.statement;
    expect(attestation).toBeDefined();
    expect(statement['relic_id']).toBe(ORIGIN_ID);
    expect(statement['body_sha256']).toBe(await ownerPublishBodySha256(create));
    expect(create['version']).toBe(3);
    expect(create['declared_size_bytes']).toBe(bytes.length);

    const complete = world.calls.at(-1)!.body;
    const key = decodeBase64url(complete['key'] as string);
    expect(create['key_commitment']).toBe(
      await keyCommitment({ relicId: copyId, version: 1, key })
    );
    const opened = await openRelic(
      new Uint8Array(await world.uploads[0]!.arrayBuffer()),
      key
    );
    expect(opened.content).toEqual(bytes);
    // The key is sent once, with `complete`.
    expect(world.calls.filter((call) => 'key' in call.body)).toHaveLength(1);
  });

  test('a cancelled prompt sends no create and no storage request', async () => {
    const world = service();
    world.state.cancel = true;
    await expect(maker(world, bytes).make()).rejects.toMatchObject({
      reason: 'tap',
    });
    expect(world.calls).toEqual([]);
    expect(world.uploads).toEqual([]);
  });

  test('a failed upload is repeated without a second tap or create', async () => {
    const world = service({ statuses: [503] });
    const copy = maker(world, bytes);
    await expect(copy.make()).rejects.toMatchObject({ retry: 'resume' });
    await copy.make();
    expect(world.state.taps).toBe(1);
    expect(world.uploads).toHaveLength(2);
    expect(world.uploads[1]).toBe(world.uploads[0]!);
  });

  test('a repeated upload the grant refuses as already there goes on to complete', async () => {
    const world = service({ statuses: [503, 412] });
    const copy = maker(world, bytes);
    await expect(copy.make()).rejects.toMatchObject({ retry: 'resume' });
    expect(await copy.make()).toMatchObject({ listed: false });
  });

  const lost = () => {
    throw new TypeError('network');
  };
  const refusal = (status: number, code: string) => () =>
    Response.json({ code }, { status });

  test('a lost or failed complete on a listed copy reports it live', async () => {
    for (const complete of [lost, refusal(500, 'internal')]) {
      const world = service({ complete, listed: true });
      expect(await maker(world, bytes).make()).toMatchObject({ listed: true });
    }
  });

  test('a lost complete on an unlisted copy is unknown, not "not made"', async () => {
    const world = service({ complete: lost });
    await expect(maker(world, bytes).make()).rejects.toMatchObject({
      reason: 'unknown',
      retry: 'resume',
    });
  });

  test('a refused complete on an unlisted copy was not made', async () => {
    const world = service({ complete: refusal(422, 'seal_digest_mismatch') });
    await expect(maker(world, bytes).make()).rejects.toMatchObject({
      reason: 'failed',
    });
  });

  test('an upload target on another host receives nothing', async () => {
    const world = service({ uploadUrl: 'https://elsewhere.example/upload' });
    await expect(maker(world, bytes).make()).rejects.toMatchObject({
      reason: 'failed',
    });
    expect(world.uploads).toEqual([]);
  });

  test('an empty file is refused before any prompt', async () => {
    const world = service();
    await expect(maker(world, new Uint8Array()).make()).rejects.toMatchObject({
      reason: 'failed',
    });
    expect(world.state.taps).toBe(0);
    expect(world.calls).toEqual([]);
  });
});

// ------------------------------------------------------------- the panel

type Listener = (event: { preventDefault(): void }) => void;

/** Resolved the next time the fake page changes. */
let change = Promise.withResolvers<void>();
function changed(): void {
  change.resolve();
  change = Promise.withResolvers<void>();
}

class Element {
  children: Element[] = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  parent: Element | undefined;
  value = '';
  checked = false;
  hidden = false;
  disabled = false;
  open = false;
  text = '';
  style = { setProperty() {} };
  constructor(readonly tagName: string) {}
  get childNodes(): Element[] {
    return this.children;
  }
  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join('');
  }
  set textContent(value: string) {
    this.text = value;
    this.children = [];
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  addEventListener(name: string, listener: Listener): void {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
  }
  replaceChildren(...children: Element[]): void {
    this.text = '';
    this.children = [];
    this.append(...children);
  }
  append(...children: Element[]): void {
    for (const child of children) {
      child.parent = this;
      this.children.push(child);
    }
    changed();
  }
  remove(): void {
    const siblings = this.parent?.children;
    if (siblings) siblings.splice(siblings.indexOf(this), 1);
  }
  focus(): void {}
  showModal(): void {
    this.open = true;
  }
  close(): void {
    this.open = false;
    this.dispatch('close');
  }
  dispatch(name: string): void {
    for (const listener of this.listeners.get(name) ?? []) {
      listener({ preventDefault() {} });
    }
  }
  find(match: (element: Element) => boolean): Element | null {
    if (match(this)) return this;
    for (const child of this.children) {
      const found = child.find(match);
      if (found) return found;
    }
    return null;
  }
  querySelector(selector: string): Element | null {
    return this.find((element) =>
      selector.startsWith('#')
        ? element.attributes.get('id') === selector.slice(1)
        : element.tagName === selector
    );
  }
}

const action = (root: Element, name: string) =>
  root.find((element) => element.attributes.get('data-action') === name);

/** The test's own timeout fails a page that never gets there. */
async function until<T>(read: () => T | null | undefined | false): Promise<T> {
  for (;;) {
    const value = read();
    if (value) return value;
    await change.promise;
  }
}

const globals = ['document', 'XMLHttpRequest'] as const;
const originals = globals.map((name) =>
  Object.getOwnPropertyDescriptor(globalThis, name)
);
let body: Element;
const puts: unknown[] = [];

beforeEach(() => {
  body = new Element('body');
  puts.length = 0;
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      body,
      createElement: (tag: string) => new Element(tag),
      createElementNS: (_: string, tag: string) => new Element(tag),
      createTextNode: (text: string) => {
        const node = new Element('#text');
        node.text = text;
        return node;
      },
    },
  });
  Object.defineProperty(globalThis, 'XMLHttpRequest', {
    configurable: true,
    value: class {
      upload = {};
      status = 200;
      onload = () => {};
      open(): void {}
      setRequestHeader(): void {}
      send(sent: unknown): void {
        puts.push(sent);
        queueMicrotask(() => this.onload());
      }
    },
  });
});
afterEach(() => {
  for (const [index, name] of globals.entries()) {
    const original = originals[index];
    if (original) Object.defineProperty(globalThis, name, original);
    else Reflect.deleteProperty(globalThis, name);
  }
});

const settings = {
  suggestions: true,
  comments: true,
  decisions: false,
  signing: false,
  notifications: true,
  changed_at: null,
  changed_by: null,
  expires_at: EXPIRES,
};

/** A private relik lists its copies in Access, a link relik in Settings. */
async function openMakeDialog(
  world: ReturnType<typeof service>,
  isPrivate: boolean
): Promise<Element> {
  if (isPrivate) {
    const copies = publicCopiesSection({
      relicId: ORIGIN_ID,
      view: fileView(bytes),
      deps: world.deps as never,
      link: false,
      expiresAt: () => EXPIRES,
      onCopies: () => {},
    });
    body.append(copies.element as never);
    copies.refresh();
  } else {
    openSettingsPanel({
      relicId: ORIGIN_ID,
      private: false,
      settings,
      signable: false,
      view: fileView(bytes),
      deps: world.deps as never,
      onSaved: () => {},
      onDeleted: () => {},
    });
  }
  (await until(() => action(body, 'make-public-copy'))).dispatch('click');
  return until(() => body.querySelector('#make-copy'));
}

describe('the public copies section', () => {
  for (const isPrivate of [true, false]) {
    test(`makes a link from a ${isPrivate ? 'private' : 'link'} relik with one prompt`, async () => {
      const world = service();
      const dialog = await openMakeDialog(world, isPrivate);
      dialog.querySelector('form')!.dispatch('submit');
      const link = await until(() =>
        dialog.find((element) => element.attributes.has('data-link'))
      );
      expect(link.textContent).toBe(`${SERVICE}/${world.state.copyId}`);
      expect(world.state.taps).toBe(1);
      expect(puts).toHaveLength(1);
      expect(puts[0]).toBeInstanceOf(Blob);
    });
  }

  test('a copy that went live without an answer is shown with revoke', async () => {
    const world = service({
      listed: true,
      complete: () => {
        throw new TypeError('network');
      },
    });
    const dialog = await openMakeDialog(world, true);
    dialog.querySelector('form')!.dispatch('submit');
    await until(() => action(dialog, 'revoke-made-copy'));
    expect(dialog.textContent).toContain('Your public copy is live');
  });

  test('an unconfirmed copy is never called not made', async () => {
    const world = service({
      complete: () => {
        throw new TypeError('network');
      },
    });
    const dialog = await openMakeDialog(world, true);
    dialog.querySelector('form')!.dispatch('submit');
    await until(() => action(dialog, 'retry-make-copy'));
    expect(dialog.textContent).toContain('The public copy may be live');
    expect(dialog.textContent).not.toContain('wasn\u2019t made');
  });

  test('a cancelled prompt returns to the form and sends nothing', async () => {
    const world = service();
    world.state.cancel = true;
    const dialog = await openMakeDialog(world, true);
    dialog.querySelector('form')!.dispatch('submit');
    await until(() => dialog.textContent.includes('Nothing was sent.'));
    expect(dialog.querySelector('#pc-title-input')).not.toBeNull();
    expect(writes(world.calls)).toEqual([]);
    expect(puts).toEqual([]);
  });
});
