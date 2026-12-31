/**
 * Shared state routes (`docs/plans/shared-state` 3.4). The service stores
 * ciphertext under opaque slots, and compares a revision per slot so two
 * readers changing different items never conflict.
 */

import {
  STATE_CIPHERTEXT_LIMIT_CHARS,
  STATE_ENTRIES_PER_EPOCH,
  STATE_EPOCH_CIPHERTEXT_LIMIT_CHARS,
  STATE_OP_PATTERN,
  STATE_OPS_KEPT,
  STATE_REQUEST_LIMIT_BYTES,
  STATE_SLOT_PATTERN,
  STATE_WRITES_PER_REQUEST,
  type StateCarryEntry,
  type StateCarryResponse,
  type StateClearResponse,
  type StateListResponse,
  type StateRow,
  type StateWrite,
  type StateWriteResponse,
  type StateWriteResult,
} from '@relic/format/state';
import { normalizeEmail, parseRelicId } from '@relic/format';
import type { RelicConfig, RateLimitConfig } from './config.ts';
import { publishTokenOk } from './private/access.ts';
import { type Caller, LEVEL_RANK } from './private/caller.ts';
import { liveRelic, type PrivateEnv } from './private/context.ts';
import { currentIdentity } from './private/identity.ts';
import { type ProblemCode, ProblemError } from './problems.ts';
import { type RateLimiter, rateLimitKey } from './ratelimit.ts';
import type { RelicRow, RelicStore, SessionRow, StateDoc } from './store.ts';

/** A carry is one epoch at once, so that "complete" is never a partial truth. */
const CARRY_REQUEST_LIMIT_BYTES = 1024 * 1024;
/** Nonce, tag and at least one byte, as base64url. */
const CIPHERTEXT = /^[A-Za-z0-9_-]{39,}$/;
/** Room already spoken for by values an incomplete epoch has not carried. */
interface Reserved {
  readonly count: number;
  readonly chars: number;
}
const NOTHING: Reserved = { count: 0, chars: 0 };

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
  readonly privateCaller: (
    row: RelicRow,
    request: Request,
    now: number,
    publishToken: unknown
  ) => Promise<Caller>;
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

  /**
   * Carry and clear: the publish token, or the owner signed in on this origin.
   * A private carry onto `editVersion` also takes a person with edit access.
   * Returns the versions the caller reads: all of them for publisher or owner.
   */
  async function requirePublisherOrOwner(
    row: RelicRow,
    request: Request,
    publishToken: unknown,
    now: number,
    editVersion?: number
  ): Promise<'all' | readonly number[]> {
    if (publishToken !== undefined) {
      if (!(await publishTokenOk(row, publishToken))) {
        throw new ProblemError('invalid_publish_token');
      }
      return 'all';
    }
    deps.requireOwnerOrigin(request);
    const session = await deps.sessionOf(request, now);
    if (session === undefined) throw new ProblemError('sign_in_required');
    if (await isOwner(row, session.email, now)) return 'all';
    if (editVersion !== undefined && row.access === 'private') {
      const caller = await deps.privateCaller(row, request, now, undefined);
      // Editing is a person's: a bare link never carries.
      const person = caller.facts.filter((fact) => fact.via === 'identity');
      if (person.length > 0) {
        if (
          caller.editing &&
          person.some(
            (fact) =>
              LEVEL_RANK[fact.level] >= LEVEL_RANK.edit &&
              (fact.versions === 'all' || fact.versions.includes(editVersion))
          )
        ) {
          return caller.reach('view');
        }
        throw new ProblemError('level_required', {
          relic_id: row.id,
          needs: 'edit',
        });
      }
    }
    throw new ProblemError('owner_required', { relic_id: row.id });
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
    const latest = liveStateDoc(row, await store.readState(row.id, current));
    if (latest !== undefined && take(latest)) return { docs, hidden };
    const earlier = (await store.listStateEpochs(row.id))
      .filter((epoch) => epoch < current)
      .reverse();
    for (const epoch of earlier) {
      const doc = liveStateDoc(row, await store.readState(row.id, epoch));
      if (doc !== undefined && take(doc)) break;
    }
    return { docs, hidden };
  }

  /** Take back what a save wrote, where nothing has changed it since. */
  async function discard(
    relicId: string,
    epoch: number,
    written: ReadonlyMap<string, { rev: number; before?: StateRow }>,
    now: number
  ): Promise<void> {
    if (written.size === 0) return;
    try {
      await store.mergeState(relicId, epoch, (current) => {
        if (current === undefined) return undefined;
        const entries: Record<string, StateRow> = { ...current.entries };
        let undone = false;
        for (const [slot, { rev, before }] of written) {
          if (entries[slot]?.rev !== rev) continue;
          if (before === undefined) delete entries[slot];
          else entries[slot] = before;
          undone = true;
        }
        return undone
          ? { ...current, rev: nextRev(current, now), entries }
          : undefined;
      });
    } catch (error) {
      // A relik or version being deleted takes the document with it.
      if (!isGone(error)) throw error;
    }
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
    // Below `comment` a caller reads values but not who saved them, judged by
    // the version a value is read from and the one it was saved on.
    let authors = (_epoch: number, _saved: number): boolean => true;
    let redacted = '';
    if (row.access === 'private') {
      const caller = await deps.privateCaller(row, request, now, token);
      const reach = caller.reach('view');
      ({ docs, hidden } = await reachableDocs(row, reach));
      const writable = caller.atLeast('comment') ? caller.reach('comment') : [];
      reachesCurrent = writable === 'all' || writable.includes(current);
      if (writable !== 'all') {
        const viewed = reach === 'all' ? undefined : new Set(reach);
        const commented = new Set(writable);
        authors = (epoch, saved) =>
          commented.has(epoch) &&
          (commented.has(saved) || viewed?.has(saved) === false);
        // A changed level must not read as unchanged.
        if (reach === 'all' || reach.some((v) => !commented.has(v))) {
          redacted = `anonymous:${[...commented].sort((a, b) => a - b).join('.')}`;
        }
      }
    } else {
      if (token === undefined) {
        await requireShare(row, input['share_proof']);
      } else if (!(await publishTokenOk(row, token))) {
        throw new ProblemError('invalid_publish_token');
      }
      const doc = liveStateDoc(row, await store.readState(row.id, 0));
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
    const reset = row.stateReset ?? 0;
    const cursor = [
      current,
      reset,
      Number(canWrite),
      Number(hidden),
      ...docs.map((doc) => `${doc.epoch}.${doc.rev}`),
      ...(redacted === '' ? [] : [redacted]),
    ].join(':');
    const response =
      since === cursor
        ? ({ unchanged: true, cursor } satisfies StateListResponse)
        : {
            relic_id: row.id,
            current_version: current,
            reset,
            cursor,
            older_hidden: hidden,
            can_write: canWrite,
            epochs: docs.map(({ epoch, rev, complete, entries }) => ({
              epoch,
              rev,
              complete,
              entries: Object.fromEntries(
                Object.entries(entries).map(([slot, entry]) => [
                  slot,
                  authors(epoch, entry.version)
                    ? entry
                    : { ...entry, author: null },
                ])
              ),
            })),
          };
    return Response.json(response, {
      headers: { 'cache-control': 'no-store' },
    });
  };

  const write: StateRoute = async (rawId, request, ip, now) => {
    limit(rateLimitKey('state-write', ip), config.stateWriteIpRateLimit, now);
    const { id } = await relic(rawId, now);
    if (config.killSwitchEngaged) {
      throw new ProblemError('service_paused', { retry_after_seconds: 300 });
    }
    deps.requireOwnerOrigin(request);
    const input = await body(
      request,
      ['version', 'reset', 'account', 'share_proof', 'writes'],
      STATE_REQUEST_LIMIT_BYTES
    );
    const session = await deps.sessionOf(request, now);
    if (session === undefined) throw new ProblemError('sign_in_required');
    const author = session.email;
    limit(
      `state-write-address ${normalizeEmail(author)}`,
      config.stateWriteRateLimit,
      now,
      deps.addressLimiter
    );

    const version = input['version'];
    const reset = input['reset'];
    const account = input['account'];
    if (!isCount(version) || !isCount(reset) || typeof account !== 'string') {
      throw new ProblemError('invalid_state', { relic_id: id });
    }
    // The cookie may belong to someone other than who agreed to this save.
    if (account.toLowerCase() !== author.toLowerCase()) {
      throw new ProblemError('state_account_changed', { relic_id: id });
    }
    const writes = parseWrites(input['writes']);

    /**
     * Everything that lets this save happen, read fresh: before the write, and
     * again after it, because it may have changed while the write waited.
     */
    const authorize = async (): Promise<RelicRow> => {
      const row = await relic(rawId, now);
      if ((await deps.sessionOf(request, now))?.email !== author) {
        throw new ProblemError('sign_in_required');
      }
      let caller: Caller | undefined;
      if (row.access === 'private') {
        caller = await deps.privateCaller(row, request, now, undefined);
        caller.reach('comment');
      } else {
        await requireShare(row, input['share_proof']);
      }
      assertFence(row, version, reset);
      caller?.require('comment', version);
      if (
        row.settings?.comments === false &&
        !(await isOwner(row, author, now))
      ) {
        throw new ProblemError('state_closed', { relic_id: row.id });
      }
      return row;
    };
    const row = await authorize();

    const epoch = row.access === 'private' ? version : 0;
    // A first epoch has nothing to carry, so it starts complete.
    const complete =
      epoch === 0 ||
      !(await store.listStateEpochs(row.id)).some((other) => other < epoch);
    // What a carry still has to bring over, which new values must leave room for.
    const waiting =
      epoch === 0
        ? []
        : (await reachableDocs(row, 'all')).docs
            .filter((doc) => doc.epoch < epoch)
            .flatMap((doc) => Object.values(doc.entries));
    const reserved: Reserved = {
      count: waiting.length,
      chars: waiting.reduce((total, held) => total + held.ciphertext.length, 0),
    };

    let results: StateWriteResult[] = [];
    const written = new Map<string, { rev: number; before?: StateRow }>();
    const doc = await store.mergeState(row.id, epoch, (stored, fresh) => {
      results = [];
      written.clear();
      assertFence(fresh, version, reset);
      // Closed since it was checked, when ownership was not asked about.
      if (
        fresh.settings?.comments === false &&
        row.settings?.comments !== false
      ) {
        throw new ProblemError('state_closed', { relic_id: row.id });
      }
      const current = liveStateDoc(fresh, stored);
      const rev = nextRev(stored, now);
      const entries: Record<string, StateRow> = { ...current?.entries };
      let added = false;
      for (const change of writes) {
        const held = entries[change.slot];
        // Sent before, and its reply lost: it is saved already.
        if (held?.ops?.includes(change.op) === true) {
          results.push({ slot: change.slot, status: 'saved', entry: held });
          continue;
        }
        const own =
          held?.author === author &&
          change.replaces?.includes(held.ops?.at(-1) ?? '') === true;
        if (!own && (held?.rev ?? 0) !== change.base_rev) {
          results.push({
            slot: change.slot,
            status: 'conflict',
            entry: held ?? null,
          });
          continue;
        }
        const entry: StateRow = {
          rev,
          author,
          updatedAt: now,
          version,
          ciphertext: change.ciphertext,
          ops: [...(held?.ops ?? []), change.op].slice(-STATE_OPS_KEPT),
        };
        entries[change.slot] = entry;
        results.push({ slot: change.slot, status: 'saved', entry });
        written.set(change.slot, {
          rev,
          ...(held === undefined ? {} : { before: held }),
        });
        added ||= held === undefined;
      }
      if (written.size === 0) return undefined;
      const done = current?.complete ?? complete;
      assertRoom(entries, added && !done ? reserved : NOTHING);
      return {
        relicId: row.id,
        epoch,
        rev,
        complete: done,
        reset,
        entries,
      };
    });
    try {
      await authorize();
    } catch (error) {
      // Lost the race with a change to the relik: this save never happened.
      await discard(row.id, epoch, written, now);
      throw error;
    }
    // Not a list cursor: a writer has not seen what others changed.
    const response: StateWriteResponse = {
      cursor: String(doc?.rev ?? 0),
      results,
    };
    return Response.json(response);
  };

  const carry: StateRoute = async (rawId, request, ip, now) => {
    limit(rateLimitKey('state-write', ip), config.stateWriteIpRateLimit, now);
    const early = await relic(rawId, now);
    if (config.killSwitchEngaged) {
      throw new ProblemError('service_paused', { retry_after_seconds: 300 });
    }
    if (early.access !== 'private') {
      throw new ProblemError('invalid_state', {
        relic_id: early.id,
        detail: 'Only a private relik carries saved values between versions.',
      });
    }
    const input = await body(
      request,
      ['version', 'reset', 'entries', 'publish_token'],
      CARRY_REQUEST_LIMIT_BYTES
    );
    const version = input['version'];
    const reset = input['reset'];
    let reads = [] as 'all' | readonly number[];
    const authorize = async (): Promise<RelicRow> => {
      const row = await relic(rawId, now);
      reads = await requirePublisherOrOwner(
        row,
        request,
        input['publish_token'],
        now,
        isCount(version) ? version : undefined
      );
      if (!isCount(version) || !isCount(reset)) {
        throw new ProblemError('invalid_state', { relic_id: row.id });
      }
      assertFence(row, version, reset);
      return row;
    };
    const row = await authorize();
    // Both are counts, or `authorize` refused.
    const target = version as number;
    const requested = parseCarry(input['entries'], target);

    const epochs = [...new Set(requested.map((entry) => entry.from_epoch))];
    const sources = new Map(
      await Promise.all(
        epochs.map(
          async (epoch) =>
            [
              epoch,
              liveStateDoc(row, await store.readState(row.id, epoch)),
            ] as const
        )
      )
    );
    // Author and time come from the source row, never from the caller.
    const moved = requested
      .map((entry) => {
        const source = sources.get(entry.from_epoch)?.entries[entry.from_slot];
        if (source === undefined || source.rev !== entry.from_rev) {
          throw new ProblemError('state_busy', {
            retry_after_seconds: 1,
            detail: 'A value changed while it was being carried. Read again.',
          });
        }
        return { slot: entry.slot, ciphertext: entry.ciphertext, source };
      })
      .sort((a, b) => b.source.updatedAt - a.source.updatedAt);

    // A complete epoch hides every earlier one, so only a carrier who reads all
    // the earlier values may complete it.
    const sourceReach = reads;
    const readsAll =
      sourceReach === 'all' ||
      (await reachableDocs(row, 'all')).docs.every(
        (earlier) =>
          earlier.epoch >= target || sourceReach.includes(earlier.epoch)
      );
    const written = new Map<string, { rev: number; before?: StateRow }>();
    const origins = new Set<number>();
    const doc = await store.mergeState(row.id, target, (stored, fresh) => {
      written.clear();
      origins.clear();
      assertFence(fresh, target, reset as number);
      const current = liveStateDoc(fresh, stored);
      const rev = nextRev(stored, now);
      const entries: Record<string, StateRow> = { ...current?.entries };
      const held = Object.values(entries);
      let count = held.length;
      let chars = held.reduce((total, one) => total + one.ciphertext.length, 0);
      for (const { slot, ciphertext, source } of moved) {
        // Insert only: a value saved on this version is newer.
        if (entries[slot] !== undefined) continue;
        // Deleted since it was read: it stays deleted.
        if (fresh.deletedVersions?.includes(source.version) === true) continue;
        // Full: the oldest stay with their version rather than fail the rest.
        if (
          count + 1 > STATE_ENTRIES_PER_EPOCH ||
          chars + ciphertext.length > STATE_EPOCH_CIPHERTEXT_LIMIT_CHARS
        ) {
          continue;
        }
        count += 1;
        chars += ciphertext.length;
        entries[slot] = {
          rev,
          author: source.author,
          updatedAt: source.updatedAt,
          version: source.version,
          ciphertext,
        };
        written.set(slot, { rev });
        origins.add(source.version);
      }
      const complete = readsAll || current?.complete === true;
      if (written.size === 0 && (current?.complete === true || !complete)) {
        return undefined;
      }
      return {
        relicId: row.id,
        epoch: target,
        rev,
        complete,
        reset: reset as number,
        entries,
      };
    });
    let latest: RelicRow;
    try {
      latest = await authorize();
    } catch (error) {
      await discard(row.id, target, written, now);
      throw error;
    }
    const gone = (latest.deletedVersions ?? []).filter((v) => origins.has(v));
    if (gone.length > 0) await purgeStateVersions(store, row.id, gone, now);
    const response: StateCarryResponse = {
      cursor: String(doc?.rev ?? 0),
      carried: written.size,
    };
    return Response.json(response);
  };

  const clear: StateRoute = async (rawId, request, ip, now) => {
    limit(rateLimitKey('state-write', ip), config.stateWriteIpRateLimit, now);
    const row = await relic(rawId, now);
    const input = await body(request, ['publish_token'], 4096);
    await requirePublisherOrOwner(row, request, input['publish_token'], now);
    // Marked before anything is deleted: a save or a carry still in flight is
    // bound to the old mark, and whatever it leaves behind no one is shown.
    const marked = await store.updateRelic(row.id, (held) => ({
      ...held,
      stateReset: (held.stateReset ?? 0) + 1,
    }));
    if (marked === undefined) {
      throw new ProblemError('relic_removed', { relic_id: row.id });
    }
    const response: StateClearResponse = {
      cleared: await store.deleteState(row.id),
      reset: marked.stateReset!,
    };
    return Response.json(response);
  };

  return { list, write, carry, clear };
}

/**
 * A document as it may be shown. One written before a clear does not exist, and
 * neither does a value saved on a version since deleted, whatever is stored: a
 * late write or a purge that failed cannot bring either back.
 */
function liveStateDoc(
  row: RelicRow,
  doc: StateDoc | undefined
): StateDoc | undefined {
  if (doc === undefined || (doc.reset ?? 0) !== (row.stateReset ?? 0)) {
    return undefined;
  }
  const all = Object.entries(doc.entries);
  const kept = all.filter(
    ([, entry]) => row.deletedVersions?.includes(entry.version) !== true
  );
  return kept.length === all.length
    ? doc
    : { ...doc, entries: Object.fromEntries(kept) };
}

/**
 * Remove the values saved on deleted versions from every document that
 * survives them, where a carry put copies.
 */
export async function purgeStateVersions(
  store: RelicStore,
  relicId: string,
  versions: readonly number[],
  now: number
): Promise<void> {
  for (const epoch of await store.listStateEpochs(relicId)) {
    try {
      await store.mergeState(relicId, epoch, (current) => {
        if (current === undefined) return undefined;
        const all = Object.entries(current.entries);
        const kept = all.filter(
          ([, entry]) => !versions.includes(entry.version)
        );
        return kept.length === all.length
          ? undefined
          : {
              ...current,
              rev: nextRev(current, now),
              entries: Object.fromEntries(kept),
            };
      });
    } catch (error) {
      // A deleted version's own document goes whole.
      if (!isGone(error)) throw error;
    }
  }
}

function isGone(error: unknown): boolean {
  return (
    error instanceof ProblemError &&
    (error.code === 'relic_removed' || error.code === 'version_deleted')
  );
}

/** A save or carry must name the current version and the current clear count. */
function assertFence(row: RelicRow, version: number, reset: number): void {
  const current =
    row.access === 'private' ? (row.sealedVersion ?? 0) : row.version;
  if (version !== current) {
    throw new ProblemError('state_version_stale', {
      relic_id: row.id,
      current_version: current,
    });
  }
  if (reset !== (row.stateReset ?? 0)) {
    throw new ProblemError('state_reset', {
      relic_id: row.id,
      reset: row.stateReset ?? 0,
    });
  }
}

/** Time-based, so a revision is never reused after a clear or a delete. */
function nextRev(current: StateDoc | undefined, now: number): number {
  return Math.max((current?.rev ?? 0) + 1, now);
}

function assertRoom(
  entries: Readonly<Record<string, StateRow>>,
  reserved: Reserved
): void {
  const rows = Object.values(entries);
  if (
    rows.length + reserved.count > STATE_ENTRIES_PER_EPOCH ||
    rows.reduce((total, row) => total + row.ciphertext.length, reserved.chars) >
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

function isOp(value: unknown): value is string {
  return typeof value === 'string' && STATE_OP_PATTERN.test(value);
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
    const { slot, base_rev, ciphertext, op, replaces } = object(item, [
      'slot',
      'base_rev',
      'ciphertext',
      'op',
      'replaces',
    ]);
    if (
      !isSlot(slot) ||
      slots.has(slot) ||
      !isCount(base_rev) ||
      !isCiphertext(ciphertext) ||
      !isOp(op) ||
      (replaces !== undefined &&
        !(
          Array.isArray(replaces) &&
          replaces.length <= STATE_OPS_KEPT &&
          replaces.every(isOp)
        ))
    ) {
      throw new ProblemError('invalid_state');
    }
    slots.add(slot);
    return {
      slot,
      base_rev,
      ciphertext,
      op,
      ...(replaces === undefined ? {} : { replaces: replaces as string[] }),
    };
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
