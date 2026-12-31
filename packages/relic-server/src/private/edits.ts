/**
 * Editing by someone who is not the owner (`docs/plans/sharing-links` D4, D6
 * and D8): joining an edit link, and opening the version an editor publishes.
 * The owner opens theirs the same way. The seal is checked with every other
 * seal, in `completeSeal`.
 */

import { encryptedSize, isRendererClass } from '@relic/format';
import {
  decodeBase64url,
  editPublishBodySha256,
  InvalidStatementError,
  LINK_MAX_MEMBERS,
  LinkVerificationError,
  parseStatement,
  type StatementMap,
  statementBytes,
  verifyLinkJoin,
  verifyStatement,
} from '@relic/format/private';
import { ProblemError } from '../problems.ts';
import type { IdentityRecord, LinkMember, RelicRow } from '../store.ts';
import { ownerRecord, requireSharing } from './access.ts';
import {
  editorRestore,
  editorStanding,
  linkLevel,
  provenLink,
} from './caller.ts';
import { iso, liveRelic, type PrivateEnv, privateRow } from './context.ts';
import { currentIdentity } from './identity.ts';
import { uploadFor } from './relic.ts';

function refuse(check: string): never {
  throw new ProblemError('invalid_statement', { statement_check: check });
}

/** The relik, its owner and the signed-in identity, with sharing on for the owner. */
async function editContext(
  env: PrivateEnv,
  relicId: string,
  email: string
): Promise<{ row: RelicRow; owner: IdentityRecord; me: IdentityRecord }> {
  const row = privateRow(await liveRelic(env, relicId));
  const owner = await ownerRecord(env, row);
  requireSharing(env, owner);
  const me = await currentIdentity(env, email);
  if (me === undefined) throw new ProblemError('identity_required');
  return { row, owner, me };
}

function requireFresh(env: PrivateEnv, at: number): void {
  if (Math.abs(env.now - at) > env.config.passkeyChallengeTtlSeconds * 1000) {
    refuse('stale');
  }
}

/**
 * `POST /api/relics/{id}/links/{linkId}/join`: a signed-in person takes up an
 * edit link. The link's key and their identity both sign the join, which the
 * seals they publish later carry. Joining twice answers with the first.
 */
export async function joinLink(
  env: PrivateEnv,
  input: {
    readonly relicId: string;
    readonly linkId: string;
    readonly email: string;
    readonly request: Request;
    readonly body: Record<string, unknown>;
  }
): Promise<{ identity_id: string; joined_at: string }> {
  const { row, me } = await editContext(env, input.relicId, input.email);
  const link = await provenLink(env, row, input.request);
  if (link === undefined || link.linkId !== input.linkId) {
    throw new ProblemError('link_not_found', { relic_id: row.id });
  }
  if (linkLevel(link) !== 'edit' || link.signerKind !== 'identity') {
    throw new ProblemError('level_required', {
      relic_id: row.id,
      needs: 'edit',
    });
  }
  if ((await editorRestore(env, row, me.identityId)) === undefined) {
    throw new ProblemError('private_access_denied', { relic_id: row.id });
  }
  const { statement, link_signature, identity_signature } = input.body;
  if (
    typeof statement !== 'object' ||
    statement === null ||
    typeof link_signature !== 'string' ||
    typeof identity_signature !== 'string'
  ) {
    refuse('shape');
  }
  const join = {
    statement: statement as Record<string, unknown>,
    link_signature,
    identity_signature,
  };
  let at: number;
  try {
    ({ at } = await verifyLinkJoin({
      join,
      linkSigPublicKey: decodeBase64url(link.sigPublicKey),
      identity: {
        identityId: me.identityId,
        kemPublicKey: decodeBase64url(me.kemPublicKey),
        sigPublicKey: decodeBase64url(me.sigPublicKey),
      },
      relicId: row.id,
      linkId: link.linkId,
    }));
  } catch (error) {
    if (error instanceof LinkVerificationError) refuse(error.check);
    throw error;
  }
  requireFresh(env, at);

  const member: LinkMember = {
    identityId: me.identityId,
    email: me.email,
    statement: join.statement,
    linkSignature: link_signature,
    identitySignature: identity_signature,
    joinedAt: env.now,
  };
  let joined = member;
  const updated = await env.store.updateLink(row.id, link.linkId, (current) => {
    if (current.revokedAt !== undefined) {
      throw new ProblemError('link_revoked', { relic_id: row.id });
    }
    const held = current.members.find((m) => m.identityId === me.identityId);
    if (held !== undefined) {
      joined = held;
      return current;
    }
    if (current.members.length >= LINK_MAX_MEMBERS) {
      throw new ProblemError('link_full', { relic_id: row.id });
    }
    joined = member;
    return { ...current, members: [...current.members, member] };
  });
  if (updated === undefined) {
    throw new ProblemError('link_not_found', { relic_id: row.id });
  }
  return { identity_id: joined.identityId, joined_at: iso(joined.joinedAt) };
}

/**
 * `POST /api/relics/{id}/edits/cancel`: the person who opened the unsealed
 * version gives it up, so others need not wait and it can no longer be sealed
 * by them. Anything else is left as it is.
 */
export async function cancelEdit(
  env: PrivateEnv,
  input: {
    readonly relicId: string;
    readonly email: string;
    readonly body: Record<string, unknown>;
  }
): Promise<{ cancelled: boolean }> {
  const row = privateRow(await liveRelic(env, input.relicId));
  const me = await currentIdentity(env, input.email);
  if (me === undefined) throw new ProblemError('identity_required');
  let cancelled = false;
  await env.store.updateRelic(row.id, (cur) => {
    cancelled =
      cur.openedBy === me.identityId &&
      cur.version === input.body['version'] &&
      cur.version > (cur.sealedVersion ?? 0);
    return cancelled
      ? { ...cur, openedBy: undefined, versionOpenedAt: undefined }
      : cur;
  });
  return { cancelled };
}

/**
 * `POST /api/relics/{id}/edits`: open the version an editor, or the owner,
 * publishes from the browser on top of `base_version`. Another person's upload
 * in flight is waited for, except by the owner.
 */
export async function openEdit(
  env: PrivateEnv,
  input: {
    readonly relicId: string;
    readonly email: string;
    readonly request: Request;
    readonly body: Record<string, unknown>;
  }
): Promise<Record<string, unknown>> {
  const { row, owner, me } = await editContext(env, input.relicId, input.email);
  env.limit('edit', me.identityId, env.config.editRateLimit);
  const isOwner = me.identityId === owner.identityId;
  if (
    !isOwner &&
    (await editorStanding(env, row, me.identityId, input.request)) === undefined
  ) {
    throw new ProblemError('level_required', {
      relic_id: row.id,
      needs: 'edit',
    });
  }

  const { body } = input;
  let statement: StatementMap['edit_publish'];
  try {
    statement = parseStatement('edit_publish', body['statement']);
  } catch (error) {
    if (error instanceof InvalidStatementError) refuse(error.check);
    throw error;
  }
  if (statement.relic_id !== row.id) refuse('relic');
  if (statement.editor_identity_id !== me.identityId) refuse('signer');
  if (statement.base_version !== body['base_version']) refuse('base_version');
  if (statement.body_sha256 !== (await editPublishBodySha256(body))) {
    refuse('body');
  }
  requireFresh(env, statement.at);
  const signature = body['identity_signature'];
  if (
    typeof signature !== 'string' ||
    !(await verifyStatement(
      decodeBase64url(me.sigPublicKey),
      statementBytes('edit_publish', statement),
      signature
    ))
  ) {
    refuse('signature');
  }

  const rendererClass = body['renderer_class'];
  const declared = body['declared_size_bytes'];
  if (
    typeof rendererClass !== 'string' ||
    !isRendererClass(rendererClass) ||
    typeof declared !== 'number' ||
    !Number.isSafeInteger(declared) ||
    declared <= 0 ||
    body['declared_ciphertext_bytes'] !== encryptedSize(declared)
  ) {
    throw new ProblemError('invalid_publish_metadata', { relic_id: row.id });
  }
  if (
    declared > env.config.plaintextCapBytes ||
    encryptedSize(declared) > env.config.ciphertextCapBytes
  ) {
    throw new ProblemError('size_over_cap', {
      relic_id: row.id,
      size_limit_bytes: env.config.plaintextCapBytes,
      declared_size_bytes: declared,
      size_basis: 'plaintext',
    });
  }

  const window = env.config.uploadUrlValiditySeconds * 1000;
  const opened = await env.store.updateRelic(row.id, (cur) => {
    if (statement.base_version !== cur.sealedVersion) {
      throw new ProblemError('version_moved', {
        relic_id: cur.id,
        current_version: cur.sealedVersion ?? cur.version,
      });
    }
    const until = (cur.versionOpenedAt ?? 0) + window;
    if (
      !isOwner &&
      cur.version > cur.sealedVersion &&
      cur.openedBy !== me.identityId &&
      until > env.now
    ) {
      throw new ProblemError('version_conflict', {
        relic_id: cur.id,
        retry_after_seconds: Math.ceil((until - env.now) / 1000),
      });
    }
    return {
      ...cur,
      version: cur.version + 1,
      openedBy: me.identityId,
      versionOpenedAt: env.now,
      rendererClass,
      declaredSizeBytes: declared,
      publishedAt: undefined,
      objectLength: undefined,
      objectCrc32c: undefined,
      noticePending: true,
    };
  });
  if (opened === undefined) {
    throw new ProblemError('relic_not_found', { relic_id: row.id });
  }
  return {
    ...(await uploadFor(
      env,
      row.id,
      opened.version,
      declared,
      opened.expiresAt,
      // An editor's upload URL must not replace bytes a seal already names.
      true
    )),
    access_epoch: opened.accessEpoch ?? 0,
    owner_epoch: owner.recipientsEpoch,
  };
}
