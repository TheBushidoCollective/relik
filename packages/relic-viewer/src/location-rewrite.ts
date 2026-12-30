/**
 * `location` in a folder page's script, pointed at the frame's stand-in.
 *
 * `location` and its members cannot be replaced or observed from a page, so a
 * script that sends the reader to a sibling file has to be rewritten before it
 * runs. Only the references themselves change; strings, comments, property
 * names and a script's own variable called `location` are left as written. A
 * script that cannot be parsed is left alone.
 */

/// <reference path="./sucrase-parser.d.ts" />
// The reference is for packages that type-check this file from outside.
import { parse, type ParsedToken } from 'sucrase/dist/esm/parser/index.js';

const STAND_IN = '__relikLocation';
const HOLDER = /^(?:window|document|self|globalThis)$/;

// sucrase's IdentifierRole: 2 to 7 declare a name, 8 is `{location}`.
const DECLARATION_FIRST = 2;
const DECLARATION_LAST = 7;
const SHORTHAND = 8;
const ACCESS = 0;

export function rewriteLocation(code: string): string {
  if (!code.includes('location')) return code;
  let tokens: ParsedToken[];
  try {
    tokens = parse(code, false, false, false).tokens;
  } catch {
    return code;
  }
  const text = (at: number): string => {
    const token = tokens[at];
    return token === undefined ? '' : code.slice(token.start, token.end);
  };
  const dotted = (at: number): boolean =>
    text(at - 1) === '.' || text(at - 1) === '?.';
  // A script with its own `location` keeps every bare use of the name.
  const declared = tokens.some((token, at) => {
    const role = token.identifierRole;
    return (
      text(at) === 'location' &&
      role !== undefined &&
      role !== null &&
      role >= DECLARATION_FIRST &&
      role <= DECLARATION_LAST
    );
  });

  const edits: { start: number; end: number; value: string }[] = [];
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at];
    if (token === undefined || text(at) !== 'location') continue;
    if (dotted(at)) {
      const holder = tokens[at - 2];
      if (holder && HOLDER.test(text(at - 2)) && !dotted(at - 2))
        edits.push({ start: holder.start, end: token.end, value: STAND_IN });
    } else if (!declared && text(at + 1) !== '(') {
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
