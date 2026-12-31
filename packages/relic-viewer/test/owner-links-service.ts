/**
 * A stand-in service for the owner's sharing surfaces: the routes the access
 * panel, the remove dialog and the dashboard call, held in memory so a second
 * browser reads what the first one wrote. Every statement it accepts is
 * verified with the format package's own checks, and every key is real.
 */

import { encryptRelic, generateKey, linkUrl } from '@relic/format';
import {
  decodeBase64url,
  deriveLinkSecrets,
  deviceFingerprint,
  deviceIdOf,
  encodeBase64url,
  encryptLinkBundle,
  generateIdentityKeys,
  generateLinkSecret,
  type IdentityKeys,
  identityFingerprint,
  inviteFragment,
  type InviteJSON,
  kemKeyIdOf,
  keyCommitment,
  linkVerifierOf,
  type LinkJSON,
  type NotSentJSON,
  parseStatement,
  sealLinkEscrow,
  sealOwnerTitle,
  type SignedStatementBody,
  signStatement,
  statementBytes,
  type StatementKind,
  type StatementMap,
  unwrapVersionKey,
  verifyLinkGrant,
  verifyLinkRevocation,
  verifySignedStatement,
  type WrapJSON,
  wrapVersionKey,
} from '@relic/format/private';

export const RELIC_ID = '0123456789abcdefghjkmnpqrs';
export const TITLE = 'Studio lease, Unit 4B.md';
export const CONTENT = '# Studio lease, Unit 4B\n\nTwo keys to the darkroom.\n';
export const DANA = 'dana@pikelaw.example';
const OWNER_EMAIL = 'ines@harborstudio.example';

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

async function signWith(
  keys: IdentityKeys,
  kind: StatementKind,
  statement: Record<string, unknown>
): Promise<string> {
  const checked = parseStatement(kind, statement);
  return signStatement(
    async (bytes) =>
      new Uint8Array(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          keys.sig.privateKey,
          new Uint8Array(bytes)
        )
      ),
    statementBytes(kind, checked)
  );
}

function identityJson(keys: IdentityKeys, email: string) {
  return {
    identity_id: keys.identityId,
    email,
    kem_public_key: encodeBase64url(keys.kemPublicKey),
    sig_public_key: encodeBase64url(keys.sigPublicKey),
    created_at: '2026-11-01T00:00:00.000Z',
    retired_at: null,
  };
}

export interface OwnerService {
  handle(request: Request): Promise<Response | undefined>;
  /** Turns sharing flags on or off for later answers. */
  setSharing(sharing: { links: boolean; edits?: boolean } | undefined): void;
  /** The invitations later answers list, by status. Null fails the listing. */
  setInvites(statuses: readonly InviteJSON['status'][] | null): void;
  raceLinkOnRevoke(): void;
  failNextTurnOff(): void;
  liveMachineLinks(): number;
  readonly facts: {
    revocationKinds: string[];
    linkAttestations: string[];
    /** Links the owner had the service mail, as the service would send them. */
    mailed: { url: string; to: readonly string[] }[];
    /** Every request to mail an invitation, by invitation, failed ones too. */
    inviteSends: string[];
    /** Every request to mail a share link. */
    linkSends: number;
  };
}

export async function createOwnerService(
  options: { readonly machineLink?: boolean; readonly reader?: boolean } = {}
): Promise<OwnerService> {
  const owner = await generateIdentityKeys();
  const dana = await generateIdentityKeys();
  const device = await generateIdentityKeys();
  const deviceId = await deviceIdOf(device.kemPublicKey, device.sigPublicKey);
  const ownerParty = {
    email: OWNER_EMAIL,
    identity: identityJson(owner, OWNER_EMAIL),
  };
  const facts: OwnerService['facts'] = {
    revocationKinds: [],
    linkAttestations: [],
    mailed: [],
    inviteSends: [],
    linkSends: 0,
  };
  let sharing: { links: boolean; edits?: boolean } | undefined = {
    links: true,
  };

  let invited: readonly InviteJSON['status'][] | null = [];
  const waiting: (() => void)[] = [];
  /** Keeps a request open until the page asks for `/test/release`. */
  const held = (): Promise<void> => new Promise((go) => waiting.push(go));

  const versionKeys = new Map<number, Uint8Array>([[1, generateKey()]]);
  const objects = new Map<number, Uint8Array>();
  objects.set(
    1,
    await encryptRelic({
      content: new TextEncoder().encode(CONTENT),
      filename: 'lease.md',
      mimetype: 'text/markdown',
      key: versionKeys.get(1)!,
    })
  );
  let currentVersion = 1;
  let sealedVersion = 1;
  let openUpload: Uint8Array | undefined;
  /** `version/recipientKeyId` to the wrap. */
  const wraps = new Map<string, WrapJSON>();

  const cert = {
    at: Date.now() - 1000,
    device_fingerprint_typed: await deviceFingerprint(deviceId),
    device_id: deviceId,
    kem_public_key: encodeBase64url(device.kemPublicKey),
    label: 'studio-mac',
    not_after: Date.now() + 86_400_000,
    owner_identity_id: owner.identityId,
    sig_public_key: encodeBase64url(device.sigPublicKey),
  };
  const deviceJson = {
    device_id: deviceId,
    owner_identity_id: owner.identityId,
    kem_public_key: cert.kem_public_key,
    sig_public_key: cert.sig_public_key,
    label: 'studio-mac',
    backend: 'file' as const,
    not_after: cert.not_after,
    certified_at: '2026-12-01T00:00:00.000Z',
    revoked_at: null as string | null,
    cert: {
      statement: cert as Record<string, unknown>,
      identity_signature: await signWith(owner, 'device_cert', cert),
    },
    revocation: null as SignedStatementBody | null,
  };

  const grantStatement = {
    at: Date.now() - 1000,
    fingerprint_typed: await identityFingerprint(dana.identityId, DANA),
    grantee_email: DANA,
    grantee_identity_id: dana.identityId,
    owner_identity_id: owner.identityId,
    relic_id: RELIC_ID,
    versions: [1],
  };
  const grant = {
    statement: grantStatement as Record<string, unknown>,
    identity_signature: await signWith(owner, 'grant', grantStatement),
    level: null as unknown,
    granted_at: '2026-12-09T00:00:00.000Z',
    revoked_at: null as string | null,
    revocation: null as SignedStatementBody | null,
    grantee: { email: DANA, identity: identityJson(dana, DANA) },
  };

  interface Stored {
    json: LinkJSON & { escrow: { enc: string; ct: string } };
    verifier: string;
    bundle: string;
    linkKemKeyId: string;
  }
  const links = new Map<string, Stored>();

  async function wrapTo(
    kemPublicKey: Uint8Array,
    version: number
  ): Promise<WrapJSON> {
    const wrap = await wrapVersionKey({
      recipientPublicKey: kemPublicKey,
      relicId: RELIC_ID,
      version,
      key: versionKeys.get(version)!,
    });
    return {
      recipient_key_id: wrap.recipientKeyId,
      version,
      enc: wrap.enc,
      ct: wrap.ct,
    };
  }

  /** A link an agent on studio-mac made: signed by the device, view only. */
  async function seedMachineLink(): Promise<void> {
    const secret = generateLinkSecret();
    const secrets = await deriveLinkSecrets(secret, RELIC_ID);
    const pairs = await generateIdentityKeys();
    const statement = {
      at: Date.now() - 500,
      expires_at: null,
      kem_public_key: encodeBase64url(pairs.kemPublicKey),
      level: 'view' as const,
      link_id: secrets.linkId,
      owner_identity_id: owner.identityId,
      relic_id: RELIC_ID,
      sig_public_key: encodeBase64url(pairs.sigPublicKey),
      signer_id: deviceId,
      versions: [1],
    };
    const wrap = await wrapTo(pairs.kemPublicKey, 1);
    wraps.set(`1/${wrap.recipient_key_id}`, wrap);
    links.set(secrets.linkId, {
      verifier: secrets.linkVerifier,
      linkKemKeyId: wrap.recipient_key_id,
      bundle: await encryptLinkBundle({
        relicId: RELIC_ID,
        linkId: secrets.linkId,
        ownerIdentityId: owner.identityId,
        kek: secrets.linkKek,
        keys: pairs,
      }),
      json: {
        link_id: secrets.linkId,
        link: {
          statement,
          signature: await signWith(device, 'link_grant', statement),
          signer: { kind: 'device', device: deviceJson },
        },
        level: 'view',
        level_statement: null,
        created_at: '2026-12-22T00:00:00.000Z',
        created_by: { kind: 'device', label: 'studio-mac' },
        last_opened_at: null,
        revoked_at: null,
        revocation: null,
        members: [],
        label: null,
        escrow: await sealLinkEscrow({
          secret,
          relicId: RELIC_ID,
          ownerKemPublicKey: owner.kemPublicKey,
        }),
      },
    });
  }
  if (options.machineLink !== false) await seedMachineLink();
  /** The next retirement first commits a link the machine was making. */
  let racing = false;
  /** The next turn-off fails, as a dropped request would. */
  let failTurnOff = false;

  const ownerWrapId = hex(await kemKeyIdOf(owner.kemPublicKey));
  const ownerRecipient = {
    publicKey: owner.kemPublicKey,
    async dh(peer: Uint8Array): Promise<Uint8Array> {
      const publicKey = await crypto.subtle.importKey(
        'raw',
        new Uint8Array(peer),
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      );
      return new Uint8Array(
        await crypto.subtle.deriveBits(
          { name: 'ECDH', public: publicKey },
          owner.kem.privateKey,
          256
        )
      );
    },
  };
  const ownerTitle = await sealOwnerTitle({
    title: TITLE,
    relicId: RELIC_ID,
    ownerKemPublicKey: owner.kemPublicKey,
  });
  const ownerKeys = {
    identityId: owner.identityId,
    kemPublicKey: owner.kemPublicKey,
    sigPublicKey: owner.sigPublicKey,
  };

  const json = (body: unknown, status = 200): Response =>
    Response.json(body, { status });
  const problem = (code: string, status: number): Response =>
    json({ code }, status);

  const liveLinks = (): Stored[] =>
    [...links.values()].filter((link) => link.json.revoked_at === null);

  interface Attestation {
    statements: {
      kind: StatementKind;
      statement: Record<string, unknown>;
      identity_signature: string;
    }[];
  }

  async function verified<K extends StatementKind>(
    kind: K,
    bundle: Attestation,
    index: number
  ): Promise<StatementMap[K]> {
    const item = bundle.statements[index]!;
    const statement = await verifySignedStatement(
      kind,
      item,
      owner.sigPublicKey
    );
    if (statement === undefined) throw new Error(`bad ${kind} signature`);
    return statement;
  }

  async function handle(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const body = async <T>(): Promise<T> => (await request.json()) as T;
    const base = `/api/relics/${RELIC_ID}`;

    if (path === '/test/release') {
      // The page can ask before the request it means has arrived.
      while (waiting.length === 0) await Bun.sleep(5);
      for (const go of waiting.splice(0)) go();
      return json({});
    }
    if (path === '/test/owner') {
      return json({
        identity: identityJson(owner, OWNER_EMAIL),
        kem: await crypto.subtle.exportKey('jwk', owner.kem.privateKey),
        sig: await crypto.subtle.exportKey('jwk', owner.sig.privateKey),
      });
    }
    const versionKey = /^\/test\/version-key\/(\d+)$/.exec(path);
    if (versionKey) {
      return json({
        key: encodeBase64url(versionKeys.get(Number(versionKey[1]))!),
        owner: ownerParty,
      });
    }
    if (path === '/test/content') {
      return new Response(CONTENT);
    }
    if (path === '/test/open-link' && method === 'POST') {
      const { link_id: linkId, link_auth: auth } = await body<{
        link_id: string;
        link_auth: string;
      }>();
      const link = links.get(linkId);
      if (
        link === undefined ||
        linkVerifierOf(decodeBase64url(auth)) !== link.verifier
      ) {
        return problem('link_not_found', 404);
      }
      if (link.json.revoked_at !== null) return problem('link_revoked', 410);
      const wrap = wraps.get(`${sealedVersion}/${link.linkKemKeyId}`);
      return json({
        bundle: link.bundle,
        version: sealedVersion,
        wrap: wrap ?? null,
        owner_identity_id: owner.identityId,
        object: encodeBase64url(objects.get(sealedVersion)!),
      });
    }

    if (path === '/api/identity' && method === 'GET') {
      return json({
        identity: {
          ...identityJson(owner, OWNER_EMAIL),
          credentials: [],
          recovery: null,
          access_log_retention_days: 2190,
          recipients_epoch: 1,
        },
        passkeys: [],
        ...(sharing === undefined ? {} : { sharing }),
      });
    }
    if (path === '/api/identity/relics') {
      const people = grant.revoked_at === null ? 1 : 0;
      return json({
        owned: [
          {
            relic_id: RELIC_ID,
            access: 'private',
            current_version: currentVersion,
            sealed_version: sealedVersion,
            expires_at: null,
            pending_requests: 0,
            owner_title: ownerTitle,
            people,
            links: liveLinks().length,
            link_devices: liveLinks().flatMap((link) =>
              link.json.link.signer.kind === 'device' ? [deviceId] : []
            ),
          },
        ],
        shared_with_me: [],
      });
    }
    if (path === '/api/identity/access-log') return json({ events: [] });
    if (path === '/api/devices') return json({ devices: [deviceJson] });
    if (path === `/api/devices/${deviceId}/revoke`) {
      const { attestation } = await body<{ attestation: Attestation }>();
      await verified('device_revocation', attestation, 0);
      // A create authenticated before the retirement lands ahead of it.
      if (racing) {
        racing = false;
        await seedMachineLink();
      }
      deviceJson.revoked_at = new Date().toISOString();
      deviceJson.revocation = {
        statement: attestation.statements[0]!.statement,
        identity_signature: attestation.statements[0]!.identity_signature,
      };
      return json({});
    }

    if (path === `${base}/access`) {
      return json({
        access: 'private',
        relic_id: RELIC_ID,
        current_version: currentVersion,
        sealed_version: sealedVersion,
        expires_at: null,
        owner: ownerParty,
        recovery: null,
        me: {
          role: 'owner',
          level: 'owner',
          identity: identityJson(owner, OWNER_EMAIL),
          readable_versions: Array.from(
            { length: sealedVersion },
            (_, i) => i + 1
          ),
          deleted_versions: [],
        },
        settings: null,
        ...(sharing === undefined ? {} : { sharing }),
      });
    }
    if (path === `${base}/requests`) return json({ requests: [] });
    if (path === `${base}/invites`) {
      if (invited === null) return problem('service_unavailable', 503);
      return json({
        invites: invited.map(
          (status, i): InviteJSON => ({
            invite_id: String(i).repeat(64),
            invited_email: `guest${i}@example.com`,
            versions: [1],
            created_at: '2026-12-28T00:00:00.000Z',
            expires_at: '2027-01-04T00:00:00.000Z',
            status,
            claimed_by: null,
            claimed_at: null,
            statement: {},
            identity_signature: '',
          })
        ),
      });
    }
    if (path === `${base}/public-copies`) return json({ copies: [] });
    if (path === `${base}/recipients`) {
      return json({
        access_epoch: 3,
        owner_epoch: 1,
        devices: [deviceJson],
        grants: options.reader === false ? [] : [grant],
        recovery: null,
        links: [...links.values()].map((link) => {
          const { escrow: _escrow, ...rest } = link.json;
          return rest;
        }),
        blocks: [],
      });
    }
    if (path === `${base}/links/list` && method === 'POST') {
      return json({ links: [...links.values()].map((link) => link.json) });
    }
    if (path === `${base}/links` && method === 'POST') {
      if (sharing?.links !== true) return problem('sharing_unavailable', 403);
      const input = await body<{
        statement: Record<string, unknown>;
        signature: string;
        signer_kind: 'identity';
        link_verifier: string;
        encrypted_bundle: string;
        escrow: { enc: string; ct: string };
        label: { enc: string; ct: string } | null;
        wraps: WrapJSON[];
        attestation?: Attestation;
      }>();
      const linkId = String(input.statement['link_id']);
      const signed = {
        statement: input.statement,
        signature: input.signature,
        signer: { kind: 'identity' as const },
      };
      const { statement, level } = await verifyLinkGrant({
        grant: signed,
        owner: ownerKeys,
        relicId: RELIC_ID,
        linkId,
        now: Date.now(),
      });
      if (level === 'edit') {
        if (input.attestation === undefined) {
          return problem('invalid_statement', 400);
        }
        await verified('link_grant', input.attestation, 0);
        facts.linkAttestations.push('link_edit');
      }
      const linkKemKeyId = hex(
        await kemKeyIdOf(decodeBase64url(statement.kem_public_key))
      );
      const listed = [...statement.versions].sort();
      const wrapped = input.wraps.map((wrap) => wrap.version).sort();
      if (
        JSON.stringify(listed) !== JSON.stringify(wrapped) ||
        input.wraps.some((wrap) => wrap.recipient_key_id !== linkKemKeyId)
      ) {
        return problem('invalid_statement', 400);
      }
      for (const wrap of input.wraps) {
        wraps.set(`${wrap.version}/${wrap.recipient_key_id}`, wrap);
      }
      const stored: Stored = {
        verifier: input.link_verifier,
        bundle: input.encrypted_bundle,
        linkKemKeyId,
        json: {
          link_id: linkId,
          link: signed,
          level,
          level_statement: null,
          created_at: new Date().toISOString(),
          created_by: { kind: 'identity', label: null },
          last_opened_at: null,
          revoked_at: null,
          revocation: null,
          members: [],
          label: input.label,
          escrow: input.escrow,
        },
      };
      links.set(linkId, stored);
      return json({ link: stored.json }, 201);
    }
    const revoke = new RegExp(`^${base}/links/([0-9a-f]{64})/revoke$`).exec(
      path
    );
    if (revoke) {
      const link = links.get(revoke[1]!);
      if (link === undefined) return problem('link_not_found', 404);
      if (failTurnOff) {
        failTurnOff = false;
        return problem('service_paused', 503);
      }
      const signed = await body<{
        statement: Record<string, unknown>;
        signature: string;
        signer_kind: 'identity';
      }>();
      const revocation = {
        statement: signed.statement,
        signature: signed.signature,
        signer: { kind: 'identity' as const },
      };
      const ok = await verifyLinkRevocation({
        revocation,
        owner: ownerKeys,
        relicId: RELIC_ID,
        linkId: link.json.link_id,
      });
      if (ok === undefined) return problem('invalid_statement', 400);
      link.json = {
        ...link.json,
        revoked_at: new Date().toISOString(),
        revocation,
      };
      return json({ link: link.json });
    }
    if (path === `${base}/grants/lookup`) {
      const { emails } = await body<{ emails: string[] }>();
      return json({
        results: emails.map((email) => ({
          email,
          party: null,
          standing: null,
          invites: [],
        })),
      });
    }
    if (path === `${base}/grants`) return json({});
    const inviteSend = new RegExp(`^${base}/invites/([0-9a-f]{64})/send$`).exec(
      path
    );
    if (inviteSend) {
      const { secret } = await body<{ secret: string }>();
      facts.inviteSends.push(inviteSend[1]!);
      // The first try fails, as a busy provider would.
      if (facts.inviteSends.length === 1) {
        await held();
        return problem('mail_failed', 503);
      }
      facts.mailed.push({
        url: `${url.origin}/${RELIC_ID}?invite=${inviteSend[1]}#${inviteFragment(decodeBase64url(secret))}`,
        to: [],
      });
      return json({ sent: ['invited'], not_sent: [] });
    }
    const send = new RegExp(`^${base}/links/([0-9a-f]{64})/send$`).exec(path);
    if (send) {
      const input = await body<{ secret: string; to: string[] }>();
      const secret = decodeBase64url(input.secret);
      const link = links.get(send[1]!);
      const derived = await deriveLinkSecrets(secret, RELIC_ID);
      if (link === undefined || derived.linkVerifier !== link.verifier) {
        return problem('invalid_statement', 400);
      }
      facts.linkSends++;
      if (input.to.includes('slow@example.com')) await held();
      const reasons = {
        'bounce@example.com': 'mail_failed',
        'stopped@example.com': 'stopped',
        'late@example.com': 'link_ended',
      } as Readonly<Record<string, NotSentJSON['reason'] | undefined>>;
      const sent = input.to.filter((address) => reasons[address] === undefined);
      facts.mailed.push({
        url: linkUrl(url.origin, RELIC_ID, secret),
        to: sent,
      });
      return json({
        sent,
        not_sent: input.to.flatMap((email) => {
          const reason = reasons[email];
          return reason === undefined ? [] : [{ email, reason }];
        }),
      });
    }
    if (path === `${base}/levels`) {
      const { attestation } = await body<{ attestation: Attestation }>();
      const statement = await verified('access_level', attestation, 0);
      const level = {
        level: statement.level,
        statement: attestation.statements[0]!.statement,
        identity_signature: attestation.statements[0]!.identity_signature,
      };
      const link = links.get(statement.subject_id);
      if (statement.subject_kind === 'link' && link) {
        link.json = {
          ...link.json,
          level: statement.level,
          level_statement: {
            statement: level.statement,
            identity_signature: level.identity_signature,
          },
        };
      } else if (statement.subject_id === dana.identityId) {
        grant.level = level;
      }
      return json({ levels: [level] });
    }
    if (path === `${base}/revocations`) {
      const input = await body<{ attestation: Attestation }>();
      facts.revocationKinds = input.attestation.statements.map((s) => s.kind);
      const statement = await verified('revocation', input.attestation, 0);
      if (input.attestation.statements[2]) {
        const block = await verified('editor_block', input.attestation, 2);
        if (block.identity_id !== statement.grantee_identity_id) {
          return problem('invalid_statement', 400);
        }
      }
      grant.revoked_at = new Date().toISOString();
      grant.revocation = {
        statement: input.attestation.statements[0]!.statement,
        identity_signature: input.attestation.statements[0]!.identity_signature,
      };
      currentVersion += 1;
      return json({
        revoked_identity_id: statement.grantee_identity_id,
        republish: {
          version: currentVersion,
          upload_url: `${url.origin}/test/upload`,
          upload_method: 'PUT',
          upload_headers: {},
          upload_expires_at: new Date(Date.now() + 600_000).toISOString(),
        },
      });
    }
    if (path === '/test/upload' && method === 'PUT') {
      openUpload = new Uint8Array(await request.arrayBuffer());
      return new Response(null, { status: 200 });
    }
    if (path === `${base}/complete`) {
      const input = await body<{
        seal: { statement: Record<string, unknown>; signature: string };
        wraps: WrapJSON[];
      }>();
      const seal = await verifySignedStatement(
        'seal',
        {
          statement: input.seal.statement,
          identity_signature: input.seal.signature,
        },
        owner.sigPublicKey
      );
      if (seal === undefined) return problem('invalid_statement', 400);
      // Exactly the owner, the live device and every live link (D8): a set that
      // misses a link, or still holds the removed reader, is refused.
      const expected = new Set([
        ownerWrapId,
        hex(await kemKeyIdOf(device.kemPublicKey)),
      ]);
      for (const link of liveLinks()) expected.add(link.linkKemKeyId);
      const got = input.wraps.map((wrap) => wrap.recipient_key_id).sort();
      if (JSON.stringify(got) !== JSON.stringify([...expected].sort())) {
        return problem('recipients_changed', 409);
      }
      const ownerWrap = input.wraps.find(
        (wrap) => wrap.recipient_key_id === ownerWrapId
      )!;
      const key = await unwrapVersionKey({
        recipient: ownerRecipient,
        relicId: RELIC_ID,
        version: seal.version,
        enc: ownerWrap.enc,
        ct: ownerWrap.ct,
      });
      if (
        (await keyCommitment({
          relicId: RELIC_ID,
          version: seal.version,
          key,
        })) !== seal.key_commitment
      ) {
        return problem('invalid_statement', 400);
      }
      versionKeys.set(seal.version, key);
      for (const wrap of input.wraps) {
        wraps.set(`${wrap.version}/${wrap.recipient_key_id}`, wrap);
      }
      objects.set(seal.version, openUpload!);
      sealedVersion = seal.version;
      return json({});
    }
    return undefined;
  }

  return {
    handle,
    raceLinkOnRevoke() {
      racing = true;
    },
    failNextTurnOff() {
      failTurnOff = true;
    },
    liveMachineLinks: () =>
      liveLinks().filter((link) => link.json.link.signer.kind === 'device')
        .length,
    setInvites(statuses) {
      invited = statuses;
    },
    setSharing(next) {
      sharing = next;
    },
    facts,
  };
}
