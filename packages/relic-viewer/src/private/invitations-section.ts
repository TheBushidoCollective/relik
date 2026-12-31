import {
  type AccessLevel,
  formatFingerprint,
  type InviteJSON,
  type PrivateAccessJSON,
} from '@relic/format/private';
import type { ViewerDeps } from '../viewer.ts';
import { formatUtcDay, versionsSentence } from './access-log.ts';
import {
  grantTargetFor,
  shareBatch,
  type GrantTarget,
} from './direct-share.ts';
import { listInvites, revokeInvite } from './invite-wire.ts';
import { levelPick, setAccessLevel, verifiedLevel } from './links-section.ts';
import {
  fingerprintGroups,
  h,
  icon,
  passkeyLabel,
  problemMessage,
  setChildren,
  waiting,
} from './fingerprint-input.ts';
import { verifiedPartyKeys } from './rekey.ts';

interface StateLook {
  readonly mark: 'clock' | 'check' | 'cross' | undefined;
  readonly kind: string;
  readonly tone: string;
}

/** What each invitation state shows at the row's start and end (mock IV1). */
const STATE_LOOK: Readonly<Record<InviteJSON['status'], StateLook>> = {
  open: { mark: 'clock', kind: 'Open', tone: ' is-oxide' },
  claimed: { mark: undefined, kind: 'Accepted', tone: ' is-patina' },
  confirmed: { mark: 'check', kind: 'Reader', tone: ' is-patina' },
  expired: { mark: 'cross', kind: 'Expired', tone: '' },
  revoked: { mark: 'cross', kind: 'Cancelled', tone: '' },
};

/** The row's line under the address, by state. */
function stateCopy(invite: InviteJSON): string {
  switch (invite.status) {
    case 'open':
      return `Invited ${formatUtcDay(invite.created_at)}, open until ${formatUtcDay(invite.expires_at)}. ${versionsSentence(invite.versions)}.`;
    case 'claimed':
      return 'Accepted your invitation. Sharing lets them open later versions.';
    case 'confirmed':
      return 'Confirmed. They can open every version, now and later.';
    case 'expired':
      return `Expired ${formatUtcDay(invite.expires_at)}, unused.`;
    case 'revoked':
      return 'Cancelled. The link no longer opens.';
  }
}

/** Addresses in a sentence, each in bold: "a", "a and b", "a, b and c". */
function addressList(emails: readonly string[]): (Node | string)[] {
  return emails.flatMap((email, index) => [
    ...(index === 0 ? [] : [index === emails.length - 1 ? ' and ' : ', ']),
    h('strong', {}, email),
  ]);
}

/** Set when the owner is offered levels on invitations. */
export interface InvitationLevels {
  readonly edits: boolean;
  /** The owner's signing key, which every stored level is checked against. */
  readonly ownerSigPublicKey: Uint8Array;
}

export interface InvitationCounts {
  /** Sent and not used yet. */
  readonly open: number;
  /** Accepted, reading the invited versions, and not shared with directly yet. */
  readonly accepted: number;
}

export function createInvitationsSection(options: {
  readonly relicId: string;
  readonly deps: ViewerDeps;
  readonly onChanged: () => void;
  readonly inviteAgain: (email: string) => void;
}): {
  element: HTMLElement;
  /** Repaints the list, and counts who it lets in. */
  update(
    access: PrivateAccessJSON,
    levels?: InvitationLevels
  ): Promise<InvitationCounts>;
} {
  const section = h('section', {
    class: 'panel-section',
    'data-invites-section': true,
  });
  let access: PrivateAccessJSON;
  let levels: InvitationLevels | undefined;
  const selected = new Map<string, GrantTarget>();
  const openCount = h('span', {});
  const notice = h('div', {
    class: 'panel-notice',
    role: 'status',
    hidden: true,
  });
  const error = h('p', {
    role: 'alert',
    class: 'panel-notice is-oxide',
    hidden: true,
  });
  const list = h('ul', { class: 'row-list' });
  const confirm = h(
    'button',
    {
      type: 'button',
      class: 'action primary',
      'data-action': 'invite-confirm',
      disabled: true,
    },
    passkeyLabel(options.deps, 'Confirm')
  );
  const foot = h(
    'div',
    { class: 'share-foot', hidden: true },
    h(
      'p',
      { class: 'share-sum' },
      'Confirming shares every sealed version with the people you checked, and later versions as you seal them.'
    ),
    h('div', {}, confirm)
  );
  function showNotice(...children: (Node | string)[]): void {
    error.hidden = true;
    notice.hidden = children.length === 0;
    setChildren(
      notice,
      ...(children.length === 0 ? [] : [h('p', {}, ...children)])
    );
  }
  function showError(err: unknown): void {
    notice.hidden = true;
    error.hidden = false;
    error.textContent = problemMessage(err);
  }
  /** Grant the accepted invitations of `targets`, at their levels, in one tap. */
  function confirmTargets(
    targets: readonly GrantTarget[],
    button: HTMLButtonElement
  ): void {
    const restore = waiting(button);
    const confirmed = targets.map((target) => target.party.email);
    const versions = Array.from(
      { length: access.sealed_version ?? 0 },
      (_, i) => i + 1
    ).filter((version) => !access.me.deleted_versions.includes(version));
    void shareBatch(options.deps, {
      relicId: options.relicId,
      versions,
      relicExpiresAt:
        access.expires_at === null
          ? Number.POSITIVE_INFINITY
          : Date.parse(access.expires_at),
      grants: targets,
      invites: [],
      origin: new URL(options.deps.locationHref).origin,
    })
      .then(() => {
        showNotice(
          'Shared directly with ',
          ...addressList(confirmed),
          '. Relik emails them now.'
        );
        options.onChanged();
      })
      .catch(showError)
      .finally(() => {
        restore();
        confirm.disabled = selected.size === 0;
      });
  }
  async function update(
    next: PrivateAccessJSON,
    nextLevels?: InvitationLevels
  ): Promise<InvitationCounts> {
    access = next;
    levels = nextLevels;
    const invites = await listInvites(options.deps, options.relicId);
    selected.clear();
    const nodes: HTMLElement[] = [];
    for (const invite of invites) {
      const look = STATE_LOOK[invite.status];
      const level =
        levels === undefined
          ? undefined
          : await verifiedLevel(
              levels.ownerSigPublicKey,
              {
                relicId: options.relicId,
                kind: 'invite',
                id: invite.invite_id,
              },
              invite.level
            );
      const main = h(
        'div',
        { class: 'row-main' },
        h('strong', {}, invite.invited_email),
        h(
          'span',
          { class: 'row-meta' },
          invite.status === 'claimed' && level === 'edit'
            ? 'Accepted your invitation. They can comment now, and edit once you confirm it\u2019s them.'
            : stateCopy(invite)
        )
      );
      const end = h(
        'div',
        { class: 'row-end' },
        h('span', { class: `row-kind${look.tone}` }, look.kind)
      );
      const action = (
        name: string,
        title: string,
        tone: string,
        handler: (button: HTMLButtonElement) => void
      ) => {
        const button = h(
          'button',
          { type: 'button', class: `btn is-small${tone}`, 'data-action': name },
          title
        );
        button.addEventListener('click', () => handler(button));
        end.append(button);
      };
      let lead: HTMLElement = h(
        'span',
        { class: 'row-dot' },
        look.mark === undefined ? null : icon(look.mark)
      );
      let extra: HTMLElement | null = null;
      if (invite.status === 'claimed' && invite.claimed_by !== null) {
        try {
          await verifiedPartyKeys(invite.claimed_by);
          const target = await grantTargetFor(invite.claimed_by);
          extra = h(
            'div',
            { class: 'row-extra' },
            h('span', { class: 'fp-caption' }, 'Their fingerprint'),
            h(
              'p',
              {
                class: 'fingerprint is-small',
                'data-fingerprint': 'claimant',
              },
              ...fingerprintGroups(formatFingerprint(target.fingerprint))
            )
          );
          if (level === 'edit') {
            // Editing is confirmed one person at a time, after the owner has
            // seen who holds the key.
            const editing = h(
              'button',
              {
                type: 'button',
                class: 'action primary',
                'data-action': 'confirm-editor',
              },
              passkeyLabel(options.deps, 'Confirm editing')
            );
            editing.addEventListener('click', () =>
              confirmTargets([{ ...target, level: 'edit' }], editing)
            );
            const keep = h(
              'button',
              {
                type: 'button',
                class: 'btn',
                'data-action': 'keep-comment',
              },
              'Keep at comment'
            );
            keep.addEventListener('click', () =>
              confirmTargets([target], keep)
            );
            extra.append(editing, keep);
          } else {
            let picked: AccessLevel | undefined = level;
            const choice = (): GrantTarget =>
              picked === undefined ? target : { ...target, level: picked };
            const check = h('input', {
              type: 'checkbox',
              class: 'row-check',
              checked: true,
              'data-confirm-pick': true,
              'aria-label': `Confirm ${invite.invited_email}`,
            });
            selected.set(invite.invite_id, choice());
            check.addEventListener('change', () => {
              if (check.checked) selected.set(invite.invite_id, choice());
              else selected.delete(invite.invite_id);
              confirm.disabled = selected.size === 0;
            });
            lead = check;
            if (levels !== undefined && level !== undefined) {
              end.prepend(
                levelPick({
                  value: level,
                  name: invite.invited_email,
                  edits: levels.edits,
                  onChange: (next) => {
                    picked = next;
                    if (check.checked) selected.set(invite.invite_id, choice());
                  },
                })
              );
            }
          }
        } catch {
          lead = h('span', { class: 'row-dot' }, icon('warn'));
          main.append(
            h('span', { class: 'row-meta is-oxide' }, 'Reload and try again.')
          );
        }
      }
      if (
        invite.status === 'open' &&
        levels !== undefined &&
        level !== undefined
      ) {
        end.prepend(
          levelPick({
            value: level,
            name: invite.invited_email,
            edits: levels.edits,
            afterConfirm: true,
            onChange: async (next) => {
              try {
                await setAccessLevel(
                  options.deps,
                  options.relicId,
                  { kind: 'invite', id: invite.invite_id },
                  next
                );
              } catch (err) {
                showError(err);
                throw err;
              }
              options.onChanged();
            },
          })
        );
      }
      if (invite.status === 'open' || invite.status === 'claimed') {
        const open = invite.status === 'open';
        action(
          open ? 'invite-cancel' : 'invite-remove',
          open ? 'Cancel' : 'Remove',
          ' is-oxide',
          (button) => {
            button.disabled = true;
            void revokeInvite(options.deps, options.relicId, invite.invite_id)
              .then(() => {
                if (open) {
                  showNotice(
                    'Invitation to ',
                    h('strong', {}, invite.invited_email),
                    ' cancelled. Its link no longer opens.'
                  );
                } else showNotice();
                options.onChanged();
              })
              .catch((err: unknown) => {
                button.disabled = false;
                showError(err);
              });
          }
        );
      } else if (invite.status === 'expired') {
        action('invite-again', 'Invite again', '', () =>
          options.inviteAgain(invite.invited_email)
        );
      }
      const entry = h(
        'li',
        {
          'data-invite': invite.invite_id,
          'data-invite-state': invite.status,
        },
        lead,
        main,
        end,
        extra
      );
      nodes.push(entry);
    }
    setChildren(
      list,
      ...(nodes.length
        ? nodes
        : [h('li', { class: 'panel-empty' }, 'No invitations yet.')])
    );
    const open = invites.filter((invite) => invite.status === 'open').length;
    setChildren(openCount, open === 0 ? '' : `${open} open`);
    const accepted = invites.filter(
      (invite) => invite.status === 'claimed'
    ).length;
    foot.hidden = accepted === 0;
    confirm.disabled = selected.size === 0;
    return { open, accepted };
  }
  confirm.addEventListener('click', () => {
    confirmTargets([...selected.values()], confirm);
  });
  section.append(
    h('h3', {}, 'Invitations', openCount),
    notice,
    error,
    list,
    foot
  );
  return { element: section, update };
}
