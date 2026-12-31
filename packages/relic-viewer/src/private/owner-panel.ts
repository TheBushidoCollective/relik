/**
 * The owner's Access panel on a private relic: the one place that answers who
 * can open it. A status line with the relik's own link, then People (pending
 * requests with the requester's address and fingerprint, readers, invitations),
 * Links, Public copies, and the delete entry point.
 *
 * Every owner action that changes access goes through the passkey: grant
 * picks versions, then one tap unlocks the owner identity and attests the
 * grant. The owner does not type or read out a fingerprint. Decline needs no
 * tap.
 */

import {
  type AccessLevel,
  type AccessRequestStatement,
  decodeBase64url,
  formatFingerprint,
  identityFingerprint,
  type IdentityStateJSON,
  parseStatement,
  type PartyJSON,
  type PrivateAccessJSON,
  rosterAdmits,
  statementBytes,
  verifyStatement,
  type GrantJSON,
  type WrapJSON,
  wrapVersionKey,
} from '@relic/format/private';
import { withEntry } from '@relic/format';
import { copyText } from '../popover.ts';
import type { ReadyView, ViewerDeps } from '../viewer.ts';
import { createDeleteDialog, type DeleteDialog } from './delete.ts';
import { createShareSection } from './share-section.ts';
import {
  createInvitationsSection,
  type InvitationCounts,
} from './invitations-section.ts';
import {
  describeVersions,
  formatUtcDay,
  versionsSentence,
} from './access-log.ts';
import {
  fingerprintGroups,
  h,
  icon,
  passkeyLabel,
  placeUnderBand,
  privateApi,
  problemMessage,
  setChildren,
  waiting,
} from './fingerprint-input.ts';
import {
  CAN_LABEL,
  checkLinks,
  type CheckedLink,
  createLinksSection,
  isOpen,
  levelKey,
  levelPick,
  listLinks,
  ownerKeysOf,
  plural,
  setAccessLevel,
  type SharingFlags,
  sharingOf,
  verifiedLevel,
} from './links-section.ts';
import { nowMs } from './keys.ts';
import { privateKeysOf } from './ops.ts';
import { VerificationRefusedError } from './refusal.ts';
import {
  createRevokeDialog,
  type RevokeDialog,
  rosterGrants,
  verifiedPartyKeys,
} from './rekey.ts';
import { publicCopiesSection } from './public-copy-panel.ts';
import { observeRosterFloor } from './roster-floor.ts';

export interface OwnerPanelContext {
  readonly relicId: string;
  readonly access: PrivateAccessJSON;
  readonly deps: ViewerDeps;
  /** The open version: what a public copy would copy. Absent until the relik is unlocked. */
  readonly view?: ReadyView | undefined;
  /** Called after an action changed the relic (a grant, a revoke, a delete), so the page reloads. */
  onChanged(): void;
  /** The requester's identity ID from the mail link (`?grant=`): their card is listed first. */
  readonly focusRequester?: string;
  readonly prefill?: readonly string[];
  /**
   * `focused` is the mail link's view: one card for the requester, in the host,
   * with no side sheet. The reader hides its own unlock card while it shows.
   */
  readonly mode?: 'panel' | 'focused';
  /** Focused mode: the owner chose to go on to the relik, or has no request left to decide. */
  onDone?(): void;
}

interface PendingRequest {
  readonly requester: PartyJSON;
  readonly requested_at: string;
  readonly status: string;
  readonly statement: Record<string, unknown>;
  readonly identity_signature: string;
}

interface PanelData {
  readonly access: PrivateAccessJSON;
  readonly requests: readonly PendingRequest[];
  readonly grants: readonly GrantJSON[];
  /** The grantee identities this browser's floor admits: a grant the owner revoked is not one. */
  readonly admitted: ReadonlySet<string>;
  readonly ownerId: string | undefined;
  readonly devices: readonly {
    readonly label: string;
    readonly revoked_at: string | null;
  }[];
  readonly recovery: PartyJSON | null;
  /** Absent on a service without sharing links. */
  readonly sharing: SharingFlags | undefined;
  /** Each grantee's level, checked against the owner's signature. */
  readonly levels: ReadonlyMap<string, AccessLevel>;
  readonly ownerSigPublicKey: Uint8Array | undefined;
  readonly links: readonly CheckedLink[];
  readonly linksProblem: string | undefined;
}

/**
 * The grantee identities the owner's floor admits for a relic. Each grant is
 * judged by the owner's own signed revocation, and the floor records what was
 * verified, so a grant the service lists live after a verified revocation is not
 * admitted. A panel with no identity on this browser admits nobody.
 */
async function admittedGrantees(
  identity: IdentityStateJSON['identity'],
  relicId: string,
  grants: readonly GrantJSON[]
): Promise<ReadonlySet<string>> {
  if (identity === null) return new Set();
  const roster = await rosterGrants(
    {
      identityId: identity.identity_id,
      sigPublicKey: decodeBase64url(identity.sig_public_key),
    },
    relicId,
    grants
  );
  const floor = observeRosterFloor(identity.identity_id, {
    grants: roster.marks,
  });
  return new Set(
    roster.live
      .filter((grant) => rosterAdmits(floor.grants?.[grant.key], grant.at))
      .map((grant) => grant.granteeIdentityId)
  );
}

/** The versions a grant can list: sealed, not deleted, up to the highest sealed version. */
function grantableVersions(access: PrivateAccessJSON): number[] {
  const deleted = new Set(access.me.deleted_versions);
  const versions: number[] = [];
  for (let version = 1; version <= (access.sealed_version ?? 0); version++) {
    if (!deleted.has(version)) versions.push(version);
  }
  return versions;
}

/** A pending request is shown only when its keys hash to the identity ID and its signed statement verifies. */
async function requestVerifies(
  request: PendingRequest,
  relicId: string
): Promise<boolean> {
  try {
    const keys = await verifiedPartyKeys(request.requester);
    const statement: AccessRequestStatement = parseStatement(
      'access_request',
      request.statement
    );
    return (
      statement.relic_id === relicId &&
      statement.requester_identity_id ===
        request.requester.identity.identity_id &&
      (await verifyStatement(
        keys.sigPublicKey,
        statementBytes('access_request', statement),
        request.identity_signature
      ))
    );
  } catch {
    return false;
  }
}

/**
 * Render the owner's access panel into `host`. The panel and its two dialogs
 * (revoke, delete) are built here; the caller decides where `host` sits.
 */
export function openAccessPanel(
  host: HTMLElement,
  ctx: OwnerPanelContext
): void {
  let latest: PrivateAccessJSON = ctx.access;
  /** Set when links and levels are offered for this relik. */
  let offering: SharingFlags | undefined;
  const notice = h('p', {
    class: 'panel-notice',
    id: 'panel-notice',
    role: 'status',
    hidden: true,
  });
  const requestsHost = h('div', { id: 'requests', class: 'dash-grid' });
  const grantList = h('ul', { class: 'row-list', id: 'grants' });
  // `?access=share&level=` asks the new-person rows to start at that level.
  const asking = new URL(ctx.deps.locationHref).searchParams;
  const asked = asking.get('level');
  const share = createShareSection({
    relicId: ctx.relicId,
    deps: ctx.deps,
    ...(ctx.prefill === undefined ? {} : { prefill: ctx.prefill }),
    ...(asked === 'view' || asked === 'comment' || asked === 'edit'
      ? { prefillLevel: asked }
      : {}),
    onChanged: (message) => {
      showAdding(false);
      ctx.onChanged();
      void refresh(message, true);
    },
  });
  const invitations = createInvitationsSection({
    relicId: ctx.relicId,
    deps: ctx.deps,
    // A confirmed claimant becomes a reader, so the whole panel reloads.
    onChanged: () => {
      ctx.onChanged();
      void refresh('', true);
    },
    inviteAgain: (email) => {
      showAdding(true);
      share.fill([email]);
    },
  });
  const linksSection = createLinksSection({
    relicId: ctx.relicId,
    deps: ctx.deps,
    onChanged: () => {
      ctx.onChanged();
      void refresh('', true);
    },
  });
  const deleteOpen = h(
    'button',
    { type: 'button', class: 'btn is-danger', 'data-action': 'delete-relic' },
    'Delete versions or the relik'
  );
  const deleteLead = h('p', { class: 'panel-empty' });
  /** The delete section says so when the relik has public copies. */
  const paintDeleteLead = (copies: number): void => {
    deleteLead.textContent = `Remove chosen versions or the whole relik, with every reader\u2019s keys for them. It can\u2019t be undone.${copies > 0 ? ' Public copies of them go too.' : ''}`;
  };
  paintDeleteLead(0);

  const revoke: RevokeDialog = createRevokeDialog({
    relicId: ctx.relicId,
    deps: ctx.deps,
    onSettled: () => {
      ctx.onChanged();
      void refresh('');
    },
  });
  const remove: DeleteDialog = createDeleteDialog({
    relicId: ctx.relicId,
    deps: ctx.deps,
    onSettled: (message, whole) => {
      ctx.onChanged();
      if (!whole) void refresh(message);
    },
  });
  deleteOpen.addEventListener('click', () => remove.open(latest));

  const deleteSection = h(
    'section',
    { class: 'panel-section', 'aria-labelledby': 'delete-title' },
    h('h3', { id: 'delete-title' }, 'Delete'),
    deleteLead,
    h('div', {}, deleteOpen)
  );
  const foot = h(
    'p',
    { class: 'panel-foot' },
    'Devices, recovery and the access log are on your ',
    h('a', { href: '/dashboard', id: 'to-dashboard' }, 'dashboard'),
    '.'
  );

  const statusCount = h('p', {
    class: 'share-count',
    'data-share-count': true,
  });
  const statusLead = h('p', { class: 'panel-lead' });
  const keyHost = h('div', {});
  const copied = h('span', { class: 'copy-note', 'aria-live': 'polite' });
  const copyAddress = h(
    'button',
    { type: 'button', class: 'btn', 'data-action': 'copy-address' },
    'Copy link'
  );
  copyAddress.addEventListener('click', () => {
    // In a folder the link opens the file on screen, not the folder's default.
    const folder = ctx.view?.folder;
    const url = withEntry(
      new URL(`/${ctx.relicId}`, ctx.deps.locationHref).href,
      folder?.manifest.entries[folder.index]?.path
    );
    void copyText(url).then((ok) => {
      setChildren(copied, ok ? 'Copied.' : `Copy failed. The link is ${url}`);
    });
  });
  const peopleCount = h('span', {});
  const addOpen = h(
    'button',
    { type: 'button', class: 'btn', 'data-action': 'add-people' },
    'Add people'
  );
  const addClose = h(
    'button',
    { type: 'button', class: 'btn', 'data-action': 'add-close' },
    'Cancel'
  );
  const addBox = h('div', { class: 'add-box' }, share.element, addClose);
  addOpen.addEventListener('click', () => {
    showAdding(true);
    addBox.querySelector<HTMLInputElement>('[data-share-input]')?.focus();
  });
  addClose.addEventListener('click', () => showAdding(false));
  const copies = publicCopiesSection({
    relicId: ctx.relicId,
    deps: ctx.deps,
    view: ctx.view,
    link: false,
    expiresAt: () => latest.expires_at,
    onCopies: paintDeleteLead,
  });
  const peopleSection = h(
    'section',
    { class: 'panel-section people-block', 'data-people-section': true },
    h('h3', {}, 'People ', peopleCount),
    requestsHost,
    grantList,
    invitations.element,
    share.links,
    addBox,
    addOpen
  );

  function showAdding(open: boolean): void {
    addBox.hidden = !open;
    addOpen.hidden = open;
  }

  showAdding(asking.get('access') === 'share' || !!ctx.prefill?.length);

  const panel = h(
    'aside',
    {
      class: 'access-panel',
      id: 'access-panel',
      role: 'dialog',
      'aria-labelledby': 'panel-title',
    },
    h(
      'div',
      { class: 'panel-head' },
      h(
        'h2',
        { class: 'panel-title', id: 'panel-title', tabindex: '-1' },
        'Access ',
        h('span', { class: 'accession' }, ctx.relicId)
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'panel-close',
          id: 'panel-close',
          'aria-label': 'Close access',
          onclick: () => {
            panel.hidden = true;
            ctx.onDone?.();
          },
        },
        icon('cross')
      )
    ),
    h(
      'div',
      { class: 'panel-body' },
      h(
        'div',
        { class: 'share-status' },
        statusCount,
        statusLead,
        h('div', { class: 'link-actions' }, copyAddress, copied),
        keyHost
      ),
      notice,
      peopleSection,
      linksSection.element,
      copies.element,
      deleteSection,
      foot
    ),
    revoke.element,
    remove.element,
    linksSection.dialog
  );
  const focusedView = ctx.mode === 'focused';
  const skip = h(
    'button',
    { type: 'button', class: 'btn', 'data-action': 'grant-skip' },
    'Open the relik instead'
  );
  skip.addEventListener('click', () => ctx.onDone?.());
  if (!focusedView) placeUnderBand(panel);
  host.replaceChildren(
    ...(focusedView
      ? [notice, requestsHost, h('p', { class: 'card-note' }, skip)]
      : [panel])
  );

  function showNotice(text: string, oxide = false): void {
    notice.hidden = text === '';
    setChildren(notice, text);
    notice.classList.toggle('is-oxide', oxide);
  }

  async function load(): Promise<PanelData> {
    const access = await privateApi<PrivateAccessJSON>(
      ctx.deps,
      'GET',
      `/api/relics/${ctx.relicId}/access`
    );
    const requests = await privateApi<{ requests: PendingRequest[] }>(
      ctx.deps,
      'GET',
      `/api/relics/${ctx.relicId}/requests`
    );
    const recipients = await privateApi<{
      devices: { label: string; revoked_at: string | null }[];
      grants: GrantJSON[];
      recovery: PartyJSON | null;
    }>(ctx.deps, 'POST', `/api/relics/${ctx.relicId}/recipients`);
    latest = access;
    const state = await privateKeysOf(ctx.deps).loadIdentityState(ctx.deps);
    const sharing = sharingOf(access);
    const owner =
      sharing === undefined || state.identity === null
        ? undefined
        : ownerKeysOf(state.identity);
    let links: readonly CheckedLink[] = [];
    let linksProblem: string | undefined;
    if (sharing !== undefined) {
      try {
        links = await checkLinks(
          owner,
          ctx.relicId,
          await listLinks(ctx.deps, ctx.relicId),
          nowMs(ctx.deps)
        );
      } catch (error) {
        linksProblem = `The links could not be read. ${problemMessage(error)}`;
      }
    }
    const levels = new Map<string, AccessLevel>();
    if (owner !== undefined) {
      for (const grant of recipients.grants) {
        const id = grant.grantee.identity.identity_id;
        levels.set(
          id,
          await verifiedLevel(
            owner.sigPublicKey,
            { relicId: ctx.relicId, kind: 'identity', id },
            grant.level
          )
        );
      }
    }
    return {
      access,
      ownerId: state.identity?.identity_id,
      requests: requests.requests.filter(
        (request) => request.status === 'pending'
      ),
      grants: recipients.grants,
      admitted: await admittedGrantees(
        state.identity,
        ctx.relicId,
        recipients.grants
      ),
      devices: recipients.devices,
      recovery: recipients.recovery,
      sharing,
      levels,
      ownerSigPublicKey: owner?.sigPublicKey,
      links,
      linksProblem,
    };
  }

  function requestTicket(
    request: PendingRequest,
    verified: boolean,
    access: PrivateAccessJSON,
    focused: boolean
  ): HTMLElement {
    const requester = request.requester;
    const decline = declineButton(request);
    if (!verified) {
      return h(
        'article',
        {
          class: 'request',
          'data-request-identity': requester.identity.identity_id,
          'aria-label': `Request from ${requester.email}`,
        },
        h('div', { class: 'request-who' }, h('strong', {}, requester.email)),
        h(
          'p',
          { class: 'fp-status' },
          'This request doesn\u2019t verify against the requester\u2019s key. Don\u2019t grant it.'
        ),
        h('div', { class: 'card-actions' }, decline)
      );
    }

    const fieldId = `fp-${requester.identity.identity_id.slice(0, 8)}`;
    const top = access.sealed_version ?? 0;
    const picks = h('div', { class: 'version-picks' });
    for (const version of grantableVersions(access)) {
      const current = version === top;
      picks.append(
        h(
          'label',
          { class: 'pick' },
          h('input', {
            type: 'checkbox',
            'data-grant-version': String(version),
            checked: true,
            disabled: current,
            'aria-describedby': current ? `${fieldId}-lock` : undefined,
          }),
          `v${version}`,
          current
            ? h(
                'span',
                { class: 'lock-note', id: `${fieldId}-lock` },
                'current, always included'
              )
            : null
        )
      );
    }

    const grant = h(
      'button',
      {
        type: 'button',
        class: 'action primary',
        'data-action': 'grant',
        disabled: true,
      },
      passkeyLabel(ctx.deps, 'Grant')
    );
    const fingerprint = h('div', {
      class: 'fingerprint',
      'data-fingerprint': 'requester',
    });
    const article = h(
      'article',
      {
        class: focused ? 'request is-focused' : 'request',
        'data-request-identity': requester.identity.identity_id,
        'aria-label': `Request from ${requester.email}`,
      },
      h(
        'div',
        { class: 'request-who' },
        h('strong', {}, requester.email),
        h(
          'span',
          { class: 'request-when' },
          `asked ${formatUtcDay(request.requested_at)}`
        )
      ),
      h(
        'div',
        { class: 'step-fingerprint' },
        h('p', { class: 'step-text' }, 'Their fingerprint'),
        fingerprint
      ),
      h(
        'fieldset',
        { class: 'versions' },
        h('legend', {}, 'Versions they can read'),
        picks,
        h('p', { class: 'pick-note' }, 'Later versions are always included.')
      ),
      offering === undefined
        ? null
        : h(
            'div',
            { class: 'request-level' },
            h('span', { class: 'step-text' }, 'They'),
            levelPick({
              value: 'comment',
              name: requester.email,
              edits: offering.edits,
              onChange: () => {},
            })
          ),
      h('div', { class: 'card-actions', style: 'margin:0' }, grant, decline)
    );

    // The fingerprint is computed here from the identity ID and address the
    // request just verified against, and it is what the grant signs.
    let expected: string | undefined;
    void identityFingerprint(
      requester.identity.identity_id,
      requester.email
    ).then((value) => {
      expected = value;
      fingerprint.replaceChildren(
        ...fingerprintGroups(formatFingerprint(value))
      );
      grant.disabled = false;
      if (focused) article.scrollIntoView?.({ block: 'center' });
    });
    grant.addEventListener('click', () => {
      if (expected === undefined) return;
      void grantAccess(request, article, expected, grant);
    });
    return article;
  }

  function declineButton(request: PendingRequest): HTMLButtonElement {
    const button = h(
      'button',
      { type: 'button', class: 'btn', 'data-action': 'decline' },
      'Decline'
    );
    button.addEventListener('click', () => {
      void decline(request, button);
    });
    return button;
  }

  async function decline(
    request: PendingRequest,
    button: HTMLButtonElement
  ): Promise<void> {
    button.disabled = true;
    try {
      await privateApi(
        ctx.deps,
        'POST',
        `/api/relics/${ctx.relicId}/requests/${request.requester.identity.identity_id}/decline`,
        {}
      );
      await refresh(
        `Declined ${request.requester.email}. They see that when they next open the link; Relik doesn\u2019t email them.`,
        true
      );
    } catch (error) {
      button.disabled = false;
      showNotice(problemMessage(error), true);
    }
  }

  async function grantAccess(
    request: PendingRequest,
    article: HTMLElement,
    fingerprint: string,
    button: HTMLButtonElement
  ): Promise<void> {
    const versions = [
      ...new Set(
        [
          ...article.querySelectorAll<HTMLInputElement>(
            'input[data-grant-version]'
          ),
        ]
          .filter((input) => input.checked)
          .map((input) => Number(input.dataset.grantVersion))
      ),
    ].sort((a, b) => a - b);
    const requester = request.requester;
    const level =
      article.querySelector<HTMLSelectElement>('select[data-level]')?.value;
    const restore = waiting(button);
    try {
      const requesterKeys = await verifiedPartyKeys(requester);
      const at = Date.now();
      const tapped = await privateKeysOf(ctx.deps).attest(ctx.deps, {
        purpose: 'grant',
        relicId: ctx.relicId,
        build: (identityId) => [
          {
            kind: 'grant',
            statement: {
              at,
              fingerprint_typed: fingerprint,
              grantee_email: requester.email,
              grantee_identity_id: requester.identity.identity_id,
              owner_identity_id: identityId,
              relic_id: ctx.relicId,
              versions,
            },
          },
          // Comment is signed too: a level dated after a removal is what adds
          // the person back to editing.
          ...(level === 'view' || level === 'comment' || level === 'edit'
            ? [
                {
                  kind: 'access_level' as const,
                  statement: {
                    at,
                    level,
                    owner_identity_id: identityId,
                    relic_id: ctx.relicId,
                    subject_id: requester.identity.identity_id,
                    subject_kind: 'identity' as const,
                  },
                },
              ]
            : []),
        ],
      });
      const wraps: WrapJSON[] = [];
      for (const version of versions) {
        const fetched = await privateKeysOf(ctx.deps).fetchVersionKey(
          ctx.deps,
          ctx.relicId,
          version,
          tapped.identity
        );
        if (
          fetched.keyJson.owner.identity.identity_id !==
          tapped.identity.identityId
        ) {
          throw new VerificationRefusedError(
            'a version of this relik belongs to another owner, so nothing was granted. Nothing was sent.'
          );
        }
        const wrap = await wrapVersionKey({
          recipientPublicKey: requesterKeys.kemPublicKey,
          relicId: ctx.relicId,
          version,
          key: fetched.key,
        });
        wraps.push({
          recipient_key_id: wrap.recipientKeyId,
          version,
          enc: wrap.enc,
          ct: wrap.ct,
        });
      }
      await privateApi(ctx.deps, 'POST', `/api/relics/${ctx.relicId}/grants`, {
        attestation: tapped.bundle,
        wraps,
      });
      ctx.onChanged();
      await refresh(
        `${requester.email} can open ${describeVersions(versions)} and every later version. Relik emailed them.`,
        true
      );
    } catch (error) {
      restore();
      showNotice(problemMessage(error), true);
    }
  }

  /** One person, their level when levels are offered, and Remove. */
  function personRow(
    grant: GrantJSON,
    level: AccessLevel,
    offered: SharingFlags | undefined
  ): HTMLElement {
    const id = grant.grantee.identity.identity_id;
    const email = grant.grantee.email;
    const versions = grant.statement.versions as number[];
    const remove = h(
      'button',
      {
        type: 'button',
        class: 'btn is-small is-icon',
        'data-action': 'revoke',
        'aria-label': `Remove ${email}`,
        title: 'Remove',
      },
      icon('cross')
    );
    remove.addEventListener('click', () => {
      void openRevoke(grant);
    });
    return h(
      'li',
      { 'data-grantee': id, 'data-share-row': true },
      h('span', { class: 'row-dot' }, icon('user')),
      h('div', { class: 'row-main' }, h('strong', {}, email)),
      h(
        'div',
        { class: 'row-line' },
        h(
          'span',
          { class: 'row-meta' },
          `Since ${formatUtcDay(grant.granted_at)}. ${versionsSentence(versions)} and later.`
        ),
        h(
          'div',
          { class: 'row-end' },
          offered === undefined
            ? null
            : levelPick({
                value: level,
                name: email,
                edits: offered.edits,
                onChange: async (next) => {
                  try {
                    await setAccessLevel(
                      ctx.deps,
                      ctx.relicId,
                      { kind: 'identity', id },
                      next
                    );
                  } catch (error) {
                    showNotice(problemMessage(error), true);
                    throw error;
                  }
                  ctx.onChanged();
                  await refresh(
                    `${email} ${CAN_LABEL[next].toLowerCase().replace('can', 'can now')}.`,
                    true
                  );
                },
              }),
          remove
        )
      )
    );
  }

  function renderReaders(
    data: PanelData,
    invited: InvitationCounts | undefined
  ): void {
    const readers = data.grants.filter((grant) =>
      data.admitted.has(grant.grantee.identity.identity_id)
    );
    grantList.hidden =
      readers.length === 0 &&
      ((invited?.open ?? 0) > 0 || data.requests.length > 0);
    setChildren(
      grantList,
      ...(readers.length > 0
        ? readers.map((grant) =>
            personRow(
              grant,
              data.levels.get(grant.grantee.identity.identity_id) ?? 'comment',
              offering
            )
          )
        : [
            h(
              'li',
              {},
              h(
                'span',
                { class: 'panel-empty' },
                'Add someone by email and they open it with their own passkey.'
              )
            ),
          ])
    );
  }

  async function openRevoke(grant: GrantJSON): Promise<void> {
    try {
      const data = await load();
      const links = data.links.filter(isOpen);
      // Turning links off and blocking edits need what only sharing serves.
      revoke.open(
        {
          identityId: grant.grantee.identity.identity_id,
          email: grant.grantee.email,
        },
        data.access,
        data.sharing === undefined
          ? undefined
          : {
              enabled: data.sharing.links,
              blockEditing: true,
              links,
            }
      );
    } catch (error) {
      showNotice(problemMessage(error), true);
    }
  }

  /**
   * The status line and lead: who can open the relik, and what everyone else
   * gets. `invited` is undefined when the invitations could not be read, and
   * then nothing here claims the owner is alone.
   */
  function paintStatus(
    data: PanelData,
    invited: InvitationCounts | undefined
  ): void {
    const people = data.admitted.size;
    const links = data.links.filter(isOpen).length;
    const { open, accepted } = invited ?? { open: 0, accepted: 0 };
    const parts = [
      people === 0 ? '' : plural(people, 'person', 'people'),
      links === 0 ? '' : plural(links, 'link'),
      open === 0 ? '' : plural(open, 'open invitation'),
      accepted === 0 ? '' : plural(accepted, 'accepted invitation'),
    ].filter((part) => part !== '');
    const only = parts.length === 0 && invited !== undefined;
    setChildren(
      statusCount,
      only ? 'Only you' : parts.join(', ') || 'Invitations not loaded'
    );
    setChildren(peopleCount, people === 0 ? '' : String(people));
    const machines = data.devices.filter(
      (device) => device.revoked_at === null
    ).length;
    const also = [
      machines === 0
        ? ''
        : ` Your ${machines === 1 ? 'approved machine' : `${machines} approved machines`} can open it too, so agents can publish new versions.`,
      data.recovery === null
        ? ''
        : ` ${data.recovery.email} holds your recovery key and can open every version.`,
    ].join('');
    setChildren(
      statusLead,
      `${
        only
          ? 'Nobody else can open this relik. Its own link works for you and shows everyone else a way to ask you.'
          : `Anyone else who opens the relik\u2019s own link can only ask you for access.`
      }${also}`
    );
  }

  async function refresh(message: string, keepNotice = false): Promise<void> {
    if (!focusedView) copies.refresh();
    try {
      const data = await load();
      offering = data.sharing?.links === true ? data.sharing : undefined;
      linksSection.update({
        links: data.links,
        sharing: offering !== undefined,
        edits: offering?.edits === true,
        grantable: grantableVersions(data.access),
        relicExpiresAt:
          data.access.expires_at === null
            ? Number.POSITIVE_INFINITY
            : Date.parse(data.access.expires_at),
        ...(data.linksProblem === undefined
          ? {}
          : { problem: data.linksProblem }),
      });
      setChildren(
        keyHost,
        offering === undefined ? null : levelKey(offering.edits)
      );
      share.update({
        access: data.access,
        admitted: data.admitted,
        ownerId: data.ownerId,
        levels: offering,
      });
      const invited = focusedView
        ? undefined
        : await invitations
            .update(
              data.access,
              offering === undefined || data.ownerSigPublicKey === undefined
                ? undefined
                : {
                    edits: offering.edits,
                    ownerSigPublicKey: data.ownerSigPublicKey,
                  }
            )
            .catch((error: unknown) => {
              showNotice(problemMessage(error), true);
              return undefined;
            });
      setChildren(requestsHost);
      const focus = ctx.focusRequester;
      // The mail link's card is for one requester; the rest wait in the Access panel.
      const listed =
        focusedView && focus !== undefined
          ? data.requests.filter(
              (request) => request.requester.identity.identity_id === focus
            )
          : data.requests;
      if (listed.length === 0 && focusedView) {
        requestsHost.append(
          h('p', { class: 'panel-empty' }, 'No one is waiting.')
        );
      }
      const ordered =
        focus === undefined
          ? listed
          : [
              ...listed.filter(
                (request) => request.requester.identity.identity_id === focus
              ),
              ...listed.filter(
                (request) => request.requester.identity.identity_id !== focus
              ),
            ];
      for (const request of ordered) {
        const verified = await requestVerifies(request, ctx.relicId);
        requestsHost.append(
          requestTicket(
            request,
            verified,
            data.access,
            request.requester.identity.identity_id === focus
          )
        );
      }
      if (focusedView) {
        // With the request decided, going on to the relik is the next step.
        skip.className = listed.length === 0 ? 'action primary' : 'btn';
        skip.textContent =
          listed.length === 0 ? 'Open the relik' : 'Open the relik instead';
      }
      renderReaders(data, invited);
      paintStatus(data, invited);
      if (message || !keepNotice) showNotice(message);
    } catch (error) {
      showNotice(problemMessage(error), true);
    }
  }

  void refresh('');
}
