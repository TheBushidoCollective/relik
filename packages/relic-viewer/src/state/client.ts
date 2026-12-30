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
  STATE_OPS_KEPT,
  type StateClearResponse,
  type StateKeys,
  type StateListResponse,
  type StateRecord,
  type StateRow,
  type StateWriteResponse,
} from '@relic/format/state';
import { encodeBase64url } from '@relic/format/private';
import { decisionShareProof } from '../decisions.ts';
import { carryState } from './carry.ts';
import type { ViewerDeps } from '../viewer.ts';

/** At most one write request per tab in this long. */
export const STATE_SAVE_INTERVAL_MS = 1000;
export const STATE_POLL_INTERVAL_MS = 10_000;
/** Polling stops once the reader has done nothing for this long. */
export const STATE_IDLE_AFTER_MS = 600_000;
/** Reads that try again to open a value before leaving it unreadable. */
const OPEN_ATTEMPTS = 3;

export interface SavedValue {
  readonly record: StateRecord;
  /** Null for a reader below comment level, who is told no address. */
  readonly author: string | null;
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
  /** How many times the values have been cleared, as last heard. */
  readonly reset: number;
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
  /** A save found the reader signed out, or signed in as someone else. */
  readonly onSessionChange?: () => void;
}

export interface StateClient {
  /** Read what is saved. Concurrent calls share one request. */
  load(): Promise<void>;
  /** Keep reading while the tab is visible and the reader is active. */
  poll(): void;
  snapshot(): StateSnapshot;
  subscribe(listener: () => void): () => void;
  /**
   * Save one value for `account`, who agreed to it: it is never sent under any
   * other. With `retryConflict`, a change someone else beat is sent once more
   * against theirs, which is right for a tick and wrong for text.
   */
  save(
    record: StateRecord,
    options: { readonly retryConflict: boolean; readonly account: string }
  ): Promise<SaveResult>;
  /** Drop every unsent change that is not `account`'s. */
  forget(account: string | undefined): void;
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
  /** Who agreed to save it, and the clear count it was made after. */
  readonly account: string;
  readonly reset: number;
  /** This change's id, and those of changes it supersedes that were sent. */
  op: string;
  replaces: string[];
  /** Cancelled while in flight: its answer is ignored. */
  dropped: boolean;
  readonly retryConflict: boolean;
  retried: boolean;
  readonly waiters: ((result: SaveResult) => void)[];
}

interface Problem {
  readonly code?: string;
  readonly detail?: string;
  readonly retry_after_seconds?: number;
  readonly current_version?: number;
  readonly reset?: number;
}

const newOp = (): string =>
  encodeBase64url(crypto.getRandomValues(new Uint8Array(12)));

const superseded = (...ops: readonly string[]): string[] =>
  [...new Set(ops)].slice(-STATE_OPS_KEPT);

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
  let reset = 0;
  /** Reads of one cursor that left a value unopened. */
  let unopened = { cursor: '', reads: 0 };

  const queue = new Map<string, Job>();
  const inflight = new Map<string, Job>();
  const stopped = new Map<string, { job: Job; status: 'failed' | 'full' }>();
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
    if (proof === undefined) {
      proof = options.keyFor(options.version).then(decisionShareProof);
      proof.catch(() => {
        proof = undefined;
      });
    }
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

  /**
   * The open record of each value held now, so a poll decrypts only what
   * moved. One entry per epoch and slot: no older revision is kept.
   */
  const opened = new Map<
    string,
    { rev: number; record: Promise<StateRecord | undefined> }
  >();
  const open = async (
    epoch: number,
    slot: string,
    row: StateRow
  ): Promise<SavedValue | undefined> => {
    const id = `${epoch}:${slot}`;
    let held = opened.get(id);
    if (held?.rev !== row.rev) {
      const next = {
        rev: row.rev,
        record: keysFor(epoch)
          .then((keys) =>
            openState(keys, { relicId, epoch, slot }, row.ciphertext)
          )
          .catch(() => {
            // A failure is not remembered: a key may be had next time.
            if (opened.get(id) === next) opened.delete(id);
            return undefined;
          }),
      };
      opened.set(id, next);
      held = next;
    }
    const value = await held.record;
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

  /** Cancel unsent and in-flight changes that `gone` picks out. */
  const drop = (gone: (job: Job) => boolean): void => {
    const all: Job[] = [];
    for (const jobs of [inflight, queue]) {
      for (const job of jobs.values()) {
        if (job.dropped || !gone(job)) continue;
        job.dropped = true;
        all.push(job);
        // An in-flight one stays until its answer, which holds the next send.
        if (jobs === queue) queue.delete(job.key);
      }
    }
    for (const [key, { job }] of stopped) {
      if (gone(job)) stopped.delete(key);
    }
    for (const job of all) settle(job, { status: 'local' });
  };

  /** The values were cleared: nothing held or pending from before survives. */
  const cleared = (next: number): void => {
    if (next <= reset) return;
    reset = next;
    drop((job) => job.reset < next);
    values = new Map();
    unreadable = 0;
    full = false;
    changed.clear();
    opened.clear();
    cursor = undefined;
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
      } else if ([401, 403, 404, 410].includes(response.status)) {
        // Access is gone, so what was read with it goes too.
        drop(() => true);
        values = new Map();
        opened.clear();
        changed.clear();
        cursor = undefined;
        canWrite = false;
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
    // Read before the values were last cleared.
    if (listed.reset < reset) return;
    const next = new Map<string, SavedValue>();
    const present = new Set<string>();
    let failed = 0;
    // Newest epoch first, so the first value seen for a key is the live one.
    for (const epoch of listed.epochs) {
      const rows = await Promise.all(
        Object.entries(epoch.entries).map(([slot, row]) => {
          present.add(`${epoch.epoch}:${slot}`);
          return open(epoch.epoch, slot, row);
        })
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
    for (const id of opened.keys()) {
      if (!present.has(id)) opened.delete(id);
    }
    cleared(listed.reset);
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
    // A value that did not open is asked for again, a few times.
    unopened = {
      cursor: listed.cursor,
      reads:
        failed === 0
          ? 0
          : unopened.cursor === listed.cursor
            ? unopened.reads + 1
            : 1,
    };
    cursor =
      unopened.reads > 0 && unopened.reads < OPEN_ATTEMPTS
        ? undefined
        : listed.cursor;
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
        reset: listed.reset,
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
      if (job.dropped) continue;
      const newer = queue.get(job.key);
      if (newer === undefined) queue.set(job.key, job);
      else {
        newer.base = job.base;
        newer.replaces = superseded(...newer.replaces, ...job.replaces, job.op);
        newer.waiters.push(...job.waiters.splice(0));
      }
    }
  };

  const fail = (job: Job, status: 'failed' | 'full'): void => {
    if (!job.dropped) stopped.set(job.key, { job, status });
  };

  /** No answer arrived, so what was sent may or may not be saved. */
  const lost = (jobs: readonly Job[]): void => {
    net = 'offline';
    blockedUntil = now() + STATE_POLL_INTERVAL_MS;
    inflight.clear();
    requeue(jobs);
    emit();
    schedule();
  };

  const flush = async (): Promise<void> => {
    if (disposed || inflight.size > 0 || queue.size === 0) return;
    if (currentVersion > options.version) {
      abandon([]);
      return;
    }
    // One request is one account's, made after one clear.
    const [head] = queue.values();
    const jobs = [...queue.values()]
      .filter(
        (job) => job.account === head!.account && job.reset === head!.reset
      )
      .slice(0, STATE_WRITES_PER_REQUEST);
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
          return {
            ...sealed,
            base_rev: job.base,
            op: job.op,
            ...(job.replaces.length === 0 ? {} : { replaces: job.replaces }),
          };
        })
      );
      const body = {
        version: options.version,
        reset: head!.reset,
        account: head!.account,
        ...(options.private ? {} : { share_proof: await shareProof() }),
        writes,
      };
      // Everything here may have been cancelled while it was sealed.
      if (jobs.every((job) => job.dropped)) {
        inflight.clear();
        schedule();
        return;
      }
      try {
        response = await post(base, body);
      } catch {
        lost(jobs);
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
    let results: StateWriteResponse['results'];
    try {
      ({ results } = (await response.json()) as StateWriteResponse);
    } catch {
      lost(jobs);
      return;
    }
    generation += 1;
    net = 'ok';
    const done: [Job, SaveResult][] = [];
    const again: Job[] = [];
    for (const result of results) {
      const job = sent.get(result.slot);
      if (job === undefined) continue;
      sent.delete(result.slot);
      if (job.dropped) continue;
      const entry =
        result.entry === null
          ? undefined
          : await open(writeEpoch, result.slot, result.entry);
      if (job.dropped) continue;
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
        // A change made on top of this one starts from it, unless the reply
        // only confirms an old save that someone has since changed.
        if (queued !== undefined && result.entry?.ops?.at(-1) === job.op) {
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
      case 'state_reset':
        inflight.clear();
        cleared(problem.reset ?? reset + 1);
        emit();
        for (const job of jobs) settle(job, { status: 'local' });
        void load();
        schedule();
        return;
      case 'sign_in_required':
      case 'state_account_changed': {
        canWrite = false;
        inflight.clear();
        const account = jobs[0]?.account;
        drop((job) => job.account === account);
        emit();
        for (const job of jobs) settle(job, { status: 'local' });
        options.onSessionChange?.();
        schedule();
        return;
      }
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

  const enqueue = (
    record: StateRecord,
    retryConflict: boolean,
    account: string,
    earlier: readonly string[] = []
  ): Promise<SaveResult> => {
    if (disposed) return Promise.resolve({ status: 'local' });
    let key: string;
    try {
      key = canonicalStateKey(record);
    } catch {
      return Promise.resolve({ status: 'local' });
    }
    lastActive = now();
    const failed = stopped.get(key)?.job;
    stopped.delete(key);
    changed.clear();
    const prior =
      failed?.account === account
        ? [...failed.replaces, failed.op, ...earlier]
        : earlier;
    const { promise, resolve } = Promise.withResolvers<SaveResult>();
    drop((job) => job.key === key && job.account !== account);
    const queued = queue.get(key);
    if (queued !== undefined) {
      // A new value is a new change; the one it replaces may have been sent.
      queued.replaces = superseded(...queued.replaces, ...prior, queued.op);
      queued.op = newOp();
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
        account,
        reset,
        op: newOp(),
        replaces: superseded(...prior),
        dropped: false,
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
      const pending = new Map<string, PendingValue>();
      for (const [key, { job, status }] of stopped) {
        pending.set(key, { record: job.record, status });
      }
      const status: PendingStatus =
        net === 'ok' && blockedUntil <= now() ? 'saving' : 'waiting';
      for (const jobs of [inflight, queue]) {
        for (const job of jobs.values()) {
          if (job.dropped) continue;
          pending.set(job.key, { record: job.record, status });
        }
      }
      return {
        loaded,
        canWrite,
        currentVersion,
        reset,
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
    save: (record, { retryConflict, account }) =>
      enqueue(record, retryConflict, account),
    forget(account) {
      drop((job) => job.account !== account);
      emit();
      schedule();
    },
    retry(key) {
      const failed = stopped.get(key)?.job;
      if (failed === undefined) return;
      void enqueue(failed.record, true, failed.account);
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
      let next = reset + 1;
      try {
        next = ((await response.json()) as StateClearResponse).reset;
      } catch {
        // Cleared all the same; the next read says the count.
      }
      generation += 1;
      cleared(next);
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
