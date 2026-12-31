/**
 * The public-copy surfaces (mock `docs/plans/public-copy`): the list on an
 * original (in Access on a private relik, in Settings on a link relik, which has
 * no Access panel), the make-a-copy dialog
 * with its progress and result, the owner's controls on a copy, and the
 * indexing and revoke confirmations.
 */

import { MAX_TITLE_CHARS, Sha256 } from '@relic/format';
import type { CoverKind } from '@relic/format/cover';
import { copyText } from '../popover.ts';
import type { CoverPreview } from '../publish-cover.ts';
import { formatBytes, type ReadyView, type ViewerDeps } from '../viewer.ts';
import { formatUtcDay } from './access-log.ts';
import {
  h,
  icon,
  passkeyFree,
  passkeyLabel,
  privateApi,
  setChildren,
  waiting,
} from './fingerprint-input.ts';
import {
  type CopyStep,
  copyProblem,
  createPublicCopyMaker,
  listPublicCopies,
  type MadePublicCopy,
  PUBLIC_COPY_LIMIT,
  type PublicCopyEntry,
  type PublicCopyMaker,
  PublicCopyFailure,
  publicCopySize,
  revokePublicCopy,
  setPublicCopyIndexed,
} from './public-copy.ts';

/** The preview card a copy gets when it has no title (`PUBLIC_COPY_CARD`). */
const CARD_TITLE = 'A public relik';
const CARD_TEXT = 'A public relik. Anyone with this link can open it.';

/** Copies listed before "Show all". */
const SHOWN = 3;

/** Said when the dialog closed on a `complete` nobody has heard back from. */
const UNCONFIRMED =
  'Relik couldn\u2019t confirm whether the copy was made. If it is in this list it is live, and you can revoke it here.';

type Said = (message: string, bad?: boolean) => void;

interface StoredCover {
  readonly path: string;
  readonly kind: CoverKind;
  readonly version: number;
}

interface OriginalAccess {
  readonly can_make_public_copy?: boolean;
  readonly cover?: StoredCover | null;
}

interface CopyAccess {
  readonly indexed?: boolean;
  readonly origin_relic_id?: string;
  readonly origin_version?: number;
}

function linkText(url: string): string {
  const { host, pathname } = new URL(url);
  return `${host}${pathname}`;
}

function lifeText(expiresAt: string | null): string {
  return expiresAt === null
    ? 'The copy never expires, like the original.'
    : `The copy expires with the original, on ${formatUtcDay(expiresAt)}.`;
}

function outcomeLine(): { element: HTMLElement; say: Said } {
  const element = h('p', {
    class: 'dash-outcome',
    role: 'status',
    'aria-live': 'polite',
  });
  return {
    element,
    say(message, bad = false) {
      element.setAttribute('class', `dash-outcome ${bad ? 'is-bad' : 'is-ok'}`);
      setChildren(element, message);
    },
  };
}

function copyLink(url: string, say: Said): void {
  void copyText(url).then((copied) => {
    if (copied) say('Link copied.');
    else say('Could not copy. Select the link and copy it.', true);
  });
}

/** One dialog at a time, removed from the page when it closes. */
function openSheet(id: string) {
  const title = h('h2', { id: `${id}-title`, tabindex: '-1' });
  const body = h('div', { class: 'sheet-body' });
  const dialog = h('dialog', { id, 'aria-labelledby': `${id}-title` }, body);
  dialog.addEventListener('close', () => dialog.remove());
  return {
    dialog,
    show(heading: string, className: string, ...children: (Node | null)[]) {
      dialog.setAttribute('class', className);
      setChildren(title, heading);
      setChildren(body, title, ...children);
      if (!dialog.open) {
        document.body.append(dialog);
        dialog.showModal();
        title.focus();
      }
    },
  };
}

/** A confirmation that one passkey tap carries out. */
function confirmSheet(options: {
  readonly id: string;
  readonly tone: string;
  readonly heading: string;
  readonly body: readonly Node[];
  readonly action: string;
  readonly danger: boolean;
  run(): Promise<void>;
}): void {
  const sheet = openSheet(options.id);
  const outcome = outcomeLine();
  const confirm = h(
    'button',
    {
      type: 'button',
      class: options.danger ? 'action danger' : 'action primary',
      'data-action': `confirm-${options.id}`,
    },
    options.action
  );
  const cancel = h(
    'button',
    { type: 'button', class: 'btn', onclick: () => sheet.dialog.close() },
    'Cancel'
  );
  confirm.addEventListener('click', () => {
    const restore = waiting(confirm);
    // A tap already asked for still acts, so the dialog waits for it.
    cancel.disabled = true;
    void options
      .run()
      .then(() => sheet.dialog.close())
      .catch((error: unknown) => outcome.say(copyProblem(error), true))
      .finally(() => {
        cancel.disabled = false;
        restore();
      });
  });
  sheet.dialog.addEventListener('cancel', (event) => {
    if (confirm.hasAttribute('data-waiting')) event.preventDefault();
  });
  sheet.show(
    options.heading,
    options.tone,
    ...options.body,
    outcome.element,
    h('div', { class: 'sheet-actions' }, confirm, cancel)
  );
}

function confirmRevoke(options: {
  readonly deps: ViewerDeps;
  readonly relicId: string;
  readonly version: number;
  readonly url: string;
  onRevoked(): void;
}): void {
  confirmSheet({
    id: 'revoke-copy',
    tone: 'sheet',
    heading: 'Revoke this public copy?',
    body: [
      h(
        'p',
        { class: 'pc-of' },
        `Version ${options.version}, ${linkText(options.url)}`
      ),
      h(
        'p',
        { class: 'sheet-warning' },
        'The link stops working at once and Relik deletes the copy and its key. People who already downloaded the file still have it.'
      ),
      h(
        'p',
        { class: 'sheet-fine' },
        'The original stays as it is. The storage provider keeps deleted data for 7 days before erasing it, and Relik could still recover the copy in that time. Chat apps may keep a link preview they already saved.'
      ),
      h(
        'p',
        { class: 'sheet-always' },
        'This can\u2019t be undone, so it always asks.'
      ),
    ],
    action: passkeyLabel(options.deps, 'Revoke'),
    danger: true,
    async run() {
      await revokePublicCopy(options.deps, options.relicId);
      options.onRevoked();
    },
  });
}

/**
 * The "Search engines can list it" switch. Turning it on shows what would be
 * listed first; either way takes a passkey tap.
 */
function indexSwitch(options: {
  readonly deps: ViewerDeps;
  readonly relicId: string;
  readonly url: string;
  readonly title: string | null;
  readonly indexed: boolean;
  readonly say: Said;
  onChanged(indexed: boolean): void;
}): HTMLLabelElement {
  const { deps, relicId, say } = options;
  const box = h('input', { type: 'checkbox', role: 'switch' });
  const text = h('span', {}, 'Search engines can list it');
  const label = h('label', { class: 'pc-switch' }, box, text);
  let indexed = options.indexed;
  box.checked = indexed;

  const apply = async (next: boolean): Promise<void> => {
    label.setAttribute('data-waiting', '');
    setChildren(
      text,
      passkeyFree(deps) ? 'Waiting' : 'Waiting for your passkey'
    );
    box.disabled = true;
    try {
      indexed = await setPublicCopyIndexed(deps, relicId, next);
      options.onChanged(indexed);
      say(
        indexed
          ? 'Search engines can now list it.'
          : 'Search engines are now asked not to list it.'
      );
    } finally {
      label.removeAttribute('data-waiting');
      setChildren(text, 'Search engines can list it');
      box.checked = indexed;
      box.disabled = false;
    }
  };

  box.addEventListener('change', () => {
    if (!box.checked) {
      void apply(false).catch((error: unknown) =>
        say(copyProblem(error), true)
      );
      return;
    }
    box.checked = false;
    confirmSheet({
      id: 'index-copy',
      tone: 'sheet is-patina',
      heading: 'Let search engines list this copy?',
      body: [
        h(
          'p',
          {},
          'Only this title and description are listed. The contents are not.'
        ),
        h(
          'div',
          { class: 'pc-listing' },
          h('span', { class: 'pc-host' }, linkText(options.url)),
          h('strong', {}, options.title ?? CARD_TITLE),
          h('span', {}, CARD_TEXT)
        ),
        ...(options.title === null
          ? [
              h(
                'p',
                { class: 'sheet-fine' },
                'This copy has no title, so a general one is listed.'
              ),
            ]
          : []),
        h(
          'p',
          { class: 'sheet-fine' },
          'You can turn this off again. Search engines may take a while to drop the listing.'
        ),
      ],
      action: passkeyLabel(deps, 'List it'),
      danger: false,
      run: () => apply(true),
    });
  });
  return label;
}

// ---------------------------------------------------------------- make

const STEPS = [
  'with a new key',
  'Confirm with your passkey',
  'Upload the copy',
  'Finish',
] as const;

interface CoverChoice {
  state: 'off' | 'busy' | 'ready' | 'unavailable';
  preview: CoverPreview | null;
  note: string;
}

/** Whether the version's cover is drawn from an HTML page. */
function htmlSource(view: ReadyView): boolean {
  const folder = view.folder;
  if (!folder) return view.route === 'sandboxed-html';
  const entry = folder.manifest.entries[folder.manifest.defaultIndex];
  return entry?.mimetype === 'text/html' || /\.html?$/i.test(entry?.path ?? '');
}

function makeCopyDialog(options: {
  readonly deps: ViewerDeps;
  readonly relicId: string;
  readonly view: ReadyView;
  readonly link: boolean;
  readonly expiresAt: string | null;
  readonly storedCover: StoredCover | null;
  /** The list of copies may have changed. */
  onChanged(): void;
  onCancelled(message: string): void;
}): void {
  const unconfirmed = (): void => {
    options.onChanged();
    options.onCancelled(UNCONFIRMED);
  };
  const { deps, view } = options;
  const name = view.folder?.header.name ?? view.filename;
  const identity = `${name}, version ${view.version}, ${formatBytes(publicCopySize(view))}`;
  const sheet = openSheet('make-copy');
  const original =
    options.storedCover?.version === view.version ? options.storedCover : null;

  const title = h('input', {
    class: 'compose-input',
    id: 'pc-title-input',
    maxlength: String(MAX_TITLE_CHARS),
    autocomplete: 'off',
    'aria-describedby': 'pc-title-help',
  });
  const coverBox = h('input', {
    type: 'checkbox',
    id: 'pc-cover',
    'aria-describedby': 'pc-cover-help',
  });
  const coverHelp = h('p', {
    class: 'pc-help',
    id: 'pc-cover-help',
    role: 'status',
  });
  const coverImage = h('div', { class: 'pc-preview', hidden: true });
  const indexBox = h('input', {
    type: 'checkbox',
    id: 'pc-index',
    'aria-describedby': 'pc-index-help',
  });
  const submit = h(
    'button',
    { type: 'submit', class: 'action primary', form: 'pc-make-form' },
    passkeyLabel(options.deps, 'Make it public')
  );
  const alert = h('p', { class: 'dash-outcome is-bad', role: 'alert' });

  const cover: CoverChoice = { state: 'off', preview: null, note: '' };
  let coverRun = 0;
  let imageUrl: string | undefined;

  function paintCover(): void {
    if (imageUrl !== undefined) URL.revokeObjectURL(imageUrl);
    imageUrl = cover.preview
      ? URL.createObjectURL(cover.preview.blob)
      : undefined;
    setChildren(
      coverImage,
      imageUrl === undefined
        ? null
        : h('img', {
            src: imageUrl,
            width: '1200',
            height: '630',
            alt: 'Cover preview, exactly as it will be uploaded',
          })
    );
    coverImage.hidden = imageUrl === undefined;
    setChildren(
      coverHelp,
      cover.state === 'off'
        ? 'Link previews use the standard Relik card.'
        : cover.state === 'busy'
          ? 'Preparing the preview on this device.'
          : cover.note
    );
    coverHelp.setAttribute(
      'class',
      cover.state === 'unavailable' ? 'pc-help is-bad' : 'pc-help'
    );
    submit.disabled = cover.state === 'busy';
  }

  async function drawCover(): Promise<void> {
    const mine = ++coverRun;
    cover.preview = null;
    cover.state = coverBox.checked ? 'busy' : 'off';
    paintCover();
    if (!coverBox.checked) return;
    let note: string;
    let preview: CoverPreview | null = null;
    try {
      // Cover rendering is its own chunk: opening a relik must not load it.
      const { renderPublicCopyCover } = await import('../public-copy-cover.ts');
      const result = await renderPublicCopyCover(view, original);
      if (result.status === 'ready') {
        preview = result.preview;
        const hash = new Sha256()
          .update(new Uint8Array(await preview.blob.arrayBuffer()))
          .hex();
        // The stored cover is served under its own hash.
        const stored = original?.path.includes(hash) === true;
        note = [
          stored ? 'The cover this link relik already has.' : null,
          'Anyone can see this image, and preview apps may keep it.',
          !stored && htmlSource(view)
            ? 'Drawn without the page\u2019s scripts, so it may differ from the open page.'
            : null,
        ]
          .filter((part) => part !== null)
          .join(' ');
      } else {
        note = `${result.reason} The copy can still be made, with the standard Relik card.`;
      }
    } catch (error) {
      console.error('relik: public copy cover failed:', error);
      note =
        'The cover preview could not be created. The copy can still be made, with the standard Relik card.';
    }
    if (mine !== coverRun) return;
    cover.preview = preview;
    cover.note = note;
    cover.state = preview ? 'ready' : 'unavailable';
    paintCover();
  }
  coverBox.addEventListener('change', () => void drawCover());

  const form = h(
    'form',
    { class: 'pc-options', id: 'pc-make-form' },
    h(
      'label',
      { class: 'compose-field' },
      h('span', {}, 'Public title (optional)'),
      title,
      h(
        'small',
        { class: 'compose-fine', id: 'pc-title-help' },
        'Shown in link previews, before anyone opens the copy.'
      )
    ),
    h(
      'div',
      { class: 'pc-option' },
      coverBox,
      h('label', { for: 'pc-cover' }, 'Include a cover image'),
      coverHelp,
      coverImage
    ),
    h(
      'div',
      { class: 'pc-option' },
      indexBox,
      h('label', { for: 'pc-index' }, 'Let search engines list it'),
      h(
        'p',
        { class: 'pc-help', id: 'pc-index-help' },
        'They list the title and description, never the contents.'
      )
    )
  );

  let maker: PublicCopyMaker | undefined;
  /** `making` until the copy is made or the run fails. */
  let phase: 'form' | 'making' | 'failed' | 'done' = 'form';
  let step: CopyStep = 0;
  let percent = 0;
  let meter: HTMLElement | undefined;
  let percentLabel: HTMLElement | undefined;

  const closeButton = (label: string) =>
    h(
      'button',
      {
        type: 'button',
        class: 'btn',
        'data-action': 'close-make-copy',
        onclick: () => sheet.dialog.close(),
      },
      label
    );

  function showForm(message: string): void {
    phase = 'form';
    setChildren(alert, message);
    sheet.show(
      'Make a public copy',
      'sheet is-long',
      h('p', { class: 'pc-of' }, identity),
      h(
        'div',
        { class: 'pc-ledger' },
        h(
          'div',
          {},
          h('h3', {}, 'Becomes public'),
          h(
            'ul',
            {},
            h(
              'li',
              {},
              view.folder
                ? 'Every file in this version'
                : 'This version of the file'
            ),
            h(
              'li',
              {},
              view.folder
                ? 'The folder and file names'
                : `The file name, ${name}`
            )
          )
        ),
        h(
          'div',
          {},
          h('h3', {}, 'Not copied'),
          h(
            'ul',
            {},
            h('li', {}, 'Comments'),
            h('li', {}, 'Other versions'),
            h('li', {}, 'Signatures')
          )
        )
      ),
      h(
        'p',
        { class: 'sheet-warning' },
        'Anyone with the link can read the copy. Relik can read it too, because Relik holds its key. You can revoke the link later, but you can\u2019t recall what people have already downloaded.'
      ),
      form,
      h(
        'p',
        { class: 'sheet-fine' },
        `${options.link ? 'This relik and its link stay as they are.' : 'This relik stays private and its key never leaves this browser.'} ${lifeText(options.expiresAt)}`
      ),
      alert,
      h('div', { class: 'sheet-actions' }, submit, closeButton('Cancel'))
    );
  }

  function showProgress(failure?: PublicCopyFailure): void {
    const sending = step >= 2;
    meter = undefined;
    percentLabel = sending
      ? h('span', { class: 'pc-pct' }, `${percent}%`)
      : undefined;
    const steps = STEPS.map((words, index) => {
      const text =
        index === 1 && passkeyFree(options.deps)
          ? 'Confirm in this browser'
          : words;
      const state =
        index < step
          ? 'done'
          : index > step
            ? 'pending'
            : failure
              ? 'failed'
              : 'active';
      return h(
        'li',
        {
          'data-step-state': state,
          'aria-current': state === 'active' ? 'step' : undefined,
        },
        h(
          'span',
          { class: 'tick' },
          icon(state === 'failed' ? 'cross' : 'check')
        ),
        h(
          'span',
          {},
          index === 0 ? `Encrypt version ${view.version} ${text}` : text,
          index === 2 ? (percentLabel ?? null) : null
        )
      );
    });
    let status: HTMLElement[];
    if (failure) {
      status = [
        h('p', { class: 'sheet-warning', role: 'alert' }, failure.message),
      ];
    } else {
      meter = h('div', {
        class: 'load-meter',
        role: 'progressbar',
        'aria-label': 'Progress',
      });
      if (sending) paintPercent();
      status = [
        meter,
        h(
          'p',
          { class: 'sheet-fine' },
          sending
            ? 'Keep this page open until it finishes.'
            : 'Nothing has been sent yet.'
        ),
      ];
    }
    const retry = failure?.retry;
    const unknown = failure?.reason === 'unknown';
    const cancel = closeButton(
      failure && (!retry || unknown) ? 'Close' : 'Cancel'
    );
    // The finishing request cannot be taken back once it is sent.
    cancel.disabled = !failure && step === 3;
    sheet.show(
      !failure
        ? 'Making the public copy'
        : unknown
          ? 'The public copy may be live'
          : 'The public copy wasn\u2019t made',
      failure ? 'sheet' : 'sheet is-patina',
      h('p', { class: 'pc-of' }, identity),
      h('ol', { class: 'rekey-steps' }, ...steps),
      ...status,
      h(
        'div',
        { class: 'sheet-actions' },
        retry
          ? h(
              'button',
              {
                type: 'button',
                class: 'action primary',
                'data-action': 'retry-make-copy',
                onclick: () => void make(),
              },
              retry === 'resume' ? 'Try again' : 'Start again'
            )
          : null,
        cancel
      )
    );
  }

  function paintPercent(): void {
    if (percentLabel) setChildren(percentLabel, `${percent}%`);
    meter?.setAttribute('aria-valuenow', String(percent));
    meter?.setAttribute('aria-valuemin', '0');
    meter?.setAttribute('aria-valuemax', '100');
    // The CSSOM, not a style attribute, which the page's policy would refuse.
    meter?.style?.setProperty('--load-fraction', String(percent / 100));
  }

  function showDone(made: MadePublicCopy): void {
    const copyTitle = title.value.trim();
    const outcome = outcomeLine();
    sheet.show(
      made.listed ? 'Your public copy is live' : 'Your public copy is ready',
      'sheet is-patina',
      made.listed
        ? h(
            'p',
            { class: 'sheet-warning', role: 'alert' },
            'The last step was not confirmed, but the copy is in your list and anyone with its link can open it.'
          )
        : null,
      h(
        'div',
        { class: 'link-card' },
        h('strong', {}, copyTitle || name),
        h('p', { class: 'link-text', 'data-link': true }, made.url),
        h(
          'div',
          { class: 'link-actions' },
          h(
            'button',
            {
              type: 'button',
              class: 'btn',
              'data-action': 'copy-made-link',
              onclick: () => copyLink(made.url, outcome.say),
            },
            'Copy link'
          ),
          h(
            'a',
            { class: 'btn', href: made.url, target: '_blank', rel: 'noopener' },
            'Open it'
          )
        )
      ),
      outcome.element,
      h(
        'p',
        {},
        `Anyone with this link can read version ${view.version}. ${made.indexed ? 'Search engines can list it.' : 'Search engines are asked not to list it.'}`
      ),
      made.coverSaved
        ? null
        : h(
            'p',
            { class: 'sheet-fine' },
            'The preview image was not saved, so the link shows the standard Relik card.'
          ),
      h(
        'p',
        { class: 'sheet-fine' },
        `${lifeText(options.expiresAt)} Revoke it any time in ${options.link ? 'Settings' : 'Access'}.`
      ),
      h(
        'div',
        { class: 'sheet-actions' },
        closeButton('Done'),
        made.listed
          ? h(
              'button',
              {
                type: 'button',
                class: 'btn is-danger',
                'data-action': 'revoke-made-copy',
                onclick: () =>
                  confirmRevoke({
                    deps,
                    relicId: made.relicId,
                    version: view.version,
                    url: made.url,
                    onRevoked() {
                      sheet.dialog.close();
                      options.onChanged();
                      options.onCancelled(
                        'Revoked. Its link now says it was removed.'
                      );
                    },
                  }),
              },
              'Revoke'
            )
          : null
      )
    );
  }

  async function make(): Promise<void> {
    maker ??= createPublicCopyMaker({
      deps,
      originId: options.relicId,
      view,
      title: title.value.trim() || null,
      indexed: indexBox.checked,
      cover: coverBox.checked ? cover.preview : null,
      onStep(next) {
        step = next;
        if (next === 0) percent = 0;
        if (phase === 'making') showProgress();
      },
      onUpload(sent) {
        percent = sent;
        paintPercent();
      },
    });
    const run = maker;
    phase = 'making';
    showProgress();
    try {
      const made = await run.make();
      phase = 'done';
      options.onChanged();
      showDone(made);
    } catch (error) {
      // A closed dialog has already said what happened. A finishing request it
      // closed on has settled by now, so the list is read again.
      if (maker !== run) {
        if (step === 3) unconfirmed();
        return;
      }
      const failure =
        error instanceof PublicCopyFailure
          ? error
          : new PublicCopyFailure('failed', copyProblem(error), 'restart');
      if (failure.reason === 'tap') {
        maker = undefined;
        showForm(failure.message);
        return;
      }
      phase = 'failed';
      showProgress(failure);
      if (failure.reason === 'unknown') options.onChanged();
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (cover.state === 'busy' || phase !== 'form') return;
    maker = undefined;
    step = 0;
    percent = 0;
    void make();
  });
  sheet.dialog.addEventListener('cancel', (event) => {
    if (phase === 'making' && step === 3) event.preventDefault();
  });
  sheet.dialog.addEventListener('close', () => {
    coverRun++;
    if (imageUrl !== undefined) URL.revokeObjectURL(imageUrl);
    const stopped = maker;
    maker = undefined;
    stopped?.cancel();
    if (phase === 'making') {
      if (step === 3) unconfirmed();
      else options.onCancelled('Cancelled. No public copy was made.');
    }
    // A lost answer to the last request can leave a copy that did get made.
    if (phase === 'failed') options.onChanged();
  });
  paintCover();
  showForm('');
}

// ---------------------------------------------------------------- on an original

/** The "Public copies" section of an original. Nothing loads until `refresh`. */
export function publicCopiesSection(options: {
  readonly relicId: string;
  /** Absent while the relik is locked: copies are listed, none can be made. */
  readonly view: ReadyView | undefined;
  readonly deps: ViewerDeps;
  /** True for a link relik, false for a private one. */
  readonly link: boolean;
  expiresAt(): string | null;
  /** The live copies were read or changed. */
  onCopies(count: number): void;
}): { readonly element: HTMLElement; refresh(): void } {
  const { relicId, view, deps } = options;
  // Hidden until the service says this owner has the section at all.
  const host = h('section', {
    class: 'panel-section',
    'aria-labelledby': 'pc-title',
    'data-public-copies': true,
    hidden: true,
  });
  const outcome = outcomeLine();
  let access: OriginalAccess | undefined;
  let copies: PublicCopyEntry[] = [];
  let all = false;

  async function reload(): Promise<void> {
    copies = await listPublicCopies(deps, relicId);
    options.onCopies(copies.length);
    render();
  }

  function item(copy: PublicCopyEntry): HTMLElement {
    return h(
      'li',
      { class: 'pc-copy' },
      h(
        'span',
        { class: 'row-main' },
        h('strong', {}, `Version ${copy.version}`),
        h(
          'span',
          { class: 'row-meta' },
          `${copy.title ?? 'No title'} \u00b7 made ${formatUtcDay(copy.created_at)}`
        )
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'btn is-small',
          'aria-label': `Copy link to the public copy of version ${copy.version}`,
          onclick: () => copyLink(copy.url, outcome.say),
        },
        'Copy'
      ),
      h('a', { class: 'pc-link', href: copy.url }, linkText(copy.url)),
      indexSwitch({
        deps,
        relicId: copy.relic_id,
        url: copy.url,
        title: copy.title,
        indexed: copy.indexed,
        say: outcome.say,
        onChanged(indexed) {
          copies = copies.map((other) =>
            other.relic_id === copy.relic_id ? { ...other, indexed } : other
          );
        },
      }),
      h(
        'button',
        {
          type: 'button',
          class: 'btn is-small is-danger',
          'data-action': 'revoke-copy',
          'aria-label': `Revoke the public copy of version ${copy.version}`,
          onclick: () =>
            confirmRevoke({
              deps,
              relicId: copy.relic_id,
              version: copy.version,
              url: copy.url,
              onRevoked() {
                copies = copies.filter(
                  (other) => other.relic_id !== copy.relic_id
                );
                outcome.say('Revoked. Its link now says it was removed.');
                options.onCopies(copies.length);
                render();
              },
            }),
        },
        'Revoke'
      )
    );
  }

  function offer(): HTMLElement {
    if (access?.can_make_public_copy !== true) {
      return h(
        'p',
        { class: 'panel-notice' },
        'Public copies aren\u2019t available for your account yet.'
      );
    }
    if (view === undefined) {
      return h(
        'p',
        { class: 'panel-empty' },
        'Open the relik to make a public copy.'
      );
    }
    if (copies.length >= PUBLIC_COPY_LIMIT) {
      return h(
        'p',
        { class: 'panel-notice is-oxide' },
        `This relik has ${PUBLIC_COPY_LIMIT} public copies, the most it can have. Revoke one to make another.`
      );
    }
    return h(
      'button',
      {
        type: 'button',
        class: 'btn',
        'data-action': 'make-public-copy',
        onclick: () =>
          makeCopyDialog({
            deps,
            relicId,
            view,
            link: options.link,
            expiresAt: options.expiresAt(),
            storedCover: access?.cover ?? null,
            onChanged() {
              outcome.say('');
              void reload().catch((error: unknown) =>
                outcome.say(copyProblem(error), true)
              );
            },
            onCancelled: (message) => outcome.say(message),
          }),
      },
      `Make a public copy of version ${view.version}`
    );
  }

  function render(): void {
    const count = copies.length;
    const shown = all || count <= 5 ? copies : copies.slice(0, SHOWN);
    host.hidden = false;
    setChildren(
      host,
      h(
        'h3',
        { id: 'pc-title' },
        'Public copies',
        count > 0 ? h('span', { class: 'pc-count' }, ` ${count}`) : null
      ),
      h(
        'p',
        { class: 'panel-lead' },
        options.link
          ? 'A public copy opens for anyone with its link, with no key in it. This relik and its link stay as they are.'
          : 'A public copy opens for anyone with its link, with no key or sign-in. This relik stays private.'
      ),
      offer(),
      outcome.element,
      count > 0 ? h('ul', { class: 'row-list' }, ...shown.map(item)) : null,
      shown.length < count
        ? h(
            'button',
            {
              type: 'button',
              class: 'btn is-small',
              onclick: () => {
                all = true;
                render();
              },
            },
            `Show all ${count}`
          )
        : null
    );
  }

  async function load(): Promise<void> {
    const answer = await privateApi<OriginalAccess>(
      deps,
      'GET',
      `/api/relics/${encodeURIComponent(relicId)}/access`
    );
    // Only an owner's answer says whether a copy can be made.
    if (typeof answer.can_make_public_copy !== 'boolean') return;
    access = answer;
    await reload();
  }

  return {
    element: host,
    refresh() {
      void load().catch((error: unknown) => {
        console.error('relik: public copies could not be listed:', error);
      });
    },
  };
}

// ---------------------------------------------------------------- on a copy

/** What an owner's Settings panel holds on a public copy itself. */
export function publicCopyOwnerSections(options: {
  readonly relicId: string;
  readonly view: ReadyView;
  readonly deps: ViewerDeps;
  onRevoked(): void;
}): HTMLElement {
  const { relicId, deps } = options;
  const outcome = outcomeLine();
  const host = h(
    'div',
    { class: 'panel-body' },
    h('p', { class: 'panel-lead' }, 'Loading this copy\u2026')
  );

  void (async () => {
    const access = await privateApi<CopyAccess>(
      deps,
      'GET',
      `/api/relics/${encodeURIComponent(relicId)}/access`
    );
    const origin = access.origin_relic_id;
    const version = access.origin_version;
    if (origin === undefined || version === undefined) {
      throw new Error('not an owner answer');
    }
    // The title is only in the original's list, which an expired one refuses.
    const entry = (await listPublicCopies(deps, origin).catch(() => [])).find(
      (copy) => copy.relic_id === relicId
    );
    const url = new URL(`/${relicId}`, deps.serviceOrigin).href;
    setChildren(
      host,
      h(
        'section',
        { class: 'panel-section' },
        h('h3', {}, 'Public copy'),
        h(
          'p',
          { class: 'panel-lead' },
          `A copy of version ${version} of `,
          h('a', { href: `/${origin}` }, origin),
          '. New versions of the original don\u2019t change it. It expires when the original does.'
        )
      ),
      h(
        'section',
        { class: 'panel-section' },
        h('h3', {}, 'Search engines'),
        indexSwitch({
          deps,
          relicId,
          url,
          title: entry?.title ?? null,
          indexed: access.indexed === true,
          say: outcome.say,
          onChanged: () => {},
        }),
        h(
          'p',
          { class: 'panel-lead' },
          'They list the title and description, never the contents.'
        ),
        outcome.element
      ),
      h(
        'section',
        { class: 'panel-section' },
        h('h3', {}, 'Revoke'),
        h(
          'p',
          { class: 'panel-lead' },
          'The link stops working at once. The original stays as it is.'
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'btn is-danger',
            'data-action': 'revoke-copy',
            onclick: () =>
              confirmRevoke({
                deps,
                relicId,
                version,
                url,
                onRevoked: options.onRevoked,
              }),
          },
          'Revoke this copy'
        )
      )
    );
  })().catch((error: unknown) => {
    setChildren(
      host,
      h('p', { class: 'panel-notice', role: 'status' }, copyProblem(error))
    );
  });
  return host;
}
