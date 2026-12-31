/**
 * Upload new version (sharing links mock state 9): the owner's, or an editor's.
 * The file is encrypted here under a fresh key, uploaded, and sealed to every
 * key that has access, each checked against the owner's signatures first. The
 * signer is this page's identity, so everyone who opens the version can check
 * who published it.
 *
 * The caller has already unlocked the identity and, for someone editing by
 * link, joined the link.
 */

import { generateKey } from '@relic/format';
import {
  decodeBase64url,
  editPublishBodySha256,
  identityIdOf,
  type IdentityPublicKeys,
  keyCommitment,
  parseStatement,
  type PartyJSON,
  type SealJSON,
  signStatement,
  statementBytes,
  type WrapJSON,
  wrapVersionKey,
} from '@relic/format/private';
import {
  preparePublishSource,
  PublishSourceFailure,
  type ReviewedPublishSource,
} from '../publish-source.ts';
import { formatBytes, type ViewerDeps } from '../viewer.ts';
import {
  h,
  icon,
  privateApi,
  PrivateApiError,
  problemMessage,
  setChildren,
} from './fingerprint-input.ts';
import { nowMs, type UnlockedIdentity } from './keys.ts';
import { ciphertextDigest, trustedUploadUrl } from './publish.ts';
import { VerificationRefusedError } from './refusal.ts';
import { recipientKeyIds, verifiedRecipients } from './rekey.ts';

const MAX_SEAL_ATTEMPTS = 3;

export interface UploadPanelContext {
  readonly relicId: string;
  /** For someone editing by link, these carry the link proof. */
  readonly deps: ViewerDeps;
  readonly identity: UnlockedIdentity;
  /** The owner this browser already trusts for this relik. */
  readonly ownerId: string;
  /** The version the reader was looking at: the upload replaces it. */
  readonly baseVersion: number;
  /** Stop, sign out of the panel, or read what was published. */
  onClose(published: boolean): void;
}

/** The owner-signed facts `verifiedRecipients` checks. */
type RosterParts = Parameters<typeof verifiedRecipients>[2];

/** What `/recipients` answers, checked before anything is wrapped. */
interface Roster extends RosterParts {
  readonly access_epoch: number;
  readonly owner_epoch: number;
  readonly current_version: number;
  readonly sealed_version: number;
  readonly owner: PartyJSON;
  readonly recipient_key_ids: readonly string[];
  /** The earliest time an editor's seal may carry. */
  readonly seal_not_before?: number;
}

const STEPS = [
  'Encrypting under a new key',
  'Uploading',
  'Giving everyone who has access the new key',
  'Signing',
] as const;

export function openUploadPanel(
  host: HTMLElement,
  ctx: UploadPanelContext
): void {
  const { relicId, deps, identity } = ctx;
  const api = `/api/relics/${encodeURIComponent(relicId)}`;
  const isOwner = identity.identityId === ctx.ownerId;
  let base = ctx.baseVersion;
  let file: File | undefined;
  let source: ReviewedPublishSource | undefined;
  let running: AbortController | undefined;
  let published = false;

  const body = h('div', { class: 'panel-body' });
  const panel = h(
    'aside',
    {
      class: 'access-panel',
      id: 'upload-panel',
      role: 'dialog',
      'aria-labelledby': 'upload-title',
    },
    h(
      'div',
      { class: 'panel-head' },
      h(
        'h2',
        { class: 'panel-title', id: 'upload-title', tabindex: '-1' },
        'Upload new version'
      ),
      h('button', {
        type: 'button',
        class: 'panel-close',
        'aria-label': 'Close upload',
        onclick: () => {
          running?.abort();
          panel.remove();
          ctx.onClose(published);
        },
      })
    ),
    body
  );
  host.replaceChildren(panel);

  const button = (
    label: string,
    run: () => void,
    primary = false
  ): HTMLButtonElement =>
    h(
      'button',
      {
        type: 'button',
        class: primary ? 'action primary' : 'btn',
        onclick: run,
      },
      label
    );

  const notice = (bad: boolean, ...lines: (Node | string)[]) =>
    h(
      'div',
      {
        class: `panel-notice${bad ? ' is-oxide' : ''}`,
        role: bad ? 'alert' : 'status',
      },
      ...lines.map((line) => h('p', {}, line))
    );

  async function roster(): Promise<Roster> {
    return privateApi<Roster>(deps, 'POST', `${api}/recipients`, {});
  }

  function pick(problem = ''): void {
    file = undefined;
    source = undefined;
    const input = h('input', {
      type: 'file',
      id: 'upload-file',
      class: 'upload-file',
      'data-upload-file': true,
    });
    input.addEventListener('change', () => {
      const chosen = input.files?.[0];
      if (chosen !== undefined) void review(chosen);
    });
    const drop = h(
      'label',
      { class: 'upload-drop', for: 'upload-file' },
      icon('upload'),
      h('strong', {}, `Choose a file for version ${base + 1}`),
      h(
        'span',
        {},
        'Or drop one here. It is encrypted in this browser before it is sent.'
      ),
      input
    );
    drop.addEventListener('dragover', (event) => event.preventDefault());
    drop.addEventListener('drop', (event) => {
      event.preventDefault();
      const dropped = event.dataTransfer?.files[0];
      if (dropped !== undefined) void review(dropped);
    });
    setChildren(
      body,
      ...(problem === '' ? [] : [notice(true, problem)]),
      h(
        'p',
        { class: 'panel-lead' },
        `The new file replaces version ${base} for everyone who can open this relik. Version ${base} stays in the history.`
      ),
      drop
    );
  }

  async function review(chosen: File): Promise<void> {
    file = chosen;
    setChildren(
      body,
      h('p', { class: 'panel-lead', role: 'status' }, 'Reading the file...')
    );
    let answer: Roster;
    try {
      source = await preparePublishSource(chosen);
      answer = await roster();
    } catch (error) {
      pick(
        error instanceof PublishSourceFailure
          ? error.message
          : uploadMessage(error)
      );
      return;
    }
    if (answer.sealed_version > base) {
      moved(answer.sealed_version);
      return;
    }
    showReview(chosen, answer);
  }

  function showReview(chosen: File, answer: Roster): void {
    const people = answer.grants.filter((grant) => grant.revoked_at === null);
    const links = (answer.links ?? []).filter(
      (link) => link.revoked_at === null
    );
    const machines = answer.devices.filter((d) => d.revoked_at === null);
    const ownerName = answer.owner.email ?? 'The owner';
    const counts = [
      'The owner',
      ...(people.length === 0
        ? []
        : [plural(people.length, 'person', 'people')]),
      ...(links.length === 0 ? [] : [plural(links.length, 'link', 'links')]),
    ];
    const everyone = [
      ownerName,
      ...machines.map((d) => `${d.label}, a machine of the owner`),
      ...people.map((grant) => grant.grantee.email),
      ...links.map((link) => `Link ${link.link_id.slice(0, 4)}`),
      ...(answer.recovery === null
        ? []
        : [`${answer.recovery.email}, the owner's recovery`]),
    ];
    setChildren(
      body,
      h(
        'dl',
        { class: 'new-version' },
        h('dt', {}, 'File'),
        h('dd', {}, `${chosen.name}, ${formatBytes(chosen.size)}`),
        h('dt', {}, 'Becomes'),
        h('dd', {}, `Version ${base + 1}, replacing version ${base}`),
        h('dt', {}, 'Opens for'),
        h('dd', {}, joinList(counts)),
        ...(isOwner
          ? []
          : [h('dt', {}, 'Uploaded as'), h('dd', {}, identity.email)])
      ),
      h(
        'details',
        { class: 'disclosure' },
        h('summary', {}, 'See everyone who gets it'),
        h(
          'ul',
          { class: 'joined' },
          ...everyone.map((who) => h('li', {}, who))
        ),
        isOwner
          ? ''
          : h(
              'p',
              { class: 'copy-note' },
              'You see this because your browser gives each of them the new key.'
            )
      ),
      h(
        'p',
        { class: 'panel-lead' },
        `Comments stay on version ${base}.${isOwner ? '' : ' The owner sees that you uploaded this version.'}`
      ),
      h(
        'div',
        { class: 'panel-actions' },
        button('Encrypt and upload', () => void send(), true),
        button('Choose another file', () => pick())
      )
    );
  }

  function progress(active: number): void {
    setChildren(
      body,
      h(
        'ol',
        { class: 'rekey-steps', 'aria-label': 'Uploading' },
        ...STEPS.map((step, i) =>
          h(
            'li',
            {
              'data-step-state':
                i < active ? 'done' : i === active ? 'active' : 'pending',
            },
            h('span', { class: 'tick' }, icon('check')),
            h('span', {}, step)
          )
        )
      ),
      h(
        'p',
        { class: 'panel-lead' },
        `Keep this page open. Until it finishes, everyone still sees version ${base}.`
      ),
      h(
        'div',
        { class: 'panel-actions' },
        button('Stop', () => running?.abort())
      )
    );
  }

  function moved(sealed: number): void {
    setChildren(
      body,
      notice(
        true,
        h(
          'strong',
          {},
          `Version ${sealed} was published while you were working.`
        ),
        `Your file was made from version ${base}, so uploading it now would drop what version ${sealed} changed. Nothing was uploaded.`
      ),
      h(
        'div',
        { class: 'panel-actions' },
        button(
          `Upload as version ${sealed + 1} anyway`,
          () => {
            base = sealed;
            const chosen = file;
            if (chosen === undefined) pick();
            else void review(chosen);
          },
          true
        ),
        button('Close', () => {
          panel.remove();
          ctx.onClose(true);
        })
      )
    );
  }

  function held(retryAfterSeconds: number | undefined): void {
    const after =
      retryAfterSeconds === undefined
        ? ''
        : ` If theirs doesn't finish, you can upload after ${new Date(nowMs(deps) + retryAfterSeconds * 1000).toISOString().slice(11, 16)} UTC.`;
    setChildren(
      body,
      notice(
        true,
        h('strong', {}, 'Someone else is uploading a version.'),
        `Only one can go in at a time.${after} Nothing was uploaded.`
      ),
      h(
        'div',
        { class: 'panel-actions' },
        button('Try again', () => void send(), true)
      ),
      h(
        'p',
        { class: 'copy-note' },
        'Your file is still here while this page stays open.'
      )
    );
  }

  /** Encrypt, open the version, upload, then seal it to everyone with access. */
  async function send(): Promise<void> {
    const prepared = source;
    if (prepared === undefined) return pick();
    const abort = new AbortController();
    running = abort;
    let version: number | undefined;
    try {
      progress(0);
      const key = generateKey();
      const ciphertext = await prepared.encrypt(key);
      const size =
        ciphertext instanceof Blob ? ciphertext.size : ciphertext.length;
      const digest = await ciphertextDigest(ciphertext);
      abort.signal.throwIfAborted();

      progress(1);
      const request = {
        base_version: base,
        renderer_class: prepared.rendererClass,
        declared_size_bytes: prepared.plaintextLength,
        declared_ciphertext_bytes: size,
      };
      const statement = parseStatement('edit_publish', {
        at: nowMs(deps),
        base_version: base,
        body_sha256: await editPublishBodySha256(request),
        editor_identity_id: identity.identityId,
        relic_id: relicId,
      });
      const grant = await privateApi<{
        version: number;
        upload_url: string;
        upload_method: string;
        upload_headers: Record<string, string>;
      }>(
        deps,
        'POST',
        `${api}/edits`,
        {
          ...request,
          statement: { ...statement },
          identity_signature: await signStatement(
            (bytes) => identity.sign(bytes),
            statementBytes('edit_publish', statement)
          ),
        },
        abort.signal
      );
      if (grant.upload_method !== 'PUT' || !(grant.version > base)) {
        throw new VerificationRefusedError(
          'the upload answer does not match this request. Nothing was published.'
        );
      }
      version = grant.version;
      const put = await deps.fetch(
        trustedUploadUrl(grant.upload_url, relicId, version, deps.serviceOrigin)
          .href,
        {
          method: 'PUT',
          headers: grant.upload_headers,
          body:
            ciphertext instanceof Blob
              ? ciphertext
              : (ciphertext as Uint8Array<ArrayBuffer>),
          credentials: 'omit',
          redirect: 'error',
          signal: abort.signal,
        }
      );
      if (!put.ok) throw new Error(`upload returned ${put.status}`);

      const newer = await seal(version, key, digest, abort.signal);
      if (newer !== undefined) {
        moved(newer);
        return;
      }
      key.fill(0);
      published = true;
      done(version);
    } catch (error) {
      if (abort.signal.aborted) {
        if (version !== undefined) {
          await privateApi(deps, 'POST', `${api}/edits/cancel`, {
            version,
          }).catch(() => {});
        }
        pick('Stopped. Nothing was published.');
      } else if (
        error instanceof PrivateApiError &&
        error.code === 'version_moved'
      ) {
        const chosen = file;
        if (chosen === undefined) pick();
        else void review(chosen);
      } else if (
        error instanceof PrivateApiError &&
        error.code === 'version_conflict' &&
        error.retryAfterSeconds !== undefined
      ) {
        held(error.retryAfterSeconds);
      } else {
        setChildren(
          body,
          notice(true, `${uploadMessage(error)} Nothing was published.`),
          h(
            'div',
            { class: 'panel-actions' },
            button('Try again', () => void send(), true),
            button('Choose another file', () => pick())
          )
        );
      }
    } finally {
      if (running === abort) running = undefined;
    }
  }

  /**
   * Verify the owner's roster, wrap the new key to it and sign the seal.
   * Returns the version someone else published meanwhile, if one did.
   */
  async function seal(
    version: number,
    key: Uint8Array,
    digest: string,
    signal: AbortSignal
  ): Promise<number | undefined> {
    for (let attempt = 0; attempt < MAX_SEAL_ATTEMPTS; attempt++) {
      progress(2);
      const answer = await roster();
      signal.throwIfAborted();
      if (answer.sealed_version > base) return answer.sealed_version;
      if (answer.current_version !== version) {
        throw new PrivateApiError(409, 'version_conflict');
      }
      const owner = await ownerKeys(answer.owner);
      const recipients = await verifiedRecipients(
        owner,
        relicId,
        answer,
        '',
        nowMs(deps)
      );
      const ids = await recipientKeyIds(recipients);
      if (JSON.stringify(ids) !== JSON.stringify(answer.recipient_key_ids)) {
        throw new VerificationRefusedError(
          'the keys the service lists are not the ones the owner signed for. Nothing was published.'
        );
      }
      const wraps = new Map<string, WrapJSON>();
      for (const recipient of recipients) {
        const wrap = await wrapVersionKey({
          recipientPublicKey: recipient.kemPublicKey,
          relicId,
          version,
          key,
        });
        wraps.set(wrap.recipientKeyId, {
          recipient_key_id: wrap.recipientKeyId,
          version,
          enc: wrap.enc,
          ct: wrap.ct,
        });
      }
      progress(3);
      const statement = parseStatement('seal', {
        access_epoch: answer.access_epoch,
        at: Math.max(nowMs(deps), answer.seal_not_before ?? 0),
        ciphertext_sha256: digest,
        key_commitment: await keyCommitment({ relicId, version, key }),
        owner_epoch: answer.owner_epoch,
        recipient_key_ids: ids,
        relic_id: relicId,
        signer_id: identity.identityId,
        version,
      });
      const signed: SealJSON = {
        statement: { ...statement },
        signature: await signStatement(
          (bytes) => identity.sign(bytes),
          statementBytes('seal', statement)
        ),
        signer_kind: isOwner ? 'identity' : 'editor',
      };
      try {
        await privateApi(
          deps,
          'POST',
          `${api}/complete`,
          { seal: signed, wraps: [...wraps.values()] },
          signal
        );
        return undefined;
      } catch (error) {
        if (
          !(error instanceof PrivateApiError) ||
          error.code !== 'recipients_changed'
        ) {
          throw error;
        }
      }
    }
    throw new PrivateApiError(409, 'recipients_changed');
  }

  /** The roster's owner keys, only when they are the owner this browser trusts. */
  async function ownerKeys(party: PartyJSON): Promise<IdentityPublicKeys> {
    const kemPublicKey = decodeBase64url(party.identity.kem_public_key);
    const sigPublicKey = decodeBase64url(party.identity.sig_public_key);
    if (
      party.identity.identity_id !== ctx.ownerId ||
      (await identityIdOf(kemPublicKey, sigPublicKey)) !== ctx.ownerId
    ) {
      throw new VerificationRefusedError(
        'the service names another owner for this relik. Nothing was published.'
      );
    }
    return { identityId: ctx.ownerId, kemPublicKey, sigPublicKey };
  }

  function done(version: number): void {
    setChildren(
      body,
      notice(
        false,
        h('strong', {}, `Version ${version} is live.`),
        'The same links and people open it now. There is nothing to send again.'
      ),
      h(
        'div',
        { class: 'panel-actions' },
        button(
          `Read version ${version}`,
          () => {
            panel.remove();
            ctx.onClose(true);
          },
          true
        )
      )
    );
  }

  pick();
  panel.querySelector<HTMLElement>('#upload-title')?.focus({
    preventScroll: true,
  });
}

function uploadMessage(error: unknown): string {
  if (error instanceof PrivateApiError) {
    switch (error.code) {
      case 'level_required':
        return 'The owner no longer lets you upload to this relik.';
      case 'link_revoked':
        return 'This link was turned off.';
      case 'link_expired':
        return 'This link expired.';
      case 'sharing_unavailable':
        return 'Uploading is off for this relik.';
      case 'size_over_cap':
        return 'This file is larger than Relik takes.';
      case 'sign_in_required':
        return 'Your sign-in ended. Reload the page and sign in again.';
    }
  }
  return problemMessage(error);
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function joinList(parts: readonly string[]): string {
  if (parts.length < 2) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}
