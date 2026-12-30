import { describe, expect, test } from 'bun:test';
import { rewriteLocation, sharedBindings } from '../src/location-rewrite.ts';

describe('location rewrite scopes', () => {
  test.each([
    'function f(window) { return window.location; }',
    'const document = { location: 1 }; f(document.location);',
    'const g = (self) => self.location = "x";',
    'try {} catch (globalThis) { globalThis.location = 1; }',
    'for (const location of list) { location.href = 1; }',
    '{ let location = 1; location = 2; }',
    'function f() { if (a) { var location = 1; } location = 2; }',
    'const { location } = data; location.href = "a";',
    'import location from "x"; location.assign("a");',
    'self = {}; self.location = 1;',
    'with (model) { location = "a"; }',
  ])('leaves a binding of its own as written: %s', (code) => {
    expect(rewriteLocation(code)).toBe(code);
  });

  test('still follows the global where a local of that name is out of scope', () => {
    expect(
      rewriteLocation(
        'function f(location) { return location; } location.href = "a.html";'
      )
    ).toBe(
      'function f(location) { return location; } __relikLocation.href = "a.html";'
    );
    expect(
      rewriteLocation(
        'function f(window) { return window.location; } window.location = "a";'
      )
    ).toBe(
      'function f(window) { return window.location; } __relikLocation = "a";'
    );
    expect(rewriteLocation('{ let location = 1; } location.reload();')).toBe(
      '{ let location = 1; } __relikLocation.reload();'
    );
  });

  test('a name one classic script binds is ambiguous to the others', () => {
    const first = 'var self = { location: "home" }; function f(window) {}';
    expect(sharedBindings(first)).toEqual(['self']);
    expect(
      rewriteLocation(
        'f(self.location); window.location = "a";',
        new Set(sharedBindings(first))
      )
    ).toBe('f(self.location); __relikLocation = "a";');
  });
});
