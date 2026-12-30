/**
 * Shared state inside the rendered frame: the `relik.state` API, the
 * `useRelikState` hook and, for HTML, capture of named form controls. See
 * docs/plans/shared-state/plan.md, sections 3.3 and 3.6.
 *
 * Installed before any author code, and author code shares this realm, so
 * nothing here protects anything. What may be saved is decided by the page
 * (state/frame-host.ts): this side only keeps automatic capture from picking up
 * passwords and card fields, and keeps an honest page's fields in step.
 *
 * Nothing waits for saved values: the page renders with what it was published
 * with, and values are applied when they arrive. A change the page does not
 * accept stays in the frame, so controls work whether or not anything is saved.
 */

import { STATE_RECORD_LIMIT_BYTES, type StateJson } from '@relic/format/state';
import * as React from 'react';
import {
  type FrameStateKind,
  type FrameStateResultMessage,
  type FrameStateSetMessage,
  type FrameStateValuesMessage,
  frameFieldKey,
  isFrameStateResultMessage,
  isFrameStateValuesMessage,
} from './frame-state-protocol.ts';

/** `html` captures fields, `jsx` saves only through the API, `cover` nothing. */
export type FrameStateMode = 'html' | 'jsx' | 'cover';

type Updater = (previous: StateJson | undefined) => StateJson;
type Listener = (value: StateJson | undefined) => void;

export interface RelikState {
  /** Resolves once saved values have arrived. Rendering never needs it. */
  readonly ready: Promise<void>;
  get(key: string): StateJson | undefined;
  set(key: string, next: StateJson | Updater): void;
  subscribe(key: string, listener: Listener): () => void;
}

export interface FrameState {
  /** Takes a message from the page. True when it was one of this module's. */
  handle(data: unknown): boolean;
}

type ControlKind = 'checkbox' | 'radio' | 'select' | 'choice' | 'text';
type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

interface Field {
  readonly key: string;
  readonly kind: ControlKind;
  /** One control, or every radio of a group. */
  readonly controls: Control[];
}

/** A change the page has not confirmed as saved. */
interface Pending {
  readonly op: number;
  readonly json: string;
  readonly text: boolean;
  readonly updater: Updater | undefined;
  readonly retried: boolean;
  /** Typed fields: what the field showed as saved before the reader typed. */
  readonly seen?: string | undefined;
  /** A newer saved value arrived while this one was waiting. */
  heard: boolean;
}

const NEVER_SAVED_TYPES: Record<string, true> = {
  password: true,
  file: true,
  hidden: true,
  button: true,
  submit: true,
  reset: true,
  image: true,
};

const SECRET_AUTOCOMPLETE: Record<string, true> = {
  'one-time-code': true,
  'current-password': true,
  'new-password': true,
};

export function installFrameState(
  win: Window & typeof globalThis,
  post: (message: object) => void,
  mode: FrameStateMode
): FrameState {
  const doc = win.document;
  const live = mode !== 'cover';
  /** Saved values as last told by the page, by slot. */
  const remote = new Map<string, string>();
  const pending = new Map<string, Pending>();
  const parsed = new Map<string, { readonly json: string; value: StateJson }>();
  const listeners = new Map<string, Set<Listener>>();
  const ready = Promise.withResolvers<void>();
  let announced = false;
  let ops = 0;

  if (!live) ready.resolve();

  const announce = (): void => {
    if (!live || announced) return;
    announced = true;
    post({ type: 'relic:state-uses' });
  };

  const current = (slot: string): string | undefined =>
    pending.get(slot)?.json ?? remote.get(slot);

  /** The same object for the same saved text, so React can compare it. */
  const parse = (slot: string, json: string | undefined) => {
    if (json === undefined) return undefined;
    const hit = parsed.get(slot);
    if (hit?.json === json) return hit.value;
    const value = JSON.parse(json) as StateJson;
    parsed.set(slot, { json, value });
    return value;
  };

  const notify = (slot: string): void => {
    for (const listener of listeners.get(slot) ?? []) {
      listener(parse(slot, current(slot)));
    }
  };

  const send = (slot: string, change: Omit<Pending, 'op' | 'heard'>): void => {
    const op = ++ops;
    pending.set(slot, { ...change, op, heard: false });
    // Over the cap the change stays here: the page would refuse it.
    if (!live || change.json.length > STATE_RECORD_LIMIT_BYTES) return;
    const split = slot.indexOf('\n');
    const message: FrameStateSetMessage = {
      type: 'relic:state-set',
      op,
      kind: slot.slice(0, split) as FrameStateKind,
      key: slot.slice(split + 1),
      json: change.json,
      ...(change.text ? { text: true as const } : {}),
      ...(change.seen === undefined ? {} : { seen: change.seen }),
    };
    post(message);
  };

  const read = (key: string): StateJson | undefined => {
    announce();
    const slot = `state\n${key}`;
    return parse(slot, current(slot));
  };

  const write = (key: string, next: StateJson | Updater): void => {
    const updater = typeof next === 'function' ? next : undefined;
    const value = updater ? updater(read(key)) : next;
    const json = JSON.stringify(value) as string | undefined;
    if (json === undefined)
      throw new TypeError('relik.state values must be JSON');
    announce();
    const slot = `state\n${key}`;
    if (current(slot) === json) return;
    send(slot, { json, text: false, updater, retried: false });
    notify(slot);
  };

  const subscribe = (key: string, listener: Listener): (() => void) => {
    announce();
    const slot = `state\n${key}`;
    const set = listeners.get(slot) ?? new Set();
    listeners.set(slot, set.add(listener));
    return () => {
      set.delete(listener);
    };
  };

  const fields = mode === 'html' ? captureFields() : undefined;

  const api: RelikState = {
    get ready() {
      announce();
      return ready.promise;
    },
    get: (key) => read(String(key)),
    set: (key, next) => write(String(key), next),
    subscribe: (key, listener) => subscribe(String(key), listener),
  };

  function useRelikState(
    key: string,
    initial: StateJson
  ): readonly [StateJson, (next: StateJson | Updater) => void] {
    const first = React.useRef(initial);
    const value = React.useSyncExternalStore(
      React.useCallback(
        (changed: () => void) => api.subscribe(key, changed),
        [key]
      ),
      () => {
        const saved = api.get(key);
        return saved === undefined ? first.current : saved;
      }
    );
    const set = React.useCallback(
      (next: StateJson | Updater) =>
        api.set(
          key,
          typeof next === 'function'
            ? (previous) =>
                next(previous === undefined ? first.current : previous)
            : next
        ),
      [key]
    );
    return [value, set];
  }

  // Configurable and writable: a page declaring `let relik` must still run.
  for (const [name, value] of [
    ['relik', { state: api }],
    ['useRelikState', useRelikState],
  ] as const) {
    Object.defineProperty(win, name, {
      value,
      configurable: true,
      enumerable: true,
      writable: true,
    });
  }

  const applyValues = (message: FrameStateValuesMessage): void => {
    const changed: string[] = [];
    const seen = new Set<string>();
    for (const { kind, key, json } of message.entries) {
      const slot = `${kind}\n${key}`;
      seen.add(slot);
      if (remote.get(slot) === json) continue;
      remote.set(slot, json);
      changed.push(slot);
    }
    if (message.full) {
      for (const slot of remote.keys()) {
        if (seen.has(slot)) continue;
        remote.delete(slot);
        changed.push(slot);
      }
    }
    for (const slot of changed) {
      const waiting = pending.get(slot);
      if (waiting) waiting.heard = true;
      else notify(slot);
    }
    fields?.apply();
    ready.resolve();
  };

  const applyResult = (result: FrameStateResultMessage): void => {
    const found = [...pending].find(([, change]) => change.op === result.op);
    // A result for a change that has since been replaced says nothing new, and
    // a `local` change stays pending, so saved values never overwrite it.
    if (!found || result.status === 'local') return;
    const [slot, change] = found;
    if (result.status === 'saved') {
      pending.delete(slot);
      if (result.json !== undefined) remote.set(slot, result.json);
      else if (!change.heard) remote.set(slot, change.json);
      fields?.settle(slot, change.json, result.json);
      notify(slot);
      return;
    }
    if (result.json === undefined) remote.delete(slot);
    else remote.set(slot, result.json);
    // A typed field is never overwritten and never resent: the reader chooses,
    // in the page's bar. Anything else is tried once more against the new value.
    if (change.text || change.retried) return;
    const json = change.updater
      ? JSON.stringify(change.updater(parse(slot, remote.get(slot))))
      : change.json;
    if (json === remote.get(slot)) pending.delete(slot);
    else send(slot, { ...change, json, retried: true });
    notify(slot);
  };

  /** Named form controls in an HTML relik. */
  function captureFields() {
    const { HTMLInputElement, HTMLSelectElement, HTMLTextAreaElement } = win;
    const { Element, Event, HTMLOptionElement } = win;
    const attribute = (element: Element, name: string): string | null =>
      // Not `element.getAttribute`: a form control with that name shadows it.
      Element.prototype.getAttribute.call(element, name);
    const setter = (prototype: object, name: string) => {
      const set = Object.getOwnPropertyDescriptor(prototype, name)!.set!;
      return (element: Element, value: unknown): void => {
        set.call(element, value);
      };
    };
    const setInputValue = setter(HTMLInputElement.prototype, 'value');
    const setInputChecked = setter(HTMLInputElement.prototype, 'checked');
    const setTextArea = setter(HTMLTextAreaElement.prototype, 'value');
    const setSelected = setter(HTMLOptionElement.prototype, 'selected');
    /** A field once a password stays one, however the page shows it later. */
    const passwords = new WeakSet<Element>();
    /** The saved value each control was last brought in step with. */
    const synced = new WeakMap<Control, string>();
    let applying = false;
    let scheduled = false;

    const kindOf = (element: Element): ControlKind | undefined => {
      let kind: ControlKind;
      if (element instanceof HTMLSelectElement) kind = 'select';
      else if (element instanceof HTMLTextAreaElement) kind = 'text';
      else if (element instanceof HTMLInputElement) {
        const type = element.type;
        if (type === 'password') passwords.add(element);
        if (NEVER_SAVED_TYPES[type]) return undefined;
        kind =
          type === 'checkbox' || type === 'radio'
            ? type
            : type === 'range' || type === 'color'
              ? 'choice'
              : 'text';
      } else return undefined;
      if (!attribute(element, 'name') || passwords.has(element))
        return undefined;
      const autocomplete = (attribute(element, 'autocomplete') ?? '')
        .toLowerCase()
        .split(/\s+/);
      if (
        autocomplete.some(
          (token) => SECRET_AUTOCOMPLETE[token] || token.startsWith('cc-')
        )
      )
        return undefined;
      const optOut = '[data-relik-state="off" i]';
      const form = (element as Control).form;
      if (element.closest(optOut) || (form && form.closest(optOut)))
        return undefined;
      return kind;
    };

    /** Every saveable field in document order, by slot. */
    const collect = (): Map<string, Field> => {
      const found = new Map<string, Field>();
      const counts = new Map<string, number>();
      const groups = new Map<HTMLFormElement | null, Map<string, Field>>();
      for (const element of doc.querySelectorAll<Control>(
        'input, select, textarea'
      )) {
        const kind = kindOf(element);
        if (!kind) continue;
        const name = attribute(element, 'name')!;
        const owner = element.form;
        const group = kind === 'radio' ? groups.get(owner)?.get(name) : null;
        if (group) {
          group.controls.push(element);
          continue;
        }
        const form = owner
          ? attribute(owner, 'name') || attribute(owner, 'id') || ''
          : '';
        const option = kind === 'checkbox' ? attribute(element, 'value') : null;
        const identity = JSON.stringify([form, name, option]);
        const nth = counts.get(identity) ?? 0;
        counts.set(identity, nth + 1);
        const field: Field = {
          key: frameFieldKey({ form, name, option, nth }),
          kind,
          controls: [element],
        };
        found.set(`field\n${field.key}`, field);
        if (kind === 'radio') {
          const names = groups.get(owner) ?? new Map<string, Field>();
          groups.set(owner, names.set(name, field));
        }
      }
      return found;
    };

    const fieldValue = ({
      kind,
      controls,
    }: Field): string | boolean | string[] | undefined => {
      const control = controls[0]!;
      if (kind === 'checkbox') return (control as HTMLInputElement).checked;
      if (kind === 'radio')
        return (controls as HTMLInputElement[]).find((radio) => radio.checked)
          ?.value;
      if (control instanceof HTMLSelectElement && control.multiple)
        return Array.from(control.selectedOptions, (option) => option.value);
      return control.value;
    };

    /** Sets through the native setter, then tells the page's own listeners. */
    const put = (element: Control, change: () => void): void => {
      applying = true;
      try {
        change();
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
      } finally {
        applying = false;
      }
    };

    /** False when the control cannot show this value yet. */
    const show = (field: Field, json: string): boolean => {
      const value = JSON.parse(json) as unknown;
      const control = field.controls[0]!;
      if (JSON.stringify(fieldValue(field)) === json) return true;
      if (field.kind === 'checkbox') {
        if (typeof value !== 'boolean') return false;
        put(control, () => setInputChecked(control, value));
        return true;
      }
      if (field.kind === 'radio') {
        const radio = (field.controls as HTMLInputElement[]).find(
          (candidate) => candidate.value === value
        );
        if (!radio) return false;
        put(radio, () => setInputChecked(radio, true));
        return true;
      }
      if (control instanceof HTMLSelectElement) {
        const wanted = new Set(Array.isArray(value) ? value : [value]);
        const options = Array.from(control.options);
        if (!control.multiple && !options.some((o) => wanted.has(o.value)))
          return false;
        put(control, () => {
          for (const option of options) {
            const selected = wanted.has(option.value);
            if (control.multiple) setSelected(option, selected);
            else if (selected) {
              setSelected(option, true);
              break;
            }
          }
        });
        return true;
      }
      if (typeof value !== 'string') return false;
      const set =
        control instanceof HTMLTextAreaElement ? setTextArea : setInputValue;
      put(control, () => set(control, value));
      return true;
    };

    /** Back to the published default, when a saved value was cleared. */
    const revert = (field: Field): void => {
      for (const control of field.controls) {
        put(control, () => {
          if (control instanceof HTMLSelectElement) {
            for (const option of control.options)
              setSelected(option, option.defaultSelected);
          } else if (control instanceof HTMLTextAreaElement) {
            setTextArea(control, control.defaultValue);
          } else if (field.kind === 'checkbox' || field.kind === 'radio') {
            setInputChecked(control, control.defaultChecked);
          } else {
            setInputValue(control, control.defaultValue);
          }
        });
      }
    };

    const apply = (found = collect()): void => {
      // After load, so the page's own scripts have set up and are listening.
      if (doc.readyState !== 'complete') return;
      for (const [slot, field] of found) {
        if (pending.has(slot)) continue;
        const control = field.controls[0]!;
        const json = remote.get(slot);
        if (json === undefined) {
          if (synced.delete(control)) revert(field);
          continue;
        }
        if (synced.get(control) === json) continue;
        // Not under the reader's cursor. Leaving the field applies it.
        if (field.kind === 'text' && doc.activeElement === control) continue;
        if (show(field, json)) synced.set(control, json);
      }
    };

    const scan = (): void => {
      scheduled = false;
      const found = collect();
      if (found.size > 0) announce();
      apply(found);
    };

    const observed = (records: readonly MutationRecord[]): void => {
      const controls = 'input, select, textarea, option';
      let added = false;
      for (const record of records) {
        if (record.type === 'attributes') {
          if (record.oldValue?.toLowerCase() === 'password')
            passwords.add(record.target as Element);
          continue;
        }
        added ||= Array.from(record.addedNodes).some(
          (node) =>
            node instanceof Element &&
            (node.matches(controls) || node.querySelector(controls) !== null)
        );
      }
      if (added && !scheduled) {
        scheduled = true;
        win.setTimeout(scan, 0);
      }
    };
    const observer = new win.MutationObserver(observed);
    observer.observe(doc, {
      childList: true,
      subtree: true,
      attributeFilter: ['type'],
      attributeOldValue: true,
    });

    const capture = (event: globalThis.Event): void => {
      if (applying) return;
      // The reader's own act. The page refuses anything else anyway, and a
      // script's change on load must not leave the field marked as unsaved.
      const activation = win.navigator.userActivation;
      if (activation ? !activation.isActive : !event.isTrusted) return;
      observed(observer.takeRecords());
      for (const [slot, field] of collect()) {
        if (!field.controls.includes(event.target as Control)) continue;
        const value = fieldValue(field);
        if (value === undefined) return;
        const json = JSON.stringify(value);
        if (current(slot) === json) return;
        announce();
        const text = field.kind === 'text';
        const waiting = pending.get(slot);
        send(slot, {
          json,
          text,
          updater: undefined,
          retried: false,
          // Kept for the whole run of keystrokes, so the page can tell a value
          // saved by someone else meanwhile from the one the reader edited.
          seen: !text
            ? undefined
            : waiting
              ? waiting.seen
              : synced.get(field.controls[0]!),
        });
        return;
      }
    };
    doc.addEventListener('input', capture, true);
    doc.addEventListener('change', capture, true);
    doc.addEventListener('focusout', () => win.setTimeout(apply, 0), true);
    win.addEventListener('load', scan, { once: true });

    return {
      apply: () => apply(),
      /** A change was saved: show what is saved now. */
      settle(slot: string, sent: string, chosen: string | undefined): void {
        const found = collect();
        const field = found.get(slot);
        if (!field) return;
        const control = field.controls[0]!;
        // The reader picked a value in the page's bar: it goes in even while
        // the field has the cursor.
        if (chosen !== undefined && show(field, chosen)) {
          synced.set(control, chosen);
          return;
        }
        synced.set(control, sent);
        apply(found);
      },
    };
  }

  return {
    handle(data) {
      if (isFrameStateValuesMessage(data)) applyValues(data);
      else if (isFrameStateResultMessage(data)) applyResult(data);
      else return false;
      return true;
    },
  };
}
