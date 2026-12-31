/**
 * Hard delete (section 4.7 and 4.13, mock `#delete-dialog`). The owner
 * chooses versions or the whole relic. The delete is attested with the
 * passkey over the exact scope, so the service removes only what was chosen.
 * The current version can only go with the whole relic. Public copies of what
 * is deleted go with it, and the dialog says how many.
 */

import type { PrivateAccessJSON } from '@relic/format/private';
import type { ViewerDeps } from '../viewer.ts';
import { privateKeysOf } from './ops.ts';
import { listPublicCopies, type PublicCopyEntry } from './public-copy.ts';
import {
  h,
  passkeyFree,
  passkeyLabel,
  privateApi,
  problemMessage,
  setChildren,
  waiting,
} from './fingerprint-input.ts';
import { describeVersions } from './access-log.ts';

export interface DeleteContext {
  readonly relicId: string;
  readonly deps: ViewerDeps;
  /** Called with the outcome line after a delete settles. */
  onSettled(message: string, whole: boolean): void;
}

export interface DeleteDialog {
  readonly element: HTMLDialogElement;
  /**
   * Opens the dialog. With the relik's access record the owner may choose
   * versions; without one only the whole relik can go, which is all a link
   * relik offers.
   */
  open(access?: PrivateAccessJSON): void;
}

export function createDeleteDialog(ctx: DeleteContext): DeleteDialog {
  const picks = h('div', {
    class: 'version-picks delete-versions',
    id: 'delete-versions',
    role: 'group',
    'aria-label': 'Versions to delete',
  });
  const outcome = h('p', {
    class: 'dash-outcome',
    id: 'delete-outcome',
    role: 'status',
    'aria-live': 'polite',
  });
  const versionsRadio = h('input', {
    type: 'radio',
    name: 'delete-scope',
    value: 'versions',
    checked: true,
  });
  const allRadio = h('input', {
    type: 'radio',
    name: 'delete-scope',
    value: 'all',
  });
  const lost = h('p', {
    class: 'sheet-warning',
    id: 'delete-copies',
    hidden: true,
  });
  const confirm = h(
    'button',
    {
      type: 'button',
      class: 'action danger',
      'data-action': 'confirm-delete',
      disabled: true,
    },
    passkeyLabel(ctx.deps, 'Delete')
  );
  const cancel = h(
    'button',
    { type: 'button', class: 'btn', id: 'delete-cancel' },
    'Cancel'
  );
  const choice = h(
    'fieldset',
    { class: 'delete-choice' },
    h('legend', {}, 'What to delete'),
    h(
      'label',
      { class: 'radio' },
      versionsRadio,
      h('span', {}, 'Chosen versions')
    ),
    picks,
    h(
      'label',
      { class: 'radio' },
      allRadio,
      h('span', {}, 'The whole relik, every version')
    )
  );
  const dialog = h(
    'dialog',
    {
      class: 'sheet',
      id: 'delete-dialog',
      'aria-labelledby': 'delete-dialog-title',
    },
    h(
      'div',
      { class: 'sheet-body' },
      h('h2', { id: 'delete-dialog-title', tabindex: '-1' }, 'Delete'),
      choice,
      lost,
      h(
        'p',
        { class: 'sheet-warning', id: 'delete-warning' },
        'Deleting removes the encrypted file from storage at once, with every key, seal and comment for what you choose. Deleting the whole relik also removes its grants and requests. The storage provider keeps a deleted copy, unreadable without the key, for its short retention window before erasing it. It can\u2019t be undone.'
      ),
      h(
        'p',
        { class: 'sheet-fine' },
        `The access log keeps a record of the deletion for as long as your retention setting says.${passkeyFree(ctx.deps) ? '' : ' One passkey tap.'}`
      ),
      h(
        'p',
        { class: 'sheet-always' },
        "This can't be undone, so it always asks."
      ),
      outcome,
      h('div', { class: 'sheet-actions' }, confirm, cancel)
    )
  );

  let access: PrivateAccessJSON | undefined;
  let wholeOnly = false;
  let copies: readonly PublicCopyEntry[] = [];

  function selectedVersions(): number[] {
    return [
      ...picks.querySelectorAll<HTMLInputElement>('input[data-delete-version]'),
    ]
      .filter((input) => input.checked && !input.disabled)
      .map((input) => Number(input.dataset.deleteVersion));
  }

  /** How many public copies the current choice removes. */
  function lostCopies(): number {
    if (wholeOnly || allRadio.checked) return copies.length;
    const chosen = selectedVersions();
    return copies.filter((copy) => chosen.includes(copy.version)).length;
  }

  function sync(): void {
    confirm.disabled = !(allRadio.checked || selectedVersions().length > 0);
    const count = lostCopies();
    lost.hidden = count === 0;
    if (count === 0) return;
    const chosen = selectedVersions();
    const of =
      wholeOnly || allRadio.checked
        ? ''
        : chosen.length === 1
          ? ` of version ${chosen[0]}`
          : ' of those versions';
    setChildren(
      lost,
      h(
        'strong',
        {},
        `${count} public ${count === 1 ? 'copy' : 'copies'}${of} will also be removed.`
      ),
      count === 1
        ? ' Its link stops working at once. '
        : ' Their links stop working at once. ',
      `${passkeyFree(ctx.deps) ? 'This' : 'One passkey tap'} covers what you chose and its public copies.`
    );
  }

  function render(): void {
    if (!access) {
      sync();
      return;
    }
    const whole = allRadio.checked;
    const deleted = new Set(access.me.deleted_versions);
    picks.replaceChildren();
    for (let version = 1; version <= access.current_version; version++) {
      if (deleted.has(version)) continue;
      const current = version === access.current_version;
      const input = h('input', {
        type: 'checkbox',
        'data-delete-version': String(version),
        checked: whole,
        disabled: whole || current,
        'aria-describedby': current ? 'delete-current-note' : undefined,
        onchange: sync,
      });
      picks.append(
        h(
          'label',
          { class: 'pick' },
          input,
          `v${version}`,
          current
            ? h(
                'span',
                { class: 'lock-note', id: 'delete-current-note' },
                'current, goes only with the whole relik'
              )
            : null
        )
      );
    }
    sync();
  }

  versionsRadio.addEventListener('change', render);
  allRadio.addEventListener('change', render);
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => {
    if (confirm.hasAttribute('data-waiting')) event.preventDefault();
  });

  confirm.addEventListener('click', () => {
    const whole = wholeOnly || allRadio.checked;
    const chosen = selectedVersions();
    if ((!access && !wholeOnly) || (!whole && chosen.length === 0)) return;
    void run(whole, chosen);
  });

  async function run(whole: boolean, chosen: readonly number[]): Promise<void> {
    const restore = waiting(confirm);
    const removedCopies = lostCopies();
    const at = Date.now();
    try {
      const tapped = await privateKeysOf(ctx.deps).attest(ctx.deps, {
        purpose: 'delete',
        relicId: ctx.relicId,
        build: (identityId) => [
          {
            kind: 'delete',
            statement: {
              at,
              owner_identity_id: identityId,
              relic_id: ctx.relicId,
              versions: whole ? 'all' : [...chosen].sort((a, b) => a - b),
            },
          },
        ],
      });
      const answer = await privateApi<{
        deleted_versions: number[];
        relic_deleted: boolean;
      }>(ctx.deps, 'POST', `/api/relics/${ctx.relicId}/delete`, {
        attestation: tapped.bundle,
      });
      restore();
      dialog.close();
      const message = answer.relic_deleted
        ? 'Deleted. The relik, its keys, seals, grants, requests and comments are gone. Its link now says it was removed.'
        : `Deleted ${describeVersions(answer.deleted_versions)}. Readers can no longer fetch it.`;
      ctx.onSettled(
        removedCopies === 0
          ? message
          : `${message} Public copies of it are gone too.`,
        answer.relic_deleted
      );
    } catch (error) {
      restore();
      setChildren(outcome, problemMessage(error));
      outcome.className = 'dash-outcome is-bad';
    }
  }

  return {
    element: dialog,
    open(next) {
      access = next;
      wholeOnly = next === undefined;
      choice.hidden = wholeOnly;
      versionsRadio.checked = !wholeOnly;
      allRadio.checked = wholeOnly;
      setChildren(outcome, '');
      outcome.className = 'dash-outcome';
      copies = [];
      render();
      dialog.showModal();
      // The count is a courtesy line: the service removes copies either way.
      void listPublicCopies(ctx.deps, ctx.relicId)
        .then((found) => {
          copies = found;
          sync();
        })
        .catch(() => {});
    },
  };
}
