/**
 * The share flow: register email addresses for change notices and prepare
 * a ready-to-send share email.
 *
 * Runs on the publisher's machine. The key never reaches the service:
 * relic_share sends the service email addresses and the publish token,
 * and composes the share email carrying the full link locally for the
 * sharer to send from their own mailbox.
 */

import {
  composePrivateInvitation,
  composeShareEmail,
  decodeKey,
  isValidRelicId,
  relicUrl,
  type ShareEmail,
  type ShareSender,
  shareMailtoUrl,
} from '@relic/format';
import {
  type PublishDeps,
  PublishError,
  postJson,
  isPrivateRelic,
  ServerRefusal,
} from './publish.ts';
import { loadPublishState, type PublishState } from './state.ts';

export interface ShareInput {
  readonly relic_id: string;
  readonly emails: readonly string[];
  /** Private reliks only: what the owner form is prefilled to grant. */
  readonly level?: 'view' | 'comment' | 'edit' | undefined;
}

export interface ShareResult {
  readonly relic_id: string;
  readonly registered: readonly string[];
  readonly added: number;
  readonly shared_count: number;
  readonly share_limit: number | null;
  readonly email: ShareEmail;
  readonly grant_url?: string;
  readonly mailto_url: string;
}

export { composeShareEmail, shareMailtoUrl, type ShareEmail, type ShareSender };
/**
 * The owner Share form link for a private relik. The addresses ride in the
 * fragment, so the browser never sends them and this call makes no request.
 */
export function grantUrl(
  origin: string,
  relicId: string,
  emails: readonly string[],
  level?: ShareInput['level']
): string {
  const query = level === undefined ? '' : `&level=${level}`;
  return `${origin}/${relicId}?access=share${query}#to=${encodeURIComponent(emails.join(','))}`;
}

/** Refuse a list that is not 1 to 20 addresses, before any service call. */
function assertEmailCount(emails: readonly string[]): void {
  if (!Array.isArray(emails) || emails.length < 1 || emails.length > 20) {
    throw new PublishError(
      'local_share_emails_invalid',
      'The address list must have between 1 and 20 entries.'
    );
  }
}

/**
 * Share a private relic: a draft invitation carrying the keyless link and
 * nothing else. Nothing is registered with the service, because a reader asks
 * for access on the page and the owner grants it. The invitation never claims
 * the link opens the file.
 */
function privateInvitation(input: ShareInput, deps: PublishDeps): ShareResult {
  const email = composePrivateInvitation({
    to: input.emails,
    url: `${deps.relicOrigin}/${input.relic_id}`,
  });
  return {
    relic_id: input.relic_id,
    registered: [],
    added: 0,
    shared_count: 0,
    share_limit: null,
    email,
    grant_url: grantUrl(
      deps.relicOrigin,
      input.relic_id,
      input.emails,
      input.level
    ),
    mailto_url: shareMailtoUrl(email),
  };
}

export async function shareRelic(
  input: ShareInput,
  deps: PublishDeps
): Promise<ShareResult> {
  // 1. Refuse a non-id, including a share URL, with no_local_publish_state,
  //    using the message pattern at comments.ts:892-899.
  if (!isValidRelicId(input.relic_id)) {
    throw new PublishError(
      'no_local_publish_state',
      `"${input.relic_id}" is not a relik id. These tools take the 26-character id ` +
        'the original publish returned, never the share URL: the URL carries ' +
        'the key in its fragment, and passing it would put the key in this ' +
        'transcript for nothing.'
    );
  }

  // 2. Load local state. If the relic is missing, refuse with no_local_publish_state:
  //    "can only be shared from the machine that published it".
  //    If the state file cannot be read, refuse with local_state_unreadable.
  //    A private relik is answered from local state alone: no service call.
  let state: PublishState;
  if (await isPrivateRelic(input.relic_id)) {
    assertEmailCount(input.emails);
    if (
      input.emails.some(
        (email) =>
          typeof email !== 'string' ||
          email.trim().length > 320 ||
          !/^[^\s@]+@[^\s@.]+\.[^\s@]+$/.test(email.trim())
      )
    ) {
      throw new PublishError(
        'local_share_emails_invalid',
        'Each entry must be a valid email address.'
      );
    }
    return privateInvitation(input, deps);
  }

  try {
    const loaded = await loadPublishState(input.relic_id);
    if (loaded === undefined) {
      throw new PublishError(
        'no_local_publish_state',
        `relik ${input.relic_id} was published from another machine and ` +
          'can only be shared from the machine that published it.'
      );
    }
    state = loaded;
  } catch (error) {
    if (error instanceof PublishError) throw error;
    throw new PublishError('local_state_unreadable', (error as Error).message);
  }

  // 3. If the address list is not 1 to 20 entries, refuse with local_share_emails_invalid.
  assertEmailCount(input.emails);

  // 4. postJson(deps, `${deps.serviceOrigin}/api/relics/${id}/share`, {publish_token, emails}).
  let data: unknown;
  try {
    data = await postJson(
      deps,
      `${deps.serviceOrigin}/api/relics/${input.relic_id}/share`,
      {
        publish_token: state.publish_token,
        emails: input.emails,
      }
    );
  } catch (error) {
    // 5. If the service answers a plain 404 (a ServerRefusal with code unknown and status 404),
    //    throw app_response_unusable: "This Relic service does not support relic_share yet."
    if (
      error instanceof ServerRefusal &&
      error.code === 'unknown' &&
      error.status === 404
    ) {
      throw new PublishError(
        'app_response_unusable',
        'This Relik service does not support relic_share yet.',
        { relic_id: input.relic_id }
      );
    }
    throw error;
  }

  // 6. Validate the response shape. On a bad shape, throw app_response_unusable.
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new PublishError(
      'app_response_unusable',
      'The service returned an invalid share response shape.',
      { relic_id: input.relic_id }
    );
  }
  const obj = data as Record<string, unknown>;
  const relicId = obj['relic_id'];
  const emails = obj['emails'];
  const added = obj['added'];
  const sharedCount = obj['shared_count'];
  const shareLimit = obj['share_limit'];
  const rawTitle = obj['title'];

  if (
    typeof relicId !== 'string' ||
    !Array.isArray(emails) ||
    !emails.every((e) => typeof e === 'string') ||
    typeof added !== 'number' ||
    !Number.isSafeInteger(added) ||
    typeof sharedCount !== 'number' ||
    !Number.isSafeInteger(sharedCount) ||
    typeof shareLimit !== 'number' ||
    !Number.isSafeInteger(shareLimit) ||
    (rawTitle !== null && typeof rawTitle !== 'string')
  ) {
    throw new PublishError(
      'app_response_unusable',
      'The service returned an invalid share response shape.',
      { relic_id: input.relic_id }
    );
  }

  // 7. Build the URL with relicUrl(deps.relicOrigin, id, decodeKey(state.key)).
  //    Set to to the response's emails, and use the response's title.
  const title = typeof rawTitle === 'string' ? rawTitle : null;
  const key = decodeKey(state.key);
  const url = relicUrl(deps.relicOrigin, input.relic_id, key);
  const email = composeShareEmail({
    url,
    title,
    to: emails as readonly string[],
    sender: 'publisher',
  });
  const mailto_url = shareMailtoUrl(email);

  return {
    relic_id: input.relic_id,
    registered: emails as readonly string[],
    added,
    shared_count: sharedCount,
    share_limit: shareLimit,
    email,
    mailto_url,
  };
}
