/** The one part of sucrase's parser `location-rewrite.ts` reads. */
declare module 'sucrase/dist/esm/parser/index.js' {
  export interface ParsedToken {
    start: number;
    end: number;
    identifierRole: number | null | undefined;
  }
  export function parse(
    input: string,
    isJSXEnabled: boolean,
    isTypeScriptEnabled: boolean,
    isFlowEnabled: boolean
  ): { tokens: ParsedToken[] };
}
