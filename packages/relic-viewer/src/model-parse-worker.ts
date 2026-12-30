/// <reference lib="webworker" />
declare const self: DedicatedWorkerGlobalScope;

import { parse3mf } from './model-3mf.ts';
import { ModelParseError, parseModel } from './model-parse.ts';
import type { ModelParseResponse } from './model-parse.ts';

self.addEventListener('message', async (event: MessageEvent<unknown>) => {
  const value = event.data;
  if (typeof value !== 'object' || value === null) return;
  const request = value as Record<string, unknown>;
  if (
    request.type !== 'parse' ||
    typeof request.id !== 'number' ||
    !Number.isSafeInteger(request.id)
  )
    return;

  const id = request.id;
  try {
    const { format } = request;
    if (format !== 'stl' && format !== 'obj' && format !== '3mf')
      throw new ModelParseError('invalid-format');
    if (!(request.bytes instanceof ArrayBuffer))
      throw new ModelParseError('invalid-data');
    const bytes = new Uint8Array(request.bytes);
    const model =
      format === '3mf' ? await parse3mf(bytes) : parseModel(format, bytes);
    const response: ModelParseResponse = {
      type: 'result',
      id,
      ok: true,
      ...model,
    };
    const transfer = [model.positions.buffer as ArrayBuffer];
    for (const extra of [model.colors, model.placements])
      if (extra) transfer.push(extra.buffer as ArrayBuffer);
    self.postMessage(response, transfer);
  } catch (error) {
    const response: ModelParseResponse = {
      type: 'result',
      id,
      ok: false,
      error: error instanceof ModelParseError ? error.code : 'internal-error',
    };
    self.postMessage(response);
  }
});
