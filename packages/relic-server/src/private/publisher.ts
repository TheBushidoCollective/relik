/**
 * Who is publishing (`docs/plans/owned-publish` section 3). Every route that
 * hands out an upload URL to someone who is not already an attested owner asks
 * here first: an enrolled device's signature over the request, or, on the web
 * page, a signed-in session.
 */

import { normalizeEmail } from '@relic/format';
import {
  OWNER_MISMATCH_DETAIL,
  type ProblemCode,
  ProblemError,
  PUBLISH_IDENTITY_DETAIL,
} from '../problems.ts';
import type {
  IdentityRecord,
  OwnerBinding,
  RelicRow,
  SessionRow,
} from '../store.ts';
import type { PrivateEnv } from './context.ts';
import { verifyDeviceRequest } from './devices.ts';
import { currentIdentity } from './identity.ts';

export type Publisher =
  | {
      readonly kind: 'device';
      readonly identity: IdentityRecord;
      readonly deviceId: string;
    }
  | {
      readonly kind: 'session';
      readonly email: string;
      readonly identity?: IdentityRecord | undefined;
    };

function identityRequired(): never {
  throw new ProblemError('publish_identity_required', {
    detail: PUBLISH_IDENTITY_DETAIL,
  });
}

/**
 * The verified publisher of one request, or the refusal. `device_auth` wins
 * over a session: bad device evidence is never papered over by a cookie.
 */
export async function verifyPublisher(
  env: PrivateEnv,
  input: {
    readonly request: Request;
    readonly body: Record<string, unknown>;
    readonly session?: SessionRow | undefined;
    readonly allowSession: boolean;
  }
): Promise<Publisher> {
  const auth = input.body['device_auth'];
  if (auth !== undefined && auth !== null) {
    if (
      typeof auth !== 'object' ||
      !('device_id' in auth) ||
      typeof auth.device_id !== 'string'
    ) {
      throw new ProblemError('invalid_device', { device_check: 'auth' });
    }
    const device = await verifyDeviceRequest(env, {
      deviceId: auth.device_id,
      method: input.request.method,
      path: new URL(input.request.url).pathname,
      body: input.body,
      auth,
    });
    const identity = await env.store.getIdentity(device.ownerIdentityId);
    if (identity === undefined) throw new ProblemError('device_not_found');
    if (identity.retiredAt !== undefined) {
      throw new ProblemError('device_revoked', {
        device_check: 'owner_replaced',
      });
    }
    return { kind: 'device', identity, deviceId: device.deviceId };
  }
  const { session, request } = input;
  // The cookie alone proves nothing about who sent the request: a foreign
  // page can make a browser send it. The origin and content type do.
  if (
    !input.allowSession ||
    session === undefined ||
    request.headers.get('origin') !==
      new URL(env.config.serviceOrigin).origin ||
    !/^application\/json(?:\s*;|$)/i.test(
      request.headers.get('content-type') ?? ''
    )
  ) {
    identityRequired();
  }
  const email = normalizeEmail(session.email);
  return {
    kind: 'session',
    email,
    identity: await currentIdentity(env, email),
  };
}

/** The ownership a new relik's row is created with. */
export function ownerFields(
  publisher: Publisher | undefined
): Pick<RelicRow, 'ownerIdentityId' | 'ownerAddress'> {
  if (publisher === undefined) return {};
  if (publisher.identity !== undefined) {
    return { ownerIdentityId: publisher.identity.identityId };
  }
  if (publisher.kind === 'session') return { ownerAddress: publisher.email };
  return {};
}

export interface OwnerAnswer {
  /** The recorded owner, or null when the publish proved none. */
  readonly owner: {
    readonly email: string;
    /** False while the address has no identity, so it cannot manage yet. */
    readonly managed: boolean;
  } | null;
  /** Why presented evidence was not used (flag off only). */
  readonly owner_check?: ProblemCode;
}

/** The `owner` and `owner_check` members of a publish response. */
export function ownerAnswer(
  publisher: Publisher | undefined,
  ownerCheck: ProblemCode | undefined
): OwnerAnswer {
  let owner: OwnerAnswer['owner'] = null;
  if (publisher?.identity !== undefined) {
    owner = { email: publisher.identity.email, managed: true };
  } else if (publisher?.kind === 'session') {
    owner = { email: publisher.email, managed: false };
  }
  return ownerCheck === undefined
    ? { owner }
    : { owner, owner_check: ownerCheck };
}

/**
 * Writes the owner index for a new or republished relik. It runs on every
 * verified publish, before the upload URL leaves, so a lost index heals.
 */
export async function recordOwner(
  env: PrivateEnv,
  publisher: Publisher,
  relic: Pick<RelicRow, 'id' | 'access' | 'grantedAt'>
): Promise<void> {
  if (publisher.identity !== undefined) {
    await env.store.putOwnedRelic({
      relicId: relic.id,
      ownerIdentityId: publisher.identity.identityId,
      access: relic.access ?? 'public',
      at: relic.grantedAt,
    });
  } else if (publisher.kind === 'session') {
    await env.store.putAddressOwned({
      relicId: relic.id,
      ownerAddress: publisher.email,
      at: relic.grantedAt,
    });
  }
}

/**
 * Who may republish (section 3.5), for a device that already presented a
 * valid publish token. Returns the binding the new version is written with.
 */
export async function republishBinding(
  env: PrivateEnv,
  row: RelicRow,
  identity: IdentityRecord
): Promise<OwnerBinding> {
  const binding = { ownerIdentityId: identity.identityId };
  const address = normalizeEmail(identity.email);
  if (row.ownerIdentityId === identity.identityId) return binding;
  if (row.ownerIdentityId === undefined) {
    if (row.ownerAddress === undefined || row.ownerAddress === address) {
      return binding;
    }
  } else if (row.access !== 'private') {
    const current = await env.store.getIdentity(row.ownerIdentityId);
    if (
      current?.retiredAt !== undefined &&
      normalizeEmail(current.email) === address
    ) {
      return { ...binding, replaces: row.ownerIdentityId };
    }
  }
  throw new ProblemError('owner_required', {
    relic_id: row.id,
    detail: OWNER_MISMATCH_DETAIL,
  });
}
