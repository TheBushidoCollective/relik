/**
 * The owner's Send action (`docs/spec/service.md` 10.11). These are the only
 * routes that receive a link's secret. Each proves the secret opens the link or
 * invitation it names, builds the URL itself, mails a fixed message and forgets
 * the secret: nothing here stores it, logs it or puts it in an error.
 */

import { linkUrl, normalizeEmail } from '@relic/format';
import {
  decodeBase64url,
  deriveLinkSecrets,
  generateInviteKeyPair,
  inviteFragment,
  inviteRecipient,
  type NotSentJSON,
  type SentLinkJSON,
} from '@relic/format/private';
import { invitationMail, type OutboundMail, shareLinkMail } from '../mail.ts';
import { ProblemError } from '../problems.ts';
import type { IdentityRecord, LinkRow, RelicRow } from '../store.ts';
import {
  committedLink,
  invitationRevokedByEpoch,
  requireSharing,
} from './access.ts';
import { linkLevel } from './caller.ts';
import {
  liveRelic,
  originOf,
  type PrivateEnv,
  sameString,
  sha256Hex,
} from './context.ts';
import { ownedPrivate } from './relic.ts';

const LINK_SECRET_BYTES = 16;
const INVITE_KEY_BYTES = 32;

interface SendRequest {
  readonly relicId: string;
  /** The signed-in address. The route has checked its origin. */
  readonly email: string;
  /** The link's secret or the invitation's private key, base64url. */
  readonly secret: unknown;
}

/** The secret is not this link's. The refusal never says what was sent. */
function refuseSecret(): never {
  throw new ProblemError('invalid_statement', { statement_check: 'secret' });
}

function secretBytes(value: unknown, length: number): Uint8Array {
  if (typeof value !== 'string') refuseSecret();
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64url(value);
  } catch {
    refuseSecret();
  }
  if (bytes.length !== length) refuseSecret();
  return bytes;
}

/** Whether `d` is the private half of `publicKey`: both sides of one exchange agree. */
async function opensInvitation(
  d: Uint8Array,
  publicKey: Uint8Array
): Promise<boolean> {
  try {
    const held = await inviteRecipient(d, publicKey);
    const probe = await generateInviteKeyPair();
    const other = await inviteRecipient(probe.d, probe.publicKey);
    const [mine, theirs] = await Promise.all([
      held.dh(probe.publicKey),
      other.dh(publicKey),
    ]);
    return Buffer.from(mine).equals(Buffer.from(theirs));
  } catch {
    return false;
  }
}

/**
 * One message per address, so no recipient sees another's. `compose` runs just
 * before each delivery, because a batch waits on the provider between them.
 */
async function mailEach(
  env: PrivateEnv,
  owner: IdentityRecord,
  to: readonly string[],
  compose: (address: string) => Promise<OutboundMail | NotSentJSON['reason']>
): Promise<SentLinkJSON> {
  env.limit(
    'link-mail',
    owner.identityId,
    env.config.linkMailRateLimit,
    to.length
  );
  const sent: string[] = [];
  const notSent: NotSentJSON[] = [];
  for (const address of to) {
    try {
      const mail = await compose(address);
      if (typeof mail === 'string') {
        notSent.push({ email: address, reason: mail });
        continue;
      }
      await env.sendMail(address, mail);
      sent.push(address);
    } catch {
      // The provider's error could quote the message, so it is not logged.
      console.error('relic: link mail failed');
      notSent.push({ email: address, reason: 'mail_failed' });
    }
  }
  if (
    sent.length === 0 &&
    notSent.every(({ reason }) => reason === 'mail_failed')
  ) {
    throw new ProblemError('mail_failed');
  }
  return { sent, not_sent: notSent };
}

/** The named link while it still opens at `env.now`, or the refusal. */
async function openLink(
  env: PrivateEnv,
  row: RelicRow,
  linkId: string
): Promise<LinkRow> {
  const link = await committedLink(env, row, linkId);
  if (link === undefined) throw new ProblemError('link_not_found');
  if (link.revokedAt !== undefined) throw new ProblemError('link_revoked');
  if (link.expiresAt !== undefined && link.expiresAt <= env.now) {
    throw new ProblemError('link_expired');
  }
  return link;
}

/** `POST /api/relics/{id}/links/{linkId}/send`: mails a live link to addresses the owner typed. */
export async function sendLink(
  env: PrivateEnv,
  input: SendRequest & {
    readonly linkId: string;
    /** Normalized, distinct addresses. */
    readonly to: readonly string[];
  }
): Promise<SentLinkJSON> {
  const { row, owner } = await ownedPrivate(env, input.email, input.relicId);
  requireSharing(env, owner);
  const link = await openLink(env, row, input.linkId);
  const secret = secretBytes(input.secret, LINK_SECRET_BYTES);
  const derived = await deriveLinkSecrets(secret, row.id);
  if (
    derived.linkId !== link.linkId ||
    !sameString(derived.linkVerifier, link.verifier)
  ) {
    refuseSecret();
  }
  const url = linkUrl(originOf(env.config), row.id, secret);
  return mailEach(env, owner, input.to, async (address) => {
    if (await env.store.isOptedOut(row.id, await sha256Hex(address))) {
      return 'stopped';
    }
    const at = { ...env, now: env.clock() };
    try {
      const live = await openLink(
        at,
        await liveRelic(at, row.id),
        input.linkId
      );
      return shareLinkMail({
        ownerAddress: owner.email,
        level: linkLevel(live),
        url,
        expiresAt: live.expiresAt,
      });
    } catch (error) {
      if (error instanceof ProblemError) return 'link_ended';
      throw error;
    }
  });
}

/** `POST /api/relics/{id}/invites/{inviteId}/send`: mails an open invitation to the address it names. */
export async function sendInvitation(
  env: PrivateEnv,
  input: SendRequest & { readonly inviteId: string }
): Promise<SentLinkJSON> {
  const { row, owner } = await ownedPrivate(env, input.email, input.relicId);
  const invite = await env.store.getInvite(row.id, input.inviteId);
  if (invite === undefined) throw new ProblemError('invite_not_found');
  if (invite.status === 'revoked' || invitationRevokedByEpoch(row, invite)) {
    throw new ProblemError('invite_revoked');
  }
  if (invite.status !== 'open') throw new ProblemError('invite_claimed');
  if (invite.expiresAt <= env.now) throw new ProblemError('invite_expired');
  const d = secretBytes(input.secret, INVITE_KEY_BYTES);
  if (!(await opensInvitation(d, decodeBase64url(invite.invitePublicKey)))) {
    refuseSecret();
  }
  const mail = invitationMail({
    ownerAddress: owner.email,
    url: `${originOf(env.config)}/${row.id}?invite=${invite.inviteId}#${inviteFragment(d)}`,
    expiresAt: invite.expiresAt,
  });
  return mailEach(
    env,
    owner,
    [normalizeEmail(invite.invitedEmail)],
    async () => mail
  );
}
