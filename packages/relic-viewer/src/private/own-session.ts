/**
 * Who is reading, asked by a surface that would otherwise need a passkey: an
 * authorized browser signs itself in with its own key first.
 */

import { readSession, type SessionState } from '../comments.ts';
import type { ViewerDeps } from '../viewer.ts';
import { announceRemoved } from './browser-key.ts';
import { browserOpsOf } from './ops.ts';

export interface OwnSession {
  readonly session: SessionState;
  /** This browser's own key signed it in, so opening and signing need no tap. */
  readonly own: boolean;
}

/** `read` answers for every browser that is not signed in by its own key. */
export async function readOwnSession(
  deps: ViewerDeps,
  read: () => Promise<SessionState> = () => readSession(deps)
): Promise<OwnSession> {
  const browser = browserOpsOf(deps);
  if (browser.isAuthorized(deps)) {
    // Offline or switched off: the page carries on as for anybody.
    const mine = await browser.ensureSession(deps).catch(() => undefined);
    if (mine?.kind === 'signed_in') {
      return { session: { kind: 'verified', email: mine.email }, own: true };
    }
    if (mine?.kind === 'removed') announceRemoved();
  }
  return { session: await read(), own: false };
}
