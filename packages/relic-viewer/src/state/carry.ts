/**
 * The owner's carry (`docs/plans/shared-state` 3.8): a private relik's new
 * version starts with no saved values, and readers granted only that version
 * cannot open the earlier ones. relic-mcp carries them when it republishes;
 * this covers a browser revoke-and-republish and a carry that failed.
 */

import {
  type StateCarryEntry,
  stateCarryEntries,
  type StateEpochView,
  type StateKeys,
} from '@relic/format/state';

/** True when the current version now holds the earlier values. */
export async function carryState(input: {
  readonly relicId: string;
  readonly version: number;
  /** The clear count the values were read under. */
  readonly reset: number;
  readonly epochs: readonly StateEpochView[];
  readonly keysFor: (epoch: number) => Promise<StateKeys>;
  readonly send: (body: {
    readonly version: number;
    readonly reset: number;
    readonly entries: readonly StateCarryEntry[];
  }) => Promise<Response>;
}): Promise<boolean> {
  try {
    const entries = await stateCarryEntries(input);
    if (entries === undefined) return false;
    const { version, reset } = input;
    return (await input.send({ version, reset, entries })).ok;
  } catch {
    // Readers holding the earlier keys still see merged values, and the
    // owner's next visit tries again.
    return false;
  }
}
