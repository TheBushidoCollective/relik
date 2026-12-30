/**
 * Puts a harness server in the state a real publisher is already in, for the
 * paths that run with `publishIdentity: 'required'`: an identity with one
 * certified device and its key file, or a signed-in browser session. Paths that
 * prove enrollment itself do not use this.
 */
import { createHash, randomBytes } from 'node:crypto';
import { attestation, identity } from '@relic/server/test/private-fixtures.ts';
import type { RelicStore } from '@relic/server/src/store.ts';
import {
  DAY_MS,
  makeDevice,
  makePerson,
  pinDevice,
} from './private-fixtures.ts';

/** Seeds `email`'s identity and device, and writes the device keys to `keysPath`. */
export async function seedEnrolledDevice(input: {
  readonly store: RelicStore;
  readonly origin: string;
  readonly keysPath: string;
  readonly email: string;
}): Promise<{ readonly identityId: string; readonly deviceId: string }> {
  const owner = await makePerson(input.email);
  const device = await makeDevice('Harness laptop');
  const created = await input.store.createIdentity(
    identity({
      identityId: owner.identityId,
      email: input.email,
      address: input.email,
      kemPublicKey: owner.kem,
      sigPublicKey: owner.sig,
      kemKeyId: createHash('sha256').update(owner.kem).digest('hex'),
      createdAt: Date.now(),
    })
  );
  if (created !== 'created') throw new Error(`identity not seeded: ${created}`);
  const previous = process.env['RELIC_DEVICE_KEYS'];
  process.env['RELIC_DEVICE_KEYS'] = input.keysPath;
  try {
    const entry = await pinDevice(input.origin, owner, device);
    // An approved device always carries its certificate, which the device
    // context answers with.
    if (entry.cert === undefined) throw new Error('pinned without a cert');
    await input.store.putDevice({
      deviceId: device.deviceId,
      ownerIdentityId: owner.identityId,
      kemPublicKey: device.kem,
      sigPublicKey: device.sig,
      kemKeyId: createHash('sha256').update(device.kem).digest('hex'),
      label: entry.label,
      backend: 'file',
      notAfter: Date.now() + 365 * DAY_MS,
      certifiedAt: Date.now(),
      cert: {
        ...attestation(),
        statements: [
          {
            kind: 'device_cert',
            statement: entry.cert.statement,
            identitySignature: entry.cert.identity_signature,
          },
        ],
      },
    });
  } finally {
    if (previous === undefined) delete process.env['RELIC_DEVICE_KEYS'];
    else process.env['RELIC_DEVICE_KEYS'] = previous;
  }
  return { identityId: owner.identityId, deviceId: device.deviceId };
}

/** A live session for `email`, as the `relic_session` cookie value. */
export async function seedSession(
  store: RelicStore,
  email: string
): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await store.putSession({
    tokenHash: createHash('sha256').update(token).digest('hex'),
    email,
    createdAt: Date.now(),
    expiresAt: Date.now() + DAY_MS,
  });
  return token;
}
