/**
 * Shared state in the page's own chrome: the chip, the strip, the saved values
 * list, sign-in, consent and text conflicts, the markdown boxes and the store a
 * rendered frame saves through. `docs/plans/shared-state` 3.5, 3.6 and 3.10,
 * drawn as the mock beside it.
 */

import {
  canonicalStateKey,
  type FieldStateIdentity,
  type StateJson,
  type StateRecord,
  type ValueStateIdentity,
} from '@relic/format/state';
import { plainLabel, readSession, type SessionState } from '../comments.ts';
import { type ConfirmPrefs, readerConfirmed } from '../confirm-prefs.ts';
import { DOCUMENT_RENDER_LIMIT_BYTES } from '../content.ts';
import { LINK_READ_DELAY_MS } from '../open-link-confirm.ts';
import { keyForView, type ReadyView, type ViewerDeps } from '../viewer.ts';
import {
  createStateClient,
  type SavedValue,
  type SaveResult,
  type StateClient,
  type StateSnapshot,
} from './client.ts';
import {
  createFrameStateHost,
  type FrameStateHost,
  type FrameStateOutcome,
  type FrameStateStore,
} from './frame-host.ts';
import {
  matchTasks,
  paintTasks,
  type TaskItem,
  type TaskPaint,
  taskBoxes,
  taskItems,
} from './tasks.ts';

export interface SharedStateOptions {
  readonly relicId: string;
  /** The view the page opened: its key, access and current version. */
  readonly view: ReadyView;
  readonly deps: ViewerDeps;
  readonly prefs: () => ConfirmPrefs;
  /** The email and passkey sign-in, led by `lead`. */
  signIn(
    lead: readonly HTMLElement[],
    onSignedIn: () => void
  ): readonly HTMLElement[];
  toast(message: string): void;
  /** Show the current version from an older one. */
  openCurrentVersion(): void;
}

export interface StatePage {
  /** What a rendered frame's state messages go to. */
  readonly frame: FrameStateHost | undefined;
  /** Add the status chip to a freshly built bar. */
  decorateBar(bar: HTMLElement): void;
  /** Once the bar and stage are on the page. */
  attach(bar: HTMLElement, wrap: HTMLElement): void;
}

export interface SavedSummary {
  readonly values: number;
  readonly people: number;
}

export interface SharedState {
  /** One shown view. Whatever the last one drew is taken down first. */
  open(view: ReadyView): StatePage;
  /** Nothing shown saves, as in a comparison. */
  close(): void;
  summary(): Promise<SavedSummary>;
  /** Remove every saved value. Owner only. */
  clear(): Promise<boolean>;
  dispose(): void;
}

type FrameIdentity = FieldStateIdentity | ValueStateIdentity;

/** What a reader is told before agreeing that a rendered page may save. */
export const CONSENT_NOTE =
  "This page's own code chooses what gets saved, including anything you type " +
  'in it. The publisher and everyone who can open this relik will see it. ' +
  'Your yes covers this whole version.';

/** A question put to the reader and not yet answered. */
interface Question {
  readonly promise: Promise<boolean>;
  resolve(agreed: boolean): void;
}

interface Conflict {
  readonly key: string;
  readonly name: string;
  readonly identity: FrameIdentity;
  mine: StateJson;
  readonly waiters: ((outcome: FrameStateOutcome) => void)[];
}

/** What outlives a redraw of the same relik. */
interface Shared {
  readonly options: SharedStateOptions;
  readonly client: () => StateClient;
  /** The client, if anything has needed one yet. */
  readonly peek: () => StateClient | undefined;
  session: SessionState;
  /** "Not now" or "Stop saving", until the reader asks to save again. */
  declined: boolean;
  /** The last value this page saved in each slot. */
  readonly mine: Map<string, StateJson>;
  /** Read the session and the values once, then keep reading. */
  start(): Promise<void>;
  refreshSession(): Promise<void>;
}

const CHIP_GLYPHS = {
  ok: 'M5 8.3l2.2 2.2L11.2 5.8',
  busy: '',
  bad: 'M8 4.9v3.9M8 10.3v1.3',
  off: 'M2.5 13.5l11-11',
  none: '',
} as const;
type Tone = keyof typeof CHIP_GLYPHS;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text?: string
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className !== '') element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function control(
  label: string,
  className: string,
  onClick: (event: Event) => void
): HTMLButtonElement {
  const button = el('button', className, label);
  button.type = 'button';
  button.addEventListener('click', onClick);
  return button;
}

function closeControl(label: string, onClick: () => void): HTMLButtonElement {
  const button = control('\u00d7', 'panel-close', onClick);
  button.setAttribute('aria-label', label);
  return button;
}

function chipIcon(tone: Tone): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('stroke-width', '1.3');
  for (const [d, width] of [
    ['M2.5 2.5h11v11h-11z', undefined],
    [CHIP_GLYPHS[tone], tone === 'off' ? '1.5' : '1.7'],
  ] as const) {
    if (d === '') continue;
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    if (width !== undefined) path.setAttribute('stroke-width', width);
    svg.appendChild(path);
  }
  return svg;
}

const count = (n: number, one: string, more: string): string =>
  `${n} ${n === 1 ? one : more}`;

const fullDate = (at: number): string =>
  new Intl.DateTimeFormat(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(at);

function said(value: StateJson, task: boolean): string {
  if (value === true) return task ? 'Ticked' : 'Yes';
  if (value === false) return task ? 'Not ticked' : 'No';
  if (value === null || value === '') return 'Empty';
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value.length === 0 ? 'None' : value.join(', ');
  }
  return JSON.stringify(value);
}

function nameOf(record: StateRecord | FrameIdentity): string {
  if (record.kind === 'state') return plainLabel(record.key);
  if (record.kind === 'task') return record.text;
  return plainLabel(
    record.option === null ? record.name : `${record.name}: ${record.option}`
  );
}

function valueRow(name: string, value: SavedValue): HTMLLIElement {
  const record = value.record;
  const item = el(
    'li',
    typeof record.value === 'string' && record.value.length > 24
      ? 'is-text'
      : ''
  );
  item.append(
    el(
      'span',
      record.kind === 'task' ? 'state-name' : 'state-name is-mono',
      name
    ),
    el('span', 'state-value', said(record.value, record.kind === 'task')),
    el('span', 'state-by', savedBy(value.author, fullDate(value.updatedAt)))
  );
  return item;
}

/** Who saved a value and when. A reader below comment level is told only when. */
function savedBy(author: string | null, when: string): string {
  return author === null ? when : `${plainLabel(author)}, ${when}`;
}

function group(
  title: string,
  rows: readonly HTMLLIElement[]
): HTMLElement | undefined {
  if (rows.length === 0) return undefined;
  const section = el('section', 'state-group');
  if (title !== '') section.appendChild(el('h3', '', title));
  const list = el('ul', 'state-rows');
  list.append(...rows);
  section.appendChild(list);
  return section;
}

const INERT_STORE: FrameStateStore = {
  superseded: () => false,
  records: () => [],
  writable: () => false,
  subscribe: () => () => {},
  used: () => Promise.resolve(),
  consent: () => Promise.resolve(false),
  save: () => Promise.resolve({ status: 'local' }),
};

class Page implements StatePage {
  readonly frame: FrameStateHost | undefined;
  readonly #shared: Shared;
  readonly #view: ReadyView;
  /** A view that can show saved values at all. */
  readonly #applies: boolean;
  readonly #current: boolean;
  /** Saved values are shown and nothing is saved: below comment level. */
  readonly #readOnly: boolean;
  readonly #items: readonly TaskItem[];
  readonly #path: string;
  readonly #framed: boolean;
  readonly #listeners = new Set<() => void>();
  readonly #conflicts = new Map<string, Conflict>();
  #used = false;
  /** The clear count last seen, once the values have been read. */
  #reset: number | undefined;
  #consent: Question | undefined;
  #ask: 'consent' | 'signin' | undefined;
  /** A change made after a newer version, which will not be saved. */
  #unsent: string | undefined;
  #chip: HTMLButtonElement | undefined;
  #bar: HTMLElement | undefined;
  #wrap: HTMLElement | undefined;
  #prose: HTMLElement | undefined;
  #observer: MutationObserver | undefined;
  #strip: HTMLElement | undefined;
  #stripSaid = '';
  #panel: HTMLElement | undefined;
  #popover: HTMLElement | undefined;
  #askBar: HTMLElement | undefined;
  #askSaid = '';
  #readDelay: ReturnType<typeof setTimeout> | undefined;
  #live: HTMLElement | undefined;
  #stopPrefs: (() => void) | undefined;
  #closed = false;

  constructor(shared: Shared, view: ReadyView) {
    this.#shared = shared;
    this.#view = view;
    this.#framed =
      view.route === 'sandboxed-html' || view.route === 'sandboxed-jsx';
    const stateful =
      (view.route === 'markdown' || this.#framed) &&
      view.content.size <= DOCUMENT_RENDER_LIMIT_BYTES &&
      view.document !== undefined;
    this.#applies =
      stateful && view.access !== 'public_copy' && view.viewOnly !== true;
    this.#current = view.version === view.currentVersion;
    this.#readOnly = view.belowComment === true;
    this.#path = view.folder?.manifest.entries[view.folder.index]?.path ?? '';
    this.#items =
      this.#applies && view.route === 'markdown' && view.document
        ? taskItems(
            new TextDecoder('utf-8', { fatal: false }).decode(
              view.document.bytes
            ),
            this.#path
          )
        : [];
    this.frame =
      stateful && this.#framed
        ? createFrameStateHost({
            store: this.#applies && this.#current ? this.#store() : INERT_STORE,
            path: this.#path,
          })
        : undefined;
  }

  /* ---------- what is true now ---------- */

  #snapshot(): StateSnapshot {
    return this.#shared.client().snapshot();
  }

  #email(): string | undefined {
    const session = this.#shared.session;
    return session.kind === 'verified' ? session.email : undefined;
  }

  #newer(snapshot: StateSnapshot): boolean {
    return snapshot.currentVersion > this.#view.currentVersion;
  }

  #shut(snapshot: StateSnapshot): boolean {
    if (snapshot.closed) return true;
    if (snapshot.canWrite) return false;
    if (this.#view.settings?.comments === false && this.#view.manage !== true) {
      return true;
    }
    // A read-only reader cannot write by design: the values still show.
    return !this.#readOnly && snapshot.loaded && this.#email() !== undefined;
  }

  /** Whether saved values are drawn, rather than the file as published. */
  #shows(snapshot: StateSnapshot): boolean {
    return (
      this.#current &&
      // Once a newer version is out, what is read is that version's.
      !this.#newer(snapshot) &&
      snapshot.loaded &&
      snapshot.unavailable === undefined &&
      !this.#shut(snapshot)
    );
  }

  #writable(): boolean {
    const snapshot = this.#snapshot();
    return (
      !this.#readOnly &&
      this.#shows(snapshot) &&
      snapshot.canWrite &&
      this.#email() !== undefined
    );
  }

  /** Whether the account signed in now has agreed for this version. */
  #agreed(): boolean {
    return this.#shared.options
      .prefs()
      .has(
        'save-state',
        this.#shared.options.relicId,
        this.#view.currentVersion,
        this.#email()
      );
  }

  /** Whether this page has anything to do with saved values. */
  #stateful(): boolean {
    return (
      this.#applies &&
      (this.#snapshot().values.size > 0 ||
        (!this.#readOnly && (this.#items.length > 0 || this.#used)))
    );
  }

  /* ---------- the page ---------- */

  decorateBar(bar: HTMLElement): void {
    if (!this.#applies || !this.#current) return;
    const actions = bar.querySelector?.<HTMLElement>('.actions');
    if (!actions) return;
    const chip = control('', 'action state-chip', () => this.#togglePanel());
    chip.dataset['action'] = 'state-values';
    chip.title = 'Saved values';
    chip.hidden = true;
    chip.setAttribute('aria-expanded', 'false');
    actions.insertBefore(
      chip,
      actions.querySelector('[data-action="copy-link"]')
    );
    this.#chip = chip;
  }

  attach(bar: HTMLElement, wrap: HTMLElement): void {
    if (!this.#applies || this.#closed) return;
    this.#bar = bar;
    this.#wrap = wrap;
    this.#live = el('div', 'state-sr');
    this.#live.setAttribute('role', 'status');
    this.#live.setAttribute('aria-live', 'polite');
    document.body.appendChild(this.#live);
    const prose = wrap.querySelector?.<HTMLElement>('.prose') ?? undefined;
    if (this.#view.route === 'markdown' && prose && this.#items.length > 0) {
      this.#prose = prose;
      prose.addEventListener('click', this.#onClick);
      // Suggesting redraws the prose and makes it editable.
      this.#observer = new MutationObserver(() => this.#paint());
      this.#observer.observe(prose, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['contenteditable'],
      });
    }
    this.#stopPrefs = this.#shared.options.prefs().subscribe(() => {
      this.changed();
    });
    if (this.#current) {
      if (this.#items.length > 0 || this.#used) void this.#shared.start();
      else if (this.#view.currentVersion > 1) {
        // An earlier version may have saved something this one no longer asks.
        const client = this.#shared.client();
        void client.load().then(() => {
          if (!this.#closed && client.snapshot().values.size > 0) {
            void this.#shared.start();
          }
        });
      }
    }
    this.changed();
  }

  /** Something that decides what is drawn has moved. */
  changed(): void {
    if (this.#closed) return;
    const read = this.#shared.peek()?.snapshot();
    if (read?.loaded) {
      const before = this.#reset;
      this.#reset = read.reset;
      // Cleared: what was typed or asked before then is not to be saved.
      if (before !== undefined && before !== read.reset) this.forgetUnsaved();
    }
    for (const listener of [...this.#listeners]) listener();
    if (this.#wrap === undefined) return;
    // A page with no items and nothing read yet has nothing to draw.
    if (this.#items.length === 0 && this.#shared.peek() === undefined) return;
    this.#paint();
    this.#paintStrip();
    this.#paintChip();
    this.#paintPanel();
    this.#paintAsk();
  }

  /**
   * The values were cleared, or the reader is no longer who they were: nothing
   * asked or typed before then carries over.
   */
  forgetUnsaved(): void {
    this.frame?.forget();
    const conflicts = [...this.#conflicts.values()];
    this.#conflicts.clear();
    for (const conflict of conflicts) {
      this.#settle(conflict, { status: 'local' });
    }
    this.#decide(false);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.frame?.dispose();
    this.#observer?.disconnect();
    this.#prose?.removeEventListener('click', this.#onClick);
    this.#stopPrefs?.();
    clearTimeout(this.#readDelay);
    this.#consent?.resolve(false);
    this.#consent = undefined;
    for (const conflict of this.#conflicts.values()) {
      for (const waiter of conflict.waiters) waiter({ status: 'local' });
    }
    this.#conflicts.clear();
    this.#listeners.clear();
    this.#closePopover();
    this.#closePanel();
    this.#strip?.remove();
    this.#askBar?.remove();
    this.#live?.remove();
  }

  /* ---------- markdown boxes ---------- */

  #paint(): void {
    const prose = this.#prose;
    if (prose === undefined) return;
    const snapshot = this.#snapshot();
    const editing =
      prose.getAttribute('contenteditable') === 'true' ||
      prose.querySelector('[contenteditable="true"]') !== null;
    if (editing || !this.#shows(snapshot)) {
      paintTasks(prose, undefined);
      return;
    }
    const { byItem } = matchTasks(this.#items, snapshot.values, this.#path);
    paintTasks(
      prose,
      this.#items.map((item, index): TaskPaint => {
        const saved = byItem[index];
        const record = saved?.record;
        // A marker the publisher has since changed beats what was saved.
        const live = record?.kind === 'task' && record.base === item.source;
        const pending = snapshot.pending.get(canonicalStateKey(item.identity));
        const held = live ? record.value : item.source;
        const status = pending?.status;
        const checked =
          pending && status !== 'full' ? pending.record.value === true : held;
        let who: string | undefined;
        if (status === 'saving') who = 'Saving';
        else if (status === 'waiting') who = 'Waiting to save';
        else if (status === 'full') who = 'Not saved, no room';
        else if (status === undefined && live && saved) {
          const day = new Intl.DateTimeFormat(undefined, {
            day: 'numeric',
            month: 'short',
          }).format(saved.updatedAt);
          who = savedBy(saved.author, day);
        }
        return {
          checked,
          disabled: this.#readOnly,
          who,
          save: status,
          changed:
            status === undefined &&
            live &&
            snapshot.changed.has(canonicalStateKey(record)),
        };
      })
    );
  }

  readonly #onClick = (event: Event): void => {
    const target = event.target;
    const prose = this.#prose;
    if (!(target instanceof Element) || prose === undefined) return;
    const row = target.closest('li.task');
    const box = row?.querySelector<HTMLInputElement>(':scope > input');
    if (!box) return;
    const index = taskBoxes(prose).indexOf(box);
    const item = this.#items[index];
    if (item === undefined) return;
    const client = this.#shared.client();
    if (target.closest('.task-retry')) {
      client.retry(canonicalStateKey(item.identity));
      return;
    }
    if (target !== box || box.disabled) return;
    if (this.#readOnly) {
      event.preventDefault();
      return;
    }
    const account = this.#email();
    if (account === undefined) {
      // Signed out, a tick asks who is ticking and changes nothing.
      event.preventDefault();
      this.#openPopover('Sign in to tick this', box);
      return;
    }
    void client.save(
      { v: 1, ...item.identity, value: box.checked, base: item.source },
      { retryConflict: true, account }
    );
  };

  /* ---------- the strip ---------- */

  #stripFor(
    snapshot: StateSnapshot
  ): { tone: string; text: string; act?: [string, () => void] } | undefined {
    if (!this.#stateful()) return undefined;
    const markdown = this.#view.route === 'markdown';
    const latest = Math.max(snapshot.currentVersion, this.#view.currentVersion);
    if (snapshot.unavailable !== undefined) {
      return { tone: '', text: snapshot.unavailable };
    }
    if (this.#current && this.#shut(snapshot)) {
      const owner = snapshot.closed || this.#view.settings?.comments === false;
      return {
        tone: '',
        text: !owner
          ? 'Saving is not available on this relik right now.'
          : markdown
            ? 'The owner has closed comments and saved values. The boxes show the file as it was published.'
            : 'The owner has closed comments and saved values. Changes here stay on this page.',
      };
    }
    if (!this.#current) {
      return {
        tone: '',
        text: `Version ${this.#view.version} is shown as it was published. Saved values are on version ${latest}.`,
        act: ['View current', () => this.#shared.options.openCurrentVersion()],
      };
    }
    if (this.#newer(snapshot)) {
      return {
        tone: 'go',
        text: this.#readOnly
          ? `Version ${latest} is published.`
          : `Version ${latest} is published, so nothing more is saved here. ${
              this.#unsent !== undefined
                ? `Your ${this.#unsent} is not saved. Copy it before you open the new version.`
                : markdown
                  ? 'Saved ticks carry over, except on items that were reworded.'
                  : 'Saved values carry over.'
            }`,
        act: [
          `Open version ${latest}`,
          () => {
            // The fragment was stripped after opening; put it back first.
            history.replaceState(
              history.state,
              '',
              this.#view.sharingLink?.url ?? this.#view.shareUrl
            );
            window.location.reload();
          },
        ],
      };
    }
    const waiting = [...snapshot.pending.values()].filter(
      (pending) => pending.status === 'waiting'
    ).length;
    const changes = count(waiting, 'change', 'changes');
    if (snapshot.net === 'offline') {
      return {
        tone: 'bad',
        text:
          waiting === 0
            ? 'You are offline. Saved values may be out of date.'
            : `You are offline. ${changes} will be saved when you are back. Keep this page open.`,
        act: ['Try now', () => this.#shared.client().retryNow()],
      };
    }
    if (snapshot.net === 'rate' && waiting > 0) {
      const minutes = Math.ceil((snapshot.retryAt - Date.now()) / 60_000);
      return {
        tone: 'bad',
        text: `Too many changes from here. ${changes} will be saved in ${
          minutes > 1 ? `about ${minutes} minutes` : 'about a minute'
        }. Keep this page open.`,
      };
    }
    if (snapshot.full) {
      return {
        tone: 'bad',
        text: 'This relik has no room for more saved values. You can still change the ones it has.',
      };
    }
    if (snapshot.olderHidden) {
      return {
        tone: '',
        text: 'Some saved values from earlier versions are not shown yet.',
      };
    }
    if (this.#framed && this.#shared.declined && this.#email() !== undefined) {
      return {
        tone: '',
        text: 'Your changes stay on this page and are lost when you close it.',
        act: ['Save my changes', () => this.#askAgain()],
      };
    }
    return undefined;
  }

  #paintStrip(): void {
    const strip = this.#stripFor(this.#snapshot());
    const sign = strip ? `${strip.tone}|${strip.text}|${strip.act?.[0]}` : '';
    if (sign === this.#stripSaid) return;
    this.#stripSaid = sign;
    this.#strip?.remove();
    this.#strip = undefined;
    if (strip === undefined || this.#bar === undefined) return;
    const element = el('div', 'private-strip state-strip');
    element.dataset['tone'] = strip.tone;
    element.setAttribute('role', 'status');
    element.appendChild(el('p', '', strip.text));
    if (strip.act) {
      const [label, run] = strip.act;
      element.appendChild(control(label, 'btn is-small', run));
    }
    this.#bar.after(element);
    this.#strip = element;
  }

  /* ---------- the chip ---------- */

  #paintChip(): void {
    const chip = this.#chip;
    if (chip === undefined) return;
    const snapshot = this.#snapshot();
    const hidden =
      !this.#stateful() ||
      snapshot.unavailable !== undefined ||
      this.#shut(snapshot);
    chip.hidden = hidden;
    if (hidden) return;
    const pending = new Set(
      [...snapshot.pending.values()].map((value) => value.status)
    );
    const saved = snapshot.values.size;
    const [tone, word]: [Tone, string] =
      snapshot.net === 'offline'
        ? ['off', 'Offline']
        : snapshot.full
          ? ['bad', 'Full']
          : pending.has('failed') || this.#conflicts.size > 0
            ? ['bad', 'Not saved']
            : pending.has('waiting')
              ? ['busy', 'Waiting']
              : pending.has('saving')
                ? ['busy', 'Saving']
                : this.#newer(snapshot)
                  ? ['off', 'Paused']
                  : this.#framed &&
                      !this.#readOnly &&
                      this.#email() !== undefined &&
                      !this.#agreed()
                    ? ['off', 'Not saving']
                    : saved > 0
                      ? ['ok', 'Saved']
                      : ['none', 'Nothing saved'];
    const label = `${word}. ${count(saved, 'saved value', 'saved values')}. Show the list`;
    if (chip.getAttribute('aria-label') === label) return;
    chip.setAttribute('aria-label', label);
    chip.dataset['tone'] = tone;
    chip.replaceChildren(chipIcon(tone), el('span', 'state-word', word));
    if (saved > 0) {
      chip.appendChild(el('span', 'action-count', String(saved)));
    }
    if (this.#live) this.#live.textContent = label;
  }

  /* ---------- the saved values list ---------- */

  #togglePanel(): void {
    if (this.#panel) {
      this.#closePanel();
      return;
    }
    this.#closePopover();
    const panel = el('aside', 'access-panel state-panel');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-labelledby', 'state-values-title');
    const title = el('h2', 'panel-title', 'Saved values');
    title.id = 'state-values-title';
    title.tabIndex = -1;
    const head = el('div', 'panel-head');
    head.append(
      title,
      closeControl('Close saved values', () => {
        this.#closePanel();
        this.#chip?.focus();
      })
    );
    panel.append(head, el('div', 'panel-body'));
    panel.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      this.#closePanel();
      this.#chip?.focus();
    });
    document.body.appendChild(panel);
    this.#panel = panel;
    this.#chip?.setAttribute('aria-expanded', 'true');
    document.documentElement.dataset['statePanel'] = '';
    const under = (this.#strip ?? this.#bar)?.getBoundingClientRect?.().bottom;
    if (under) panel.style.setProperty('--panel-top', `${under}px`);
    this.#paintPanel();
    title.focus();
    void this.#shared.client().load();
  }

  #closePanel(): void {
    if (!this.#panel) return;
    this.#panel.remove();
    this.#panel = undefined;
    this.#chip?.setAttribute('aria-expanded', 'false');
    delete document.documentElement.dataset['statePanel'];
  }

  #paintPanel(): void {
    const body = this.#panel?.querySelector<HTMLElement>('.panel-body');
    if (!body) return;
    const snapshot = this.#snapshot();
    const markdown = this.#view.route === 'markdown';
    const parts: (HTMLElement | undefined)[] = [];
    if (snapshot.olderHidden) {
      parts.push(
        el(
          'p',
          'panel-notice',
          'Some saved values from earlier versions are not shown yet. They appear after the owner opens this version.'
        )
      );
    }
    if (snapshot.values.size === 0) {
      parts.push(
        el(
          'p',
          'panel-empty',
          markdown
            ? 'Nothing is saved on this relik yet. A box you tick appears here, with your name and the time.'
            : 'Nothing is saved on this relik yet.'
        )
      );
    } else if (markdown) {
      parts.push(...this.#taskGroups(snapshot));
    } else {
      parts.push(
        group(
          '',
          [...snapshot.values.values()].map((value) =>
            valueRow(nameOf(value.record), value)
          )
        ),
        el(
          'p',
          'panel-lead',
          "This page runs its publisher's code, which can save something other than what you typed. Check your entries here."
        )
      );
    }
    const email = this.#email();
    if (this.#framed && email !== undefined && this.#agreed()) {
      const foot = el('div', 'panel-foot state-foot');
      foot.append(
        el('p', '', `Saving your changes as ${email}.`),
        control('Stop saving', 'btn is-small', () => this.#stopSaving())
      );
      parts.push(foot);
    }
    body.replaceChildren(...parts.filter((part) => part !== undefined));
  }

  #taskGroups(snapshot: StateSnapshot): (HTMLElement | undefined)[] {
    const { byItem, orphans } = matchTasks(
      this.#items,
      snapshot.values,
      this.#path
    );
    const listed = new Set<SavedValue>(orphans);
    const sections = new Map<string, HTMLLIElement[]>();
    this.#items.forEach((item, index) => {
      const value = byItem[index];
      if (value === undefined) return;
      listed.add(value);
      const rows = sections.get(item.identity.section) ?? [];
      rows.push(valueRow(item.identity.text, value));
      sections.set(item.identity.section, rows);
    });
    // Other files of a folder, and anything a page saved by key.
    const elsewhere = [...snapshot.values.values()].filter(
      (value) =>
        !listed.has(value) &&
        (value.record.kind === 'state' || value.record.path !== this.#path)
    );
    return [
      ...[...sections].map(([title, rows]) => group(title, rows)),
      group(
        'No longer in the file',
        orphans.map((value) => valueRow(nameOf(value.record), value))
      ),
      group(
        'Elsewhere in this relik',
        elsewhere.map((value) => valueRow(nameOf(value.record), value))
      ),
    ];
  }

  /* ---------- sign-in ---------- */

  #openPopover(title: string, box: HTMLInputElement | undefined): void {
    this.#closePopover();
    this.#closePanel();
    const wrap = this.#wrap;
    if (wrap === undefined) return;
    const popover = el('div', 'popover state-signin');
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-labelledby', 'state-signin-title');
    const heading = el('p', 'state-title', title);
    heading.id = 'state-signin-title';
    const dismiss = (): void => {
      this.#closePopover();
      this.#decide(false);
      box?.focus();
    };
    const close = closeControl('Close', dismiss);
    close.classList.add('state-close');
    popover.append(
      close,
      ...this.#shared.options.signIn(
        [
          heading,
          el(
            'p',
            'compose-fine',
            'Everyone who can open this relik will see what you save and that it was you.'
          ),
        ],
        () => void this.#signedIn(box)
      )
    );
    popover.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') dismiss();
    });
    wrap.appendChild(popover);
    this.#popover = popover;
    const at = box?.getBoundingClientRect?.();
    const frame = wrap.getBoundingClientRect?.();
    if (at && frame) {
      const left = Math.max(
        12,
        Math.min(
          at.left - frame.left - 14,
          frame.width - popover.offsetWidth - 12
        )
      );
      popover.style.left = `${left}px`;
      popover.style.top = `${at.bottom - frame.top + wrap.scrollTop + 10}px`;
    }
    popover.querySelector<HTMLInputElement>('input')?.focus();
  }

  #closePopover(): void {
    this.#popover?.remove();
    this.#popover = undefined;
  }

  async #signedIn(box: HTMLInputElement | undefined): Promise<void> {
    await this.#shared.refreshSession();
    await this.#shared.client().load();
    if (this.#closed) return;
    this.#closePopover();
    const email = this.#email();
    if (email === undefined) return;
    this.#shared.options.toast(
      box
        ? `Signed in as ${email}. Tick the box to save it.`
        : `Signed in as ${email}.`
    );
    box?.focus();
    this.changed();
  }

  /* ---------- consent and conflicts ---------- */

  #decide(ok: boolean): void {
    const consent = this.#consent;
    this.#consent = undefined;
    this.#ask = undefined;
    clearTimeout(this.#readDelay);
    consent?.resolve(ok);
    this.changed();
  }

  #askAgain(): void {
    this.#shared.declined = false;
    void this.#requestConsent().then((ok) => {
      if (ok) this.frame?.retry();
    });
    this.changed();
  }

  #stopSaving(): void {
    this.#shared.declined = true;
    const account = this.#email();
    if (account !== undefined) {
      this.#shared.options.prefs().forget({
        kind: 'save-state',
        relicId: this.#shared.options.relicId,
        version: this.#view.currentVersion,
        account,
      });
    }
    this.changed();
  }

  async #requestConsent(): Promise<boolean> {
    await this.#shared.start();
    const snapshot = this.#snapshot();
    if (this.#closed || this.#readOnly || snapshot.unavailable !== undefined) {
      return false;
    }
    if (this.#newer(snapshot)) {
      this.#unsent ??= 'latest change';
      this.changed();
      return false;
    }
    if (this.#shut(snapshot)) return false;
    const signedIn = this.#email() !== undefined;
    if (signedIn) {
      if (this.#agreed()) return true;
      if (this.#shared.declined) return false;
    }
    if (this.#consent) return this.#consent.promise;
    const consent = Promise.withResolvers<boolean>();
    this.#consent = consent;
    this.#ask = signedIn ? 'consent' : 'signin';
    this.changed();
    return consent.promise;
  }

  #askShell(
    label: string,
    body: readonly HTMLElement[],
    actions: readonly HTMLElement[]
  ): HTMLElement {
    const bar = el('section', 'link-confirm state-ask');
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', label);
    const text = el('div', 'link-confirm-text');
    text.append(...body);
    const row = el('div', 'link-confirm-actions');
    row.append(...actions);
    bar.append(text, row);
    return bar;
  }

  #paintAsk(): void {
    // Signing in elsewhere turns the question into the next one.
    if (this.#ask === 'signin' && this.#email() !== undefined) {
      if (this.#agreed()) {
        this.#decide(true);
        return;
      }
      this.#ask = 'consent';
    }
    const conflict = this.#conflicts.values().next().value;
    const theirs = conflict && this.#snapshot().values.get(conflict.key);
    const sign =
      this.#ask !== undefined
        ? // The question names an account, so another one is another question.
          `${this.#ask}\n${this.#ask === 'consent' ? this.#email() : ''}`
        : conflict
          ? `${conflict.key}|${theirs?.rev}|${JSON.stringify(conflict.mine)}`
          : '';
    if (sign === this.#askSaid) return;
    this.#askSaid = sign;
    this.#askBar?.remove();
    this.#askBar = undefined;
    clearTimeout(this.#readDelay);
    const host = this.#wrap?.querySelector?.<HTMLElement>('.doc');
    if (sign === '' || !host) return;
    if (this.#ask === 'signin') this.#askBar = this.#signInBar();
    else if (this.#ask === 'consent') this.#askBar = this.#consentBar();
    else if (conflict) this.#askBar = this.#conflictBar(conflict, theirs);
    if (this.#askBar) host.prepend(this.#askBar);
  }

  #signInBar(): HTMLElement {
    return this.#askShell(
      'Sign in to save',
      [
        el('p', 'link-confirm-title', 'Sign in to save your changes.'),
        el(
          'p',
          'link-confirm-note',
          'Until you do, they stay on this page and are lost when you close it.'
        ),
      ],
      [
        control('Not now', 'popover-action is-quiet', () =>
          this.#decide(false)
        ),
        control('Sign in', 'popover-action is-primary', () =>
          this.#openPopover('Sign in to save your changes', undefined)
        ),
      ]
    );
  }

  #consentBar(): HTMLElement {
    const account = this.#email();
    const status = el(
      'p',
      'link-confirm-status',
      'Save my changes becomes available after a moment.'
    );
    status.setAttribute('aria-live', 'polite');
    const agree = control(
      'Save my changes',
      'popover-action is-primary',
      (event) => {
        // Only the reader's own click: a script cannot make a trusted one.
        const proof = readerConfirmed(event);
        if (proof === undefined || agree.disabled) return;
        if (account === undefined || this.#email() !== account) return;
        this.#shared.options.prefs().remember(proof, {
          kind: 'save-state',
          relicId: this.#shared.options.relicId,
          version: this.#view.currentVersion,
          account,
        });
        this.#decide(true);
      }
    );
    agree.disabled = true;
    this.#readDelay = setTimeout(() => {
      agree.disabled = false;
      status.textContent = '';
    }, LINK_READ_DELAY_MS);
    return this.#askShell(
      'Save your changes',
      [
        el('p', 'link-confirm-title', `Save your changes as ${account}?`),
        el('p', 'link-confirm-note', CONSENT_NOTE),
        status,
      ],
      [
        control('Not now', 'popover-action is-quiet', () => {
          this.#shared.declined = true;
          this.#decide(false);
        }),
        agree,
      ]
    );
  }

  #conflictBar(
    conflict: Conflict,
    theirs: SavedValue | undefined
  ): HTMLElement {
    const author =
      theirs?.author == null ? 'Someone' : plainLabel(theirs.author);
    const title = el('p', 'link-confirm-title');
    title.append(
      `${author} changed `,
      el('span', 'is-mono', conflict.name),
      ' while you were typing.'
    );
    const sides = el('dl', 'state-sides');
    const side = (label: string, value: string): HTMLElement => {
      const block = el('div');
      block.append(el('dt', '', label), el('dd', '', value));
      return block;
    };
    sides.appendChild(side('Yours, not saved', said(conflict.mine, false)));
    if (theirs) {
      sides.appendChild(
        side(
          `${author}, ${fullDate(theirs.updatedAt)}`,
          said(theirs.record.value, false)
        )
      );
    }
    return this.#askShell(
      `Two versions of ${conflict.name}`,
      [title, sides],
      [
        control('Use theirs', 'popover-action', () =>
          this.#useTheirs(conflict)
        ),
        control('Keep mine', 'popover-action is-primary', () => {
          void this.#keepMine(conflict);
        }),
      ]
    );
  }

  #raise(
    key: string,
    identity: FrameIdentity,
    value: StateJson
  ): Promise<FrameStateOutcome> {
    let conflict = this.#conflicts.get(key);
    if (conflict === undefined) {
      conflict = {
        key,
        identity,
        name: nameOf(identity),
        mine: value,
        waiters: [],
      };
      this.#conflicts.set(key, conflict);
    }
    conflict.mine = value;
    const { promise, resolve } = Promise.withResolvers<FrameStateOutcome>();
    conflict.waiters.push(resolve);
    this.changed();
    return promise;
  }

  #settle(conflict: Conflict, outcome: FrameStateOutcome): void {
    for (const waiter of conflict.waiters.splice(0)) waiter(outcome);
  }

  #useTheirs(conflict: Conflict): void {
    this.#conflicts.delete(conflict.key);
    const value = this.#snapshot().values.get(conflict.key)?.record.value;
    if (value === undefined) this.#settle(conflict, { status: 'local' });
    else {
      this.#shared.mine.set(conflict.key, value);
      this.#settle(conflict, { status: 'saved', value });
    }
    this.changed();
  }

  async #keepMine(conflict: Conflict): Promise<void> {
    this.#conflicts.delete(conflict.key);
    this.changed();
    const account = this.#email();
    const result: SaveResult =
      account === undefined
        ? { status: 'local' }
        : await this.#send(conflict.identity, conflict.mine, true, account);
    if (result.status === 'saved') {
      this.#shared.mine.set(conflict.key, conflict.mine);
    }
    this.#settle(conflict, {
      status: result.status === 'saved' ? 'saved' : 'local',
    });
  }

  /* ---------- the frame's store ---------- */

  #send(
    identity: FrameIdentity,
    value: StateJson,
    retryConflict: boolean,
    account: string
  ): Promise<SaveResult> {
    const record = { v: 1, ...identity, value } as StateRecord;
    return this.#shared.client().save(record, { retryConflict, account });
  }

  async #save(
    identity: FrameIdentity,
    value: StateJson,
    meta: { readonly text: boolean; readonly seen?: string }
  ): Promise<FrameStateOutcome> {
    // Whoever agreed is who every send of this change is made as.
    const account = this.#email();
    if (!this.#writable() || account === undefined || !this.#agreed()) {
      if (meta.text && this.#newer(this.#snapshot())) {
        this.#unsent = `text in ${nameOf(identity)}`;
        this.changed();
      }
      return { status: 'local' };
    }
    let key: string;
    try {
      key = canonicalStateKey(identity);
    } catch {
      return { status: 'local' };
    }
    if (this.#conflicts.has(key)) return this.#raise(key, identity, value);
    if (meta.text) {
      // A value the reader never saw is not theirs to overwrite unasked.
      const held = this.#snapshot().values.get(key)?.record.value;
      if (
        held !== undefined &&
        held !== value &&
        held !== meta.seen &&
        held !== this.#shared.mine.get(key)
      ) {
        return this.#raise(key, identity, value);
      }
    }
    let result = await this.#send(identity, value, false, account);
    if (result.status === 'conflict' && meta.text) {
      const theirs = result.theirs?.record.value;
      if (theirs === value) {
        // Typing what is already saved asks nothing and writes nothing.
        result = { status: 'saved' };
      } else if (
        theirs !== undefined &&
        theirs !== this.#shared.mine.get(key)
      ) {
        return this.#raise(key, identity, value);
      } else {
        result = await this.#send(identity, value, true, account);
      }
    }
    if (result.status === 'saved') {
      this.#shared.mine.set(key, value);
      return { status: 'saved' };
    }
    if (result.status === 'conflict') {
      const theirs = result.theirs?.record.value;
      return theirs === undefined
        ? { status: 'conflict' }
        : { status: 'conflict', value: theirs };
    }
    if (meta.text && this.#newer(this.#snapshot())) {
      this.#unsent = `text in ${nameOf(identity)}`;
      this.changed();
    }
    return { status: 'local' };
  }

  #store(): FrameStateStore {
    return {
      superseded: () => this.#newer(this.#snapshot()),
      records: () => {
        const snapshot = this.#snapshot();
        return this.#shows(snapshot)
          ? [...snapshot.values.values()].map((value) => value.record)
          : [];
      },
      writable: () => this.#writable(),
      subscribe: (listener) => {
        this.#listeners.add(listener);
        return () => {
          this.#listeners.delete(listener);
        };
      },
      used: async () => {
        this.#used = true;
        await this.#shared.start();
        this.changed();
      },
      consent: () => this.#requestConsent(),
      save: (identity, value, meta) => this.#save(identity, value, meta),
    };
  }
}

export function createSharedState(options: SharedStateOptions): SharedState {
  const { relicId, view: first, deps } = options;
  let client: StateClient | undefined;
  let page: Page | undefined;
  let started: Promise<void> | undefined;
  let channel: BroadcastChannel | undefined;
  let disposed = false;

  const clientFor = (): StateClient => {
    if (client === undefined) {
      client = createStateClient({
        relicId,
        deps,
        private: first.access === 'private',
        owner:
          first.access === 'private' &&
          (first.manage === true || first.canUpload === true),
        version: first.currentVersion,
        keyFor: keyForView(first),
        onSessionChange: () => void shared.refreshSession(),
      });
      client.subscribe(() => page?.changed());
    }
    return client;
  };

  const shared: Shared = {
    options,
    client: clientFor,
    peek: () => client,
    session: { kind: 'unknown' },
    declined: false,
    mine: new Map(),
    async refreshSession() {
      const next = await readSession(deps);
      const before =
        shared.session.kind === 'verified' ? shared.session.email : undefined;
      // A read that failed says nothing about who is signed in.
      if (before !== undefined && next.kind === 'unknown') return;
      shared.session = next;
      const after = next.kind === 'verified' ? next.email : undefined;
      if (before !== undefined && before !== after) {
        shared.declined = false;
        shared.mine.clear();
        client?.forget(after);
        page?.forgetUnsaved();
      }
      page?.changed();
    },
    start() {
      if (disposed) return Promise.resolve();
      if (started === undefined) {
        if (typeof BroadcastChannel === 'function') {
          channel = new BroadcastChannel('relic:auth');
          channel.addEventListener('message', () => {
            void shared.refreshSession().then(() => clientFor().load());
          });
        }
        started = Promise.all([
          shared.refreshSession(),
          clientFor().load(),
        ]).then(() => {
          if (!disposed) clientFor().poll();
        });
      }
      return started;
    },
  };

  const close = (): void => {
    page?.close();
    page = undefined;
  };

  return {
    open(view) {
      close();
      page = new Page(shared, view);
      return page;
    },
    close,
    async summary() {
      await clientFor().load();
      const { values, unreadable } = clientFor().snapshot();
      return {
        values: values.size + unreadable,
        people: new Set(
          [...values.values()].flatMap((value) =>
            value.author === null ? [] : [value.author]
          )
        ).size,
      };
    },
    clear: () => clientFor().clear(),
    dispose() {
      if (disposed) return;
      disposed = true;
      close();
      channel?.close();
      client?.dispose();
    },
  };
}
