/**
 * Adding people in the owner's Access panel. The owner types addresses, sees
 * each one's state, picks versions and taps the passkey once. Registered people
 * are granted at once; addresses with no key are invited. The invitation links
 * appear after the tap, once: the owner has Relik send each one or copies it,
 * and they are dropped when the owner is done with them.
 */

import {
  type AccessLevel,
  formatFingerprint,
  type PrivateAccessJSON,
} from '@relic/format/private';
import { copyText } from '../popover.ts';
import type { ViewerDeps } from '../viewer.ts';
import { formatUtcDay, versionsSentence } from './access-log.ts';
import {
  fingerprintGroups,
  h,
  icon,
  passkeyFree,
  passkeyLabel,
  problemMessage,
  setChildren,
  waiting,
} from './fingerprint-input.ts';
import {
  type GrantTarget,
  INVITE_DAYS_DEFAULT,
  INVITE_DAYS_MAX,
  type InviteLink,
  lookupShares,
  type ShareRow,
  shareBatch,
} from './direct-share.ts';
import { levelPick, MAIL_NOTE, mailLink } from './links-section.ts';
import { VerificationRefusedError } from './refusal.ts';

/** A row in the section: a typed address, its state, and what the owner chose for it. */
interface ShareDraft {
  readonly row: ShareRow;
  on: boolean;
  days: number;
  level: AccessLevel;
}

export interface ShareSectionData {
  readonly access: PrivateAccessJSON;
  readonly admitted: ReadonlySet<string>;
  readonly ownerId: string | undefined;
  /** Set when the owner is offered levels; `edits` when edit is one of them. */
  readonly levels?: { readonly edits: boolean } | undefined;
}

export interface ShareSectionOptions {
  readonly relicId: string;
  readonly deps: ViewerDeps;
  /** Called after a grant or an invitation was made, with the notice to show. */
  readonly onChanged: (message: string) => void;
  /** Addresses from `?access=share#to=`: filled in for the owner to add, never looked up on their own. */
  readonly prefill?: readonly string[];
  /** The level a prefilled link asked for (`&level=`). */
  readonly prefillLevel?: AccessLevel;
}

export interface ShareSection {
  /** The form for adding people. */
  readonly element: HTMLElement;
  /** The invitations to send: shown once after a tap, hidden otherwise. */
  readonly links: HTMLElement;
  update(data: ShareSectionData): void;
  /** Puts addresses in the add field, for the owner to look up. */
  fill(emails: readonly string[]): void;
}

const isRegistered = (
  row: ShareRow
): row is Extract<ShareRow, { party: unknown }> =>
  row.kind === 'registered' || row.kind === 'invited';

/** Matches a typed address against the rows already listed, without case. */
function listed(drafts: readonly ShareDraft[], email: string): boolean {
  const wanted = email.toLowerCase();
  return drafts.some((draft) => draft.row.email.toLowerCase() === wanted);
}

interface InviteCard {
  readonly element: HTMLElement;
  /** Have Relik email the invitation. The card says how it went. */
  send(): Promise<boolean>;
  /** The link went out by email, or failed to and the owner copied it. */
  settled(): boolean;
}

function dayOption(days: number, selected: number): HTMLOptionElement {
  return h(
    'option',
    { value: String(days), selected: days === selected },
    days === 1 ? '1 day' : `${days} days`
  );
}

export function createShareSection(options: ShareSectionOptions): ShareSection {
  const { relicId, deps } = options;
  const rows: ShareDraft[] = [];
  let versions = new Set<number>();
  let seeded = false;
  let grantable: number[] = [];
  let expiresAt = 0;
  let admitted: ReadonlySet<string> = new Set();
  let ownerId: string | undefined;
  let levels: { readonly edits: boolean } | undefined;
  let busy = false;
  /** The last batch's invitations. Kept as made, so a repaint never sends again. */
  let cards: readonly InviteCard[] = [];

  const versionsHost = h('div', { class: 'version-picks' });
  const addInput = h('input', {
    class: 'compose-input',
    type: 'text',
    inputmode: 'email',
    autocomplete: 'email',
    spellcheck: 'false',
    placeholder: 'name@example.com',
    'aria-label': 'Email address to share with',
    'data-share-input': true,
  });
  const addButton = h(
    'button',
    { type: 'button', class: 'btn', 'data-add-address': true },
    'Add'
  );
  const addError = h('p', {
    class: 'err',
    role: 'alert',
    'data-share-err': true,
  });
  const rowsHost = h('ul', { class: 'row-list', 'data-share-rows': true });
  const summary = h('p', { class: 'share-sum', 'data-share-summary': true });
  const mailNote = h(
    'p',
    { class: 'copy-note', 'data-invite-mail-note': true },
    `Relik emails each invitation when you share. ${MAIL_NOTE}`
  );
  const shareButton = h(
    'button',
    {
      type: 'button',
      class: 'action primary',
      'data-action': 'share-passkey',
      disabled: true,
    },
    passkeyLabel(deps, 'Share')
  );
  const linksHost = h('section', {
    class: 'panel-section',
    'data-invite-links': true,
    hidden: true,
  });

  const element = h(
    'section',
    { class: 'panel-section', 'data-share-section': true },
    h(
      'p',
      { class: 'panel-lead' },
      "Type each person's email. People with a key are shared with at once. People without one are invited."
    ),
    h(
      'fieldset',
      { class: 'versions' },
      h('legend', {}, 'Versions they can open'),
      versionsHost
    ),
    h('div', { class: 'add-row' }, addInput, addButton),
    addError,
    rowsHost,
    h(
      'div',
      { class: 'share-foot' },
      summary,
      mailNote,
      h('div', {}, shareButton),
      h(
        'p',
        { class: 'passkey-note' },
        passkeyFree(deps)
          ? 'This browser signs each grant and invitation.'
          : 'Your passkey signs each grant and invitation.'
      )
    )
  );

  function selectedGrants(): GrantTarget[] {
    return rows.flatMap((draft) =>
      draft.on && isRegistered(draft.row)
        ? [
            {
              party: draft.row.party,
              fingerprint: draft.row.fingerprint,
              ...(levels === undefined ? {} : { level: draft.level }),
            },
          ]
        : []
    );
  }

  function selectedInvites(): {
    email: string;
    days: number;
    level?: AccessLevel;
  }[] {
    return rows.flatMap((draft) =>
      draft.on && draft.row.kind === 'unregistered'
        ? [
            {
              email: draft.row.email,
              days: draft.days,
              ...(levels === undefined ? {} : { level: draft.level }),
            },
          ]
        : []
    );
  }

  /** The level menu on a row, when levels are offered. */
  function rowLevel(draft: ShareDraft, afterConfirm: boolean): Node | null {
    if (levels === undefined) return null;
    return levelPick({
      value: draft.level,
      name: draft.row.email,
      edits: levels.edits,
      afterConfirm,
      onChange: (level) => {
        draft.level = level;
      },
    });
  }

  function paintSummary(): void {
    const grants = selectedGrants().length;
    const invites = selectedInvites().length;
    mailNote.hidden = invites === 0;
    if (grants === 0 && invites === 0) {
      setChildren(summary, 'Add an address, or check a row, to share.');
    } else {
      const parts: string[] = [];
      if (grants > 0) {
        parts.push(
          `shares with ${grants} ${grants === 1 ? 'person' : 'people'}`
        );
      }
      if (invites > 0) parts.push(`invites ${invites}`);
      const lead = passkeyFree(deps) ? 'This' : 'One passkey tap';
      setChildren(summary, `${lead} ${parts.join(' and ')}.`);
    }
    shareButton.disabled =
      busy || grants + invites === 0 || versions.size === 0;
  }

  function rowFor(draft: ShareDraft, index: number): HTMLElement {
    const { row } = draft;
    const remove = h(
      'button',
      {
        type: 'button',
        class: 'btn is-small is-icon',
        'data-remove-row': true,
        'aria-label': `Remove ${row.email}`,
        title: 'Remove',
        onclick: () => {
          rows.splice(index, 1);
          paintRows();
        },
      },
      icon('cross')
    );
    if (row.kind === 'reader') {
      return h(
        'li',
        { 'data-share-row': true, 'data-share-state': 'reader' },
        h('span', { class: 'row-dot' }, icon('check')),
        h(
          'div',
          { class: 'row-main' },
          h('strong', {}, row.email),
          h('span', { class: 'row-meta' }, 'Already a reader. Nothing to do.')
        ),
        h(
          'div',
          { class: 'row-end' },
          h('span', { class: 'row-kind' }, 'Reader'),
          remove
        )
      );
    }
    if (row.kind === 'self') {
      return h(
        'li',
        { 'data-share-row': true, 'data-share-state': 'self' },
        h('span', { class: 'row-dot' }, icon('user')),
        h(
          'div',
          { class: 'row-main' },
          h('strong', {}, row.email),
          h('span', { class: 'row-meta' }, "That's you")
        ),
        h('div', { class: 'row-end' }, remove)
      );
    }
    if (row.kind === 'unverified') {
      return h(
        'li',
        { 'data-share-row': true, 'data-share-state': 'unverified' },
        h('span', { class: 'row-dot' }, icon('warn')),
        h(
          'div',
          { class: 'row-main' },
          h('strong', {}, row.email),
          h('span', { class: 'row-meta is-oxide' }, 'Reload and try again.')
        ),
        h('div', { class: 'row-end' }, remove)
      );
    }
    if (isRegistered(row)) {
      const invited = row.kind === 'invited';
      const check = h('input', {
        type: 'checkbox',
        class: 'row-check',
        'data-share-grant': true,
        checked: draft.on,
        'aria-label': `Share with ${row.email}`,
        onchange: (event: Event) => {
          draft.on = (event.target as HTMLInputElement).checked;
          paintSummary();
        },
      });
      return h(
        'li',
        { 'data-share-row': true, 'data-share-state': row.kind },
        check,
        h(
          'div',
          { class: 'row-main' },
          h('strong', {}, row.email),
          h(
            'span',
            { class: 'row-meta' },
            invited
              ? 'Accepted your invitation. Sharing lets them open later versions.'
              : 'Has a private-share key. Check this fingerprint with them if you can.'
          )
        ),
        h(
          'div',
          { class: 'row-end' },
          rowLevel(draft, false),
          h(
            'span',
            { class: 'row-kind is-patina' },
            invited ? 'Accepted' : 'Key'
          ),
          remove
        ),
        h(
          'div',
          { class: 'row-extra' },
          h(
            'p',
            { class: 'fingerprint is-small', 'data-fingerprint': 'recipient' },
            ...fingerprintGroups(formatFingerprint(row.fingerprint))
          )
        )
      );
    }
    // unregistered: an address with no key yet
    const open = row.invites.reduce<number | undefined>((latest, invite) => {
      const at = Date.parse(invite.expires_at);
      return latest === undefined || at > latest ? at : latest;
    }, undefined);
    const check = h('input', {
      type: 'checkbox',
      class: 'row-check',
      'data-share-invite': true,
      checked: draft.on,
      'aria-label': `Invite ${row.email}`,
      onchange: (event: Event) => {
        draft.on = (event.target as HTMLInputElement).checked;
        paintSummary();
      },
    });
    const days = h(
      'select',
      {
        'data-invite-days': true,
        'aria-label': `Days the invitation stays open for ${row.email}`,
        onchange: (event: Event) => {
          draft.days = Number((event.target as HTMLSelectElement).value);
          paintSummary();
        },
      },
      ...Array.from({ length: INVITE_DAYS_MAX }, (_, i) =>
        dayOption(i + 1, draft.days)
      )
    );
    const copy =
      open === undefined
        ? `${row.email} hasn't set up a private-share key. Invite them: they confirm this address, then set up a passkey to keep access.`
        : `Invitation open until ${formatUtcDay(open)}.`;
    return h(
      'li',
      { 'data-share-row': true, 'data-share-state': 'unregistered' },
      check,
      h(
        'div',
        { class: 'row-main' },
        h('strong', {}, row.email),
        h('span', { class: 'row-meta' }, copy)
      ),
      h(
        'div',
        { class: 'row-end' },
        h('span', { class: 'row-kind is-oxide' }, 'Invite'),
        remove
      ),
      h(
        'div',
        { class: 'row-extra' },
        rowLevel(draft, true),
        h('label', { class: 'days' }, 'Open for ', days)
      )
    );
  }

  function paintRows(): void {
    if (rows.length === 0) {
      setChildren(
        rowsHost,
        h('li', { class: 'panel-empty' }, 'No addresses yet.')
      );
    } else {
      setChildren(
        rowsHost,
        ...rows.map((draft, index) => rowFor(draft, index))
      );
    }
    paintSummary();
  }

  function paintVersions(): void {
    setChildren(
      versionsHost,
      ...grantable.map((version) => {
        const current = version === currentVersion;
        return h(
          'label',
          { class: 'pick' },
          h('input', {
            type: 'checkbox',
            'data-share-version': String(version),
            checked: versions.has(version) || current,
            disabled: current,
            onchange: (event: Event) => {
              const on = (event.target as HTMLInputElement).checked;
              if (on) versions.add(version);
              else versions.delete(version);
              paintSummary();
            },
          }),
          `v${version}`,
          current
            ? h('span', { class: 'lock-note' }, ' current, always included')
            : null
        );
      })
    );
    paintSummary();
  }

  let currentVersion = 0;

  /** One invitation: how its email went, and its link, which is shown only here. */
  function inviteCard(link: InviteLink): InviteCard {
    const status = h('p', {
      class: 'feedback',
      role: 'status',
      'data-invite-status': true,
    });
    const say = (text: string, bad = false): void => {
      status.classList.toggle('is-bad', bad);
      setChildren(status, text);
    };
    const retry = h(
      'button',
      {
        type: 'button',
        class: 'action primary',
        'data-action': 'invite-send',
        'aria-label': `Send the invitation to ${link.email} again`,
        hidden: true,
      },
      'Send again'
    );
    let outcome: 'sending' | 'sent' | 'failed' = 'sending';
    let kept = false;
    const send = async (): Promise<boolean> => {
      outcome = 'sending';
      paintDone();
      say(`Sending to ${link.email}.`);
      try {
        await mailLink(
          deps,
          relicId,
          { kind: 'invites', id: link.inviteId },
          { secret: link.secret }
        );
        say(`Sent to ${link.email}.`);
        retry.hidden = true;
        outcome = 'sent';
        return true;
      } catch (error) {
        say(problemMessage(error), true);
        retry.hidden = false;
        outcome = 'failed';
        return false;
      } finally {
        paintDone();
      }
    };
    const copied = h('span', { class: 'feedback', 'aria-live': 'polite' });
    const copy = h(
      'button',
      {
        type: 'button',
        class: 'btn',
        'data-action': 'invite-copy',
        'aria-label': `Copy the invitation link for ${link.email}`,
      },
      'Copy link'
    );
    copy.addEventListener('click', () => {
      void copyText(link.url).then((ok) => {
        kept ||= ok;
        paintDone();
        setChildren(
          copied,
          ok ? 'Copied.' : 'Copy failed. Select the link and copy it.'
        );
      });
    });
    retry.addEventListener('click', () => {
      const restore = waiting(retry, 'Sending');
      void send().then((sent) => {
        restore();
        // The button that had the focus is gone.
        if (sent) copy.focus();
      });
    });
    say(`Sending to ${link.email}.`);
    return {
      send,
      settled: () => outcome === 'sent' || (outcome === 'failed' && kept),
      element: h(
        'div',
        { class: 'link-card', 'data-invite-link': link.inviteId },
        h('strong', {}, link.email),
        h(
          'span',
          { class: 'row-meta' },
          `Open until ${formatUtcDay(link.expiresAt)}. ${versionsSentence(link.versions)}.`
        ),
        status,
        h('p', { class: 'link-text', 'data-link-text': true }, link.url),
        h('div', { class: 'link-actions' }, retry, copy, copied)
      ),
    };
  }

  const done = h(
    'button',
    { type: 'button', class: 'btn', 'data-action': 'links-done' },
    'Done'
  );
  done.addEventListener('click', () => {
    cards = [];
    paintLinks();
  });

  /** Done throws the only copy of each link away, so it waits for all of them. */
  function paintDone(): void {
    done.disabled = cards.some((card) => !card.settled());
  }

  function paintLinks(): void {
    linksHost.hidden = cards.length === 0;
    if (cards.length === 0) {
      setChildren(linksHost);
      return;
    }
    paintDone();
    setChildren(
      linksHost,
      h('h4', {}, cards.length === 1 ? 'Invitation' : 'Invitations'),
      h(
        'p',
        { class: 'panel-lead' },
        "If an email doesn't arrive, copy the link and pass it on. It opens only for the address it names. It's shown once, so if you lose it, cancel the invitation and invite again."
      ),
      ...cards.map((card) => card.element),
      h('div', {}, done)
    );
  }

  async function addAddresses(): Promise<void> {
    const typed = addInput.value
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part !== '');
    const unique: string[] = [];
    for (const email of typed) {
      if (
        !listed(rows, email) &&
        !unique.some((seen) => seen.toLowerCase() === email.toLowerCase())
      ) {
        unique.push(email);
      }
    }
    if (unique.length === 0) return;
    if (unique.length + rows.length > 20) {
      setChildren(addError, 'Add up to 20 addresses per share.');
      return;
    }
    addButton.disabled = true;
    setChildren(addError, '');
    try {
      const found = await lookupShares(
        deps,
        relicId,
        unique,
        admitted,
        ownerId
      );
      for (const row of found) {
        rows.push({
          row,
          on:
            row.kind === 'registered' || row.kind === 'invited'
              ? true
              : row.kind === 'unregistered'
                ? !row.invites.length
                : false,
          days: INVITE_DAYS_DEFAULT,
          level:
            options.prefillLevel === 'edit' && levels?.edits !== true
              ? 'comment'
              : (options.prefillLevel ?? 'comment'),
        });
      }
      addInput.value = '';
      paintRows();
    } catch (error) {
      setChildren(addError, problemMessage(error));
    } finally {
      addButton.disabled = false;
    }
  }

  /** One at a time: a batch of twenty would trip the mail provider's own limit. */
  async function sendAll(batch: readonly InviteCard[]): Promise<void> {
    for (const card of batch) await card.send();
  }

  async function share(): Promise<void> {
    const picked = [...versions].sort((a, b) => a - b);
    if (picked.length === 0) {
      setChildren(addError, 'Choose at least one version.');
      return;
    }
    const grants = selectedGrants();
    const invites = selectedInvites();
    const restore = waiting(shareButton);
    busy = true;
    try {
      const origin = new URL(deps.locationHref).origin;
      const made = await shareBatch(deps, {
        relicId,
        versions: picked,
        relicExpiresAt: expiresAt,
        grants,
        invites: invites.map((invite) => ({
          email: invite.email,
          days: invite.days,
        })),
        origin,
      });
      const fresh = made.map(inviteCard);
      // An earlier invitation nobody has yet keeps its card.
      cards = [...cards.filter((card) => !card.settled()), ...fresh];
      const parts: string[] = [];
      if (grants.length > 0) {
        parts.push(
          `Shared directly with ${grants.length} ${grants.length === 1 ? 'person' : 'people'}. Relik emailed them.`
        );
      }
      if (made.length > 0) {
        parts.push(`Invited ${made.length}.`);
      }
      rows.length = 0;
      setChildren(addError, '');
      paintRows();
      paintLinks();
      void sendAll(fresh);
      options.onChanged(parts.join(' '));
    } catch (error) {
      if (error instanceof VerificationRefusedError) {
        setChildren(addError, error.message);
      } else {
        setChildren(addError, problemMessage(error));
      }
    } finally {
      busy = false;
      restore();
      paintSummary();
    }
  }

  addInput.addEventListener('keydown', (event) => {
    if ((event as KeyboardEvent).key === 'Enter') void addAddresses();
  });
  addButton.addEventListener('click', () => {
    void addAddresses();
  });
  shareButton.addEventListener('click', () => {
    void share();
  });

  if (options.prefill !== undefined && options.prefill.length > 0) {
    addInput.value = options.prefill.join(', ');
  }
  paintRows();

  return {
    element,
    links: linksHost,
    update(data) {
      admitted = data.admitted;
      ownerId = data.ownerId;
      levels = data.levels;
      expiresAt =
        data.access.expires_at === null
          ? Number.POSITIVE_INFINITY
          : Date.parse(data.access.expires_at);
      currentVersion = data.access.sealed_version ?? 0;
      grantable = [];
      const deleted = new Set(data.access.me.deleted_versions);
      for (let version = 1; version <= currentVersion; version++) {
        if (!deleted.has(version)) grantable.push(version);
      }
      if (!seeded) {
        versions = new Set(grantable);
        seeded = true;
      } else {
        versions = new Set(
          [...versions].filter((version) => grantable.includes(version))
        );
      }
      if (grantable.includes(currentVersion)) versions.add(currentVersion);
      paintVersions();
      paintRows();
      paintLinks();
    },
    fill(emails) {
      addInput.value = emails.join(', ');
      // Invite again fills a field far up the panel; focus brings it into view.
      addInput.focus();
    },
  };
}
