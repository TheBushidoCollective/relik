/**
 * The saved-state list as this machine reads it: with the publish token, which
 * reads both kinds of relik, including a link relik too old to have a share
 * proof, and every epoch of a private one.
 */

import type { StateEpochView, StateRow } from '@relic/format/state';
import { type PublishDeps, PublishError, postJson } from './publish.ts';

export interface StateList {
  readonly current_version: number;
  readonly reset: number;
  readonly older_hidden: boolean;
  readonly epochs: readonly StateEpochView[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isStateRow(value: unknown): value is StateRow {
  return (
    isObject(value) &&
    typeof value['author'] === 'string' &&
    typeof value['ciphertext'] === 'string' &&
    isCount(value['updatedAt']) &&
    isCount(value['version'])
  );
}

function isStateEpoch(value: unknown): value is StateEpochView {
  return (
    isObject(value) &&
    isCount(value['epoch']) &&
    isObject(value['entries']) &&
    Object.values(value['entries']).every(isStateRow)
  );
}

export async function fetchStateList(
  relicId: string,
  publishToken: string,
  deps: PublishDeps
): Promise<StateList> {
  const data = await postJson(
    deps,
    `${deps.serviceOrigin}/api/relics/${relicId}/state/list`,
    { publish_token: publishToken }
  );
  if (
    !isObject(data) ||
    data['relic_id'] !== relicId ||
    !isCount(data['current_version']) ||
    !isCount(data['reset']) ||
    typeof data['older_hidden'] !== 'boolean' ||
    !Array.isArray(data['epochs']) ||
    !data['epochs'].every(isStateEpoch)
  ) {
    throw new PublishError(
      'app_response_unusable',
      'The service returned an invalid saved state response shape.',
      { relic_id: relicId }
    );
  }
  return {
    current_version: data['current_version'],
    reset: data['reset'],
    older_hidden: data['older_hidden'],
    epochs: data['epochs'],
  };
}
