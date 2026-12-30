/**
 * The page's side of shared state for one rendered HTML or JSX frame. See
 * docs/plans/shared-state/plan.md, section 3.6.
 *
 * Author code runs in the frame and can forge every message it sends, so every
 * bound on what gets saved is here, in the page:
 *
 * - a change is accepted only while this page holds a transient user
 *   activation, and never when the browser cannot say;
 * - nothing is saved before {@link FrameStateStore.consent} resolves true;
 * - 30 changes a second with a burst of 60, the newest per value kept;
 * - only kind, key and value are ever sent in, never who saved anything.
 *
 * It makes no network calls and draws nothing: the store does both.
 */

import {
  type FieldStateIdentity,
  parseStateRecord,
  STATE_ENTRIES_PER_EPOCH,
  type StateJson,
  type StateRecord,
  type ValueStateIdentity,
} from '@relic/format/state';
import {
  type FrameStateEntry,
  type FrameStateResultMessage,
  type FrameStateSetMessage,
  type FrameStateValuesMessage,
  frameFieldKey,
  isFrameStateSetMessage,
  isFrameStateUsesMessage,
  parseFrameFieldKey,
} from '../frame-state-protocol.ts';

export interface FrameStateOutcome {
  readonly status: 'saved' | 'conflict' | 'local';
  /** What is saved now, when that is not what was passed in. */
  readonly value?: StateJson;
}

export interface FrameStateStore {
  /** A newer version exists, so what is saved now is not this document's. */
  superseded(): boolean;
  /**
   * Saved values, opened and merged across epochs, one per slot. Task records,
   * and field records of other files, are ignored.
   */
  records(): readonly StateRecord[];
  /** The reader is signed in and saving is open. */
  writable(): boolean;
  /** Fires whenever `records()` or `writable()` may have changed. */
  subscribe(listener: () => void): () => void;
  /**
   * The page uses state: load and poll. Resolves once the first load has
   * finished, whether or not it succeeded.
   */
  used(): Promise<void>;
  /**
   * Asked for each change the reader made, signed in or not. True once this
   * reader has agreed and may save now.
   */
  consent(): Promise<boolean>;
  /**
   * Save one value, only ever after `consent()` resolved true. `records()`
   * reflects the outcome before this resolves.
   */
  save(
    identity: FieldStateIdentity | ValueStateIdentity,
    value: StateJson,
    meta: {
      /** A typed field: never overwrite another reader's value unasked. */
      readonly text: boolean;
      /** The saved value the reader started typing over, if one was shown. */
      readonly seen?: string;
    }
  ): Promise<FrameStateOutcome>;
}

export interface FrameStateHost {
  /** Starts over on a newly bound frame port. */
  bind(post: (message: object) => void): void;
  /** True when the message was one of shared state's. */
  onMessage(data: unknown): boolean;
  /** Offers the declined changes again, from the reader's way back. */
  retry(): void;
  /** Drops every change not yet sent, so none is saved later. */
  forget(): void;
  dispose(): void;
}

export const FRAME_STATE_BURST = 60;
export const FRAME_STATE_PER_SECOND = 30;
/** How long the frame's one resend after a conflict needs no new gesture. */
const RESEND_WINDOW_MS = 5000;

/** One change accepted from the frame and not yet saved. */
interface Change {
  readonly slot: string;
  readonly op: number;
  readonly identity: FieldStateIdentity | ValueStateIdentity;
  readonly value: StateJson;
  readonly text: boolean;
  readonly seen: string | undefined;
  /** The resend after a conflict, which gets no further one. */
  readonly resent: boolean;
}

/** `bind` to `dispose`: everything that dies with one frame document. */
interface Session {
  readonly post: (message: object) => void;
  /** Over the rate, waiting for a token. */
  readonly queued: Map<string, Change>;
  /** Waiting for consent, or declined and kept for `retry`. */
  readonly held: Map<string, Change>;
  /** Slots whose conflict may be resent without a gesture, until when. */
  readonly resends: Map<string, number>;
  tokens: number;
  refilledAt: number;
  timer: number | undefined;
  asking: boolean;
  used: boolean;
  unsubscribe: (() => void) | undefined;
  /** The last values message, so an unchanged one is not sent again. */
  sent: string | undefined;
}

export function createFrameStateHost({
  store,
  path,
}: {
  readonly store: FrameStateStore;
  /** Manifest path of the rendered file, `''` for a single file. */
  readonly path: string;
}): FrameStateHost {
  let session: Session | undefined;

  const reply = (
    to: Session,
    op: number,
    status: FrameStateResultMessage['status'],
    value?: StateJson
  ): void => {
    const message: FrameStateResultMessage = {
      type: 'relic:state-result',
      op,
      status,
      ...(value === undefined ? {} : { json: JSON.stringify(value) }),
    };
    to.post(message);
  };

  const pushValues = (to: Session): void => {
    const stale = store.superseded();
    const entries: FrameStateEntry[] = [];
    for (const record of stale ? [] : store.records()) {
      // Built field by field: nothing else about a record may cross.
      if (record.kind === 'state') {
        entries.push({
          kind: 'state',
          key: record.key,
          json: JSON.stringify(record.value),
        });
      } else if (record.kind === 'field' && record.path === path) {
        entries.push({
          kind: 'field',
          key: frameFieldKey(record),
          json: JSON.stringify(record.value),
        });
      }
    }
    const message: FrameStateValuesMessage = {
      type: 'relic:state-values',
      // Not full once superseded: the frame keeps what it has and gets no more.
      full: !stale,
      writable: !stale && store.writable(),
      entries,
    };
    const serialized = JSON.stringify(message);
    if (serialized === to.sent) return;
    to.sent = serialized;
    to.post(message);
  };

  const start = (to: Session): void => {
    if (to.used) return;
    to.used = true;
    const loaded = (): void => {
      if (session !== to) return;
      to.unsubscribe = store.subscribe(() => pushValues(to));
      pushValues(to);
    };
    void store.used().then(loaded, loaded);
  };

  const save = async (to: Session, change: Change): Promise<void> => {
    let outcome: FrameStateOutcome;
    try {
      outcome = await store.save(change.identity, change.value, {
        text: change.text,
        ...(change.seen === undefined ? {} : { seen: change.seen }),
      });
    } catch {
      outcome = { status: 'local' };
    }
    if (session !== to) return;
    // The frame applies what is saved now before it hears how its own went.
    // Not before the first load: that would report a partial set as ready.
    if (to.unsubscribe) pushValues(to);
    if (outcome.status === 'conflict' && !change.text && !change.resent) {
      to.resends.set(change.slot, performance.now() + RESEND_WINDOW_MS);
    }
    reply(to, change.op, outcome.status, outcome.value);
  };

  /** Ask once for everything held; all of it is saved or none. */
  const ask = async (to: Session): Promise<void> => {
    if (to.asking || to.held.size === 0) return;
    to.asking = true;
    let agreed = false;
    try {
      agreed = await store.consent();
    } catch {
      // Not agreed.
    }
    if (session !== to) return;
    to.asking = false;
    const changes = [...to.held.values()];
    if (!agreed) {
      // Kept: the reader may still say yes, through `retry`.
      for (const change of changes) reply(to, change.op, 'local');
      return;
    }
    to.held.clear();
    for (const change of changes) void save(to, change);
  };

  /** Newest per value, and never more values than one relik can hold. */
  const keep = (
    to: Session,
    map: Map<string, Change>,
    change: Change
  ): void => {
    if (!map.has(change.slot) && map.size >= STATE_ENTRIES_PER_EPOCH) {
      reply(to, change.op, 'local');
      return;
    }
    map.set(change.slot, change);
  };

  const drain = (to: Session): void => {
    const now = performance.now();
    to.tokens = Math.min(
      FRAME_STATE_BURST,
      to.tokens + ((now - to.refilledAt) * FRAME_STATE_PER_SECOND) / 1000
    );
    to.refilledAt = now;
    for (const [slot, change] of to.queued) {
      if (to.tokens < 1) break;
      to.tokens -= 1;
      to.queued.delete(slot);
      keep(to, to.held, change);
    }
    void ask(to);
    if (to.queued.size > 0 && to.timer === undefined) {
      to.timer = window.setTimeout(() => {
        to.timer = undefined;
        drain(to);
      }, 1000 / FRAME_STATE_PER_SECOND);
    }
  };

  const accept = (to: Session, message: FrameStateSetMessage): void => {
    const { op, kind, key, json } = message;
    const slot = `${kind}\n${key}`;
    const allowedUntil = to.resends.get(slot);
    const resent =
      allowedUntil !== undefined && performance.now() <= allowedUntil;
    // The gate, checked as the message arrives. A browser that cannot report
    // activation saves nothing from a frame.
    if (navigator.userActivation?.isActive !== true && !resent) {
      reply(to, op, 'local');
      return;
    }
    to.resends.delete(slot);
    let identity: FieldStateIdentity | ValueStateIdentity;
    if (kind === 'state') {
      identity = { kind, key };
    } else {
      const field = parseFrameFieldKey(key);
      if (!field) return;
      identity = { kind, path, ...field };
    }
    let value: StateJson;
    let seen: unknown;
    try {
      value = JSON.parse(json) as StateJson;
      if (message.seen !== undefined) seen = JSON.parse(message.seen);
      // Field types, key and record caps, exactly as they will be sealed.
      parseStateRecord({ v: 1, ...identity, value });
    } catch {
      return;
    }
    keep(to, to.queued, {
      slot,
      op,
      identity,
      value,
      text: message.text === true,
      seen: typeof seen === 'string' ? seen : undefined,
      resent,
    });
    drain(to);
  };

  const dispose = (): void => {
    if (!session) return;
    window.clearTimeout(session.timer);
    session.unsubscribe?.();
    session = undefined;
  };

  return {
    bind(post) {
      dispose();
      session = {
        post,
        queued: new Map(),
        held: new Map(),
        resends: new Map(),
        tokens: FRAME_STATE_BURST,
        refilledAt: performance.now(),
        timer: undefined,
        asking: false,
        used: false,
        unsubscribe: undefined,
        sent: undefined,
      };
    },
    onMessage(data) {
      if (!session) return false;
      if (isFrameStateUsesMessage(data)) {
        start(session);
        return true;
      }
      if (
        typeof data !== 'object' ||
        data === null ||
        !('type' in data) ||
        data.type !== 'relic:state-set'
      )
        return false;
      if (isFrameStateSetMessage(data)) accept(session, data);
      return true;
    },
    retry() {
      if (session) void ask(session);
    },
    forget() {
      session?.queued.clear();
      session?.held.clear();
      session?.resends.clear();
    },
    dispose,
  };
}
