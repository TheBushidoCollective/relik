/** The one part of sucrase's parser `location-rewrite.ts` reads. */
declare module 'sucrase/dist/esm/parser/index.js' {
  export interface ParsedToken {
    start: number;
    end: number;
    identifierRole: number | null | undefined;
  }
  export interface ParsedScope {
    startTokenIndex: number;
    endTokenIndex: number;
    isFunctionScope: boolean;
  }
  export function parse(
    input: string,
    isJSXEnabled: boolean,
    isTypeScriptEnabled: boolean,
    isFlowEnabled: boolean
  ): { tokens: ParsedToken[]; scopes: ParsedScope[] };
}
