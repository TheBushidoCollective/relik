import { createHmac } from 'node:crypto';
import { normalizeEmail } from '@relic/format';
import { ProblemError } from '../problems.ts';
import { ownerRecord, requireRead } from './access.ts';
import { DAY_MS, liveRelic, privateRow, type PrivateEnv } from './context.ts';
import { currentIdentity } from './identity.ts';

/** A stable, scoped gate for a browser-held encrypted identity KEK. */
export async function readResumeSeed(
  env: PrivateEnv,
  relicId: string,
  email: string,
  body: unknown
): Promise<{ seed: string; expires_at: string }> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ProblemError('invalid_statement');
  }
  const { version, credential_id: credentialId } = body as Record<
    string,
    unknown
  >;
  if (
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    typeof credentialId !== 'string' ||
    credentialId.length === 0 ||
    credentialId.length > 2048
  ) {
    throw new ProblemError('invalid_statement');
  }
  const row = privateRow(await liveRelic(env, relicId));
  const address = normalizeEmail(email);
  const identity = await currentIdentity(env, address);
  const passkeys = await env.store.getPasskeys(address);
  if (
    identity === undefined ||
    identity.retiredAt !== undefined ||
    !identity.credentials.some((item) => item.credentialId === credentialId) ||
    !passkeys?.credentials.some((item) => item.credentialId === credentialId)
  ) {
    throw new ProblemError('private_access_denied', { relic_id: relicId });
  }
  await requireRead(env, row, await ownerRecord(env, row), identity, version);
  // A relik that never expires still bounds the remembered unlock.
  const expiresAt =
    row.expiresAt ?? env.now + env.config.privateDefaultTtlDays * DAY_MS;
  // The persistent service key is also used for unsubscribe MACs. A distinct
  // domain and structured input separate this derivation from those MACs.
  const key = await env.store.unsubscribeKey();
  const seed = createHmac('sha256', key)
    .update(
      JSON.stringify([
        'relic/private-read-resume/v1',
        new URL(env.config.serviceOrigin).origin,
        relicId,
        identity.identityId,
        credentialId,
      ])
    )
    .digest('base64url');
  return { seed, expires_at: new Date(expiresAt).toISOString() };
}
