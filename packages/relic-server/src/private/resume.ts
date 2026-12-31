import { createHmac } from 'node:crypto';
import { normalizeEmail } from '@relic/format';
import { ProblemError } from '../problems.ts';
import { ownerRecord, requireRead } from './access.ts';
import { DAY_MS, liveRelic, privateRow, type PrivateEnv } from './context.ts';
import { currentIdentity } from './identity.ts';
import type { IdentityRecord } from '../store.ts';

/**
 * The signed-in identity, if the passkey still holds it. No current identity is
 * an access refusal; a passkey that no longer holds it refuses with `stale`.
 */
async function holder(
  env: PrivateEnv,
  email: string,
  credentialId: unknown,
  stale: 'passkey_not_bound' | 'private_access_denied',
  relicId?: string
): Promise<{ identity: IdentityRecord; credentialId: string }> {
  if (
    typeof credentialId !== 'string' ||
    credentialId.length === 0 ||
    credentialId.length > 2048
  ) {
    throw new ProblemError('invalid_statement');
  }
  const address = normalizeEmail(email);
  const identity = await currentIdentity(env, address);
  const passkeys = await env.store.getPasskeys(address);
  const about = relicId === undefined ? {} : { relic_id: relicId };
  if (identity === undefined || identity.retiredAt !== undefined) {
    throw new ProblemError('private_access_denied', about);
  }
  if (
    !identity.credentials.some((item) => item.credentialId === credentialId) ||
    !passkeys?.credentials.some((item) => item.credentialId === credentialId)
  ) {
    throw new ProblemError(stale, about);
  }
  return { identity, credentialId };
}

async function deriveSeed(
  env: PrivateEnv,
  label: string,
  ...scope: readonly string[]
): Promise<string> {
  // The persistent service key is also used for unsubscribe MACs. A distinct
  // domain and structured input separate this derivation from those MACs.
  const key = await env.store.unsubscribeKey();
  return createHmac('sha256', key)
    .update(
      JSON.stringify([
        label,
        new URL(env.config.serviceOrigin).origin,
        ...scope,
      ])
    )
    .digest('base64url');
}

/**
 * The gate for the browser's remembered unlock, one per identity and passkey.
 * Reading any relik still needs that relik's own key and download checks.
 */
export async function readIdentityResumeSeed(
  env: PrivateEnv,
  email: string,
  body: unknown
): Promise<{ seed: string }> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ProblemError('invalid_statement');
  }
  const { identity, credentialId } = await holder(
    env,
    email,
    (body as Record<string, unknown>)['credential_id'],
    'passkey_not_bound'
  );
  return {
    seed: await deriveSeed(
      env,
      'relic/private-read-resume/v2',
      identity.identityId,
      credentialId
    ),
  };
}

/**
 * The older per-relik gate. The viewer asks for it only to move an unlock saved
 * before one unlock covered every relik.
 */
export async function readResumeSeed(
  env: PrivateEnv,
  relicId: string,
  email: string,
  body: unknown
): Promise<{ seed: string; expires_at: string }> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ProblemError('invalid_statement');
  }
  const { version, credential_id: requested } = body as Record<string, unknown>;
  if (
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 1
  ) {
    throw new ProblemError('invalid_statement');
  }
  const row = privateRow(await liveRelic(env, relicId));
  const { identity, credentialId } = await holder(
    env,
    email,
    requested,
    'private_access_denied',
    relicId
  );
  await requireRead(env, row, await ownerRecord(env, row), identity, version);
  // A relik that never expires still bounds the remembered unlock.
  const expiresAt =
    row.expiresAt ?? env.now + env.config.privateDefaultTtlDays * DAY_MS;
  const seed = await deriveSeed(
    env,
    'relic/private-read-resume/v1',
    relicId,
    identity.identityId,
    credentialId
  );
  return { seed, expires_at: new Date(expiresAt).toISOString() };
}
