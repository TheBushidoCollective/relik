/**
 * Shared state's data layer (`docs/plans/shared-state` 3.4 and 3.5): reads and
 * opens what is saved, seals and sends what the reader changes, and polls while
 * someone is there to see it. No DOM beyond the listeners polling needs.
 */

import { parseRelicId } from '@relic/format';
import {
  canonicalStateKey,
  deriveStateKeys,
  openState,
  STATE_WRITES_PER_REQUEST,
  sealState,
  type StateKeys,
  type StateListResponse,
  type StateRecord,
  type StateRow,
  type StateWriteResponse,
} from '@relic/format/state';
import { decisionShareProof } from '../decisions.ts';
import { carryState } from './carry.ts';
import type { ViewerDeps } from '../viewer.ts';

/** At most one write request per tab in this long. */
export const STATE_SAVE_INTERVAL_MS = 1000;
export const STATE_POLL_INTERVAL_MS = 10_000;
/** Polling stops once the reader has done nothing for this long. */
export const STATE_IDLE_AFTER_MS = 600_000;

export interface SavedValue {
  readonly record: StateRecord;
  readonly author: string;
  /** Epoch milliseconds. */
  readonly updatedAt: number;
  readonly version: number;
  readonly epoch: number;
  readonly rev: number;
}

export type PendingStatus = 'saving' | 'waiting' | 'failed' | 'full';

export interface PendingValue {
  readonly record: StateRecord;
  readonly status: PendingStatus;
}

export type SaveResult =
  | { readonly status: 'saved' }
  /** Someone else got there first. `theirs` is absent if the slot is empty. */
  | { readonly status: 'conflict'; readonly theirs: SavedValue | undefined }
  /** Not saved, and not going to be without the reader asking again. */
  | { readonly status: 'local' };

export interface StateSnapshot {
  readonly loaded: boolean;
  readonly canWrite: boolean;
  /** The newest version, as the service last said. */
  readonly currentVersion: number;
  readonly olderHidden: boolean;
  /** Why this relik cannot save at all, when it cannot. */
  readonly unavailable: string | undefined;
  /** A save was refused because the owner closed saving. */
  readonly closed: boolean;
  readonly full: boolean;
  readonly net: 'ok' | 'offline' | 'rate';
  /** When a rate limit lifts, epoch milliseconds. */
  readonly retryAt: number;
  /** Newest value per canonical key, across the epochs this reader can open. */
  readonly values: ReadonlyMap<string, SavedValue>;
  /** Stored values this page could not open. */
  readonly unreadable: number;
  readonly pending: ReadonlyMap<string, PendingValue>;
  /** Keys someone else has changed since this reader last saved anything. */
  readonly changed: ReadonlySet<string>;
}

export interface StateClientOptions {
  readonly relicId: string;
  readonly deps: Pick<ViewerDeps, 'fetch' | 'serviceOrigin'>;
  readonly private: boolean;
  /** The reader owns this private relik, so their visit may carry values. */
  readonly owner?: boolean;
  /** The version the page opened as current. Saves name it. */
  readonly version: number;
  readonly keyFor: (version: number) => Promise<Uint8Array>;
  readonly now?: () => number;
}

export interface StateClient {
  /** Read what is saved. Concurrent calls share one request. */
  load(): Promise<void>;
  /** Keep reading while the tab is visible and the reader is active. */
  poll(): void;
  snapshot(): StateSnapshot;
  subscribe(listener: () => void): () => void;
  /**
   * Save one value. With `retryConflict`, a change someone else beat is sent
   * once more against theirs, which is right for a tick and wrong for text.
   */
  save(
    record: StateRecord,
    options: { readonly retryConflict: boolean }
  ): Promise<SaveResult>;
  /** Send a failed value again. */
  retry(key: string): void;
  /** Stop waiting out a lost connection. */
  retryNow(): void;
  /** Remove every saved value. Owner only. */
  clear(): Promise<boolean>;
  dispose(): void;
}

interface Job {
  readonly key: string;
  record: StateRecord;
  /** The revision this change was made against. */
  base: number;
  readonly retryConflict: boolean;
  retried: boolean;
  readonly waiters: ((result: SaveResult) => void)[];
}

interface Problem {
  readonly code?: string;
  readonly detail?: string;
  readonly retry_after_seconds?: number;
  readonly current_version?: number;
}

export function createStateClient(options: StateClientOptions): StateClient {
  const { deps } = options;
  const relicId = parseRelicId(options.relicId);
  const now = options.now ?? (() => Date.now());
  const base = `${deps.serviceOrigin}/api/relics/${encodeURIComponent(relicId)}/state`;
  const writeEpoch = options.private ? options.version : 0;

  let loaded = false;
  let canWrite = false;
  let currentVersion = options.version;
  let olderHidden = false;
  let unavailable: string | undefined;
  let closed = false;
  let full = false;
  let net: StateSnapshot['net'] = 'ok';
  let unreadable = 0;
  let values = new Map<string, SavedValue>();
  const changed = new Set<string>();
  let cursor: string | undefined;

  const queue = new Map<string, Job>();
  const inflight = new Map<string, Job>();
  const stopped = new Map<string, PendingValue>();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastSent = Number.NEGATIVE_INFINITY;
  let blockedUntil = 0;
  /** One carry per open: a refused one waits for the owner's next visit. */
  let carried = false;
  /** Bumped by every write response, so a list older than one is dropped. */
  let generation = 0;
  let loading: Promise<void> | undefined;
  let disposed = false;
  let stopPolling: (() => void) | undefined;
  let lastActive = now();

  const emit = (): void => {
    for (const listener of [...listeners]) listener();
  };

  const epochKeys = new Map<number, Promise<StateKeys>>();
  const keysFor = (epoch: number): Promise<StateKeys> => {
    let keys = epochKeys.get(epoch);
    if (keys === undefined) {
      keys = options
        .keyFor(epoch === 0 ? options.version : epoch)
        .then(deriveStateKeys);
      epochKeys.set(epoch, keys);
      // A refused key is asked for again next time, not remembered.
      keys.catch(() => epochKeys.delete(epoch));
    }
    return keys;
  };

  let proof: Promise<string> | undefined;
  const shareProof = (): Promise<string> => {
    proof ??= options.keyFor(options.version).then(decisionShareProof);
    return proof;
  };

  const post = async (url: string, body: object): Promise<Response> =>
    deps.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const problemOf = async (response: Response): Promise<Problem> => {
    try {
      return (await response.json()) as Problem;
    } catch {
      return {};
    }
  };

  /** Rows already opened, so a poll decrypts only what moved. */
  const opened = new Map<string, Promise<StateRecord | undefined>>();
  const open = async (
    epoch: number,
    slot: string,
    row: StateRow
  ): Promise<SavedValue | undefined> => {
    const id = `${epoch}:${slot}:${row.rev}`;
    let record = opened.get(id);
    if (record === undefined) {
      record = keysFor(epoch)
        .then((keys) =>
          openState(keys, { relicId, epoch, slot }, row.ciphertext)
        )
        .catch(() => undefined);
      opened.set(id, record);
    }
    const value = await record;
    return value === undefined
      ? undefined
      : {
          record: value,
          author: row.author,
          updatedAt: row.updatedAt,
          version: row.version,
          epoch,
          rev: row.rev,
        };
  };

  const fetchList = async (): Promise<void> => {
    if (disposed || unavailable !== undefined || inflight.size > 0) return;
    const started = generation;
    let response: Response;
    try {
      response = await post(`${base}/list`, {
        ...(options.private ? {} : { share_proof: await shareProof() }),
        ...(cursor === undefined ? {} : { since: cursor }),
      });
    } catch {
      if (net !== 'offline') {
        net = 'offline';
        emit();
      }
      return;
    }
    if (disposed) return;
    if (!response.ok) {
      const problem = await problemOf(response);
      if (problem.code === 'state_closed') {
        unavailable =
          problem.detail ?? 'Saving is not available on this relik.';
        loaded = true;
        emit();
      }
      return;
    }
    const listed = (await response.json()) as StateListResponse;
    const wasOffline = net === 'offline';
    if (wasOffline) net = 'ok';
    if ('unchanged' in listed) {
      if (wasOffline) {
        emit();
        schedule();
      }
      return;
    }
    const next = new Map<string, SavedValue>();
    let failed = 0;
    // Newest epoch first, so the first value seen for a key is the live one.
    for (const epoch of listed.epochs) {
      const rows = await Promise.all(
        Object.entries(epoch.entries).map(([slot, row]) =>
          open(epoch.epoch, slot, row)
        )
      );
      for (const value of rows) {
        if (value === undefined) {
          failed += 1;
          continue;
        }
        const key = canonicalStateKey(value.record);
        if (!next.has(key)) next.set(key, value);
      }
    }
    // A save answered while this was in flight is newer than what it says.
    if (disposed || generation !== started || inflight.size > 0) return;
    if (loaded) {
      for (const [key, value] of next) {
        const held = values.get(key);
        // A carried value moved epoch but is the same save.
        const same =
          held !== undefined &&
          (held.epoch === value.epoch
            ? held.rev === value.rev
            : held.author === value.author &&
              held.updatedAt === value.updatedAt);
        if (!same) changed.add(key);
      }
    }
    values = next;
    unreadable = failed;
    loaded = true;
    canWrite = listed.can_write;
    if (canWrite) closed = false;
    currentVersion = listed.current_version;
    olderHidden = listed.older_hidden;
    cursor = listed.cursor;
    emit();
    if (wasOffline) schedule();
    if (
      !carried &&
      options.owner === true &&
      listed.current_version === options.version &&
      !listed.older_hidden
    ) {
      carried = true;
      void carryState({
        relicId,
        version: listed.current_version,
        epochs: listed.epochs,
        keysFor,
        send: (body) => post(`${base}/carry`, body),
      }).then((done) => (done && !disposed ? load() : undefined));
    }
  };

  const load = (): Promise<void> => {
    loading ??= fetchList().finally(() => {
      loading = undefined;
    });
    return loading;
  };

  const settle = (job: Job, result: SaveResult): void => {
    for (const waiter of job.waiters.splice(0)) waiter(result);
  };

  /** Give up on everything waiting, for a reason no retry would change. */
  const abandon = (jobs: Iterable<Job>): void => {
    const all = [...jobs, ...queue.values()];
    queue.clear();
    inflight.clear();
    emit();
    for (const job of all) settle(job, { status: 'local' });
  };

  const schedule = (): void => {
    if (disposed || timer !== undefined || inflight.size > 0) return;
    if (queue.size === 0) return;
    const at = Math.max(lastSent + STATE_SAVE_INTERVAL_MS, blockedUntil);
    timer = setTimeout(
      () => {
        timer = undefined;
        void flush();
      },
      Math.max(0, at - now())
    );
  };

  const requeue = (jobs: readonly Job[]): void => {
    for (const job of jobs) {
      const newer = queue.get(job.key);
      if (newer === undefined) queue.set(job.key, job);
      else {
        newer.base = job.base;
        newer.waiters.push(...job.waiters.splice(0));
      }
    }
  };

  const fail = (job: Job, status: 'failed' | 'full'): void => {
    stopped.set(job.key, { record: job.record, status });
  };

  const flush = async (): Promise<void> => {
    if (disposed || inflight.size > 0 || queue.size === 0) return;
    if (currentVersion > options.version) {
      abandon([]);
      return;
    }
    const jobs = [...queue.values()].slice(0, STATE_WRITES_PER_REQUEST);
    for (const job of jobs) {
      queue.delete(job.key);
      inflight.set(job.key, job);
    }
    lastSent = now();
    let response: Response;
    const sent = new Map<string, Job>();
    try {
      const keys = await keysFor(writeEpoch);
      const writes = await Promise.all(
        jobs.map(async (job) => {
          const sealed = await sealState(
            keys,
            { relicId, epoch: writeEpoch },
            job.record
          );
          sent.set(sealed.slot, job);
          return { ...sealed, base_rev: job.base };
        })
      );
      const body = {
        version: options.version,
        ...(options.private ? {} : { share_proof: await shareProof() }),
        writes,
      };
      try {
        response = await post(base, body);
      } catch {
        net = 'offline';
        blockedUntil = now() + STATE_POLL_INTERVAL_MS;
        inflight.clear();
        requeue(jobs);
        emit();
        schedule();
        return;
      }
    } catch {
      // A value that will not seal, such as one over the size cap.
      for (const job of jobs) fail(job, 'failed');
      inflight.clear();
      emit();
      for (const job of jobs) settle(job, { status: 'local' });
      schedule();
      return;
    }
    if (disposed) return;
    if (!response.ok) {
      refused(jobs, response.status, await problemOf(response));
      return;
    }
    const { results } = (await response.json()) as StateWriteResponse;
    generation += 1;
    net = 'ok';
    const done: [Job, SaveResult][] = [];
    const again: Job[] = [];
    for (const result of results) {
      const job = sent.get(result.slot);
      if (job === undefined) continue;
      sent.delete(result.slot);
      const entry =
        result.entry === null
          ? undefined
          : await open(writeEpoch, result.slot, result.entry);
      if (entry === undefined) {
        if (values.get(job.key)?.epoch === writeEpoch) values.delete(job.key);
      } else values.set(job.key, entry);
      // Their value being ours already is as good as having saved it, for a
      // change this client resends itself. A caller that resolves conflicts is
      // told: two readers adding one to the same count both send the same value.
      const same =
        job.retryConflict &&
        entry !== undefined &&
        JSON.stringify(entry.record) === JSON.stringify(job.record);
      if (result.status === 'saved' || same) {
        full = false;
        changed.delete(job.key);
        const queued = queue.get(job.key);
        if (queued !== undefined && result.entry !== null) {
          queued.base = result.entry.rev;
        }
        done.push([job, { status: 'saved' }]);
        continue;
      }
      job.base = result.entry?.rev ?? 0;
      if (!job.retryConflict) {
        done.push([job, { status: 'conflict', theirs: entry }]);
      } else if (!job.retried) {
        job.retried = true;
        again.push(job);
      } else {
        fail(job, 'failed');
        done.push([job, { status: 'local' }]);
      }
    }
    // The service answers every write it was sent; anything else is a failure.
    for (const job of sent.values()) {
      fail(job, 'failed');
      done.push([job, { status: 'local' }]);
    }
    inflight.clear();
    requeue(again);
    emit();
    for (const [job, result] of done) settle(job, result);
    schedule();
  };

  const refused = (
    jobs: readonly Job[],
    status: number,
    problem: Problem
  ): void => {
    const wait = (problem.retry_after_seconds ?? 2) * 1000;
    switch (problem.code) {
      case 'state_rate_limited':
        net = 'rate';
        blockedUntil = now() + wait;
        inflight.clear();
        requeue(jobs);
        break;
      case 'state_busy':
      case 'service_paused':
        blockedUntil = now() + wait;
        inflight.clear();
        requeue(jobs);
        break;
      case 'state_full': {
        full = true;
        // Only a new slot adds a value; the rest can still be changed.
        const added = jobs.filter((job) => job.base === 0);
        const out = added.length > 0 ? added : jobs;
        for (const job of out) fail(job, 'full');
        inflight.clear();
        requeue(jobs.filter((job) => !out.includes(job)));
        emit();
        for (const job of out) settle(job, { status: 'local' });
        schedule();
        return;
      }
      case 'state_version_stale':
        currentVersion = problem.current_version ?? options.version + 1;
        abandon(jobs);
        return;
      case 'state_closed':
        closed = true;
        abandon(jobs);
        return;
      case 'sign_in_required':
        canWrite = false;
        abandon(jobs);
        return;
      default: {
        if (status === 502 || status === 503 || status === 504) {
          blockedUntil = now() + wait;
          inflight.clear();
          requeue(jobs);
          break;
        }
        for (const job of jobs) fail(job, 'failed');
        inflight.clear();
        emit();
        for (const job of jobs) settle(job, { status: 'local' });
        schedule();
        return;
      }
    }
    emit();
    schedule();
  };

  const save: StateClient['save'] = (record, { retryConflict }) => {
    if (disposed) return Promise.resolve({ status: 'local' });
    let key: string;
    try {
      key = canonicalStateKey(record);
    } catch {
      return Promise.resolve({ status: 'local' });
    }
    lastActive = now();
    stopped.delete(key);
    changed.clear();
    const { promise, resolve } = Promise.withResolvers<SaveResult>();
    const queued = queue.get(key);
    if (queued !== undefined) {
      queued.record = record;
      queued.waiters.push(resolve);
    } else {
      const held = values.get(key);
      queue.set(key, {
        key,
        record,
        base:
          inflight.get(key)?.base ??
          (held?.epoch === writeEpoch ? held.rev : 0),
        retryConflict,
        retried: false,
        waiters: [resolve],
      });
    }
    emit();
    schedule();
    return promise;
  };

  const retryNow = (): void => {
    blockedUntil = 0;
    clearTimeout(timer);
    timer = undefined;
    schedule();
    void load();
  };

  const poll = (): void => {
    if (stopPolling !== undefined || disposed) return;
    if (typeof document === 'undefined') return;
    const active = (): void => {
      lastActive = now();
    };
    const visibility = (): void => {
      if (document.visibilityState !== 'visible') return;
      active();
      void load();
    };
    const interval = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (now() - lastActive >= STATE_IDLE_AFTER_MS) return;
      void load();
    }, STATE_POLL_INTERVAL_MS);
    const offline = (): void => {
      net = 'offline';
      emit();
    };
    const view = typeof window === 'undefined' ? undefined : window;
    document.addEventListener('visibilitychange', visibility);
    document.addEventListener('pointerdown', active, true);
    document.addEventListener('keydown', active, true);
    view?.addEventListener('online', retryNow);
    view?.addEventListener('offline', offline);
    stopPolling = () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', visibility);
      document.removeEventListener('pointerdown', active, true);
      document.removeEventListener('keydown', active, true);
      view?.removeEventListener('online', retryNow);
      view?.removeEventListener('offline', offline);
    };
  };

  return {
    load,
    poll,
    snapshot() {
      const pending = new Map<string, PendingValue>(stopped);
      const status: PendingStatus =
        net === 'ok' && blockedUntil <= now() ? 'saving' : 'waiting';
      for (const jobs of [inflight, queue]) {
        for (const job of jobs.values()) {
          pending.set(job.key, { record: job.record, status });
        }
      }
      return {
        loaded,
        canWrite,
        currentVersion,
        olderHidden,
        unavailable,
        closed,
        full,
        net,
        retryAt: blockedUntil,
        values,
        unreadable,
        pending,
        changed,
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    save,
    retry(key) {
      const failed = stopped.get(key);
      if (failed === undefined) return;
      void save(failed.record, { retryConflict: true });
    },
    retryNow,
    async clear() {
      let response: Response;
      try {
        response = await post(`${base}/clear`, {});
      } catch {
        return false;
      }
      if (!response.ok) return false;
      generation += 1;
      values = new Map();
      unreadable = 0;
      full = false;
      cursor = undefined;
      stopped.clear();
      changed.clear();
      emit();
      return true;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      stopPolling?.();
      const all = [...inflight.values(), ...queue.values()];
      inflight.clear();
      queue.clear();
      listeners.clear();
      for (const job of all) settle(job, { status: 'local' });
    },
  };
}
