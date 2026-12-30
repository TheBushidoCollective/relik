/**
 * The Links section of the owner's access panel (sharing links mock states 2, 3
 * and 6), and the owner-side operations on links that the panel, the remove
 * dialog and the dashboard share.
 *
 * A link secret is generated here and lives only in this page: in the URL and
 * the 12 words the owner is shown, and in the escrow sealed to the owner's own
 * key. No request, message or log carries it. Every level and link the service
 * reports is checked against the owner's signatures before it is shown as fact
 * or wrapped to.
 */

import {
  type AccessLevel,
  type AccessSubjectKind,
  decodeBase64url,
  deriveLinkSecrets,
  encodeBase64url,
  encryptLinkBundle,
  generateIdentityKeys,
  generateLinkSecret,
  type IdentityPublicKeys,
  type IdentityStateJSON,
  type LevelJSON,
  LINK_LABEL_MAX_BYTES,
  type LinkJSON,
  LinkVerificationError,
  openLinkEscrow,
  openLinkLabel,
  parseStatement,
  sealLinkEscrow,
  sealLinkLabel,
  signStatement,
  statementBytes,
  type StatementMap,
  verifyLinkGrant,
  verifyLinkRevocation,
  verifySignedStatement,
  type WrapJSON,
  wrapVersionKey,
} from '@relic/format/private';
import { linkUrl } from '@relic/format';
import { copyText } from '../popover.ts';
import type { ViewerDeps } from '../viewer.ts';
import { formatUtcDay } from './access-log.ts';
import {
  h,
  icon,
  privateApi,
  PrivateApiError,
  problemMessage,
  setChildren,
  waiting,
} from './fingerprint-input.ts';
import { nowMs, type UnlockedIdentity } from './keys.ts';
import { privateKeysOf } from './ops.ts';
import { VerificationRefusedError } from './refusal.ts';

const DAY_MS = 86_400_000;

/** What the service says this owner may do. Absent on a service without sharing links. */
export interface SharingFlags {
  /** Links can be made and levels set. Turning a link off works either way. */
  readonly links: boolean;
  /** Edit links, edit invitations and editors. Served with browser editing. */
  readonly edits: boolean;
}

/** The `sharing` field of an access or identity answer. */
export function sharingOf(answer: object | null): SharingFlags | undefined {
  if (answer === null || !('sharing' in answer)) return undefined;
  const sharing = answer.sharing;
  if (typeof sharing !== 'object' || sharing === null) return undefined;
  return {
    links: 'links' in sharing && sharing.links === true,
    edits: 'edits' in sharing && sharing.edits === true,
  };
}

/** The owner's public keys, from the identity this session holds. */
export function ownerKeysOf(
  identity: NonNullable<IdentityStateJSON['identity']>
): IdentityPublicKeys {
  return {
    identityId: identity.identity_id,
    kemPublicKey: decodeBase64url(identity.kem_public_key),
    sigPublicKey: decodeBase64url(identity.sig_public_key),
  };
}

export const CAN_LABEL: Readonly<Record<AccessLevel, string>> = {
  view: 'Can view',
  comment: 'Can comment',
  edit: 'Can edit',
};

const LEVEL_WORDS: Readonly<Record<AccessLevel, readonly [string, string]>> = {
  view: ['View', 'Read and download the file. Comments stay hidden.'],
  comment: [
    'Comment',
    'Also read comments, and add comments, suggestions and decisions after confirming an email address.',
  ],
  edit: [
    'Edit',
    'Also upload new versions, after confirming an email address and setting up a passkey.',
  ],
};

function levelsOffered(edits: boolean): AccessLevel[] {
  return edits ? ['view', 'comment', 'edit'] : ['view', 'comment'];
}

export function plural(
  count: number,
  one: string,
  many: string = `${one}s`
): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The "What view, comment and edit allow" disclosure. */
export function levelKey(edits: boolean): HTMLElement {
  return h(
    'details',
    { class: 'disclosure' },
    h(
      'summary',
      {},
      edits
        ? 'What view, comment and edit allow'
        : 'What view and comment allow'
    ),
    h(
      'dl',
      { class: 'level-key' },
      ...levelsOffered(edits).flatMap((level) => [
        h('dt', {}, LEVEL_WORDS[level][0]),
        h('dd', {}, LEVEL_WORDS[level][1]),
      ])
    ),
    h(
      'p',
      {},
      `None of these stop someone keeping or passing on a copy of what they opened. Only you can share, change settings or delete.`
    )
  );
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const GLYPHS = {
  link: [
    'M6.6 9.4l2.8-2.8',
    'M7.4 4.8l1.2-1.2a2.7 2.7 0 0 1 3.8 3.8l-1.2 1.2',
    'M8.6 11.2l-1.2 1.2a2.7 2.7 0 0 1-3.8-3.8l1.2-1.2',
  ],
  chevron: ['M4 6l4 4 4-4'],
} as const;

export function glyph(name: keyof typeof GLYPHS): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  for (const d of GLYPHS[name]) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

export interface LevelPickOptions {
  readonly value: AccessLevel;
  /** Who the level is for, in the control's name. */
  readonly name: string;
  readonly edits: boolean;
  /** The subject can never be raised to edit (a machine-made link). */
  readonly noEdit?: boolean;
  /** Edit reads "after you confirm": the person has no key yet. */
  readonly afterConfirm?: boolean;
  /** Applies a new level. A rejection puts the old one back. */
  onChange(level: AccessLevel): void | Promise<void>;
}

/** The level menu beside a person, an invitation or a link. */
export function levelPick(options: LevelPickOptions): HTMLElement {
  let value = options.value;
  const offered = levelsOffered(options.edits || value === 'edit');
  const select = h(
    'select',
    { 'data-level': true, 'aria-label': `What ${options.name} can do` },
    ...offered.map((level) =>
      h(
        'option',
        {
          value: level,
          selected: level === value,
          disabled: level === 'edit' && options.noEdit === true,
        },
        `${CAN_LABEL[level]}${level === 'edit' && options.afterConfirm ? ' after you confirm' : ''}`
      )
    )
  );
  const wrapper = h('span', { class: 'level' }, select, glyph('chevron'));
  select.addEventListener('change', () => {
    const picked = select.value as AccessLevel;
    const pending = options.onChange(picked);
    if (pending === undefined) {
      value = picked;
      return;
    }
    select.disabled = true;
    wrapper.setAttribute('data-waiting', '');
    void pending
      .then(
        () => {
          value = picked;
        },
        () => {
          select.value = value;
        }
      )
      .finally(() => {
        select.disabled = false;
        wrapper.removeAttribute('data-waiting');
      });
  });
  return wrapper;
}

/**
 * The level in force for a subject: the owner's signed `access_level` for
 * exactly this relik and subject, else `comment`, which is what a subject with
 * no stored level has.
 */
export async function verifiedLevel(
  ownerSigPublicKey: Uint8Array,
  subject: {
    readonly relicId: string;
    readonly kind: AccessSubjectKind;
    readonly id: string;
  },
  stored: LevelJSON | null | undefined
): Promise<AccessLevel> {
  if (stored === null || stored === undefined) return 'comment';
  const statement = await verifySignedStatement(
    'access_level',
    {
      statement: stored.statement,
      identity_signature: stored.identity_signature,
    },
    ownerSigPublicKey
  );
  return statement !== undefined &&
    statement.relic_id === subject.relicId &&
    statement.subject_kind === subject.kind &&
    statement.subject_id === subject.id
    ? statement.level
    : 'comment';
}

/** One passkey tap sets one subject's level. Returns the identity it unlocked. */
export async function setAccessLevel(
  deps: ViewerDeps,
  relicId: string,
  subject: { readonly kind: AccessSubjectKind; readonly id: string },
  level: AccessLevel
): Promise<UnlockedIdentity> {
  const at = nowMs(deps);
  const tapped = await privateKeysOf(deps).attest(deps, {
    purpose: 'access_level',
    relicId,
    build: (owner) => [
      {
        kind: 'access_level',
        statement: {
          at,
          level,
          owner_identity_id: owner,
          relic_id: relicId,
          subject_id: subject.id,
          subject_kind: subject.kind,
        },
      },
    ],
  });
  await privateApi(
    deps,
    'POST',
    `/api/relics/${encodeURIComponent(relicId)}/levels`,
    { attestation: tapped.bundle }
  );
  return tapped.identity;
}

/** The relik's links, revoked ones included. A service without links has none. */
export async function listLinks(
  deps: ViewerDeps,
  relicId: string
): Promise<readonly LinkJSON[]> {
  try {
    const answer = await privateApi<{ links: LinkJSON[] }>(
      deps,
      'POST',
      `/api/relics/${encodeURIComponent(relicId)}/links/list`,
      {}
    );
    if (!Array.isArray(answer.links)) throw new Error('invalid links answer');
    return answer.links;
  } catch (error) {
    if (error instanceof PrivateApiError && error.status === 404) return [];
    throw error;
  }
}

/** A link as this browser judges it. `live` and `unverified` links may still open. */
export interface CheckedLink {
  readonly json: LinkJSON;
  readonly status: 'live' | 'off' | 'expired' | 'unverified';
  readonly level: AccessLevel;
  /** The verified statement, on a live link. */
  readonly statement?: StatementMap['link_grant'];
}

/** Whether a link may still open the relik. */
export function isOpen(link: CheckedLink): boolean {
  return link.status === 'live' || link.status === 'unverified';
}

/** Check each listed link against the owner's signatures. */
export async function checkLinks(
  owner: IdentityPublicKeys | undefined,
  relicId: string,
  links: readonly LinkJSON[],
  now: number
): Promise<readonly CheckedLink[]> {
  return Promise.all(
    links.map(async (json): Promise<CheckedLink> => {
      const level = json.level;
      // The service refuses a link it marked off, so its word is enough to
      // stop offering it. A verified revocation counts whatever it says.
      if (
        json.revoked_at !== null ||
        (owner !== undefined &&
          json.revocation !== null &&
          (await verifyLinkRevocation({
            revocation: json.revocation,
            owner,
            relicId,
            linkId: json.link_id,
          })) !== undefined)
      ) {
        return { json, status: 'off', level };
      }
      if (owner === undefined) return { json, status: 'unverified', level };
      try {
        const verified = await verifyLinkGrant({
          grant: json.link,
          levelStatement: json.level_statement,
          owner,
          relicId,
          linkId: json.link_id,
          now,
        });
        return {
          json,
          status: 'live',
          level: verified.level,
          statement: verified.statement,
        };
      } catch (error) {
        if (!(error instanceof LinkVerificationError)) throw error;
        return {
          json,
          status: error.check === 'expired' ? 'expired' : 'unverified',
          level,
        };
      }
    })
  );
}

/** The first four characters of a link ID: how the owner tells links apart. */
export function shortLinkId(linkId: string): string {
  return linkId.slice(0, 4);
}

/** Sign and send the revocation of one link with an identity already unlocked. */
export async function turnOffLink(
  deps: ViewerDeps,
  identity: UnlockedIdentity,
  relicId: string,
  linkId: string
): Promise<void> {
  const statement = parseStatement('link_revocation', {
    at: nowMs(deps),
    link_id: linkId,
    owner_identity_id: identity.identityId,
    relic_id: relicId,
    signer_id: identity.identityId,
  });
  const signature = await signStatement(
    (bytes) => identity.sign(bytes),
    statementBytes('link_revocation', statement)
  );
  await privateApi(
    deps,
    'POST',
    `/api/relics/${encodeURIComponent(relicId)}/links/${encodeURIComponent(linkId)}/revoke`,
    { statement, signature, signer_kind: 'identity' }
  );
}

/** Unlock the owner's key with one tap, for an action that signs or opens. */
export async function unlockOwner(deps: ViewerDeps): Promise<UnlockedIdentity> {
  const keys = privateKeysOf(deps);
  return keys.unlock(deps, await keys.loadIdentityState(deps));
}

export interface CreateLinkInput {
  readonly relicId: string;
  readonly level: AccessLevel;
  readonly expiresAt: number | null;
  /** The owner's own name for the link, or null. */
  readonly label: string | null;
  /** The versions the link opens; later ones are always included. */
  readonly versions: readonly number[];
}

/**
 * Make one link. The secret and the link's key pair are made here; one passkey
 * tap signs the statement (an attestation for edit) and wraps each listed
 * version's key to the link. The request holds the link's public keys, its
 * bundle and the sealed secret, never the secret itself.
 */
export async function createLink(
  deps: ViewerDeps,
  input: CreateLinkInput
): Promise<{
  readonly link: LinkJSON;
  readonly secret: Uint8Array;
  readonly identity: UnlockedIdentity;
}> {
  const { relicId, level } = input;
  const secret = generateLinkSecret();
  const secrets = await deriveLinkSecrets(secret, relicId);
  const pairs = await generateIdentityKeys();
  const at = nowMs(deps);
  const versions = [...input.versions].sort((a, b) => a - b);
  const draft = (owner: string): Record<string, unknown> => ({
    at,
    expires_at: input.expiresAt,
    kem_public_key: encodeBase64url(pairs.kemPublicKey),
    level,
    link_id: secrets.linkId,
    owner_identity_id: owner,
    relic_id: relicId,
    sig_public_key: encodeBase64url(pairs.sigPublicKey),
    signer_id: owner,
    versions,
  });

  let identity: UnlockedIdentity;
  let statement: Record<string, unknown>;
  let signature: string;
  let attestation: unknown;
  if (level === 'edit') {
    let built: Record<string, unknown> = {};
    const tapped = await privateKeysOf(deps).attest(deps, {
      purpose: 'link_edit',
      relicId,
      build: (owner) => {
        built = draft(owner);
        return [{ kind: 'link_grant', statement: built }];
      },
    });
    identity = tapped.identity;
    statement = built;
    const signed = tapped.bundle.statements[0];
    if (signed === undefined) throw new Error('the passkey signed nothing');
    signature = signed.identity_signature;
    attestation = tapped.bundle;
  } else {
    identity = await unlockOwner(deps);
    statement = draft(identity.identityId);
    const checked = parseStatement('link_grant', statement);
    signature = await signStatement(
      (bytes) => identity.sign(bytes),
      statementBytes('link_grant', checked)
    );
  }

  const binding = {
    relicId,
    linkId: secrets.linkId,
    ownerIdentityId: identity.identityId,
  };
  const wraps: WrapJSON[] = [];
  for (const version of versions) {
    const fetched = await privateKeysOf(deps).fetchVersionKey(
      deps,
      relicId,
      version,
      identity
    );
    if (fetched.keyJson.owner.identity.identity_id !== identity.identityId) {
      throw new VerificationRefusedError(
        'A version of this relik belongs to another owner, so no link was made. Nothing was sent.'
      );
    }
    const wrap = await wrapVersionKey({
      recipientPublicKey: pairs.kemPublicKey,
      relicId,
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
  const answer = await privateApi<{ link: LinkJSON }>(
    deps,
    'POST',
    `/api/relics/${encodeURIComponent(relicId)}/links`,
    {
      statement,
      signature,
      signer_kind: 'identity',
      link_verifier: secrets.linkVerifier,
      encrypted_bundle: await encryptLinkBundle({
        ...binding,
        kek: secrets.linkKek,
        keys: pairs,
      }),
      escrow: await sealLinkEscrow({
        secret,
        relicId,
        ownerKemPublicKey: identity.kemPublicKey,
      }),
      label:
        input.label === null
          ? null
          : await sealLinkLabel({
              label: input.label,
              relicId,
              linkId: secrets.linkId,
              ownerKemPublicKey: identity.kemPublicKey,
            }),
      wraps,
      ...(attestation === undefined ? {} : { attestation }),
    }
  );
  return { link: answer.link, secret, identity };
}

/** What the section needs for the relik as it stands. */
export interface LinksSectionData {
  readonly links: readonly CheckedLink[];
  /** Offer to make links and change levels. */
  readonly sharing: boolean;
  readonly edits: boolean;
  /** Sealed, not deleted versions, ascending; the last is the current one. */
  readonly grantable: readonly number[];
  /** The relik's expiry, or infinity. */
  readonly relicExpiresAt: number;
  /** A problem reading the links, shown in place of them. */
  readonly problem?: string;
}

export interface LinksSection {
  readonly element: HTMLElement;
  /** The turn-off dialog, which the panel holds. */
  readonly dialog: HTMLDialogElement;
  update(data: LinksSectionData): void;
  /** Open the form for a new link of this level. */
  openForm(level: AccessLevel): void;
}

const EXPIRIES: readonly (readonly [string, number | null])[] = [
  ['Never', null],
  ['In 7 days', 7],
  ['In 30 days', 30],
  ['In 90 days', 90],
];

interface Shown {
  readonly linkId: string;
  readonly level: AccessLevel;
  readonly url: string;
  words?: readonly string[];
}

function dayOrToday(value: string, now: number): string {
  const day = formatUtcDay(value);
  return day === formatUtcDay(now) ? 'today' : `on ${day}`;
}

export function createLinksSection(options: {
  readonly relicId: string;
  readonly deps: ViewerDeps;
  /** Called after a link was made, changed or turned off, so the panel reloads. */
  onChanged(): void;
}): LinksSection {
  const { relicId, deps } = options;
  let data: LinksSectionData = {
    links: [],
    sharing: false,
    edits: false,
    grantable: [],
    relicExpiresAt: Number.POSITIVE_INFINITY,
  };
  let form:
    | {
        level: AccessLevel;
        days: number | null;
        name: string;
        earlier: boolean;
      }
    | undefined;
  let made: Shown | undefined;
  let copied: Shown | undefined;
  const names = new Map<string, string>();

  const count = h('span', {});
  const outcome = h('p', {
    class: 'dash-outcome',
    role: 'status',
    'aria-live': 'polite',
  });
  const body = h('div', { class: 'links-body' });
  const element = h(
    'section',
    { class: 'panel-section', 'data-links-section': true, hidden: true },
    h('h3', {}, 'Links ', count),
    outcome,
    body
  );
  const dialog = h('dialog', {
    class: 'sheet',
    id: 'link-off-dialog',
    'aria-labelledby': 'link-off-title',
  });

  function say(text: string, bad = false): void {
    outcome.className = `dash-outcome ${bad ? 'is-bad' : 'is-ok'}`;
    setChildren(outcome, text);
  }

  /** Open the owner's names for links, with a key already unlocked. */
  async function openNames(identity: UnlockedIdentity): Promise<void> {
    const recipient = {
      publicKey: identity.kemPublicKey,
      dh: (peer: Uint8Array) => identity.dh(peer),
    };
    await Promise.all(
      data.links.map(async ({ json }) => {
        if (json.label === null || names.has(json.link_id)) return;
        // A name that does not open (made under another key) stays unshown.
        const name = await openLinkLabel({
          recipient,
          relicId,
          linkId: json.link_id,
          label: json.label,
        }).catch(() => undefined);
        if (name !== undefined) names.set(json.link_id, name);
      })
    );
  }

  /** "Link 6cc6. Anyone with it can view.", at the level in force now. */
  function cardTitle(shown: Shown, ready: boolean): string {
    const level =
      data.links.find((link) => link.json.link_id === shown.linkId)?.level ??
      shown.level;
    return `Link ${shortLinkId(shown.linkId)}${ready ? ' is ready' : ''}. Anyone with it ${CAN_LABEL[level].toLowerCase()}.`;
  }

  function linkName(linkId: string): (Node | string)[] {
    return [
      `${names.get(linkId) ?? 'Anyone with link'} `,
      h('span', { class: 'is-mono' }, shortLinkId(linkId)),
    ];
  }

  function copyButton(
    label: string,
    text: () => string,
    feedback: HTMLElement,
    primary: boolean
  ): HTMLButtonElement {
    const button = h(
      'button',
      { type: 'button', class: primary ? 'action primary' : 'btn' },
      label
    );
    button.addEventListener('click', () => {
      void copyText(text()).then((ok) => {
        setChildren(
          feedback,
          ok ? 'Copied.' : 'Copy failed. Select the text and copy it.'
        );
      });
    });
    return button;
  }

  /** The secret, in both forms it can travel in. */
  function secretCard(
    shown: Shown,
    title: string,
    done: { readonly label: string; act(): void }
  ): HTMLElement {
    const [address = '', key = ''] = shown.url.split('#');
    const feedback = h('p', { class: 'copy-note', 'aria-live': 'polite' });
    const doneButton = h(
      'button',
      { type: 'button', class: 'btn', 'data-action': 'link-done' },
      done.label
    );
    doneButton.addEventListener('click', () => done.act());
    const link = copyButton('Copy link', () => shown.url, feedback, true);
    link.setAttribute('data-action', 'link-copy');
    const words = shown.words;
    let phrase: HTMLElement | null = null;
    if (words !== undefined) {
      phrase = h(
        'div',
        { class: 'copy-row' },
        h('p', { class: 'copy-label' }, 'Or say it in 12 words'),
        h(
          'ol',
          {
            class: 'copy-phrase',
            'aria-label': 'Key phrase, 12 words',
            role: 'list',
          },
          ...words.map((word) => h('li', {}, word))
        ),
        h(
          'div',
          { class: 'link-actions' },
          copyButton('Copy phrase', () => words.join(' '), feedback, false),
          copyButton('Copy address only', () => address, feedback, false)
        ),
        h(
          'p',
          { class: 'copy-note' },
          'Send the address by itself and read the words out. They type them in on the page that opens.'
        )
      );
    }
    return h(
      'div',
      { class: 'link-card', 'data-link-card': shown.linkId },
      h('h4', {}, title),
      h(
        'div',
        { class: 'copy-row' },
        h(
          'p',
          { class: 'copy-value', 'data-link-url': true },
          h('span', {}, address),
          h('wbr', {}),
          h('span', { class: 'copy-link-key' }, `#${key}`)
        ),
        h('div', { class: 'link-actions' }, link, doneButton),
        h(
          'p',
          { class: 'copy-note' },
          'Anyone who gets this link can use it, so send it only to people you mean to.'
        )
      ),
      phrase,
      feedback
    );
  }

  async function shownFor(
    secret: Uint8Array,
    linkId: string,
    level: AccessLevel
  ): Promise<Shown> {
    const shown: Shown = {
      linkId,
      level,
      url: linkUrl(new URL(deps.locationHref).origin, relicId, secret),
    };
    // Loaded on demand: the wordlist stays out of the shared chunks. Without it
    // the link still copies.
    const mnemonic = await import('@relic/format/mnemonic').catch(
      () => undefined
    );
    if (mnemonic !== undefined) shown.words = mnemonic.keyToMnemonic(secret);
    return shown;
  }

  async function copyAgain(
    link: CheckedLink,
    button: HTMLButtonElement
  ): Promise<void> {
    const escrow = link.json.escrow;
    if (escrow === undefined) {
      say('Sign in as the owner to copy this link again.', true);
      return;
    }
    const restore = waiting(button);
    try {
      const identity = await unlockOwner(deps);
      const secret = await openLinkEscrow({
        recipient: {
          publicKey: identity.kemPublicKey,
          dh: (peer) => identity.dh(peer),
        },
        relicId,
        linkId: link.json.link_id,
        escrow,
      });
      await openNames(identity);
      copied = await shownFor(secret, link.json.link_id, link.level);
      say('');
      paint();
    } catch (error) {
      restore();
      say(problemMessage(error), true);
    }
  }

  async function changeLevel(
    link: CheckedLink,
    level: AccessLevel
  ): Promise<void> {
    const linkId = link.json.link_id;
    try {
      const identity = await setAccessLevel(
        deps,
        relicId,
        { kind: 'link', id: linkId },
        level
      );
      await openNames(identity);
    } catch (error) {
      say(problemMessage(error), true);
      throw error;
    }
    const joined = link.json.members.length;
    say(
      `Link ${shortLinkId(linkId)} can now ${level}.${
        link.level === 'edit' && joined > 0
          ? ` The ${plural(joined, 'person', 'people')} who joined to edit can\u2019t upload any more.`
          : ''
      }`
    );
    options.onChanged();
  }

  /** Mock state 6: what turning a link off does and does not take back. */
  function askTurnOff(link: CheckedLink): void {
    const id = shortLinkId(link.json.link_id);
    const joined = link.level === 'edit' ? link.json.members.length : 0;
    const comments = link.level !== 'view';
    const current = data.grantable[data.grantable.length - 1] ?? 0;
    const confirm = h(
      'button',
      { type: 'button', class: 'action danger', 'data-action': 'confirm-off' },
      'Turn off link'
    );
    const cancel = h('button', { type: 'button', class: 'btn' }, 'Cancel');
    const problem = h('p', {
      class: 'dash-outcome is-bad',
      role: 'alert',
    });
    cancel.addEventListener('click', () => dialog.close());
    confirm.addEventListener('click', () => {
      const restore = waiting(confirm);
      void (async () => {
        try {
          const identity = await unlockOwner(deps);
          await turnOffLink(deps, identity, relicId, link.json.link_id);
          await openNames(identity);
        } catch (error) {
          restore();
          setChildren(problem, problemMessage(error));
          return;
        }
        if (copied?.linkId === link.json.link_id) copied = undefined;
        if (made?.linkId === link.json.link_id) made = undefined;
        dialog.close();
        say(`Link ${id} is off.`);
        options.onChanged();
      })();
    });
    const list = (items: readonly (string | false)[]): HTMLElement =>
      h(
        'ul',
        {},
        ...items.map((item) => (item === false ? null : h('li', {}, item)))
      );
    setChildren(
      dialog,
      h(
        'div',
        { class: 'sheet-body' },
        h('h2', { id: 'link-off-title' }, `Turn off link ${id}?`),
        h(
          'p',
          { class: 'sheet-warning' },
          'Relik can\u2019t take back what people already opened. They may have kept the file or its key.'
        ),
        h(
          'div',
          { class: 'ledger' },
          h(
            'div',
            {},
            h('h3', {}, 'Stops now'),
            list([
              'Opening or reloading the relik with this link',
              comments && 'New comments through it',
              joined > 0 &&
                `Editing by the ${plural(joined, 'person', 'people')} who joined through it`,
            ])
          ),
          h(
            'div',
            {},
            h('h3', {}, 'Doesn\u2019t change'),
            list([
              'Files already downloaded, and a download that started in the last 15 minutes',
              'Other links and people you added',
              comments && 'Comments already made',
            ])
          )
        ),
        h(
          'p',
          { class: 'sheet-fine' },
          `Version ${current} keeps its key. New versions get a new one that this link never gets. A link can\u2019t be turned back on, but you can make another.`
        ),
        problem,
        h('div', { class: 'sheet-actions' }, confirm, cancel)
      )
    );
    dialog.showModal();
  }

  function linkRow(link: CheckedLink): HTMLElement {
    const { json } = link;
    const id = shortLinkId(json.link_id);
    const machine = json.link.signer.kind === 'device';
    const off = h(
      'button',
      {
        type: 'button',
        class: 'btn is-small is-danger',
        'data-action': 'turn-off',
        'aria-label': `Turn off link ${id}`,
      },
      'Turn off'
    );
    off.addEventListener('click', () => askTurnOff(link));
    const name = h(
      'div',
      { class: 'row-main' },
      h('strong', {}, ...linkName(json.link_id))
    );
    const dot = h('span', { class: 'row-dot' }, glyph('link'));
    if (link.status === 'unverified' || link.statement === undefined) {
      return h(
        'li',
        { 'data-share-row': true, 'data-link': json.link_id },
        dot,
        name,
        h(
          'div',
          { class: 'row-about' },
          h(
            'span',
            { class: 'row-meta is-oxide' },
            'This link doesn\u2019t verify against your key. Turn it off.'
          )
        ),
        h('div', { class: 'row-extra' }, off)
      );
    }
    const statement = link.statement;
    const now = nowMs(deps);
    const maker = machine
      ? `${json.created_by.label ?? 'an agent'}, an approved machine,`
      : 'you';
    const opened =
      json.last_opened_at === null
        ? 'Not opened yet'
        : `Last opened ${dayOrToday(json.last_opened_at, now).replace(/^on /, '')}`;
    const all = data.grantable.every((version) =>
      statement.versions.some((listed) => listed <= version)
    );
    const ends =
      statement.expires_at === null
        ? 'Never expires'
        : `Expires ${formatUtcDay(statement.expires_at)}`;
    const opens = all
      ? 'every version'
      : `version ${Math.min(...statement.versions)} and later`;
    const level = data.sharing
      ? levelPick({
          value: link.level,
          name: `anyone with link ${id}`,
          edits: data.edits,
          noEdit: machine,
          onChange: (next) => changeLevel(link, next),
        })
      : h('span', { class: 'row-kind' }, CAN_LABEL[link.level]);
    const copy = h(
      'button',
      { type: 'button', class: 'btn is-small', 'data-action': 'copy-again' },
      'Copy link'
    );
    copy.addEventListener('click', () => {
      void copyAgain(link, copy);
    });
    const joined =
      link.level === 'edit' && json.members.length > 0
        ? h(
            'ul',
            { class: 'joined' },
            h(
              'li',
              {},
              `${plural(json.members.length, 'person', 'people')} joined to edit:`
            ),
            ...json.members.map((member) =>
              h('li', {}, h('b', {}, member.email))
            )
          )
        : null;
    let note: HTMLElement | null = null;
    if (machine && data.sharing && data.edits) {
      const instead = h(
        'button',
        { type: 'button', class: 'linkish', 'data-action': 'new-edit-link' },
        'Make an edit link instead'
      );
      instead.addEventListener('click', () => openForm('edit'));
      note = h(
        'p',
        { class: 'row-note' },
        `This one can\u2019t be raised to edit. An agent on ${json.created_by.label ?? 'that machine'} made it, so the agent and its chat have seen the link. `,
        instead
      );
    }
    const open = copied?.linkId === json.link_id ? copied : undefined;
    return h(
      'li',
      { 'data-share-row': true, 'data-link': json.link_id },
      dot,
      name,
      h('div', { class: 'row-end' }, level),
      h(
        'div',
        { class: 'row-about' },
        h(
          'span',
          { class: 'row-meta' },
          `Made by ${maker} ${dayOrToday(json.created_at, now)}. ${opened}.`
        ),
        h('span', { class: 'row-meta' }, `${ends}. Opens ${opens}.`)
      ),
      joined,
      h(
        'div',
        { class: 'row-extra' },
        open === undefined && json.escrow !== undefined ? copy : null,
        off
      ),
      note,
      open === undefined
        ? null
        : secretCard(open, cardTitle(open, false), {
            label: 'Hide',
            act: () => {
              copied = undefined;
              paint();
            },
          })
    );
  }

  function openForm(level: AccessLevel): void {
    form = { level, days: null, name: '', earlier: false };
    made = undefined;
    say('');
    paint();
    body.querySelector<HTMLElement>('.link-form input')?.focus();
  }

  function linkForm(state: NonNullable<typeof form>): HTMLElement {
    const current = data.grantable[data.grantable.length - 1] ?? 0;
    const earlierVersions = data.grantable.slice(0, -1);
    const submit = h(
      'button',
      { type: 'submit', class: 'action primary', 'data-action': 'create-link' },
      ''
    );
    const paintSubmit = (): void => {
      setChildren(
        submit,
        state.level === 'edit' ? 'Make edit link with passkey' : 'Make link'
      );
    };
    paintSubmit();
    const problem = h('p', { class: 'dash-outcome is-bad', role: 'alert' });
    const cancel = h('button', { type: 'button', class: 'btn' }, 'Cancel');
    cancel.addEventListener('click', () => {
      form = undefined;
      paint();
    });
    const expires = h(
      'select',
      { 'data-link-expires': true },
      ...EXPIRIES.map(([label, days]) =>
        h(
          'option',
          { value: String(days ?? ''), selected: days === state.days },
          label
        )
      )
    );
    expires.addEventListener('change', () => {
      state.days = expires.value === '' ? null : Number(expires.value);
    });
    const name = h('input', {
      class: 'compose-input',
      type: 'text',
      autocomplete: 'off',
      maxlength: String(LINK_LABEL_MAX_BYTES),
      'data-link-name': true,
      value: state.name,
    });
    name.addEventListener('input', () => {
      state.name = name.value;
    });
    const earlier = h('input', {
      type: 'checkbox',
      'data-link-earlier': true,
      checked: state.earlier,
    });
    earlier.addEventListener('change', () => {
      state.earlier = earlier.checked;
    });
    const element = h(
      'form',
      { class: 'link-form', novalidate: true },
      h('h4', {}, 'New link'),
      h(
        'fieldset',
        {},
        h('legend', {}, 'Anyone with the link can'),
        ...levelsOffered(data.edits).map((level) => {
          const radio = h('input', {
            type: 'radio',
            name: 'link-level',
            value: level,
            checked: level === state.level,
          });
          radio.addEventListener('change', () => {
            state.level = level;
            paintSubmit();
          });
          return h(
            'label',
            { class: 'pick-one' },
            radio,
            h('b', {}, LEVEL_WORDS[level][0]),
            h('small', {}, LEVEL_WORDS[level][1])
          );
        })
      ),
      h(
        'label',
        { class: 'form-line' },
        'Link expires ',
        h('span', { class: 'level' }, expires, glyph('chevron'))
      ),
      h(
        'label',
        { class: 'form-name' },
        h('span', {}, 'Name, only you see it (optional)'),
        name
      ),
      earlierVersions.length === 0
        ? null
        : h(
            'label',
            { class: 'pick-one' },
            earlier,
            h('b', {}, 'Include earlier versions'),
            h(
              'small',
              {},
              `${earlierVersions.length === 1 ? 'Version' : 'Versions'} ${earlierVersions.join(', ')}. Version ${current} and later ones are always included.`
            )
          ),
      problem,
      h('div', { class: 'form-foot' }, submit, cancel)
    );
    element.addEventListener('submit', (event) => {
      event.preventDefault();
      const label = state.name.trim();
      if (
        new TextEncoder().encode(label).length > LINK_LABEL_MAX_BYTES ||
        /\p{Cc}/u.test(label)
      ) {
        setChildren(problem, 'That name is too long. Shorten it.');
        return;
      }
      const restore = waiting(submit);
      const now = nowMs(deps);
      void (async () => {
        try {
          const result = await createLink(deps, {
            relicId,
            level: state.level,
            expiresAt:
              state.days === null
                ? null
                : Math.min(now + state.days * DAY_MS, data.relicExpiresAt),
            label: label === '' ? null : label,
            versions: state.earlier ? data.grantable : [current],
          });
          if (label !== '') names.set(result.link.link_id, label);
          await openNames(result.identity);
          made = await shownFor(
            result.secret,
            result.link.link_id,
            state.level
          );
          form = undefined;
          say('');
          paint();
          options.onChanged();
        } catch (error) {
          restore();
          setChildren(problem, problemMessage(error));
        }
      })();
    });
    return element;
  }

  function paint(): void {
    const open = data.links.filter(isOpen);
    const off = data.links.filter((link) => !isOpen(link));
    element.hidden =
      !data.sharing && data.links.length === 0 && data.problem === undefined;
    setChildren(count, open.length === 0 ? '' : String(open.length));
    if (data.problem !== undefined) {
      setChildren(body, h('p', { class: 'panel-empty' }, data.problem));
      return;
    }
    const sealedNames = open.some(
      (link) => link.json.label !== null && !names.has(link.json.link_id)
    );
    let showNames: HTMLElement | null = null;
    if (sealedNames) {
      const button = h(
        'button',
        { type: 'button', class: 'btn is-small', 'data-action': 'link-names' },
        'Show link names with passkey'
      );
      button.addEventListener('click', () => {
        const restore = waiting(button);
        void unlockOwner(deps)
          .then(openNames)
          .then(paint, (error: unknown) => {
            restore();
            say(problemMessage(error), true);
          });
      });
      showNames = button;
    }
    const rows = open.map(linkRow);
    let creator: HTMLElement | null = null;
    if (form !== undefined) {
      creator = linkForm(form);
    } else if (
      made === undefined &&
      data.sharing &&
      data.grantable.length > 0
    ) {
      const button = h(
        'button',
        { type: 'button', class: 'btn', 'data-action': 'make-link' },
        'Make a link'
      );
      button.addEventListener('click', () => openForm('comment'));
      creator = button;
    }
    setChildren(
      body,
      rows.length > 0
        ? h('ul', { class: 'row-list' }, ...rows)
        : form === undefined && made === undefined && data.sharing
          ? h(
              'p',
              { class: 'panel-empty' },
              'A link opens the relik for anyone who has it, with no account.'
            )
          : null,
      showNames,
      made === undefined
        ? null
        : secretCard(made, cardTitle(made, true), {
            label: 'Done',
            act: () => {
              made = undefined;
              paint();
            },
          }),
      made === undefined
        ? null
        : h(
            'p',
            { class: 'copy-note' },
            'You can copy it again later from this list with your passkey.'
          ),
      creator,
      off.length === 0
        ? null
        : h(
            'details',
            { class: 'disclosure' },
            h('summary', {}, `${plural(off.length, 'link')} turned off`),
            h(
              'ul',
              { class: 'row-list' },
              ...off.map((link) => {
                const when =
                  link.status === 'expired'
                    ? `Expired ${formatUtcDay(Number(link.json.link.statement['expires_at']))}.`
                    : link.json.revoked_at === null
                      ? 'Turned off.'
                      : `Turned off ${formatUtcDay(link.json.revoked_at)}.`;
                return h(
                  'li',
                  {
                    'data-share-row': true,
                    class: 'is-off',
                    'data-link-off': link.json.link_id,
                  },
                  h('span', { class: 'row-dot' }, icon('cross')),
                  h(
                    'div',
                    { class: 'row-main' },
                    h('strong', {}, ...linkName(link.json.link_id)),
                    h(
                      'span',
                      { class: 'row-meta' },
                      `Let people ${link.level}. ${when}`
                    )
                  )
                );
              })
            )
          )
    );
  }

  return {
    element,
    dialog,
    update(next) {
      // A form being filled in survives a reload of the panel.
      data = next;
      paint();
    },
    openForm,
  };
}
