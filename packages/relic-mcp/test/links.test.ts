/**
 * Share links and editor seals from the machine's side
 * (`docs/plans/sharing-links` S5). The service is stubbed: it records every
 * request and serves back what the client sent, the way the real routes do.
 * Everything a reader would check is checked here with the format package's
 * own verifiers, so a link "opens" a version only if the key really unwraps.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRelic, generateKey, parseLinkFragment } from '@relic/format';
import {
  decryptLinkBundle,
  deriveLinkSecrets,
  encodeBase64url,
  keyCommitment,
  openLinkLabel,
  openOwnerTitle,
  signStatement,
  statementBytes,
  type StatementKind,
  type StatementMap,
  unwrapVersionKey,
  verifyLinkGrant,
  wrapVersionKey,
} from '@relic/format/private';
import {
  createLink,
  publishPrivateWithLink,
  revokeLink,
} from '../src/links.ts';
import {
  listPrivateRelics,
  privateVersionKey,
  publishPrivate,
  republishPrivate,
  showPrivateRelic,
} from '../src/private.ts';
import { handleMessage } from '../src/server.ts';
import { loadPrivatePublishState } from '../src/state.ts';
import {
  DAY_MS,
  deviceRecord,
  FakeService,
  jsonResponse,
  makeCert,
  makeDevice,
  makePerson,
  ORIGIN,
  partyJson,
  type Person,
  pinDevice,
  publishFixture,
  RELIC_ORIGIN,
  sha256Hex,
  signer,
  UPLOAD_BASE,
} from './private-fixtures.ts';

const SOURCE_PATH = '/work/report.md';
const NEXT_PATH = '/work/report-v2.md';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'relic-links-'));
  process.env['RELIC_DEVICE_KEYS'] = join(dir, 'device-keys.json');
  process.env['RELIC_PUBLISH_STATE'] = join(dir, 'publish-state.json');
});

afterEach(async () => {
  delete process.env['RELIC_DEVICE_KEYS'];
  delete process.env['RELIC_PUBLISH_STATE'];
  await rm(dir, { recursive: true, force: true });
});

type Body = Record<string, unknown>;

async function signed<K extends StatementKind>(
  kind: K,
  statement: StatementMap[K],
  key: CryptoKey
): Promise<string> {
  return signStatement(signer(key), statementBytes(kind, statement));
}

/**
 * The sharing routes on top of the private publish fake: recipients carry the
 * links the client created, and a republish opens the next version.
 */
async function world(
  options: {
    sharing?: { links: boolean; link_publish: 'allowed' | 'refused' } | null;
  } = {}
) {
  const owner = await makePerson('owner@example.com');
  const device = await makeDevice('relic-mcp on the test machine');
  await pinDevice(ORIGIN, owner, device);
  const base = new FakeService({ owner, device });
  const sharing =
    options.sharing === undefined
      ? { links: true, link_publish: 'allowed' as const }
      : options.sharing;
  const notAfter = Date.now() + 365 * DAY_MS;
  const ownDevice = deviceRecord(
    owner.identityId,
    device,
    await makeCert({ owner, device, notAfter }),
    notAfter
  );
  // One certificate for every answer, as the service stores it.
  base.contextEdit = (context) => ({
    ...context,
    device: ownDevice,
    devices: [ownDevice],
    ...(sharing === null ? {} : { sharing }),
  });
  const state = {
    version: 1,
    sealed: [] as number[],
    links: [] as Body[],
    blocks: [] as Body[],
    created: [] as Body[],
    republishes: [] as Body[],
    covers: [] as Body[],
    keyAnswers: new Map<number, Body>(),
    republishRefusal: undefined as Body | undefined,
    linksRefusal: undefined as Body | undefined,
  };

  const route = async (
    url: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const path = new URL(String(url)).pathname;
    const body: Body =
      typeof init?.body === 'string' && init.body.length > 0
        ? JSON.parse(init.body)
        : {};
    const record = () =>
      base.requests.push({
        method: init?.method ?? 'GET',
        path,
        body: String(init?.body ?? ''),
      });
    if (/\/recipients$/.test(path)) {
      record();
      return jsonResponse(200, {
        owner: partyJson(owner),
        devices: [ownDevice],
        recovery: null,
        recovery_statement: null,
        grants: [],
        links: state.links,
        blocks: state.blocks,
        current_version: state.version,
        sealed_version: state.sealed.at(-1) ?? null,
        sealed_versions: state.sealed,
        deleted_versions: [],
        access_epoch: 0,
        owner_epoch: 0,
      });
    }
    if (/\/complete$/.test(path)) {
      state.sealed.push(state.version);
      return base.fetch(url, init);
    }
    if (/\/republish$/.test(path)) {
      record();
      state.republishes.push(body);
      if (state.republishRefusal !== undefined) {
        return jsonResponse(409, state.republishRefusal);
      }
      state.version += 1;
      const relicId = path.split('/')[3];
      return jsonResponse(200, {
        upload_url: `${UPLOAD_BASE}/${relicId}`,
        relic_expires_at: null,
        report_url: `${ORIGIN}/report`,
        disclosure_url: `${ORIGIN}/policy`,
      });
    }
    if (/\/links$/.test(path)) {
      record();
      if (state.linksRefusal !== undefined) {
        return jsonResponse(403, state.linksRefusal);
      }
      state.created.push(body);
      const statement = body['statement'] as StatementMap['link_grant'];
      const link = {
        link_id: statement.link_id,
        link: {
          statement,
          signature: body['signature'],
          signer: { kind: 'device', device: ownDevice },
        },
        level: statement.level,
        level_statement: null,
        created_at: new Date().toISOString(),
        created_by: { kind: 'device', label: device.label },
        last_opened_at: null,
        revoked_at: null,
        revocation: null,
        members: [],
        label: body['label'],
      };
      state.links.push(link);
      return jsonResponse(201, { link });
    }
    if (/\/revoke$/.test(path)) {
      record();
      return jsonResponse(200, { link: {} });
    }
    if (/\/cover$/.test(path)) {
      record();
      state.covers.push(body);
      return jsonResponse(200, { cover_url: `${ORIGIN}/cover.png` });
    }
    const keyMatch = path.match(/\/versions\/(\d+)\/key$/);
    if (keyMatch?.[1] !== undefined) {
      record();
      const answer = state.keyAnswers.get(Number(keyMatch[1]));
      return answer === undefined
        ? jsonResponse(404, { code: 'wrap_not_found' })
        : jsonResponse(200, answer);
    }
    return base.fetch(url, init);
  };

  const fixture = publishFixture(
    base,
    new TextEncoder().encode('# Report\n\nFirst.\n'),
    SOURCE_PATH
  );
  const next = new TextEncoder().encode('# Report\n\nSecond.\n');
  const files = fixture.deps.files;
  const deps = {
    ...fixture.deps,
    fetch: route as typeof globalThis.fetch,
    files: {
      ...files,
      stat: async (path: string) =>
        path === NEXT_PATH
          ? { kind: 'file' as const, size: next.length }
          : files.stat(path),
      read: async (path: string) =>
        path === NEXT_PATH ? next : files.read(path),
    },
  };
  return { owner, device, ownDevice, base, state, deps, next };
}

type World = Awaited<ReturnType<typeof world>>;

/** Everything the client sent to the service, as one string. */
function sent(w: World): string {
  return w.base.requests.map((request) => request.body).join('\n');
}

/** A link reader: from the URL alone, open the key wrapped for one version. */
async function openByLink(
  w: World,
  url: string,
  relicId: string,
  completion: Body
): Promise<Uint8Array> {
  const { secret } = parseLinkFragment(new URL(url).hash);
  const { linkId, linkKek } = await deriveLinkSecrets(secret, relicId);
  const created = w.state.created.find(
    (body) =>
      (body['statement'] as StatementMap['link_grant']).link_id === linkId
  );
  if (created === undefined) throw new Error('no such link was created');
  const keys = await decryptLinkBundle({
    kek: linkKek,
    bundle: created['encrypted_bundle'] as string,
    relicId,
    linkId,
    ownerIdentityId: w.owner.identityId,
  });
  await verifyLinkGrant({
    grant: {
      statement: created['statement'] as Body,
      signature: created['signature'] as string,
      signer: { kind: 'device', device: w.ownDevice as never },
    },
    linkKeys: keys,
    owner: {
      identityId: w.owner.identityId,
      kemPublicKey: w.owner.keys.kemPublicKey,
      sigPublicKey: w.owner.keys.sigPublicKey,
    },
    relicId,
    linkId,
    now: Date.now(),
  });
  const keyId = sha256Hex(keys.kemPublicKey);
  const seal = completion['seal'] as { statement: StatementMap['seal'] };
  expect(seal.statement.recipient_key_ids).toContain(keyId);
  const wrap = (completion['wraps'] as Body[]).find(
    (entry) => entry['recipient_key_id'] === keyId
  );
  if (wrap === undefined) throw new Error('no wrap for the link');
  const key = await unwrapVersionKey({
    recipient: keys.recipient,
    relicId,
    version: seal.statement.version,
    enc: wrap['enc'] as string,
    ct: wrap['ct'] as string,
  });
  expect(
    await keyCommitment({ relicId, version: seal.statement.version, key })
  ).toBe(seal.statement.key_commitment);
  return key;
}

function ownerRecipient(owner: Person) {
  return {
    publicKey: owner.keys.kemPublicKey,
    async dh(peer: Uint8Array) {
      const peerKey = await crypto.subtle.importKey(
        'raw',
        Uint8Array.from(peer),
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      );
      return new Uint8Array(
        await crypto.subtle.deriveBits(
          { name: 'ECDH', public: peerKey },
          owner.keys.kem.privateKey,
          256
        )
      );
    },
  };
}

describe('publishing with a link', () => {
  test('a comment link made at publish opens the republished version at the same URL', async () => {
    const w = await world();
    const published = await publishPrivateWithLink(
      { path: SOURCE_PATH, link: 'comment' },
      w.deps
    );
    const { relic_id: relicId, link } = published;
    if (link === null) throw new Error('no link was made');
    expect(published.url).toBe(`${RELIC_ORIGIN}/${relicId}`);
    expect(link.url.startsWith(`${RELIC_ORIGIN}/${relicId}#s1`)).toBe(true);
    expect(link.level).toBe('comment');
    expect(w.base.grants[0]).toMatchObject({ lifetime: 'never' });
    expect(w.base.grants[0]?.['ttl_days']).toBeUndefined();

    const republished = await republishPrivate(
      { relic_id: relicId, path: NEXT_PATH },
      w.deps
    );
    expect(republished.version).toBe(2);
    expect(republished.links.map((entry) => entry.link_id)).toEqual([
      link.link_id,
    ]);
    expect(republished.recipients.map((r) => r.kind)).toEqual([
      'owner',
      'device',
    ]);
    expect(w.state.republishes[0]).toMatchObject({
      recipients: 2,
      base_version: 1,
    });

    const key = await openByLink(
      w,
      link.url,
      relicId,
      w.base.completions[1] as Body
    );
    const stored = w.base.uploads.get(`${UPLOAD_BASE}/${relicId}`);
    const opened = await openRelic(stored as Uint8Array, key);
    expect(new TextDecoder().decode(opened.content)).toContain('Second.');

    // Neither the link secret nor a content key ever left the machine.
    const { secret } = parseLinkFragment(new URL(link.url).hash);
    const local = await loadPrivatePublishState(relicId);
    for (const leaked of [
      encodeBase64url(secret),
      ...Object.values(local?.version_keys ?? {}),
    ]) {
      expect(sent(w).includes(leaked)).toBe(false);
    }
    const stored0600 = await stat(process.env['RELIC_PUBLISH_STATE'] as string);
    expect(stored0600.mode & 0o777).toBe(0o600);
  });

  test('versions "all" wraps every sealed version, and the name opens only for the owner', async () => {
    const w = await world();
    const published = await publishPrivate({ path: SOURCE_PATH }, w.deps);
    await republishPrivate(
      { relic_id: published.relic_id, path: NEXT_PATH },
      w.deps
    );

    const made = await createLink(
      {
        relic_id: published.relic_id,
        level: 'view',
        versions: 'all',
        expires_days: 7,
        name: 'Ada review',
      },
      w.deps
    );
    const body = w.state.created[0] as Body;
    const statement = body['statement'] as StatementMap['link_grant'];
    expect(statement.versions).toEqual([1, 2]);
    expect(statement.level).toBe('view');
    expect(statement.expires_at).toBe(statement.at + 7 * DAY_MS);
    expect((body['wraps'] as Body[]).map((wrap) => wrap['version'])).toEqual([
      1, 2,
    ]);
    expect(
      await openLinkLabel({
        recipient: ownerRecipient(w.owner),
        relicId: published.relic_id,
        linkId: statement.link_id,
        label: body['label'] as { enc: string; ct: string },
      })
    ).toBe('Ada review');
    expect(sent(w).includes('Ada review')).toBe(false);

    const shown = await showPrivateRelic(w.deps, published.relic_id);
    expect(shown.links).toMatchObject([
      {
        status: 'live',
        level: 'view',
        name: 'Ada review',
        url: made.link?.url,
      },
    ]);
  });

  test('an edit link is left to the browser, with nothing signed or sent', async () => {
    const w = await world();
    const made = await createLink(
      { relic_id: '0123456789abcdefghjkmnpqrs', level: 'edit' },
      w.deps
    );
    expect(made.link).toBeNull();
    expect(made.edit_url).toBe(
      `${RELIC_ORIGIN}/0123456789abcdefghjkmnpqrs?access=share&level=edit`
    );
    expect(w.base.requests).toHaveLength(0);
  });

  test('a link is refused before any upload while sharing is off', async () => {
    const w = await world({
      sharing: { links: false, link_publish: 'allowed' },
    });
    await expect(
      publishPrivateWithLink({ path: SOURCE_PATH, link: 'view' }, w.deps)
    ).rejects.toMatchObject({ code: 'sharing_unavailable' });
    expect(w.base.grants).toHaveLength(0);
    expect(w.base.uploads.size).toBe(0);
  });

  test('a refused link keeps the publish and forgets the secret', async () => {
    const w = await world();
    w.state.linksRefusal = { code: 'link_limit' };
    const published = await publishPrivateWithLink(
      { path: SOURCE_PATH, link: 'view' },
      w.deps
    );
    expect(published.link).toBeNull();
    expect(published.link_error?.code).toBe('link_limit');
    const saved = JSON.parse(
      await readFile(process.env['RELIC_PUBLISH_STATE'] as string, 'utf8')
    );
    expect(saved.links[published.relic_id]).toEqual({});
  });

  test('a title needs link_preview, which sends the title, the owner copy and a cover', async () => {
    const w = await world();
    await expect(
      publishPrivate({ path: SOURCE_PATH, title: 'Q3 numbers' }, w.deps)
    ).rejects.toMatchObject({ code: 'private_policy_violation' });
    expect(w.base.requests).toHaveLength(0);

    const published = await publishPrivate(
      { path: SOURCE_PATH, title: 'Q3 numbers', link_preview: true },
      w.deps
    );
    const grant = w.base.grants[0] as Body;
    expect(grant['link_preview']).toEqual({ title: 'Q3 numbers' });
    expect(
      await openOwnerTitle({
        recipient: ownerRecipient(w.owner),
        relicId: published.relic_id,
        ownerTitle: grant['owner_title'] as { enc: string; ct: string },
      })
    ).toBe('Q3 numbers');
    expect(published.cover).toMatchObject({ status: 'skipped' });
  });

  test('without link_preview the filename is sealed for the owner and nothing is shown', async () => {
    const w = await world();
    const published = await publishPrivate({ path: SOURCE_PATH }, w.deps);
    const grant = w.base.grants[0] as Body;
    expect(grant['link_preview']).toBeUndefined();
    expect(grant['title']).toBeUndefined();
    expect(
      await openOwnerTitle({
        recipient: ownerRecipient(w.owner),
        relicId: published.relic_id,
        ownerTitle: grant['owner_title'] as { enc: string; ct: string },
      })
    ).toBe('report.md');
    expect(published.cover).toBeUndefined();
  });

  test('a service without sharing keeps the old default lifetime', async () => {
    const w = await world({ sharing: null });
    await publishPrivate({ path: SOURCE_PATH }, w.deps);
    expect(w.base.grants[0]).toMatchObject({ ttl_days: 30 });
    expect(w.base.grants[0]?.['lifetime']).toBeUndefined();
  });
});

describe('relic_publish default', () => {
  async function publishTool(w: World, args: Body) {
    const response = await handleMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'relic_publish',
          arguments: { path: SOURCE_PATH, ...args },
        },
      },
      w.deps
    );
    return response?.result as {
      isError?: boolean;
      structuredContent: Body;
    };
  }

  test('is private once sharing is offered', async () => {
    const w = await world();
    const result = await publishTool(w, {});
    expect(result.structuredContent['access']).toBe('private');
    expect(String(result.structuredContent['url'])).not.toContain('#');
    expect(result.structuredContent['link']).toBeNull();
    expect(w.base.grants[0]?.['access']).toBe('private');
  });

  test('stays a link relik while sharing is off, and refuses a link then', async () => {
    const w = await world({
      sharing: { links: false, link_publish: 'allowed' },
    });
    const refused = await publishTool(w, { link: 'view' });
    expect(refused.structuredContent['code']).toBe('sharing_unavailable');
    expect(w.base.grants).toHaveLength(0);

    await publishTool(w, {});
    expect(w.base.grants[0]?.['access']).toBeUndefined();
    expect(w.base.grants[0]?.['share_verifier']).toBeDefined();
  });
});

/** A link the service serves, signed however a test wants it wrong. */
async function servedLink(
  w: World,
  relicId: string,
  change: {
    readonly statement?: Partial<StatementMap['link_grant']>;
    readonly signWith?: CryptoKey;
    readonly ownerSigned?: boolean;
    readonly revoked?: boolean;
  }
) {
  const keys = await makePerson('link@example.com');
  const statement: StatementMap['link_grant'] = {
    at: Date.now() - 1000,
    expires_at: null,
    kem_public_key: keys.kem,
    level: 'comment',
    link_id: sha256Hex(keys.keys.kemPublicKey),
    owner_identity_id: w.owner.identityId,
    relic_id: relicId,
    sig_public_key: keys.sig,
    signer_id: change.ownerSigned ? w.owner.identityId : w.device.deviceId,
    versions: [1],
    ...change.statement,
  };
  const key =
    change.signWith ??
    (change.ownerSigned
      ? w.owner.keys.sig.privateKey
      : w.device.keys.sig.privateKey);
  const revocation = {
    at: Date.now() - 500,
    link_id: statement.link_id,
    owner_identity_id: w.owner.identityId,
    relic_id: relicId,
    signer_id: w.owner.identityId,
  };
  return {
    keyId: sha256Hex(keys.keys.kemPublicKey),
    json: {
      link_id: statement.link_id,
      link: {
        statement,
        signature: await signed('link_grant', statement, key),
        signer: change.ownerSigned
          ? { kind: 'identity' }
          : { kind: 'device', device: w.ownDevice },
      },
      level: statement.level,
      created_at: new Date().toISOString(),
      created_by: { kind: 'device', label: null },
      last_opened_at: null,
      revoked_at: change.revoked ? new Date().toISOString() : null,
      revocation: change.revoked
        ? {
            statement: revocation,
            signature: await signed(
              'link_revocation',
              revocation,
              w.owner.keys.sig.privateKey
            ),
            signer: { kind: 'identity' },
          }
        : null,
      members: [],
    },
  };
}

/** Every key ID any completion after the first wrapped to. */
function wrappedIds(w: World): string[] {
  return w.base.completions
    .slice(1)
    .flatMap((completion) =>
      (completion['wraps'] as Body[]).map((wrap) =>
        String(wrap['recipient_key_id'])
      )
    );
}

describe('a link the owner did not authorize gets no wrap', () => {
  const forged: readonly (readonly [
    string,
    Partial<StatementMap['link_grant']> & { readonly forger?: true },
  ])[] = [
    ['signed by a key the owner never certified', { forger: true }],
    ['for another relik', { relic_id: '0123456789abcdefghjkmnpqrs' }],
    ['an edit link signed by a device', { level: 'edit' }],
    ['naming another owner', { owner_identity_id: 'ab'.repeat(32) }],
  ];

  for (const [name, { forger, ...statement }] of forged) {
    test(`${name}: the republish is refused before anything is wrapped`, async () => {
      const w = await world();
      const { relic_id: relicId } = await publishPrivate(
        { path: SOURCE_PATH },
        w.deps
      );
      const stranger = await makePerson('stranger@example.com');
      const link = await servedLink(w, relicId, {
        statement,
        ...(forger ? { signWith: stranger.keys.sig.privateKey } : {}),
      });
      w.state.links.push(link.json);

      await expect(
        republishPrivate({ relic_id: relicId, path: NEXT_PATH }, w.deps)
      ).rejects.toMatchObject({ code: 'recipient_forged_link' });
      expect(w.base.completions).toHaveLength(1);
      expect(wrappedIds(w)).not.toContain(link.keyId);
    });
  }

  test('an expired or a turned-off link is left out and the rest publish', async () => {
    const w = await world();
    const { relic_id: relicId } = await publishPrivate(
      { path: SOURCE_PATH },
      w.deps
    );
    const expired = await servedLink(w, relicId, {
      statement: { expires_at: Date.now() - 1 },
    });
    const off = await servedLink(w, relicId, { revoked: true });
    const live = await servedLink(w, relicId, {});
    w.state.links.push(expired.json, off.json, live.json);

    const result = await republishPrivate(
      { relic_id: relicId, path: NEXT_PATH },
      w.deps
    );
    expect(result.links.map((entry) => entry.link_id)).toEqual([
      live.json.link_id,
    ]);
    expect(wrappedIds(w)).toContain(live.keyId);
    expect(wrappedIds(w)).not.toContain(expired.keyId);
    expect(wrappedIds(w)).not.toContain(off.keyId);
  });

  test('a link this machine turned off stays off when the service serves it as live', async () => {
    const w = await world();
    const published = await publishPrivateWithLink(
      { path: SOURCE_PATH, link: 'view' },
      w.deps
    );
    const link = published.link;
    if (link === null) throw new Error('no link was made');
    await revokeLink(
      { relic_id: published.relic_id, link_id: link.link_id },
      w.deps
    );

    const result = await republishPrivate(
      { relic_id: published.relic_id, path: NEXT_PATH },
      w.deps
    );
    expect(result.links).toEqual([]);
    expect(wrappedIds(w)).toHaveLength(2);
    const shown = await showPrivateRelic(w.deps, published.relic_id);
    expect(shown.links[0]?.status).toBe('revoked');
    expect(shown.links[0]?.url).toBeUndefined();
  });
});

describe('relic_list shows a link only as the service reports it', () => {
  async function listed(w: World, deps = w.deps) {
    const rows = await listPrivateRelics(deps);
    return rows.flatMap((row) => row.links);
  }

  async function madeLink(w: World) {
    const published = await publishPrivateWithLink(
      { path: SOURCE_PATH, link: 'view' },
      w.deps
    );
    if (published.link === null) throw new Error('no link was made');
    return published.link;
  }

  test('a live link has its URL, and the level the owner set since', async () => {
    const w = await world();
    const link = await madeLink(w);
    const statement: StatementMap['access_level'] = {
      at: Date.now(),
      level: 'comment',
      owner_identity_id: w.owner.identityId,
      relic_id: (w.state.created[0]?.['statement'] as { relic_id: string })
        .relic_id,
      subject_id: link.link_id,
      subject_kind: 'link',
    };
    (w.state.links[0] as Body)['level_statement'] = {
      statement,
      identity_signature: await signed(
        'access_level',
        statement,
        w.owner.keys.sig.privateKey
      ),
    };
    expect(await listed(w)).toMatchObject([
      { status: 'live', level: 'comment', url: link.url },
    ]);
  });

  test('a link turned off in the browser has no URL', async () => {
    const w = await world();
    const link = await madeLink(w);
    (w.state.links[0] as Body)['revoked_at'] = new Date().toISOString();
    const rows = await listed(w);
    expect(rows).toMatchObject([{ link_id: link.link_id, status: 'revoked' }]);
    expect(rows[0]?.url).toBeUndefined();

    w.state.links.length = 0;
    const gone = await listed(w);
    expect(gone[0]?.status).toBe('not_found');
    expect(gone[0]?.url).toBeUndefined();
  });

  test('with the service unreachable the link is unverified, with no URL anywhere', async () => {
    const w = await world();
    const link = await madeLink(w);
    const offline = {
      ...w.deps,
      fetch: (async () => {
        throw new TypeError('network down');
      }) as unknown as typeof globalThis.fetch,
    };
    const rows = await listed(w, offline);
    expect(rows).toMatchObject([{ status: 'unverified' }]);
    expect(rows[0]?.url).toBeUndefined();
    const response = await handleMessage(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'relic_list', arguments: {} },
      },
      offline
    );
    const text = JSON.stringify(response);
    expect(text).toContain('unverified');
    expect(text).not.toContain(new URL(link.url).hash);
  });
});

describe('republishing over another person', () => {
  test('version_moved says what to do, and replace_newer is sent only when asked', async () => {
    const w = await world();
    const { relic_id: relicId } = await publishPrivate(
      { path: SOURCE_PATH },
      w.deps
    );
    w.state.republishRefusal = { code: 'version_moved', current_version: 3 };
    await expect(
      republishPrivate({ relic_id: relicId, path: NEXT_PATH }, w.deps)
    ).rejects.toMatchObject({
      code: 'version_moved',
      problem: {
        current_version: 3,
        next_step: expect.stringContaining('replace_newer: true'),
      },
    });
    expect(w.state.republishes[0]?.['replace_newer']).toBeUndefined();

    w.state.republishRefusal = undefined;
    // The same content as this machine's last version still goes out, because
    // it is no longer what readers see.
    await republishPrivate(
      { relic_id: relicId, path: SOURCE_PATH, replace_newer: true },
      w.deps
    );
    expect(w.state.republishes[1]?.['replace_newer']).toBe(true);
  });
});

describe('a version an editor sealed', () => {
  async function editorWorld() {
    const w = await world();
    const { relic_id: relicId } = await publishPrivate(
      { path: SOURCE_PATH, force_new: true },
      w.deps
    );
    const editor = await makePerson('editor@example.com');
    const key = generateKey();
    const sealedAt = Date.now();
    const seal: StatementMap['seal'] = {
      access_epoch: 0,
      at: sealedAt,
      ciphertext_sha256: 'cd'.repeat(32),
      key_commitment: await keyCommitment({ relicId, version: 2, key }),
      owner_epoch: 0,
      recipient_key_ids: [sha256Hex(w.device.keys.kemPublicKey)],
      relic_id: relicId,
      signer_id: editor.identityId,
      version: 2,
    };
    const wrap = await wrapVersionKey({
      recipientPublicKey: w.device.keys.kemPublicKey,
      relicId,
      version: 2,
      key,
    });
    const answer = async (authority: Body, blocks: Body[] = []) => {
      w.state.keyAnswers.set(2, {
        owner: partyJson(w.owner),
        signer: {
          kind: 'editor',
          editor: {
            identity_id: editor.identityId,
            kem_public_key: editor.kem,
            sig_public_key: editor.sig,
          },
          authority,
          blocks,
        },
        seal: {
          statement: seal,
          signature: await signed('seal', seal, editor.keys.sig.privateKey),
          signer_kind: 'editor',
        },
        wrap: {
          recipient_key_id: wrap.recipientKeyId,
          version: 2,
          enc: wrap.enc,
          ct: wrap.ct,
        },
      });
      const local = await loadPrivatePublishState(relicId);
      return privateVersionKey(w.deps, relicId, local as never, 2);
    };
    const level = async (
      change: Partial<StatementMap['access_level']> = {},
      signWith = w.owner
    ) => {
      const statement: StatementMap['access_level'] = {
        at: sealedAt - 1000,
        level: 'edit',
        owner_identity_id: w.owner.identityId,
        relic_id: relicId,
        subject_id: editor.identityId,
        subject_kind: 'identity',
        ...change,
      };
      return {
        statement,
        identity_signature: await signed(
          'access_level',
          statement,
          signWith.keys.sig.privateKey
        ),
      };
    };
    const block = async (at: number) => {
      const statement: StatementMap['editor_block'] = {
        at,
        identity_id: editor.identityId,
        owner_identity_id: w.owner.identityId,
        relic_id: relicId,
      };
      return {
        statement,
        signature: await signed(
          'editor_block',
          statement,
          w.owner.keys.sig.privateKey
        ),
        signer: { kind: 'identity' },
      };
    };
    const linkAuthority = async (ownerSigned: boolean) => {
      const link = await servedLink(w, relicId, {
        ownerSigned,
        statement: { level: 'edit', at: sealedAt - 2000 },
      });
      const linkKeys = await makePerson('unused@example.com');
      const statement = {
        ...link.json.link.statement,
        sig_public_key: linkKeys.sig,
      };
      const join: StatementMap['link_join'] = {
        at: sealedAt - 500,
        identity_id: editor.identityId,
        link_id: statement.link_id,
        relic_id: relicId,
      };
      return {
        kind: 'link',
        link: {
          statement,
          signature: await signed(
            'link_grant',
            statement,
            (ownerSigned ? w.owner : w.device).keys.sig.privateKey
          ),
          signer_kind: ownerSigned ? 'identity' : 'device',
        },
        join: {
          statement: join,
          link_signature: await signed(
            'link_join',
            join,
            linkKeys.keys.sig.privateKey
          ),
          identity_signature: await signed(
            'link_join',
            join,
            editor.keys.sig.privateKey
          ),
        },
      };
    };
    return { w, key, sealedAt, answer, level, block, linkAuthority };
  }

  test('opens when the owner gave the editor edit, directly or through an edit link', async () => {
    const e = await editorWorld();
    expect(
      await e.answer({ kind: 'identity', level_statement: await e.level() })
    ).toEqual(e.key);
    expect(await e.answer(await e.linkAuthority(true))).toEqual(e.key);
  });

  test('is refused without an owner-signed edit level dated before the seal', async () => {
    const e = await editorWorld();
    const stranger = await makePerson('stranger@example.com');
    for (const levelStatement of [
      await e.level({ level: 'comment' }),
      await e.level({ at: e.sealedAt + 1 }),
      await e.level({ subject_id: 'ab'.repeat(32) }),
      await e.level({ relic_id: '0123456789abcdefghjkmnpqrs' }),
      await e.level({}, stranger),
    ]) {
      await expect(
        e.answer({ kind: 'identity', level_statement: levelStatement })
      ).rejects.toMatchObject({ code: 'seal_signature_invalid' });
    }
    await expect(e.answer(await e.linkAuthority(false))).rejects.toMatchObject({
      code: 'seal_signature_invalid',
    });
  });

  test('is refused after a block, unless added back, and the block is remembered', async () => {
    const e = await editorWorld();
    const identity = {
      kind: 'identity',
      level_statement: await e.level(),
    };
    // Removed after sealing: the earlier version stays readable.
    expect(await e.answer(identity, [await e.block(e.sealedAt + 1)])).toEqual(
      e.key
    );

    const earlier = await editorWorld();
    const before = {
      kind: 'identity',
      level_statement: await earlier.level(),
    };
    await expect(
      earlier.answer(before, [await earlier.block(earlier.sealedAt - 100)])
    ).rejects.toMatchObject({ code: 'seal_signature_invalid' });
    // A service that stops sending the block does not lift it.
    await expect(earlier.answer(before)).rejects.toMatchObject({
      code: 'seal_signature_invalid',
    });
    expect(
      await earlier.answer({
        ...before,
        restored_by: {
          kind: 'access_level',
          ...(await earlier.level({ at: earlier.sealedAt - 50 })),
        },
      })
    ).toEqual(earlier.key);
  });
});
