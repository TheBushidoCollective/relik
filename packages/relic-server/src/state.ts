/**
 * Shared state routes (`docs/plans/shared-state` 3.4). The service stores
 * ciphertext under opaque slots, and compares a revision per slot so two
 * readers changing different items never conflict.
 */

import {
  STATE_CIPHERTEXT_LIMIT_CHARS,
  STATE_ENTRIES_PER_EPOCH,
  STATE_EPOCH_CIPHERTEXT_LIMIT_CHARS,
  STATE_REQUEST_LIMIT_BYTES,
  STATE_SLOT_PATTERN,
  STATE_WRITES_PER_REQUEST,
  type StateCarryEntry,
  type StateCarryResponse,
  type StateListResponse,
  type StateRow,
  type StateWrite,
  type StateWriteResponse,
  type StateWriteResult,
} from '@relic/format/state';
import { normalizeEmail, parseRelicId } from '@relic/format';
import type { RelicConfig, RateLimitConfig } from './config.ts';
import { publishTokenOk } from './private/access.ts';
import { liveRelic, type PrivateEnv } from './private/context.ts';
import { currentIdentity } from './private/identity.ts';
import { type ProblemCode, ProblemError } from './problems.ts';
import { type RateLimiter, rateLimitKey } from './ratelimit.ts';
import type { RelicRow, RelicStore, SessionRow, StateDoc } from './store.ts';

/** A carry is one epoch at once, so that "complete" is never a partial truth. */
const CARRY_REQUEST_LIMIT_BYTES = 1024 * 1024;
/** Nonce, tag and at least one byte, as base64url. */
const CIPHERTEXT = /^[A-Za-z0-9_-]{39,}$/;

export interface StateRouteDeps {
  readonly store: RelicStore;
  readonly config: RelicConfig;
  readonly limiter: RateLimiter;
  /** Budgets keyed by signed-in address. */
  readonly addressLimiter: RateLimiter;
  readonly privateEnv: (now: number) => PrivateEnv;
  readonly sessionOf: (
    request: Request,
    now: number
  ) => Promise<SessionRow | undefined>;
  readonly privateReach: (
    row: RelicRow,
    request: Request,
    now: number,
    publishToken: unknown
  ) => Promise<'all' | readonly number[]>;
  readonly checkShareProof: (
    row: RelicRow,
    raw: unknown
  ) => Promise<'ok' | 'unavailable' | 'malformed' | 'mismatch'>;
  readonly requireOwnerOrigin: (request: Request) => void;
  readonly readBoundedJson: (
    request: Request,
    malformedCode: ProblemCode,
    maxBytes: number
  ) => Promise<unknown>;
}

type StateRoute = (
  rawId: string,
  request: Request,
  ip: string,
  now: number
) => Promise<Response>;

export function stateRoutes(deps: StateRouteDeps): {
  readonly list: StateRoute;
  readonly write: StateRoute;
  readonly carry: StateRoute;
  readonly clear: StateRoute;
} {
  const { store, config } = deps;

  function limit(
    key: string,
    budget: RateLimitConfig,
    now: number,
    limiter = deps.limiter
  ): void {
    const verdict = limiter.check(key, budget, now);
    if (!verdict.allowed) {
      throw new ProblemError('state_rate_limited', {
        retry_after_seconds: verdict.retryAfterSeconds,
      });
    }
  }

  async function relic(rawId: string, now: number): Promise<RelicRow> {
    let relicId: string;
    try {
      relicId = parseRelicId(rawId);
    } catch {
      throw new ProblemError('invalid_relic_id');
    }
    return liveRelic(deps.privateEnv(now), relicId);
  }

  /** A JSON object holding none but the named fields. */
  async function body(
    request: Request,
    allowed: readonly string[],
    maxBytes: number
  ): Promise<Record<string, unknown>> {
    const parsed = await deps.readBoundedJson(
      request,
      'invalid_state',
      maxBytes
    );
    return object(parsed, allowed);
  }

  async function requireShare(row: RelicRow, proof: unknown): Promise<void> {
    const result = await deps.checkShareProof(row, proof);
    if (result === 'unavailable') {
      throw new ProblemError('state_closed', {
        relic_id: row.id,
        detail:
          'This relik was published before saving existed. Its publisher can republish it to turn saving on.',
      });
    }
    if (result === 'malformed') {
      throw new ProblemError('invalid_state', { relic_id: row.id });
    }
    if (result === 'mismatch') {
      throw new ProblemError('invalid_share_proof', { relic_id: row.id });
    }
  }

  async function isOwner(
    row: RelicRow,
    email: string,
    now: number
  ): Promise<boolean> {
    if (row.ownerIdentityId === undefined) {
      return row.ownerAddress === normalizeEmail(email);
    }
    const identity = await currentIdentity(deps.privateEnv(now), email);
    return identity?.identityId === row.ownerIdentityId;
  }

  /** Carry and clear: the publish token, or the owner signed in on this origin. */
  async function requirePublisherOrOwner(
    row: RelicRow,
    request: Request,
    publishToken: unknown,
    now: number
  ): Promise<void> {
    if (publishToken !== undefined) {
      if (!(await publishTokenOk(row, publishToken))) {
        throw new ProblemError('invalid_publish_token');
      }
      return;
    }
    deps.requireOwnerOrigin(request);
    const session = await deps.sessionOf(request, now);
    if (session === undefined) throw new ProblemError('sign_in_required');
    if (!(await isOwner(row, session.email, now))) {
      throw new ProblemError('owner_required', { relic_id: row.id });
    }
  }

  /** The version a save must name: the latest sealed one, if private. */
  function currentVersion(row: RelicRow): number {
    return row.access === 'private' ? (row.sealedVersion ?? 0) : row.version;
  }

  /**
   * A private relik's current epoch and the earlier ones this reader can open,
   * newest first, stopping after the first complete one.
   */
  async function reachableDocs(
    row: RelicRow,
    reach: 'all' | readonly number[]
  ): Promise<{ docs: StateDoc[]; hidden: boolean }> {
    const current = currentVersion(row);
    const docs: StateDoc[] = [];
    let hidden = false;
    const take = (doc: StateDoc): boolean => {
      if (reach === 'all' || reach.includes(doc.epoch)) docs.push(doc);
      else hidden = true;
      return doc.complete;
    };
    const latest = await store.readState(row.id, current);
    if (latest !== undefined && take(latest)) return { docs, hidden };
    const earlier = (await store.listStateEpochs(row.id))
      .filter((epoch) => epoch < current)
      .reverse();
    for (const epoch of earlier) {
      const doc = await store.readState(row.id, epoch);
      if (doc !== undefined && take(doc)) break;
    }
    return { docs, hidden };
  }

  const list: StateRoute = async (rawId, request, ip, now) => {
    limit(rateLimitKey('state-list', ip), config.stateListRateLimit, now);
    const row = await relic(rawId, now);
    const input = await body(
      request,
      ['share_proof', 'publish_token', 'since'],
      4096
    );
    const since = input['since'];
    if (since !== undefined && typeof since !== 'string') {
      throw new ProblemError('invalid_state', { relic_id: row.id });
    }
    const token = input['publish_token'];
    const current = currentVersion(row);
    let docs: StateDoc[];
    let hidden = false;
    let reachesCurrent = true;
    if (row.access === 'private') {
      const reach = await deps.privateReach(row, request, now, token);
      reachesCurrent = reach === 'all' || reach.includes(current);
      ({ docs, hidden } = await reachableDocs(row, reach));
    } else {
      if (token === undefined) {
        await requireShare(row, input['share_proof']);
      } else if (!(await publishTokenOk(row, token))) {
        throw new ProblemError('invalid_publish_token');
      }
      const doc = await store.readState(row.id, 0);
      docs = doc === undefined ? [] : [doc];
    }

    let canWrite = false;
    if (token === undefined && reachesCurrent && !config.killSwitchEngaged) {
      const session = await deps.sessionOf(request, now);
      canWrite =
        session !== undefined &&
        (row.settings?.comments !== false ||
          (await isOwner(row, session.email, now)));
    }
    // Revisions are never reused, so they identify what a caller already has.
    const cursor = [
      current,
      Number(canWrite),
      Number(hidden),
      ...docs.map((doc) => `${doc.epoch}.${doc.rev}`),
    ].join(':');
    const response: StateListResponse =
      since === cursor
        ? { unchanged: true, cursor }
        : {
            relic_id: row.id,
            current_version: current,
            cursor,
            older_hidden: hidden,
            can_write: canWrite,
            epochs: docs.map(({ epoch, rev, complete, entries }) => ({
              epoch,
              rev,
              complete,
              entries,
            })),
          };
    return Response.json(response, {
      headers: { 'cache-control': 'no-store' },
    });
  };

  const write: StateRoute = async (rawId, request, ip, now) => {
    limit(rateLimitKey('state-write', ip), config.stateWriteIpRateLimit, now);
    const row = await relic(rawId, now);
    if (config.killSwitchEngaged) {
      throw new ProblemError('service_paused', { retry_after_seconds: 300 });
    }
    deps.requireOwnerOrigin(request);
    const input = await body(
      request,
      ['version', 'share_proof', 'writes'],
      STATE_REQUEST_LIMIT_BYTES
    );
    const session = await deps.sessionOf(request, now);
    if (session === undefined) throw new ProblemError('sign_in_required');
    limit(
      `state-write-address ${normalizeEmail(session.email)}`,
      config.stateWriteRateLimit,
      now,
      deps.addressLimiter
    );

    const version = input['version'];
    if (!isCount(version)) {
      throw new ProblemError('invalid_state', { relic_id: row.id });
    }
    let reach: 'all' | readonly number[] = 'all';
    if (row.access === 'private') {
      reach = await deps.privateReach(row, request, now, undefined);
    } else {
      await requireShare(row, input['share_proof']);
    }
    if (version !== currentVersion(row)) {
      throw new ProblemError('state_version_stale', {
        relic_id: row.id,
        current_version: currentVersion(row),
      });
    }
    if (reach !== 'all' && !reach.includes(version)) {
      throw new ProblemError('private_access_denied', { relic_id: row.id });
    }
    if (
      row.settings?.comments === false &&
      !(await isOwner(row, session.email, now))
    ) {
      throw new ProblemError('state_closed', { relic_id: row.id });
    }
    const writes = parseWrites(input['writes']);

    const epoch = row.access === 'private' ? version : 0;
    // A first epoch has nothing to carry, so it starts complete.
    const complete =
      epoch === 0 ||
      !(await store.listStateEpochs(row.id)).some((other) => other < epoch);
    let results: StateWriteResult[] = [];
    const doc = await store.mergeState(row.id, epoch, (current) => {
      results = [];
      const rev = nextRev(current, now);
      const entries: Record<string, StateRow> = { ...current?.entries };
      let saved = false;
      for (const change of writes) {
        const held = entries[change.slot];
        if ((held?.rev ?? 0) !== change.base_rev) {
          results.push({
            slot: change.slot,
            status: 'conflict',
            entry: held ?? null,
          });
          continue;
        }
        const entry: StateRow = {
          rev,
          author: session.email,
          updatedAt: now,
          version,
          ciphertext: change.ciphertext,
        };
        entries[change.slot] = entry;
        results.push({ slot: change.slot, status: 'saved', entry });
        saved = true;
      }
      if (!saved) return undefined;
      assertRoom(entries);
      return {
        relicId: row.id,
        epoch,
        rev,
        complete: current?.complete ?? complete,
        entries,
      };
    });
    // Not a list cursor: a writer has not seen what others changed.
    const response: StateWriteResponse = {
      cursor: String(doc?.rev ?? 0),
      results,
    };
    return Response.json(response);
  };

  const carry: StateRoute = async (rawId, request, ip, now) => {
    limit(rateLimitKey('state-write', ip), config.stateWriteIpRateLimit, now);
    const row = await relic(rawId, now);
    if (config.killSwitchEngaged) {
      throw new ProblemError('service_paused', { retry_after_seconds: 300 });
    }
    if (row.access !== 'private') {
      throw new ProblemError('invalid_state', {
        relic_id: row.id,
        detail: 'Only a private relik carries saved values between versions.',
      });
    }
    const input = await body(
      request,
      ['version', 'entries', 'publish_token'],
      CARRY_REQUEST_LIMIT_BYTES
    );
    await requirePublisherOrOwner(row, request, input['publish_token'], now);
    const version = input['version'];
    if (!isCount(version)) {
      throw new ProblemError('invalid_state', { relic_id: row.id });
    }
    if (version !== currentVersion(row)) {
      throw new ProblemError('state_version_stale', {
        relic_id: row.id,
        current_version: currentVersion(row),
      });
    }
    const requested = parseCarry(input['entries'], version);

    const epochs = [...new Set(requested.map((entry) => entry.from_epoch))];
    const sources = new Map(
      await Promise.all(
        epochs.map(
          async (epoch) =>
            [epoch, await store.readState(row.id, epoch)] as const
        )
      )
    );
    // Author and time come from the source row, never from the caller.
    const moved = requested.map((entry) => {
      const source = sources.get(entry.from_epoch)?.entries[entry.from_slot];
      if (source === undefined || source.rev !== entry.from_rev) {
        throw new ProblemError('state_busy', {
          retry_after_seconds: 1,
          detail: 'A value changed while it was being carried. Read again.',
        });
      }
      return { slot: entry.slot, ciphertext: entry.ciphertext, source };
    });

    let carried = 0;
    const doc = await store.mergeState(row.id, version, (current) => {
      carried = 0;
      const rev = nextRev(current, now);
      const entries: Record<string, StateRow> = { ...current?.entries };
      for (const { slot, ciphertext, source } of moved) {
        // Insert only: a value saved on this version is newer.
        if (entries[slot] !== undefined) continue;
        entries[slot] = {
          rev,
          author: source.author,
          updatedAt: source.updatedAt,
          version: source.version,
          ciphertext,
        };
        carried += 1;
      }
      if (carried === 0 && current?.complete === true) return undefined;
      assertRoom(entries);
      return {
        relicId: row.id,
        epoch: version,
        rev,
        complete: true,
        entries,
      };
    });
    const response: StateCarryResponse = {
      cursor: String(doc?.rev ?? 0),
      carried,
    };
    return Response.json(response);
  };

  const clear: StateRoute = async (rawId, request, ip, now) => {
    limit(rateLimitKey('state-write', ip), config.stateWriteIpRateLimit, now);
    const row = await relic(rawId, now);
    const input = await body(request, ['publish_token'], 4096);
    await requirePublisherOrOwner(row, request, input['publish_token'], now);
    return Response.json({ cleared: await store.deleteState(row.id) });
  };

  return { list, write, carry, clear };
}

/** Time-based, so a revision is never reused after a clear or a delete. */
function nextRev(current: StateDoc | undefined, now: number): number {
  return Math.max((current?.rev ?? 0) + 1, now);
}

function assertRoom(entries: Readonly<Record<string, StateRow>>): void {
  const rows = Object.values(entries);
  if (
    rows.length > STATE_ENTRIES_PER_EPOCH ||
    rows.reduce((total, row) => total + row.ciphertext.length, 0) >
      STATE_EPOCH_CIPHERTEXT_LIMIT_CHARS
  ) {
    throw new ProblemError('state_full');
  }
}

function object(
  value: unknown,
  allowed: readonly string[]
): Record<string, unknown> {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  ) {
    throw new ProblemError('invalid_state');
  }
  return value as Record<string, unknown>;
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isSlot(value: unknown): value is string {
  return typeof value === 'string' && STATE_SLOT_PATTERN.test(value);
}

function isCiphertext(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= STATE_CIPHERTEXT_LIMIT_CHARS &&
    CIPHERTEXT.test(value)
  );
}

function parseWrites(value: unknown): readonly StateWrite[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > STATE_WRITES_PER_REQUEST
  ) {
    throw new ProblemError('invalid_state');
  }
  const slots = new Set<string>();
  return value.map((item) => {
    const { slot, base_rev, ciphertext } = object(item, [
      'slot',
      'base_rev',
      'ciphertext',
    ]);
    if (
      !isSlot(slot) ||
      slots.has(slot) ||
      !isCount(base_rev) ||
      !isCiphertext(ciphertext)
    ) {
      throw new ProblemError('invalid_state');
    }
    slots.add(slot);
    return { slot, base_rev, ciphertext };
  });
}

function parseCarry(
  value: unknown,
  version: number
): readonly StateCarryEntry[] {
  if (!Array.isArray(value) || value.length > STATE_ENTRIES_PER_EPOCH) {
    throw new ProblemError('invalid_state');
  }
  const slots = new Set<string>();
  return value.map((item) => {
    const { slot, ciphertext, from_epoch, from_slot, from_rev } = object(item, [
      'slot',
      'ciphertext',
      'from_epoch',
      'from_slot',
      'from_rev',
    ]);
    if (
      !isSlot(slot) ||
      slots.has(slot) ||
      !isCiphertext(ciphertext) ||
      !isCount(from_epoch) ||
      from_epoch < 1 ||
      from_epoch >= version ||
      !isSlot(from_slot) ||
      !isCount(from_rev)
    ) {
      throw new ProblemError('invalid_state');
    }
    slots.add(slot);
    return { slot, ciphertext, from_epoch, from_slot, from_rev };
  });
}
