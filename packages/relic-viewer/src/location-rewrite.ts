/**
 * `location` in a folder page's script, pointed at the frame's stand-in.
 *
 * `location` and its members cannot be replaced or observed from a page, so a
 * script that sends the reader to a sibling file has to be rewritten before it
 * runs. Only references that reach the browser's own globals change; strings,
 * comments, property names and anything a script binds itself are left as
 * written, scope by scope. A script that cannot be parsed, or whose bindings
 * cannot be read from its text (`with`), is left alone.
 */

/// <reference path="./sucrase-parser.d.ts" />
// The reference is for packages that type-check this file from outside.
import {
  parse,
  type ParsedScope,
  type ParsedToken,
} from 'sucrase/dist/esm/parser/index.js';

const STAND_IN = '__relikLocation';
const HOLDER = /^(?:window|document|self|globalThis)$/;
const NAME = /^(?:location|window|document|self|globalThis)$/;
/** Globals a script may overwrite without declaring them. */
const REPLACEABLE = /^(?:self|globalThis)$/;
const ASSIGNMENT = /^(?:\|\||&&|\?\?)?=$/;

// sucrase's IdentifierRole: 2 to 7 and 9 declare a name (3 and 6 to the whole
// function), 8 is `{location}`.
const ACCESS = 0;
const DECLARATION_FIRST = 2;
const DECLARATION_LAST = 7;
const SHORTHAND = 8;
const IMPORT = 9;
const FUNCTION_SCOPED = new Set([3, 6]);

/** A name the script binds, over the tokens that see that binding. */
interface Binding {
  readonly name: string;
  readonly start: number;
  readonly end: number;
}

interface Script {
  readonly tokens: ParsedToken[];
  readonly bindings: Binding[];
  readonly text: (at: number) => string;
  readonly dotted: (at: number) => boolean;
  readonly bound: (name: string, at: number) => boolean;
}

function read(code: string): Script | undefined {
  let tokens: ParsedToken[];
  let scopes: ParsedScope[];
  try {
    ({ tokens, scopes } = parse(code, false, false, false));
  } catch {
    return undefined;
  }
  const text = (at: number): string => {
    const token = tokens[at];
    return token === undefined ? '' : code.slice(token.start, token.end);
  };
  const dotted = (at: number): boolean =>
    text(at - 1) === '.' || text(at - 1) === '?.';
  const bindings: Binding[] = [];
  const bound = (name: string, at: number): boolean =>
    bindings.some(
      (binding) =>
        binding.name === name && binding.start <= at && at < binding.end
    );
  const assigned: number[] = [];
  for (let at = 0; at < tokens.length; at++) {
    const name = text(at);
    if (name === 'with' && !dotted(at) && text(at + 1) === '(')
      return undefined;
    if (!NAME.test(name) || dotted(at)) continue;
    const role = tokens[at]?.identifierRole;
    if (
      typeof role === 'number' &&
      (role === IMPORT ||
        (role >= DECLARATION_FIRST && role <= DECLARATION_LAST))
    ) {
      // The narrowest scope holding the declaration.
      let start = 0;
      let end = tokens.length;
      for (const scope of scopes)
        if (
          (scope.isFunctionScope || !FUNCTION_SCOPED.has(role)) &&
          scope.startTokenIndex <= at &&
          at < scope.endTokenIndex &&
          scope.endTokenIndex - scope.startTokenIndex < end - start
        ) {
          start = scope.startTokenIndex;
          end = scope.endTokenIndex;
        }
      bindings.push({ name, start, end });
    } else if (REPLACEABLE.test(name) && ASSIGNMENT.test(text(at + 1)))
      assigned.push(at);
  }
  // `self = x` with no declaration in sight replaces the global itself.
  for (const at of assigned)
    if (!bound(text(at), at))
      bindings.push({ name: text(at), start: 0, end: tokens.length });
  return { tokens, bindings, text, dotted, bound };
}

/**
 * The names a classic script binds for every script of its page, which share
 * one global scope.
 */
export function sharedBindings(code: string): string[] {
  const script = read(code);
  if (!script) return [];
  return script.bindings
    .filter((b) => b.start === 0 && b.end === script.tokens.length)
    .map((b) => b.name);
}

export function rewriteLocation(
  code: string,
  shared: ReadonlySet<string> = new Set()
): string {
  if (!code.includes('location')) return code;
  const script = read(code);
  if (!script) return code;
  const { tokens, text, dotted } = script;
  const local = (name: string, at: number): boolean =>
    shared.has(name) || script.bound(name, at);

  const edits: { start: number; end: number; value: string }[] = [];
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at];
    if (token === undefined || text(at) !== 'location') continue;
    if (dotted(at)) {
      const holder = tokens[at - 2];
      const name = text(at - 2);
      if (
        holder &&
        HOLDER.test(name) &&
        !dotted(at - 2) &&
        !local(name, at - 2)
      )
        edits.push({ start: holder.start, end: token.end, value: STAND_IN });
    } else if (!local('location', at) && text(at + 1) !== '(') {
      if (token.identifierRole === SHORTHAND)
        edits.push({
          start: token.start,
          end: token.end,
          value: `location:${STAND_IN}`,
        });
      else if (token.identifierRole === ACCESS && text(at + 1) !== ':')
        edits.push({ start: token.start, end: token.end, value: STAND_IN });
    }
  }
  let out = '';
  let last = 0;
  for (const edit of edits) {
    out += code.slice(last, edit.start) + edit.value;
    last = edit.end;
  }
  return out + code.slice(last);
}
