/**
 * Markdown task items as shared state (`docs/plans/shared-state` 3.3): which
 * saved value belongs to which item, and how an item shows it. Who and when are
 * said in attributes and generated content, never text nodes, so comment quotes
 * and suggestion offsets do not move.
 */

import {
  canonicalStateKey,
  normalizeStateText,
  type TaskStateIdentity,
} from '@relic/format/state';
import {
  type Block,
  inlineText,
  parseMarkdown,
  taskItem,
} from '../markdown.ts';
import type { PendingStatus, SavedValue } from './client.ts';

export interface TaskItem {
  readonly identity: TaskStateIdentity;
  /** Whether the source writes it `[x]`. */
  readonly source: boolean;
}

/** The task items of one file, in the order they are drawn. */
export function taskItems(source: string, path: string): TaskItem[] {
  const items: TaskItem[] = [];
  const seen = new Map<string, number>();
  let section = '';
  const walk = (blocks: readonly Block[]): void => {
    for (const block of blocks) {
      if (block.kind === 'heading') {
        section = normalizeStateText(inlineText(block.text));
      } else if (block.kind === 'quote') {
        walk(block.blocks);
      } else if (block.kind === 'list') {
        for (const item of block.items) {
          const task = taskItem(item);
          if (task === undefined) continue;
          const text = normalizeStateText(inlineText(task.rest));
          const id = JSON.stringify([section, text]);
          const nth = seen.get(id) ?? 0;
          seen.set(id, nth + 1);
          items.push({
            identity: { kind: 'task', path, section, text, nth },
            source: task.checked,
          });
        }
      }
    }
  };
  walk(parseMarkdown(source));
  return items;
}

export interface TaskMatches {
  /** The saved value for each item, by the item's position. */
  readonly byItem: readonly (SavedValue | undefined)[];
  /** Saved for this file, for an item it no longer has. */
  readonly orphans: readonly SavedValue[];
}

/**
 * An item takes the value saved under its own identity. One left without takes
 * a value with the same text when that is unambiguous both ways, which carries
 * a tick across a move or a renamed heading. A reworded item matches nothing.
 */
export function matchTasks(
  items: readonly TaskItem[],
  values: ReadonlyMap<string, SavedValue>,
  path: string
): TaskMatches {
  const used = new Set<SavedValue>();
  const byItem = items.map((item) => {
    const value = values.get(canonicalStateKey(item.identity));
    if (value !== undefined) used.add(value);
    return value;
  });

  const loose = new Map<string, SavedValue[]>();
  for (const [key, value] of values) {
    const { record } = value;
    if (record.kind !== 'task' || record.path !== path || used.has(value)) {
      continue;
    }
    // A hashed key cannot be adopted: its item was too long to carry over.
    if (key.startsWith('["task-sha256"')) continue;
    const text = normalizeStateText(record.text);
    loose.set(text, [...(loose.get(text) ?? []), value]);
  }
  const unmatched = new Map<string, number[]>();
  items.forEach((item, index) => {
    if (byItem[index] !== undefined) return;
    const text = item.identity.text;
    unmatched.set(text, [...(unmatched.get(text) ?? []), index]);
  });
  for (const [text, indexes] of unmatched) {
    const entries = loose.get(text);
    const [index] = indexes;
    if (indexes.length !== 1 || entries?.length !== 1 || index === undefined) {
      continue;
    }
    byItem[index] = entries[0];
    used.add(entries[0] as SavedValue);
  }

  const orphans = [...values.values()].filter((value) => {
    const { record } = value;
    if (record.kind !== 'task' || record.path !== path || used.has(value)) {
      return false;
    }
    // Left behind by a move that has since been saved again: not gone.
    const text = normalizeStateText(record.text);
    return !items.some(
      (item, index) =>
        item.identity.text === text &&
        (byItem[index]?.updatedAt ?? -1) >= value.updatedAt
    );
  });
  return { byItem, orphans };
}

export interface TaskPaint {
  readonly checked: boolean;
  /** Shown, but not for changing. */
  readonly disabled: boolean;
  /** Short words beside the item, such as who saved it and when. */
  readonly who: string | undefined;
  readonly save: PendingStatus | undefined;
  /** Someone else's change, just landed. */
  readonly changed: boolean;
}

export function taskBoxes(prose: ParentNode): HTMLInputElement[] {
  return [...prose.querySelectorAll<HTMLInputElement>('li.task > input')];
}

function setAttribute(
  element: Element,
  name: string,
  value: string | undefined
): void {
  if (value === undefined) {
    if (element.hasAttribute(name)) element.removeAttribute(name);
  } else if (element.getAttribute(name) !== value) {
    element.setAttribute(name, value);
  }
}

/**
 * Draw the items. Without paints they are as published: disabled, at the
 * source's marker, saying nothing. Only writes what differs, so a repaint from
 * a mutation observer settles.
 */
export function paintTasks(
  prose: ParentNode,
  paints: readonly TaskPaint[] | undefined
): void {
  const boxes = taskBoxes(prose);
  // A preview that drew a different set of items cannot be matched by place.
  const live = paints?.length === boxes.length ? paints : undefined;
  boxes.forEach((box, index) => {
    const item = box.parentElement;
    if (item === null) return;
    const paint = live?.[index];
    const checked = paint?.checked ?? box.defaultChecked;
    if (box.checked !== checked) box.checked = checked;
    const disabled = paint?.disabled ?? true;
    if (box.disabled !== disabled) box.disabled = disabled;
    setAttribute(item, 'data-who', paint?.who);
    setAttribute(box, 'aria-description', paint?.who);
    setAttribute(item, 'data-save', paint?.save);
    setAttribute(item, 'data-changed', paint?.changed ? '' : undefined);
    const retry = item.querySelector(':scope > .task-retry');
    if (paint?.save !== 'failed') retry?.remove();
    else if (retry === null) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'task-retry';
      button.setAttribute('aria-label', 'Not saved. Try again');
      item.appendChild(button);
    }
  });
}
