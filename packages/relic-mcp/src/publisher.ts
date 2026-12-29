/**
 * Publishing as a verified owner. Every publish and republish is signed by
 * this machine's approved device, and a refusal is answered with the next
 * step for the state this machine is actually in.
 */

import { deviceFingerprint, formatFingerprint } from '@relic/format/private';
import {
  type DeviceAuth,
  type DeviceEntry,
  deviceSigner,
  loadDeviceEntry,
  signDeviceRequest,
} from './device.ts';
import { postJson, type PublishDeps, ServerRefusal } from './publish.ts';
import { isPlainObject } from './state.ts';

/** The owner the service recorded for a publish. */
export interface PublisherOwner {
  readonly email: string;
  /** Whether that owner can manage the relik with a passkey today. */
  readonly managed: boolean;
}

/** How long before a device certificate expires publish output says so. */
const RENEWAL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** The `owner` a grant or republish answer carries, when it carries one. */
export function publisherOwner(
  response: Readonly<Record<string, unknown>>
): PublisherOwner | undefined {
  const owner = response['owner'];
  if (!isPlainObject(owner)) return undefined;
  const { email, managed } = owner;
  if (typeof email !== 'string' || typeof managed !== 'boolean') {
    return undefined;
  }
  return { email, managed };
}

/**
 * POST a publish or republish request as this machine's approved device. A
 * machine that cannot sign sends the request unsigned, so a service that does
 * not require an owner still accepts it.
 */
export async function postAsPublisher(
  deps: PublishDeps,
  path: string,
  body: Readonly<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  let auth: DeviceAuth | undefined;
  let signingError: string | undefined;
  try {
    const entry = await loadDeviceEntry(deps.serviceOrigin);
    if (entry?.owner !== undefined) {
      const signer = await deviceSigner(entry, deps.secureEnclave);
      // Signed over what the service parses, which has no undefined members.
      auth = await signDeviceRequest(
        signer,
        path,
        JSON.parse(JSON.stringify(body)) as Record<string, unknown>
      );
    }
  } catch (error) {
    signingError = error instanceof Error ? error.message : String(error);
  }
  try {
    return await postJson(
      deps,
      `${deps.serviceOrigin}${path}`,
      auth === undefined ? body : { ...body, device_auth: auth }
    );
  } catch (error) {
    throw await explainPublisherRefusal(error, deps, signingError);
  }
}

/**
 * Add `next_step` to a refusal about who is publishing. Anything else is
 * returned as it came.
 */
export async function explainPublisherRefusal(
  error: unknown,
  deps: PublishDeps,
  signingError?: string
): Promise<unknown> {
  if (!(error instanceof ServerRefusal)) return error;
  const step = await nextStep(error, deps, signingError);
  if (step === undefined) return error;
  return new ServerRefusal(error.code, error.status, {
    ...error.problem,
    next_step: step,
  });
}

async function nextStep(
  refusal: ServerRefusal,
  deps: PublishDeps,
  signingError: string | undefined
): Promise<string | undefined> {
  const check = refusal.problem['device_check'];
  let reason: string;
  switch (refusal.code) {
    case 'publish_identity_required':
      if (signingError !== undefined) {
        return `This machine has an approved device but could not sign with it, so the request went unsigned: ${signingError}`;
      }
      break;
    case 'device_not_found':
      reason = 'The service does not know this machine\u2019s device.';
      return replaceStep(deps, reason);
    case 'device_revoked':
      reason =
        check === 'expired'
          ? 'This machine\u2019s device approval expired.'
          : check === 'owner_replaced'
            ? 'The owner identity that approved this machine was replaced.'
            : 'This machine\u2019s device was revoked.';
      return replaceStep(deps, reason);
    case 'invalid_device':
      if (check === 'stale') {
        return 'This machine\u2019s clock is more than 5 minutes off the service\u2019s. Set the system clock (turn on automatic time) and retry.';
      }
      if (check === 'replay') return 'Retry: each request is signed fresh.';
      reason = 'The service could not verify this machine\u2019s signature.';
      return replaceStep(deps, reason);
    default:
      return undefined;
  }
  const entry = await loadDeviceEntry(deps.serviceOrigin);
  return entry?.owner === undefined ? enrollmentStep(deps, entry) : undefined;
}

async function replaceStep(deps: PublishDeps, reason: string): Promise<string> {
  const entry = await loadDeviceEntry(deps.serviceOrigin);
  if (entry?.renewal !== undefined) {
    return `${reason} A replacement is already waiting. ${await enrollmentStep(deps, entry.renewal, true)}`;
  }
  return `${reason} Call relic_enroll_device with replace: true, open the link it returns to approve, then call relic_confirm_device.`;
}

/** What to do next on a machine with no approved device, or a waiting one. */
export async function enrollmentStep(
  deps: PublishDeps,
  entry: DeviceEntry | undefined,
  replace = false
): Promise<string> {
  const call = `relic_enroll_device${replace ? ' with replace: true' : ''}`;
  const enrollment = entry?.enrollment;
  if (entry === undefined || enrollment === undefined) {
    return `This machine is not approved for ${deps.serviceOrigin}. Call ${call}, open the link it returns to approve, then call relic_confirm_device.`;
  }
  if (Date.parse(enrollment.expires_at) <= Date.now()) {
    return `The pending approval expired before it was confirmed. Call ${call} again.`;
  }
  const fingerprint = formatFingerprint(
    await deviceFingerprint(entry.device_id)
  );
  return `Approval is pending: open ${enrollment.approve_url}, sign in, type the device fingerprint ${fingerprint}, approve, then call relic_confirm_device with the owner fingerprint shown.`;
}

/**
 * The line publish output carries when this machine's approval is about to
 * expire, or has. Empty otherwise. It never fails the publish it follows.
 */
export async function renewalNotice(deps: PublishDeps): Promise<string> {
  try {
    const entry = await loadDeviceEntry(deps.serviceOrigin);
    const notAfter = entry?.cert?.statement['not_after'];
    if (
      entry?.owner === undefined ||
      typeof notAfter !== 'number' ||
      notAfter - Date.now() > RENEWAL_WINDOW_MS
    ) {
      return '';
    }
    const when = `${notAfter > Date.now() ? 'expires' : 'expired'} on ${new Date(notAfter).toISOString().slice(0, 10)}`;
    const next =
      entry.renewal === undefined
        ? 'Renew it with relic_enroll_device and replace: true, then relic_confirm_device.'
        : await enrollmentStep(deps, entry.renewal, true);
    return `This machine\u2019s publishing approval ${when}. ${next}\n`;
  } catch {
    return '';
  }
}
