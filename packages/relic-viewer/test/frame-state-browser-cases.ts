/**
 * The page side of frame-state-browser.test.ts: the real frame channel and the
 * real frame-host, with an in-memory store that records what it was asked.
 * The test drives it from outside with real mouse and key events.
 */

import type { StateRecord } from '@relic/format/state';
import { bindFrameChannel, createFrameSlot } from '../src/frame-channel.ts';
import {
  createFrameStateHost,
  type FrameStateStore,
} from '../src/state/frame-host.ts';

export interface CaseOptions {
  readonly contentOrigin: string;
  readonly payload: object;
  /** `click`: consent waits for a real click on the button under the frame. */
  readonly consent: 'yes' | 'click';
  readonly records?: readonly StateRecord[];
  /** The first save conflicts, with this value saved by someone else. */
  readonly conflictWith?: number;
}

interface FrameMessage {
  readonly type: string;
  readonly key?: string;
  readonly json?: string;
}

interface Save {
  readonly identity: Parameters<FrameStateStore['save']>[0];
  readonly value: Parameters<FrameStateStore['save']>[1];
  readonly meta: Parameters<FrameStateStore['save']>[2];
}

export interface CaseLog {
  /** Everything the frame sent over its port. */
  readonly messages: FrameMessage[];
  /** What author code reported with `parent.postMessage({probe, ...})`. */
  readonly probes: Record<string, unknown>[];
  readonly saves: Save[];
  consents: number;
}

const log: CaseLog = { messages: [], probes: [], saves: [], consents: 0 };

function openCase(options: CaseOptions): void {
  const records = [...(options.records ?? [])];
  const listeners = new Set<() => void>();
  let conflictWith = options.conflictWith;
  let granted = options.consent === 'yes';
  const asked = Promise.withResolvers<boolean>();

  const button = document.createElement('button');
  button.id = 'consent';
  button.textContent = 'Save my changes';
  button.style.cssText =
    'position:absolute;left:0;top:520px;width:200px;height:40px';
  button.addEventListener('click', (event) => {
    if (!event.isTrusted) return;
    granted = true;
    asked.resolve(true);
  });

  const store: FrameStateStore = {
    superseded: () => false,
    records: () => records,
    writable: () => true,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    used: async () => {},
    consent() {
      log.consents += 1;
      return granted ? Promise.resolve(true) : asked.promise;
    },
    async save(identity, value, meta) {
      log.saves.push({ identity, value, meta });
      const theirs = conflictWith;
      conflictWith = undefined;
      const saved = theirs === undefined ? value : theirs;
      const record = { v: 1, ...identity, value: saved } as StateRecord;
      const at = records.findIndex(
        (old) =>
          old.kind === 'state' &&
          identity.kind === 'state' &&
          old.key === identity.key
      );
      if (at < 0) records.push(record);
      else records[at] = record;
      for (const listener of listeners) listener();
      return theirs === undefined
        ? { status: 'saved' }
        : { status: 'conflict', value: theirs };
    },
  };

  const host = createFrameStateHost({ store, path: '' });
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.src = `${options.contentOrigin}/sandbox.html`;
  frame.style.cssText =
    'position:absolute;left:0;top:0;width:800px;height:500px;border:0';
  const slot = createFrameSlot(frame);
  bindFrameChannel({
    frame,
    role: 'author',
    readyType: 'relic:sandbox-ready',
    onBound(bound) {
      host.bind((message) => bound.post(message));
      bound.subscribe((data) => {
        log.messages.push(data as FrameMessage);
        host.onMessage(data);
      });
      bound.post(options.payload);
    },
  });
  window.addEventListener('message', (event) => {
    if (event.source === frame.contentWindow && event.data?.probe)
      log.probes.push(event.data);
  });
  document.body.style.margin = '0';
  document.body.append(slot, button);
}

Object.assign(window, { openCase, caseLog: log });
