import { expect, test } from 'bun:test';
import { mountPageKeys } from '../src/page-keys.ts';

test('page keys move only the focused reading surface and honor bounds', () => {
  let handler: (event: KeyboardEvent) => void = () => {};
  let selectionCollapsed = true;
  const surface = {
    tabIndex: -1,
    ownerDocument: {
      getSelection: () => ({ isCollapsed: selectionCollapsed }),
    },
    setAttribute: () => {},
    addEventListener: (_: string, listener: (event: KeyboardEvent) => void) => {
      handler = listener;
    },
  } as unknown as HTMLElement;
  let page = 1;
  mountPageKeys(
    surface,
    'PDF pages',
    (direction) => {
      const next = page + direction;
      if (next < 1 || next > 2) return false;
      page = next;
      return true;
    },
    { pageKeys: true }
  );
  const press = (key: string, extra: Record<string, unknown> = {}) => {
    let prevented = false;
    handler({
      key,
      target: surface,
      preventDefault: () => {
        prevented = true;
      },
      ...extra,
    } as unknown as KeyboardEvent);
    return prevented;
  };
  expect(press('ArrowLeft')).toBe(false);
  expect(press('ArrowRight')).toBe(true);
  expect(page).toBe(2);
  expect(press('PageDown')).toBe(false);
  expect(press('ArrowLeft', { target: {} })).toBe(false);
  expect(press('ArrowLeft', { ctrlKey: true })).toBe(false);
  selectionCollapsed = false;
  expect(press('ArrowLeft')).toBe(false);
  selectionCollapsed = true;
  expect(press('PageUp')).toBe(true);
  expect(page).toBe(1);
});
