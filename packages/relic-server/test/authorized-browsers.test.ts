/**
 * Authorized browsers over HTTP (`docs/plans/authorized-browsers` S1): a
 * browser's signature where a passkey assertion goes, removal that takes
 * everything which came from it, and the refusals.
 */

import { beforeEach, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import {
  deriveShareProof,
  encryptedSize,
  encryptRelic,
  generateKey,
  generateRelicId,
  shareVerifierFor,
  type RequestOptionsJSON,
} from '@relic/format';
import {
  attestationChallenge,
  browserFingerprint,
  browserIdOf,
  canonicalJson,
  decodeBase64url,
  deriveLinkSecrets,
  deviceFingerprint,
  deviceIdOf,
  encodeBase64url,
  encryptLinkBundle,
  generateIdentityKeys,
  generateLinkSecret,
  identityFingerprint,
  identityIdOf,
  kemKeyIdOf,
  keyCommitment,
  ownerPublishBodySha256,
  sealLinkEscrow,
  SIGN_CONSENT_BROWSER_ID,
  signStatement,
  statementBytes,
  wrapVersionKey,
  type IdentityKeys,
  type SignatureStatement,
  type SigningRequestStatement,
  verifyLinkGrant,
  type BrowserListRowJSON,
  type DeviceListRowJSON,
} from '@relic/format/private';
import {
  layoutCiphertextSha256,
  markCiphertextSha256,
  signingRequestSha256,
} from '@relic/format/signing';
import { createApp, type RelicApp } from '../src/app.ts';
import type { RelicConfig } from '../src/config.ts';
import { memoryKeyWrapper } from '../src/key-wrap.ts';
import type { OutboundMail } from '../src/mail.ts';
import { MemoryStorage } from '../src/storage.ts';
import { MemoryStore, type BrowserRecord } from '../src/store.ts';
import { fakeAuthenticator } from './fake-authenticator.ts';
import { fakeGcs, storeOn } from './fake-gcs.ts';
import { DAY, NOW, RELIC_ID, relic } from './private-fixtures.ts';

type FakeAuthenticator = Awaited<ReturnType<typeof fakeAuthenticator>>;
type Body = Record<string, unknown>;

const ORIGIN = 'https://relic.example';
const RP = 'relic.example';
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const sha = (value: string | Uint8Array) =>
  createHash('sha256').update(value).digest('hex');
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

/** A store whose next browser or device write runs a hook around it, once. */
class HookStore extends MemoryStore {
  afterPutBrowser: (() => Promise<void>) | undefined;
  afterPutDevice: (() => Promise<void>) | undefined;
  beforeUpdateBrowser: (() => Promise<void>) | undefined;
  afterUpdateBrowser: (() => Promise<void>) | undefined;
  beforeUpdateDevice: (() => Promise<void>) | undefined;
  afterUpdateDevice: (() => Promise<void>) | undefined;

  override async updateBrowser(
    ...args: Parameters<MemoryStore['updateBrowser']>
  ): ReturnType<MemoryStore['updateBrowser']> {
    const before = this.beforeUpdateBrowser;
    this.beforeUpdateBrowser = undefined;
    await before?.();
    const stored = await super.updateBrowser(...args);
    const after = this.afterUpdateBrowser;
    this.afterUpdateBrowser = undefined;
    await after?.();
    return stored;
  }

  override async updateDevice(
    ...args: Parameters<MemoryStore['updateDevice']>
  ): ReturnType<MemoryStore['updateDevice']> {
    const before = this.beforeUpdateDevice;
    this.beforeUpdateDevice = undefined;
    await before?.();
    const stored = await super.updateDevice(...args);
    const after = this.afterUpdateDevice;
    this.afterUpdateDevice = undefined;
    await after?.();
    return stored;
  }

  override async putBrowser(record: BrowserRecord): Promise<boolean> {
    const stored = await super.putBrowser(record);
    const hook = this.afterPutBrowser;
    this.afterPutBrowser = undefined;
    await hook?.();
    return stored;
  }

  override async putDevice(
    record: Parameters<MemoryStore['putDevice']>[0]
  ): ReturnType<MemoryStore['putDevice']> {
    const stored = await super.putDevice(record);
    const hook = this.afterPutDevice;
    this.afterPutDevice = undefined;
    await hook?.();
    return stored;
  }
}

let now = NOW;
let store: HookStore;
let storage: MemoryStorage;
let mails: { email: string; mail: OutboundMail }[];
let app: RelicApp;

function build(config: Partial<RelicConfig>): RelicApp {
  return createApp({
    store,
    storage,
    now: () => now,
    keyWrapper: memoryKeyWrapper(),
    mailer: {
      async send() {},
      async sendMail(email: string, mail: OutboundMail) {
        mails.push({ email, mail });
      },
    },
    config,
  });
}

const ON: Partial<RelicConfig> = {
  authorizedBrowsers: 'all',
  publicCopies: 'all',
  sharingLinks: 'all',
};

beforeEach(() => {
  now = NOW;
  store = new HookStore();
  storage = new MemoryStorage();
  mails = [];
  app = build(ON);
});

interface Answer {
  status: number;
  body: Body;
  cookie: string | undefined;
}

async function send(
  path: string,
  body?: unknown,
  cookie?: string,
  on: RelicApp = app
): Promise<Answer> {
  const headers = new Headers({
    'x-forwarded-for': '198.51.100.30, 130.211.0.1',
  });
  if (cookie !== undefined) headers.set('cookie', cookie);
  if (body !== undefined) {
    headers.set('content-type', 'application/json');
    headers.set('origin', ORIGIN);
  }
  const response = await on.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  );
  const text = await response.text();
  return {
    status: response.status,
    body: text.startsWith('{') ? (JSON.parse(text) as Body) : {},
    cookie: response.headers.get('set-cookie')?.split(';')[0],
  };
}

/** Status and problem code together, so a failure says which refusal came back. */
const outcome = (answer: Answer) => ({
  status: answer.status,
  code: answer.body['code'],
  check: answer.body['browser_check'],
});
const ok = (status = 200) => ({ status, code: undefined, check: undefined });
const refused = (status: number, code: string, check?: string) => ({
  status,
  code,
  check,
});

function signer(keys: IdentityKeys) {
  return async (bytes: Uint8Array) =>
    new Uint8Array(
      await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        keys.sig.privateKey,
        bytes as BufferSource
      )
    );
}

interface Person {
  email: string;
  auth: FakeAuthenticator;
  cookie: string;
  keys: IdentityKeys;
  identityId: string;
}

async function sessionFor(
  email: string,
  via: 'passkey' | 'link'
): Promise<string> {
  const token = encodeBase64url(randomBytes(32));
  await store.putSession({
    tokenHash: sha(token),
    email,
    createdAt: now,
    expiresAt: now + 30 * DAY,
    via,
  });
  return `relic_session=${token}`;
}

type Item = { kind: string; statement: Body };

/** Each statement under the person's identity key, as a browser that opened it signs. */
async function signedBy(keys: IdentityKeys, items: Item[], unsigned = false) {
  return Promise.all(
    items.map(async ({ kind, statement }) => ({
      kind,
      statement,
      identity_signature: unsigned
        ? ''
        : await signStatement(
            signer(keys),
            statementBytes(kind as never, statement as never)
          ),
    }))
  );
}

async function challengeFor(nonce: string, items: Item[]): Promise<string> {
  return encodeBase64url(
    await attestationChallenge(
      decodeBase64url(nonce),
      items.map((item) =>
        statementBytes(item.kind as never, item.statement as never)
      )
    )
  );
}

async function passkeyBundle(
  who: Person,
  purpose: string,
  items: Item[],
  relicId?: string
): Promise<Body> {
  const issued = await send(
    '/api/attest/nonce',
    { purpose, ...(relicId === undefined ? {} : { relic_id: relicId }) },
    who.cookie
  );
  expect(outcome(issued)).toEqual(ok());
  const nonce = issued.body['nonce'] as string;
  const assertion = await who.auth.assert(
    {
      challenge: await challengeFor(nonce, items),
      rpId: RP,
      userVerification: 'required',
      allowCredentials: [{ type: 'public-key', id: who.auth.credentialId }],
    } as RequestOptionsJSON,
    ORIGIN
  );
  const { clientExtensionResults: _prf, ...credential } =
    assertion as unknown as Body;
  return {
    nonce,
    statements: await signedBy(who.keys, items),
    credential,
  };
}

async function register(email: string): Promise<Person> {
  const auth = await fakeAuthenticator({ hasPrf: true });
  await auth.register(
    {
      challenge: encodeBase64url(randomBytes(32)),
      rp: { id: RP, name: 'Relik' },
      user: { id: 'dXNlcg', name: email, displayName: email },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      extensions: { prf: {} },
    } as never,
    ORIGIN
  );
  await store.createPasskeys({
    email,
    userHandle: 'dXNlcg',
    credentials: [
      {
        credentialId: auth.credentialId,
        publicKeyJwk: auth.publicJwk,
        alg: -7,
        signCount: 0,
        createdAt: now,
      },
    ],
  });
  const keys = await generateIdentityKeys();
  const who: Person = {
    email,
    auth,
    cookie: await sessionFor(email, 'passkey'),
    keys,
    identityId: await identityIdOf(keys.kemPublicKey, keys.sigPublicKey),
  };
  const attestation = await passkeyBundle(who, 'identity_register', [
    {
      kind: 'identity_register',
      statement: {
        at: now,
        email,
        identity_id: who.identityId,
        kem_public_key: encodeBase64url(keys.kemPublicKey),
        replaces: null,
        sig_public_key: encodeBase64url(keys.sigPublicKey),
      },
    },
  ]);
  const created = await send(
    '/api/identity',
    {
      attestation,
      encrypted_bundle: b64(randomBytes(64)),
      replace: false,
    },
    who.cookie
  );
  expect(outcome(created)).toEqual(ok(201));
  return who;
}

interface Browser {
  owner: Person;
  keys: IdentityKeys;
  id: string;
  label: string;
  sealed: string;
  cookie: string;
}

async function enroll(
  owner: Person,
  label: string
): Promise<{ browser: Browser; enrollmentId: string }> {
  const keys = await generateIdentityKeys();
  const id = await browserIdOf(keys.kemPublicKey, keys.sigPublicKey);
  const statement = { at: now, browser_id: id, label };
  const enrolled = await send('/api/browsers/enrollments', {
    kem_public_key: encodeBase64url(keys.kemPublicKey),
    sig_public_key: encodeBase64url(keys.sigPublicKey),
    label,
    proof: {
      statement,
      signature: await signStatement(
        signer(keys),
        statementBytes('browser_enroll', statement)
      ),
    },
  });
  expect(outcome(enrolled)).toEqual(ok(201));
  return {
    browser: {
      owner,
      keys,
      id,
      label,
      sealed: b64(randomBytes(96)),
      cookie: '',
    },
    enrollmentId: String(enrolled.body['enrollment_id']),
  };
}

async function certItem(browser: Browser): Promise<Item> {
  return {
    kind: 'browser_cert',
    statement: {
      at: now,
      browser_fingerprint: await browserFingerprint(browser.id),
      browser_id: browser.id,
      kem_public_key: encodeBase64url(browser.keys.kemPublicKey),
      label: browser.label,
      owner_identity_id: browser.owner.identityId,
      sig_public_key: encodeBase64url(browser.keys.sigPublicKey),
    },
  };
}

async function assertion(
  browser: Browser,
  purpose: string,
  challenge: string
): Promise<Body> {
  const statement = {
    at: now,
    browser_id: browser.id,
    challenge,
    identity_id: browser.owner.identityId,
    origin: ORIGIN,
    purpose,
  };
  return {
    browser_id: browser.id,
    statement,
    signature: await signStatement(
      signer(browser.keys),
      statementBytes('browser_assertion', statement as never)
    ),
  };
}

/** A browser's evidence over `items`, on a nonce from its own session. */
async function browserBundle(
  browser: Browser,
  purpose: string,
  items: Item[],
  relicId?: string
): Promise<Body> {
  const issued = await send(
    '/api/attest/nonce',
    { purpose, ...(relicId === undefined ? {} : { relic_id: relicId }) },
    browser.cookie
  );
  expect(outcome(issued)).toEqual(ok());
  expect(issued.body['public_key']).toBeNull();
  expect(issued.body['browser']).toEqual({ browser_id: browser.id });
  const nonce = issued.body['nonce'] as string;
  return {
    nonce,
    statements: await signedBy(browser.owner.keys, items),
    browser: await assertion(
      browser,
      purpose,
      await challengeFor(nonce, items)
    ),
  };
}

async function signIn(browser: Browser, on: RelicApp = app): Promise<Answer> {
  const options = await send(
    '/api/auth/browser/options',
    { browser_id: browser.id },
    undefined,
    on
  );
  expect(outcome(options)).toEqual(ok());
  return send(
    '/api/auth/browser',
    {
      assertion: await assertion(
        browser,
        'sign_in',
        options.body['challenge'] as string
      ),
    },
    undefined,
    on
  );
}

/** Approves an enrolled browser with the passkey or with another browser. */
async function approve(
  enrolled: { browser: Browser; enrollmentId: string },
  by?: Browser
): Promise<Answer> {
  const { browser, enrollmentId } = enrolled;
  const items = [await certItem(browser)];
  return send(
    `/api/browsers/enrollments/${enrollmentId}/approve`,
    {
      sealed_bundle: browser.sealed,
      attestation:
        by === undefined
          ? await passkeyBundle(browser.owner, 'browser_approve', items)
          : await browserBundle(by, 'browser_approve', items),
    },
    by?.cookie ?? browser.owner.cookie
  );
}

/** Enrolled, approved and signed in. */
async function authorize(
  owner: Person,
  label: string,
  by?: Browser
): Promise<Browser> {
  const enrolled = await enroll(owner, label);
  expect(outcome(await approve(enrolled, by))).toEqual(ok());
  const signedIn = await signIn(enrolled.browser);
  expect(outcome(signedIn)).toEqual(ok());
  enrolled.browser.cookie = signedIn.cookie as string;
  return enrolled.browser;
}

function deviceRevocation(owner: Person, deviceId: string) {
  return {
    kind: 'device_revocation',
    statement: {
      at: now,
      device_id: deviceId,
      owner_identity_id: owner.identityId,
    },
  };
}

async function rows<T>(owner: Person, path: string, key: string): Promise<T[]> {
  const answer = await send(path, undefined, owner.cookie);
  expect(outcome(answer)).toEqual(ok());
  return answer.body[key] as T[];
}

async function browserRow(
  owner: Person,
  id: string
): Promise<BrowserListRowJSON | undefined> {
  const listed = await rows<BrowserListRowJSON>(
    owner,
    '/api/browsers',
    'browsers'
  );
  return listed.find((row) => row.browser_id === id);
}

async function deviceRowOf(
  owner: Person,
  id: string
): Promise<DeviceListRowJSON> {
  const listed = await rows<DeviceListRowJSON>(
    owner,
    '/api/devices',
    'devices'
  );
  return listed.find((row) => row.device_id === id) as DeviceListRowJSON;
}

/**
 * Removes a browser as the dashboard does: one tap signs the removal and the
 * revocation of every machine the list says it takes, unless told otherwise.
 */
async function removeBrowser(
  owner: Person,
  id: string,
  machines?: readonly string[]
): Promise<Answer> {
  const revoked =
    machines ?? (await browserRow(owner, id))?.removal_cascade.device_ids ?? [];
  return send(
    `/api/browsers/${id}/revoke`,
    {
      attestation: await passkeyBundle(owner, 'browser_revoke', [
        {
          kind: 'browser_revocation',
          statement: {
            at: now,
            browser_id: id,
            owner_identity_id: owner.identityId,
          },
        },
        ...revoked.map((deviceId) => deviceRevocation(owner, deviceId)),
      ]),
    },
    owner.cookie
  );
}

async function revokeMachine(
  owner: Person,
  id: string,
  also: readonly string[] = []
): Promise<Answer> {
  return send(
    `/api/devices/${id}/revoke`,
    {
      attestation: await passkeyBundle(owner, 'device_revoke', [
        deviceRevocation(owner, id),
        ...also.map((deviceId) => deviceRevocation(owner, deviceId)),
      ]),
    },
    owner.cookie
  );
}

/** A comment link signed by a machine, checked against the owner's rows. */
async function machineLink(owner: Person, machine: Machine, at: number) {
  const link = await generateIdentityKeys();
  const statement = {
    at,
    expires_at: null,
    kem_public_key: encodeBase64url(link.kemPublicKey),
    level: 'comment' as const,
    link_id: 'a'.repeat(64),
    owner_identity_id: owner.identityId,
    relic_id: RELIC_ID,
    sig_public_key: encodeBase64url(link.sigPublicKey),
    signer_id: machine.id,
    versions: [1],
  };
  const signature = await signStatement(
    signer(machine.keys),
    statementBytes('link_grant', statement)
  );
  return async () =>
    verifyLinkGrant({
      owner: {
        identityId: owner.identityId,
        kemPublicKey: owner.keys.kemPublicKey,
        sigPublicKey: owner.keys.sigPublicKey,
      },
      relicId: RELIC_ID,
      linkId: statement.link_id,
      now,
      grant: {
        statement,
        signature,
        signer: {
          kind: 'device',
          device: await deviceRowOf(owner, machine.id),
        },
      },
    });
}

interface Machine {
  keys: IdentityKeys;
  id: string;
}

/** Enrolls a machine and has the owner approve it, by passkey or by a browser. */
async function certifyDevice(
  owner: Person,
  by?: Browser
): Promise<{ machine: Machine; approved: Answer }> {
  const keys = await generateIdentityKeys();
  const id = await deviceIdOf(keys.kemPublicKey, keys.sigPublicKey);
  const label = 'laptop';
  const proof = { at: now, device_id: id, label };
  const enrolled = await send('/api/devices/enrollments', {
    kem_public_key: encodeBase64url(keys.kemPublicKey),
    sig_public_key: encodeBase64url(keys.sigPublicKey),
    label,
    backend: 'file',
    proof: {
      statement: proof,
      signature: await signStatement(
        signer(keys),
        statementBytes('device_enroll', proof)
      ),
    },
  });
  expect(outcome(enrolled)).toEqual(ok(201));
  const items = [
    {
      kind: 'device_cert',
      statement: {
        at: now,
        device_fingerprint_typed: await deviceFingerprint(id),
        device_id: id,
        kem_public_key: encodeBase64url(keys.kemPublicKey),
        label,
        not_after: now + 365 * DAY,
        owner_identity_id: owner.identityId,
        sig_public_key: encodeBase64url(keys.sigPublicKey),
      },
    },
  ];
  const approved = await send(
    `/api/devices/enrollments/${String(enrolled.body['enrollment_id'])}/approve`,
    {
      attestation:
        by === undefined
          ? await passkeyBundle(owner, 'device_approve', items)
          : await browserBundle(by, 'device_approve', items),
    },
    by?.cookie ?? owner.cookie
  );
  return { machine: { keys, id }, approved };
}

async function setAuthority(
  owner: Person,
  deviceId: string,
  allow: boolean,
  by?: Browser,
  on: RelicApp = app
): Promise<Answer> {
  const items = [
    {
      kind: 'device_authority',
      statement: {
        at: now,
        authorize_browsers: allow,
        device_id: deviceId,
        owner_identity_id: owner.identityId,
      },
    },
  ];
  return send(
    `/api/devices/${deviceId}/browser-authority`,
    {
      attestation:
        by === undefined
          ? await passkeyBundle(owner, 'device_authority', items)
          : await browserBundle(by, 'device_authority', items),
      sealed_bundle: allow ? b64(randomBytes(96)) : null,
    },
    by?.cookie ?? owner.cookie,
    on
  );
}

/** A device-signed POST. */
async function asMachine(
  machine: Machine,
  path: string,
  body: Body,
  on: RelicApp = app
): Promise<Answer> {
  const nonce = b64(randomBytes(32));
  const signature = await signStatement(
    signer(machine.keys),
    statementBytes('device_request', {
      at: now,
      body_sha256: sha(canonicalJson(body)),
      device_id: machine.id,
      method: 'POST',
      nonce,
      path,
    } as never)
  );
  return send(
    path,
    {
      ...body,
      device_auth: { device_id: machine.id, nonce, at: now, signature },
    },
    undefined,
    on
  );
}

async function machineApproves(
  machine: Machine,
  enrolled: { browser: Browser; enrollmentId: string },
  on: RelicApp = app
): Promise<Answer> {
  const { browser, enrollmentId } = enrolled;
  const [signed] = await signedBy(browser.owner.keys, [
    await certItem(browser),
  ]);
  return asMachine(
    machine,
    `/api/browsers/enrollments/${enrollmentId}/approve`,
    {
      sealed_bundle: browser.sealed,
      cert: {
        statement: signed!.statement,
        identity_signature: signed!.identity_signature,
      },
      device_id: machine.id,
    },
    on
  );
}

/** A machine that already holds authority approves a new browser, which signs in. */
async function authorizeByMachine(
  owner: Person,
  machine: Machine,
  label: string
): Promise<Browser> {
  const enrolled = await enroll(owner, label);
  expect(outcome(await machineApproves(machine, enrolled))).toEqual(ok());
  const signedIn = await signIn(enrolled.browser);
  expect(outcome(signedIn)).toEqual(ok());
  enrolled.browser.cookie = signedIn.cookie as string;
  return enrolled.browser;
}

const context = (machine: Machine) =>
  asMachine(machine, `/api/devices/${machine.id}/context`, {});
const openAuthority = (machine: Machine, on: RelicApp = app) =>
  asMachine(
    machine,
    `/api/devices/${machine.id}/browser-authority/open`,
    {},
    on
  );

/** A relik the owner holds, readable by link with `shareProof`. */
async function linkRelic(owner: Person) {
  const id = generateRelicId();
  const bytes = randomBytes(40);
  storage.put(id, bytes);
  const proof = await deriveShareProof(generateKey());
  const digest = (await storage.digest(id)) as string;
  await store.putRelic(
    relic({
      id,
      ownerIdentityId: owner.identityId,
      publishedAt: NOW,
      shareVerifier: await shareVerifierFor(proof),
      versionDigests: { '1': digest },
      decisionsOpen: true,
    })
  );
  return { id, digest, shareProof: b64(proof) };
}

describe("a browser's signature stands where a passkey's would", () => {
  test('sign-in, identity settings and recovery, machines, browsers and settings', async () => {
    const owner = await register('owner@example.com');
    const browser = await authorize(owner, 'Tern');
    expect(mails.at(-1)?.mail.text).toContain('"Tern"');
    expect(mails.at(-1)?.mail.text).toContain('Allowed by: a passkey.');
    expect(mails.at(-1)?.mail.text).toContain(`${ORIGIN}/dashboard#browsers`);

    expect(
      (await send('/api/auth/session', undefined, browser.cookie)).body
    ).toEqual({ email: owner.email, browser_id: browser.id });
    const state = await send('/api/identity', undefined, browser.cookie);
    expect(state.body['browser_auth']).toBe(true);
    expect(state.body['browser']).toMatchObject({
      browser_id: browser.id,
      sealed_bundle: browser.sealed,
    });
    expect(
      (await send('/api/identity', undefined, owner.cookie)).body['browser']
    ).toBeNull();

    const call = async (
      path: string,
      purpose: string,
      items: Item[],
      relicId?: string
    ) =>
      send(
        path,
        {
          attestation: await browserBundle(browser, purpose, items, relicId),
        },
        browser.cookie
      );
    const base = { at: now, owner_identity_id: owner.identityId };

    expect(
      outcome(
        await call('/api/identity/settings', 'identity_settings', [
          {
            kind: 'identity_settings',
            statement: {
              at: now,
              access_log_retention_days: 2190,
              identity_id: owner.identityId,
            },
          },
        ])
      )
    ).toEqual(ok());

    expect(
      outcome(
        await call('/api/identity/recovery', 'recovery_designate', [
          {
            kind: 'recovery_designation',
            statement: {
              ...base,
              fingerprint_typed: null,
              recovery_email: null,
              recovery_identity_id: null,
            },
          },
        ])
      )
    ).toEqual(ok());

    const own = await linkRelic(owner);
    expect(
      outcome(
        await call(
          `/api/relics/${own.id}/settings`,
          'relic_settings',
          [
            {
              kind: 'relic_settings',
              statement: {
                ...base,
                comments: true,
                decisions: true,
                lifetime: 'keep',
                notifications: true,
                relic_id: own.id,
                signing: true,
                suggestions: true,
              },
            },
          ],
          own.id
        )
      )
    ).toEqual(ok());

    // Machines: approve, grant authority, take it back, revoke.
    const { machine, approved } = await certifyDevice(owner, browser);
    expect(outcome(approved)).toEqual(ok());
    expect(
      outcome(await setAuthority(owner, machine.id, true, browser))
    ).toEqual(ok());
    expect(mails.at(-1)?.mail.subject).toContain('machine can now authorize');
    expect(mails.at(-1)?.mail.text).toContain(
      'Allowed by: the authorized browser "Tern".'
    );
    const rows = await send('/api/devices', undefined, browser.cookie);
    expect(rows.body['devices']).toMatchObject([
      { authorizes_browsers: true, approved_by_browser: browser.id },
    ]);
    expect((await context(machine)).body['browser_authority']).toBe(true);
    expect((await openAuthority(machine)).body['identity_id']).toBe(
      owner.identityId
    );
    expect(
      outcome(await setAuthority(owner, machine.id, false, browser))
    ).toEqual(ok());
    expect(outcome(await openAuthority(machine))).toEqual(
      refused(403, 'browser_authority_required')
    );
    expect(
      outcome(
        await call(`/api/devices/${machine.id}/revoke`, 'device_revoke', [
          {
            kind: 'device_revocation',
            statement: { ...base, device_id: machine.id },
          },
        ])
      )
    ).toEqual(ok());

    // Another browser, approved and removed by this one.
    const second = await authorize(owner, 'Kiosk', browser);
    const listed = await send('/api/browsers', undefined, browser.cookie);
    const rowsById = Object.fromEntries(
      (listed.body['browsers'] as Body[]).map((row) => [row['browser_id'], row])
    );
    expect(Object.keys(rowsById).sort()).toEqual(
      [browser.id, second.id].sort()
    );
    expect(rowsById[browser.id]).toMatchObject({
      authorized_by: { kind: 'passkey' },
    });
    expect(rowsById[second.id]).toMatchObject({
      authorized_by: { kind: 'browser', browser_id: browser.id },
      revoked_at: null,
    });
    expect(JSON.stringify(listed.body)).not.toContain(second.sealed);
    const removed = await call(
      `/api/browsers/${second.id}/revoke`,
      'browser_revoke',
      [
        {
          kind: 'browser_revocation',
          statement: { ...base, browser_id: second.id },
        },
      ]
    );
    expect(removed.body['revoked_at']).not.toBeNull();

    // The relik goes too.
    expect(
      outcome(
        await call(
          `/api/relics/${own.id}/delete`,
          'delete',
          [
            {
              kind: 'delete',
              statement: { ...base, relic_id: own.id, versions: 'all' },
            },
          ],
          own.id
        )
      )
    ).toEqual(ok());
  });

  test('decisions and document signing on a link relik', async () => {
    const owner = await register('owner@example.com');
    const browser = await authorize(owner, 'Tern');
    const own = await linkRelic(owner);
    const root = `/api/relics/${own.id}`;

    const options = await send(
      `${root}/decisions/options`,
      { verdict: 'approve', version: 1, share_proof: own.shareProof },
      browser.cookie
    );
    expect(outcome(options)).toEqual(ok());
    expect(options.body['public_key']).toBeNull();
    const { challenge } = options.body['browser'] as { challenge: string };
    const decision = {
      verdict: 'approve',
      version: 1,
      version_digest: own.digest,
      share_proof: own.shareProof,
      browser: await assertion(browser, 'decide', challenge),
    };
    const decided = await send(`${root}/decisions`, decision, browser.cookie);
    expect(outcome(decided)).toEqual(ok(201));
    expect(decided.body['confirmed_by']).toBe('authorized_browser');
    expect(
      outcome(await send(`${root}/decisions`, decision, browser.cookie))
    ).toEqual(refused(400, 'invalid_browser', 'nonce'));
    const listed = await send(
      `${root}/decisions/list`,
      { share_proof: own.shareProof, evidence: 2 },
      browser.cookie
    );
    expect(listed.body['decisions']).toMatchObject([
      { confirmed_by: 'authorized_browser' },
    ]);
    // A client that cannot say it was a browser is told to upgrade, not given
    // the verdict as a passkey's.
    const legacy = await send(
      `${root}/decisions/list`,
      { share_proof: own.shareProof },
      browser.cookie
    );
    expect(outcome(legacy)).toEqual(refused(409, 'client_outdated'));
    expect(legacy.body['detail']).toContain('authorized browser');
    expect(legacy.body['decisions']).toBeUndefined();

    const requestSigning = async () => {
      const layout = b64(randomBytes(64));
      const statement = {
        at: now,
        ciphertext_sha256: own.digest,
        consent: 'relic/sign-consent/v1',
        content_mac: 'f'.repeat(64),
        layout_sha256: layoutCiphertextSha256(layout),
        order: 'parallel',
        owner_identity_id: owner.identityId,
        relic_id: own.id,
        request_id: b64(randomBytes(16)),
        require_opened: false,
        signer_id: owner.identityId,
        signers: [{ email: owner.email, identity_id: null }],
        version: 1,
      } as SigningRequestStatement;
      const created = await send(
        `${root}/signing/requests`,
        {
          attestation: await browserBundle(
            browser,
            'signing_request',
            [{ kind: 'signing_request', statement: { ...statement } }],
            own.id
          ),
          layout_ciphertext: layout,
        },
        browser.cookie
      );
      expect(outcome(created)).toEqual(ok(201));
      return statement;
    };

    const cancelled = await requestSigning();
    const cancel = await send(
      `${root}/signing/cancel`,
      {
        attestation: await browserBundle(
          browser,
          'signing_cancel',
          [
            {
              kind: 'signing_cancel',
              statement: {
                at: now,
                owner_identity_id: owner.identityId,
                relic_id: own.id,
                request_id: cancelled.request_id,
                signer_id: owner.identityId,
              },
            },
          ],
          own.id
        ),
      },
      browser.cookie
    );
    expect(outcome(cancel)).toEqual(ok());

    const request = await requestSigning();
    const signing = await send(
      `${root}/signing/options`,
      { request_id: request.request_id, share_proof: own.shareProof },
      browser.cookie
    );
    expect(outcome(signing)).toEqual(ok());
    const mark = b64(randomBytes(64));
    const signature = {
      at: now,
      ciphertext_sha256: own.digest,
      consent: SIGN_CONSENT_BROWSER_ID,
      content_mac: request.content_mac,
      mark_sha256: markCiphertextSha256(mark),
      opened_receipt_sha256: null,
      relic_id: own.id,
      request_id: request.request_id,
      request_sha256: signingRequestSha256(request),
      signer_email: owner.email,
      signer_identity_id: null,
      signer_index: 0,
      version: 1,
    } satisfies SignatureStatement;
    const items = [{ kind: 'signature', statement: { ...signature } }];
    const nonce = signing.body['nonce'] as string;
    const signed = await send(
      `${root}/signing/signatures`,
      {
        request_id: request.request_id,
        share_proof: own.shareProof,
        mark_ciphertext: mark,
        attestation: {
          nonce,
          statements: await signedBy(owner.keys, items, true),
          browser: await assertion(
            browser,
            'sign',
            await challengeFor(nonce, items)
          ),
        },
      },
      browser.cookie
    );
    expect(signed.status).toBeLessThan(300);
  });

  test('grants, levels, edit links, revocation, access requests, publishing and public copies', async () => {
    const owner = await register('owner@example.com');
    const browser = await authorize(owner, 'Tern');
    const reader = await register('reader@example.com');
    const theirs = await authorize(reader, 'Phone');

    // A private relik, published and sealed by one of the owner's machines.
    const { machine } = await certifyDevice(owner);
    const content = randomBytes(64);
    const challenge = await send('/api/challenge', {});
    const publishNonce = challenge.body['challenge_nonce'] as string;
    const granted = await send('/api/grant', {
      challenge_nonce: publishNonce,
      relic_id: RELIC_ID,
      renderer_class: 'markdown',
      publishing_client: 'relic-test/1',
      access: 'private',
      declared_size_bytes: content.byteLength,
      declared_ciphertext_bytes: encryptedSize(content.byteLength),
      device_auth: {
        device_id: machine.id,
        nonce: publishNonce,
        at: now,
        signature: await signStatement(
          signer(machine.keys),
          statementBytes('private_publish', {
            at: now,
            challenge_nonce: publishNonce,
            device_id: machine.id,
            relic_id: RELIC_ID,
            ttl_days: null,
          } as never)
        ),
      },
    });
    expect(outcome(granted)).toEqual(ok());
    storage.put(RELIC_ID, content);
    const versionKey = randomBytes(16);
    const identity = (await store.getIdentity(owner.identityId))!;
    const wrapFor = async (kemPublicKey: Uint8Array) => {
      const wrapped = await wrapVersionKey({
        relicId: RELIC_ID,
        version: 1,
        key: versionKey,
        recipientPublicKey: kemPublicKey,
      });
      return {
        version: 1,
        recipient_key_id: wrapped.recipientKeyId,
        enc: wrapped.enc,
        ct: wrapped.ct,
      };
    };
    const seal = {
      access_epoch: 0,
      at: now,
      ciphertext_sha256: sha(content),
      key_commitment: await keyCommitment({
        relicId: RELIC_ID,
        version: 1,
        key: versionKey,
      }),
      owner_epoch: identity.recipientsEpoch,
      recipient_key_ids: [
        identity.kemKeyId,
        hex(await kemKeyIdOf(machine.keys.kemPublicKey)),
      ].sort(),
      relic_id: RELIC_ID,
      signer_id: machine.id,
      version: 1,
    };
    const sealed = await send(`/api/relics/${RELIC_ID}/complete`, {
      seal: {
        statement: seal,
        signature: await signStatement(
          signer(machine.keys),
          statementBytes('seal', seal as never)
        ),
        signer_kind: 'device',
      },
      wraps: [
        await wrapFor(owner.keys.kemPublicKey),
        await wrapFor(machine.keys.kemPublicKey),
      ],
    });
    expect(outcome(sealed)).toEqual(ok());

    const root = `/api/relics/${RELIC_ID}`;
    const base = {
      at: now,
      owner_identity_id: owner.identityId,
      relic_id: RELIC_ID,
    };

    const asked = await send(
      `${root}/requests`,
      {
        attestation: await browserBundle(
          theirs,
          'access_request',
          [
            {
              kind: 'access_request',
              statement: {
                at: now,
                relic_id: RELIC_ID,
                requester_identity_id: reader.identityId,
              },
            },
          ],
          RELIC_ID
        ),
      },
      theirs.cookie
    );
    expect(outcome(asked)).toEqual(ok(201));

    const owned = async (
      path: string,
      purpose: string,
      items: Item[],
      extra: Body = {}
    ) =>
      send(
        `${root}${path}`,
        {
          attestation: await browserBundle(browser, purpose, items, RELIC_ID),
          ...extra,
        },
        browser.cookie
      );

    expect(
      outcome(
        await owned(
          '/grants',
          'grant',
          [
            {
              kind: 'grant',
              statement: {
                ...base,
                fingerprint_typed: await identityFingerprint(
                  reader.identityId,
                  reader.email
                ),
                grantee_email: reader.email,
                grantee_identity_id: reader.identityId,
                versions: [1],
              },
            },
          ],
          { wraps: [await wrapFor(reader.keys.kemPublicKey)] }
        )
      )
    ).toEqual(ok(201));

    expect(
      outcome(
        await owned('/levels', 'access_level', [
          {
            kind: 'access_level',
            statement: {
              ...base,
              level: 'view',
              subject_id: reader.identityId,
              subject_kind: 'identity',
            },
          },
        ])
      )
    ).toEqual(ok());

    // An edit link: the one link the owner must attest.
    const secret = generateLinkSecret();
    const secrets = await deriveLinkSecrets(secret, RELIC_ID);
    const linkKeys = await generateIdentityKeys();
    const linkStatement = {
      ...base,
      expires_at: null,
      kem_public_key: encodeBase64url(linkKeys.kemPublicKey),
      level: 'edit',
      link_id: secrets.linkId,
      sig_public_key: encodeBase64url(linkKeys.sigPublicKey),
      signer_id: owner.identityId,
      versions: [1],
    };
    expect(
      outcome(
        await owned(
          '/links',
          'link_edit',
          [{ kind: 'link_grant', statement: linkStatement }],
          {
            statement: linkStatement,
            signature: await signStatement(
              signer(owner.keys),
              statementBytes('link_grant', linkStatement as never)
            ),
            signer_kind: 'identity',
            link_verifier: secrets.linkVerifier,
            encrypted_bundle: await encryptLinkBundle({
              relicId: RELIC_ID,
              linkId: secrets.linkId,
              ownerIdentityId: owner.identityId,
              kek: secrets.linkKek,
              keys: linkKeys,
            }),
            escrow: await sealLinkEscrow({
              secret,
              relicId: RELIC_ID,
              ownerKemPublicKey: owner.keys.kemPublicKey,
            }),
            wraps: [await wrapFor(linkKeys.kemPublicKey)],
          }
        )
      )
    ).toEqual(ok(201));

    expect(
      outcome(
        await owned(
          '/revocations',
          'revoke',
          [
            {
              kind: 'revocation',
              statement: {
                ...base,
                grantee_identity_id: reader.identityId,
              },
            },
            {
              kind: 'republish',
              statement: {
                ...base,
                previous_version: 1,
                reason: 'rekey',
              },
            },
          ],
          {
            renderer_class: 'markdown',
            declared_size_bytes: 64,
            declared_ciphertext_bytes: encryptedSize(64),
          }
        )
      )
    ).toEqual(ok());

    // Publishing from the browser itself.
    const publishId = generateRelicId();
    const next = await send('/api/challenge', {});
    const publish = {
      challenge_nonce: next.body['challenge_nonce'],
      relic_id: publishId,
      renderer_class: 'code',
      publishing_client: 'relik-web',
      declared_size_bytes: 20,
      declared_ciphertext_bytes: encryptedSize(20),
      access: 'private',
      ttl_days: 7,
    };
    const published = await send(
      '/api/grant',
      {
        ...publish,
        owner_attestation: await browserBundle(
          browser,
          'owner_publish',
          [
            {
              kind: 'owner_publish',
              statement: {
                at: now,
                owner_identity_id: owner.identityId,
                relic_id: publishId,
                challenge_nonce: publish.challenge_nonce,
                body_sha256: await ownerPublishBodySha256(publish),
              },
            },
          ],
          publishId
        ),
      },
      browser.cookie
    );
    expect(outcome(published)).toEqual(ok());

    // A public copy of a link relik, then its indexing setting.
    const origin = await linkRelic(owner);
    const copyId = generateRelicId();
    const key = new Uint8Array(randomBytes(16));
    const plaintext = new Uint8Array(randomBytes(100));
    const ciphertext = await encryptRelic({
      content: plaintext,
      filename: 'a.bin',
      mimetype: 'application/octet-stream',
      key,
    });
    const copy = {
      copy_id: copyId,
      version: 1,
      renderer_class: 'binary',
      declared_size_bytes: plaintext.length,
      declared_ciphertext_bytes: ciphertext.length,
      ciphertext_sha256: sha(ciphertext),
      key_commitment: await keyCommitment({
        relicId: copyId,
        version: 1,
        key,
      }),
      title: null,
      indexed: false,
      cover: null,
    };
    const created = await send(
      `/api/relics/${origin.id}/public-copies`,
      {
        ...copy,
        attestation: await browserBundle(
          browser,
          'public_copy',
          [
            {
              kind: 'public_copy',
              statement: {
                at: now,
                body_sha256: await ownerPublishBodySha256(copy, 'attestation'),
                ciphertext_sha256: copy.ciphertext_sha256,
                copy_id: copyId,
                key_commitment: copy.key_commitment,
                owner_identity_id: owner.identityId,
                relic_id: origin.id,
                version: 1,
              },
            },
          ],
          origin.id
        ),
      },
      browser.cookie
    );
    expect(outcome(created)).toEqual(ok(201));
    storage.put(copyId, ciphertext);
    expect(
      outcome(
        await send(
          `/api/relics/${copyId}/complete`,
          {
            copy_token: created.body['copy_token'],
            key: encodeBase64url(key),
          },
          browser.cookie
        )
      )
    ).toEqual(ok());
    const indexed = await send(
      `/api/relics/${copyId}/public-settings`,
      {
        attestation: await browserBundle(
          browser,
          'public_copy_settings',
          [
            {
              kind: 'public_copy_settings',
              statement: {
                at: now,
                indexed: true,
                owner_identity_id: owner.identityId,
                relic_id: copyId,
              },
            },
          ],
          copyId
        ),
      },
      browser.cookie
    );
    expect(indexed.body).toEqual({ indexed: true });
  });
});

describe('removal', () => {
  test('the removed browser is refused on every former session site, and by its key', async () => {
    const owner = await register('owner@example.com');
    const browser = await authorize(owner, 'Tern');
    const own = await linkRelic(owner);
    const open = generateRelicId();
    storage.put(open, randomBytes(40));
    await store.putRelic(relic({ id: open, publishedAt: NOW }));

    const sites: Record<string, () => Promise<Answer>> = {
      session: () => send('/api/devices', undefined, browser.cookie),
      share: () =>
        send(
          `/api/relics/${own.id}/share`,
          { emails: ['friend@example.com'], share_proof: own.shareProof },
          browser.cookie
        ),
      comment: () =>
        send(
          `/api/relics/${open}/comments`,
          { ciphertext: 'YWJjZA' },
          browser.cookie
        ),
      me: () => send('/api/auth/session', undefined, browser.cookie),
      mine: () => send('/api/auth/relics', undefined, browser.cookie),
      decide: () =>
        send(
          `/api/relics/${own.id}/decisions/options`,
          { verdict: 'approve', version: 1, share_proof: own.shareProof },
          browser.cookie
        ),
      passkeyOptions: () =>
        send('/api/auth/passkeys/options', {}, browser.cookie),
      passkeyAdd: () =>
        send('/api/auth/passkeys', { credential: {} }, browser.cookie),
    };
    const before: Record<string, boolean> = {};
    for (const [name, call] of Object.entries(sites)) {
      const answer = await call();
      before[name] =
        name === 'me'
          ? answer.body['email'] === owner.email
          : !['sign_in_required', 'invalid_session'].includes(
              String(answer.body['code'])
            );
    }
    expect(Object.values(before)).toEqual(Array(8).fill(true));

    expect(outcome(await removeBrowser(owner, browser.id))).toEqual(ok());
    expect((await store.getBrowser(browser.id))?.sealedBundle).toBeUndefined();

    const after: Record<string, unknown> = {};
    for (const [name, call] of Object.entries(sites)) {
      const answer = await call();
      after[name] = name === 'me' ? answer.body['email'] : answer.body['code'];
    }
    expect(after).toEqual({
      session: 'sign_in_required',
      share: 'invalid_session',
      comment: expect.stringMatching(/sign_in_required|invalid_session/),
      me: null,
      mine: 'invalid_session',
      decide: 'sign_in_required',
      passkeyOptions: 'sign_in_required',
      passkeyAdd: 'sign_in_required',
    });
    expect(outcome(await signIn(browser))).toEqual(
      refused(401, 'browser_revoked')
    );
  });

  test('takes every browser and machine that came from it, to the end of the chain', async () => {
    const owner = await register('owner@example.com');
    const bad = await authorize(owner, 'bad');
    const child = await authorize(owner, 'child', bad);
    const grandchild = await authorize(owner, 'grandchild', child);
    const bystander = await authorize(owner, 'bystander');

    // A machine the bad browser approved, with authority the passkey gave it.
    const own = (await certifyDevice(owner, bad)).machine;
    expect(outcome(await setAuthority(owner, own.id, true))).toEqual(ok());
    const viaOwn = await authorizeByMachine(owner, own, 'via-own');
    const viaViaOwn = await authorize(owner, 'via-via-own', viaOwn);
    const deeper = (await certifyDevice(owner, viaViaOwn)).machine;

    // A machine the passkey approved, empowered by the bad browser.
    const kept = (await certifyDevice(owner)).machine;
    expect(outcome(await setAuthority(owner, kept.id, true, bad))).toEqual(
      ok()
    );
    const viaGrant = await authorizeByMachine(owner, kept, 'via-grant');

    const row = await browserRow(owner, bad.id);
    expect([...(row?.removal_cascade.browser_ids ?? [])].sort()).toEqual(
      [child, grandchild, viaOwn, viaViaOwn, viaGrant]
        .map((gone) => gone.id)
        .sort()
    );
    expect([...(row?.removal_cascade.device_ids ?? [])].sort()).toEqual(
      [own.id, deeper.id].sort()
    );
    expect((await browserRow(owner, viaGrant.id))?.authority_granted_by).toBe(
      bad.id
    );
    expect(await deviceRowOf(owner, kept.id)).toMatchObject({
      authority_granted_by_browser: bad.id,
      browser_authority_granted_at: new Date(now).toISOString(),
      removal_cascade: { browser_ids: [viaGrant.id], device_ids: [] },
    });
    const madeByOwn = await machineLink(owner, own, now);
    const madeByDeeper = await machineLink(owner, deeper, now);

    now += 1000;
    expect(outcome(await removeBrowser(owner, bad.id))).toEqual(ok());

    // What the revoked machines signed before the removal still verifies.
    for (const made of [madeByOwn, madeByDeeper]) {
      expect((await made()).level).toBe('comment');
    }
    const after = await machineLink(owner, deeper, now);
    await expect(after()).rejects.toMatchObject({ check: 'device_revoked' });

    for (const gone of [bad, child, grandchild, viaOwn, viaViaOwn, viaGrant]) {
      const record = await store.getBrowser(gone.id);
      expect({ label: gone.label, revoked: record?.revokedAt }).toEqual({
        label: gone.label,
        revoked: now,
      });
      expect(record?.sealedBundle).toBeUndefined();
      expect(
        (await send('/api/auth/session', undefined, gone.cookie)).body['email']
      ).toBeNull();
    }
    expect((await store.getBrowser(child.id))?.revokedWith).toBe(bad.id);
    expect((await store.getBrowser(grandchild.id))?.revokedWith).toBe(child.id);
    for (const machine of [own, deeper]) {
      expect(outcome(await context(machine))).toEqual(
        refused(403, 'device_revoked')
      );
      expect(
        (await store.getDevice(machine.id))?.browserAuthority
      ).toBeUndefined();
    }
    expect((await context(kept)).body['browser_authority']).toBe(false);
    expect(outcome(await openAuthority(kept))).toEqual(
      refused(403, 'browser_authority_required')
    );
    expect(
      (await send('/api/auth/session', undefined, bystander.cookie)).body[
        'email'
      ]
    ).toBe(owner.email);
  });

  test('revoking a machine takes its authority and the browsers it approved', async () => {
    const owner = await register('owner@example.com');
    const { machine } = await certifyDevice(owner);
    expect(outcome(await setAuthority(owner, machine.id, true))).toEqual(ok());
    const first = await authorizeByMachine(owner, machine, 'first');
    const second = await authorize(owner, 'second', first);
    // A machine one of those browsers approved goes too, with its revocation.
    const onward = (await certifyDevice(owner, second)).machine;
    expect((await deviceRowOf(owner, machine.id)).removal_cascade).toEqual({
      browser_ids: expect.arrayContaining([first.id, second.id]),
      device_ids: [onward.id],
    });
    const made = await machineLink(owner, onward, now);

    now += 1000;
    expect(await revokeMachine(owner, machine.id)).toMatchObject({
      status: 409,
      body: {
        code: 'device_revocations_required',
        device_ids: [onward.id],
      },
    });
    expect((await store.getDevice(machine.id))?.revokedAt).toBeUndefined();

    expect(
      outcome(await revokeMachine(owner, machine.id, [onward.id]))
    ).toEqual(ok());
    expect((await made()).level).toBe('comment');
    for (const gone of [first, second]) {
      expect((await store.getBrowser(gone.id))?.revokedAt).toBe(now);
    }
    expect(
      (await store.getDevice(machine.id))?.browserAuthority
    ).toBeUndefined();
  });

  test('nothing is removed until every cascaded machine has a revocation', async () => {
    const owner = await register('owner@example.com');
    const bad = await authorize(owner, 'bad');
    const taken = (await certifyDevice(owner, bad)).machine;
    const unrelated = (await certifyDevice(owner)).machine;

    expect(await removeBrowser(owner, bad.id, [])).toMatchObject({
      status: 409,
      body: { code: 'device_revocations_required', device_ids: [taken.id] },
    });
    for (const machines of [
      [taken.id, unrelated.id],
      [taken.id, taken.id],
    ]) {
      expect(outcome(await removeBrowser(owner, bad.id, machines))).toEqual(
        refused(400, 'invalid_browser', 'statement')
      );
    }
    expect((await store.getBrowser(bad.id))?.revokedAt).toBeUndefined();
    expect((await store.getDevice(taken.id))?.revokedAt).toBeUndefined();
    expect((await store.getDevice(unrelated.id))?.revokedAt).toBeUndefined();
  });

  test('one that stops after marking its root still refuses all that came from it, and a retry finishes', async () => {
    const owner = await register('owner@example.com');
    const bad = await authorize(owner, 'bad');
    const child = await authorize(owner, 'child', bad);
    const own = (await certifyDevice(owner, bad)).machine;
    expect(outcome(await setAuthority(owner, own.id, true))).toEqual(ok());
    const viaOwn = await authorizeByMachine(owner, own, 'via-own');
    const kept = (await certifyDevice(owner)).machine;
    expect(outcome(await setAuthority(owner, kept.id, true, bad))).toEqual(
      ok()
    );

    store.afterUpdateBrowser = async () => {
      throw new Error('the instance stopped');
    };
    const stopped = await removeBrowser(owner, bad.id).then(
      (answer) => answer.status,
      () => 500
    );
    expect(stopped).toBe(500);
    expect((await store.getBrowser(bad.id))?.revokedAt).toBe(now);
    expect((await store.getBrowser(child.id))?.revokedAt).toBeUndefined();

    for (const gone of [child, viaOwn]) {
      expect(
        (await send('/api/auth/session', undefined, gone.cookie)).body['email']
      ).toBeNull();
      expect((await signIn(gone)).body['code']).toBe('browser_revoked');
    }
    const enrolled = await enroll(owner, 'late');
    for (const refusal of [
      await context(own),
      await openAuthority(own),
      await machineApproves(own, enrolled),
    ]) {
      expect(outcome(refusal)).toEqual(refused(403, 'device_revoked'));
    }
    expect((await context(kept)).body['browser_authority']).toBe(false);
    for (const refusal of [
      await openAuthority(kept),
      await machineApproves(kept, enrolled),
    ]) {
      expect(outcome(refusal)).toEqual(
        refused(403, 'browser_authority_required')
      );
    }
    expect((await deviceRowOf(owner, own.id)).authorizes_browsers).toBe(false);
    expect((await deviceRowOf(owner, kept.id)).authorizes_browsers).toBe(false);

    // The removed row still says what is left, and removing it again finishes.
    const row = await browserRow(owner, bad.id);
    expect(row?.removal_cascade.browser_ids).toContain(child.id);
    expect(row?.removal_cascade.device_ids).toEqual([own.id]);
    expect(outcome(await removeBrowser(owner, bad.id))).toEqual(ok());
    expect((await store.getBrowser(child.id))?.revokedAt).toBe(now);
    expect((await store.getBrowser(viaOwn.id))?.revokedAt).toBe(now);
    expect((await store.getDevice(own.id))?.revocation).toBeDefined();
    expect((await store.getDevice(kept.id))?.browserAuthority).toBeUndefined();
  });

  test('a machine approved while it ran is not marked revoked until the owner signs for it', async () => {
    const owner = await register('owner@example.com');
    const bad = await authorize(owner, 'bad');
    let late: Machine | undefined;
    // After the removal checked its revocations, before it marks the browser.
    store.beforeUpdateBrowser = async () => {
      const made = await certifyDevice(owner, bad);
      expect(outcome(made.approved)).toEqual(ok());
      late = made.machine;
    };
    const first = await removeBrowser(owner, bad.id, []);
    const machine = late as Machine;
    expect(first).toMatchObject({
      status: 409,
      body: {
        code: 'device_revocations_required',
        device_ids: [machine.id],
      },
    });
    expect((await store.getDevice(machine.id))?.revokedAt).toBeUndefined();
    expect(outcome(await context(machine))).toEqual(
      refused(403, 'device_revoked')
    );

    expect(outcome(await removeBrowser(owner, bad.id))).toEqual(ok());
    expect(await store.getDevice(machine.id)).toMatchObject({
      revokedAt: now,
      revocation: expect.anything(),
    });
  });

  test('it clears only the grant it saw', async () => {
    const owner = await register('owner@example.com');
    const bad = await authorize(owner, 'bad');
    const { machine } = await certifyDevice(owner);
    expect(outcome(await setAuthority(owner, machine.id, true, bad))).toEqual(
      ok()
    );
    // The passkey grants again between the cascade's read and its write.
    store.beforeUpdateDevice = async () => {
      expect(outcome(await setAuthority(owner, machine.id, true))).toEqual(
        ok()
      );
    };
    expect(outcome(await removeBrowser(owner, bad.id))).toEqual(ok());
    expect((await store.getDevice(machine.id))?.browserAuthority).toBeDefined();
    expect(outcome(await openAuthority(machine))).toEqual(ok());
  });

  test('a grant rolled back leaves a newer one', async () => {
    const owner = await register('owner@example.com');
    const bad = await authorize(owner, 'bad');
    const { machine } = await certifyDevice(owner);
    store.afterUpdateDevice = async () => {
      await store.updateBrowser(bad.id, (current) => ({
        ...current,
        revokedAt: now,
      }));
      expect(outcome(await setAuthority(owner, machine.id, true))).toEqual(
        ok()
      );
    };
    expect(outcome(await setAuthority(owner, machine.id, true, bad))).toEqual(
      refused(400, 'invalid_browser', 'approver')
    );
    expect(outcome(await openAuthority(machine))).toEqual(ok());
  });

  test('replacing the identity removes the old browsers', async () => {
    const owner = await register('owner@example.com');
    const browser = await authorize(owner, 'Tern');
    const fresh = { ...owner, cookie: await sessionFor(owner.email, 'link') };
    const keys = await generateIdentityKeys();
    // The new identity signs its own registration.
    const replacement = {
      ...fresh,
      keys,
      identityId: await identityIdOf(keys.kemPublicKey, keys.sigPublicKey),
    };
    const attestation = await passkeyBundle(replacement, 'identity_register', [
      {
        kind: 'identity_register',
        statement: {
          at: now,
          email: owner.email,
          identity_id: replacement.identityId,
          kem_public_key: encodeBase64url(keys.kemPublicKey),
          replaces: owner.identityId,
          sig_public_key: encodeBase64url(keys.sigPublicKey),
        },
      },
    ]);
    const replaced = await send(
      '/api/identity',
      { attestation, encrypted_bundle: b64(randomBytes(64)), replace: true },
      fresh.cookie
    );
    expect(outcome(replaced)).toEqual(ok(201));
    expect((await store.getBrowser(browser.id))?.revokedAt).toBe(now);
    expect((await store.getBrowser(browser.id))?.sealedBundle).toBeUndefined();
  });
});

test('the GCS store keeps browsers, their owner index and enrollments', async () => {
  const gcs = storeOn(fakeGcs(), 8);
  const record: BrowserRecord = {
    browserId: 'd'.repeat(64),
    ownerIdentityId: 'e'.repeat(64),
    kemPublicKey: 'kem',
    sigPublicKey: 'sig',
    label: 'Tern',
    authorizedAt: NOW,
    authorizedBy: { kind: 'passkey', credentialId: 'credential' },
    cert: { statement: {}, identity_signature: 'signature' },
    sealedBundle: 'sealed',
  };
  expect(await gcs.putBrowser(record)).toBe(true);
  expect(await gcs.putBrowser(record)).toBe(false);
  await gcs.updateBrowser(record.browserId, (current) => {
    const { sealedBundle: _deleted, ...rest } = current;
    return { ...rest, revokedAt: NOW };
  });
  const listed = await gcs.listBrowsersForOwner(record.ownerIdentityId);
  expect(listed.map((row) => row.browserId)).toEqual([record.browserId]);
  expect(listed[0]).toMatchObject({ revokedAt: NOW });
  expect(listed[0]?.sealedBundle).toBeUndefined();

  const enrollment = {
    enrollmentId: 'f'.repeat(26),
    browserId: record.browserId,
    kemPublicKey: 'kem',
    sigPublicKey: 'sig',
    label: 'Tern',
    createdAt: NOW,
    expiresAt: NOW + 900_000,
    status: 'pending' as const,
  };
  expect(await gcs.putBrowserEnrollment(enrollment)).toBe(true);
  await gcs.updateBrowserEnrollment(enrollment.enrollmentId, (row) => ({
    ...row,
    status: 'approved',
  }));
  expect(await gcs.getBrowserEnrollment(enrollment.enrollmentId)).toMatchObject(
    { status: 'approved' }
  );
});

describe('refusals', () => {
  test('an approver removed while approving takes the new browser or machine with it', async () => {
    const owner = await register('owner@example.com');
    const approver = await authorize(owner, 'approver');
    const enrolled = await enroll(owner, 'late');
    // Build the request first: the hook fires inside it.
    store.afterPutBrowser = async () => {
      expect(outcome(await removeBrowser(owner, approver.id))).toEqual(ok());
    };
    expect(outcome(await approve(enrolled, approver))).toEqual(
      refused(400, 'invalid_browser', 'approver')
    );
    const late = await store.getBrowser(enrolled.browser.id);
    expect(late?.revokedAt).toBe(now);
    expect(late?.sealedBundle).toBeUndefined();

    const other = await authorize(owner, 'other');
    // Marked as a removal that listed the machines before this write would.
    store.afterPutDevice = async () => {
      await store.updateBrowser(other.id, (current) => ({
        ...current,
        revokedAt: now,
      }));
    };
    const { machine, approved } = await certifyDevice(owner, other);
    expect(outcome(approved)).toEqual(
      refused(400, 'invalid_browser', 'approver')
    );
    // Refused without being marked: only the owner's signature dates that.
    expect((await store.getDevice(machine.id))?.revokedAt).toBeUndefined();
    expect(outcome(await context(machine))).toEqual(
      refused(403, 'device_revoked')
    );
    expect(outcome(await revokeMachine(owner, machine.id))).toEqual(ok());
  });

  test('a machine revoked while approving takes the new browser with it', async () => {
    const owner = await register('owner@example.com');
    const { machine } = await certifyDevice(owner);
    expect(outcome(await setAuthority(owner, machine.id, true))).toEqual(ok());
    const enrolled = await enroll(owner, 'late');
    store.afterPutBrowser = async () => {
      await store.updateDevice(machine.id, (current) => ({
        ...current,
        revokedAt: now,
      }));
    };
    expect(outcome(await machineApproves(machine, enrolled))).toEqual(
      refused(400, 'invalid_browser', 'approver')
    );
    expect((await store.getBrowser(enrolled.browser.id))?.revokedAt).toBe(now);
  });

  test('a body over the limit on a browser route, declared or streamed', async () => {
    const owner = await register('owner@example.com');
    const browser = await authorize(owner, 'Tern');
    const { machine } = await certifyDevice(owner);
    expect(outcome(await setAuthority(owner, machine.id, true))).toEqual(ok());
    const pad = 'a'.repeat(70_000);
    const options = await send('/api/auth/browser/options', {
      browser_id: browser.id,
    });
    const enrolled = await enroll(owner, 'late');

    expect(
      outcome(
        await send('/api/auth/browser/options', {
          browser_id: browser.id,
          pad,
        })
      )
    ).toEqual(refused(400, 'invalid_browser'));
    expect(
      outcome(
        await send('/api/auth/browser', {
          assertion: await assertion(
            browser,
            'sign_in',
            options.body['challenge'] as string
          ),
          pad,
        })
      )
    ).toEqual(refused(400, 'invalid_browser'));
    expect(
      outcome(
        await send(
          `/api/browsers/enrollments/${enrolled.enrollmentId}/approve`,
          {
            sealed_bundle: enrolled.browser.sealed,
            attestation: await passkeyBundle(owner, 'browser_approve', [
              await certItem(enrolled.browser),
            ]),
            pad,
          },
          owner.cookie
        )
      )
    ).toEqual(refused(400, 'invalid_browser'));
    expect(
      outcome(
        await asMachine(
          machine,
          `/api/devices/${machine.id}/browser-authority/open`,
          { pad }
        )
      )
    ).toEqual(refused(400, 'invalid_device'));

    const bytes = new TextEncoder().encode(
      JSON.stringify({ browser_id: browser.id, pad })
    );
    const streamed = await app.fetch(
      new Request(`${ORIGIN}/api/auth/browser/options`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '198.51.100.30, 130.211.0.1',
        },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      })
    );
    expect(streamed.status).toBe(400);
  });

  test('a replayed assertion and a replayed bundle', async () => {
    const owner = await register('owner@example.com');
    const browser = await authorize(owner, 'Tern');
    const options = await send('/api/auth/browser/options', {
      browser_id: browser.id,
    });
    const once = {
      assertion: await assertion(
        browser,
        'sign_in',
        options.body['challenge'] as string
      ),
    };
    expect(outcome(await send('/api/auth/browser', once))).toEqual(ok());
    expect(outcome(await send('/api/auth/browser', once))).toEqual(
      refused(401, 'browser_sign_in_failed')
    );

    const body = {
      attestation: await browserBundle(browser, 'identity_settings', [
        {
          kind: 'identity_settings',
          statement: {
            at: now,
            access_log_retention_days: 2190,
            identity_id: owner.identityId,
          },
        },
      ]),
    };
    expect(
      outcome(await send('/api/identity/settings', body, browser.cookie))
    ).toEqual(ok());
    expect(
      outcome(await send('/api/identity/settings', body, browser.cookie))
    ).toEqual(refused(400, 'invalid_browser', 'nonce'));
  });

  test("another browser's session", async () => {
    const owner = await register('owner@example.com');
    const first = await authorize(owner, 'first');
    const second = await authorize(owner, 'second');
    const items = [
      {
        kind: 'identity_settings',
        statement: {
          at: now,
          access_log_retention_days: 2190,
          identity_id: owner.identityId,
        },
      },
    ];
    // The first browser's evidence, sent with the second's cookie or a passkey's.
    for (const cookie of [second.cookie, owner.cookie]) {
      const attestation = await browserBundle(
        first,
        'identity_settings',
        items
      );
      expect(
        outcome(await send('/api/identity/settings', { attestation }, cookie))
      ).toEqual(refused(400, 'invalid_browser', 'session'));
    }
    // The first browser's signature on the second's nonce.
    const theirs = await browserBundle(second, 'identity_settings', items);
    const forged = {
      ...theirs,
      browser: await assertion(
        first,
        'identity_settings',
        await challengeFor(theirs['nonce'] as string, items)
      ),
    };
    expect(
      outcome(
        await send(
          '/api/identity/settings',
          { attestation: forged },
          second.cookie
        )
      )
    ).toEqual(refused(400, 'invalid_browser', 'nonce'));
    const state = await send('/api/identity', undefined, second.cookie);
    expect(JSON.stringify(state.body)).not.toContain(first.sealed);
  });

  test('a browser cannot register or bind an identity, or add a passkey', async () => {
    const owner = await register('owner@example.com');
    const browser = await authorize(owner, 'Tern');
    for (const purpose of ['identity_register', 'identity_bind']) {
      const nonce = await send(
        '/api/attest/nonce',
        { purpose, credential_id: owner.auth.credentialId },
        browser.cookie
      );
      expect(nonce.body['browser']).toBeUndefined();
    }
    const options = await send(
      '/api/auth/passkeys/options',
      {},
      browser.cookie
    );
    // Only the passkey it does not have can go further.
    expect(options.body['mode']).toBe('assert');
    const both = await send(
      '/api/identity/settings',
      {
        attestation: {
          ...(await browserBundle(browser, 'identity_settings', [
            {
              kind: 'identity_settings',
              statement: {
                at: now,
                access_log_retention_days: 2190,
                identity_id: owner.identityId,
              },
            },
          ])),
          credential: {},
        },
      },
      browser.cookie
    );
    expect(both.body['code']).toBe('invalid_statement');
  });

  test('the gate off refuses everything a browser does, but not listing and removal', async () => {
    const owner = await register('owner@example.com');
    const browser = await authorize(owner, 'Tern');
    const { machine } = await certifyDevice(owner);
    expect(outcome(await setAuthority(owner, machine.id, true))).toEqual(ok());
    const pending = await enroll(owner, 'pending');
    const off = build({ ...ON, authorizedBrowsers: [] });

    expect(
      (await send('/api/auth/session', undefined, browser.cookie, off)).body[
        'email'
      ]
    ).toBeNull();
    const options = await send(
      '/api/auth/browser/options',
      { browser_id: browser.id },
      undefined,
      off
    );
    expect(options.body['identity_id']).toBeUndefined();
    expect(outcome(await signIn(browser, off))).toEqual(
      refused(403, 'browser_auth_unavailable')
    );
    expect(
      outcome(
        await send(
          `/api/browsers/enrollments/${pending.enrollmentId}/approve`,
          {
            sealed_bundle: pending.browser.sealed,
            attestation: {},
          },
          owner.cookie,
          off
        )
      )
    ).toEqual(refused(403, 'browser_auth_unavailable'));
    expect(outcome(await machineApproves(machine, pending, off))).toEqual(
      refused(403, 'browser_auth_unavailable')
    );
    expect(outcome(await openAuthority(machine, off))).toEqual(
      refused(403, 'browser_auth_unavailable')
    );
    expect(
      outcome(await setAuthority(owner, machine.id, true, undefined, off))
    ).toEqual(refused(403, 'browser_auth_unavailable'));

    expect(
      (await send('/api/browsers', undefined, owner.cookie, off)).body[
        'browsers'
      ]
    ).toHaveLength(1);
    expect(
      outcome(await setAuthority(owner, machine.id, false, undefined, off))
    ).toEqual(ok());
    app = off;
    expect(outcome(await removeBrowser(owner, browser.id))).toEqual(ok());
  });

  test('an enrollment answers no owner once approved, and a fingerprint that differs is refused', async () => {
    const owner = await register('owner@example.com');
    const enrolled = await enroll(owner, 'Tern');
    const status = () =>
      send(`/api/browsers/enrollments/${enrolled.enrollmentId}`);
    expect((await status()).body['status']).toBe('pending');

    const item = await certItem(enrolled.browser);
    item.statement['browser_fingerprint'] = await browserFingerprint(
      'a'.repeat(64)
    );
    const wrong = await send(
      `/api/browsers/enrollments/${enrolled.enrollmentId}/approve`,
      {
        sealed_bundle: enrolled.browser.sealed,
        attestation: await passkeyBundle(owner, 'browser_approve', [item]),
      },
      owner.cookie
    );
    expect(wrong.body['code']).toBe('fingerprint_mismatch');

    expect(outcome(await approve(enrolled))).toEqual(ok());
    expect((await status()).body).toEqual({
      status: 'approved',
      browser_id: enrolled.browser.id,
    });
  });
});
