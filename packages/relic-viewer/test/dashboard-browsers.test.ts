import { describe, expect, test } from 'bun:test';
import type {
  BrowserListRowJSON,
  DeviceListRowJSON,
} from '@relic/format/private';
import { goesWith } from '../src/private/browsers.ts';

const browser = (id: string, label: string): BrowserListRowJSON =>
  ({
    browser_id: id,
    label,
    authorized_at: '2026-12-30T10:00:00Z',
    authorized_by: { kind: 'passkey', credential_id: 'c' },
    revoked_at: null,
    removal_cascade: { browser_ids: [], device_ids: [] },
  }) as unknown as BrowserListRowJSON; // only the fields a dialog reads

const device = (
  id: string,
  grantedBy: string | null,
  revokedAt: string | null = null
): DeviceListRowJSON =>
  ({
    device_id: id,
    label: id,
    certified_at: '2026-12-30T10:00:00Z',
    revoked_at: revokedAt,
    authority_granted_by_browser: grantedBy,
  }) as unknown as DeviceListRowJSON; // only the fields a dialog reads

describe('what goes with a removal', () => {
  const browsers = [browser('a', 'Safari'), browser('b', 'iPad')];

  test('names the browsers and machines the service lists', () => {
    const goes = goesWith(
      {
        browserId: 'a',
        cascade: { browser_ids: ['b'], device_ids: ['render-box'] },
      },
      browsers,
      [device('render-box', null)]
    );
    expect(goes.removed.map((item) => item.name)).toEqual(['iPad']);
    expect(goes.revoked.map((item) => item.name)).toEqual(['render-box']);
    expect(goes.stops).toEqual([]);
  });

  test('names machines that stay but lose authority a removed browser gave', () => {
    const goes = goesWith(
      {
        browserId: 'a',
        cascade: { browser_ids: ['b'], device_ids: ['revoked-too'] },
      },
      browsers,
      [
        device('granted-by-a', 'a'),
        device('granted-by-b', 'b'),
        device('granted-elsewhere', 'z'),
        device('revoked-too', 'a'),
        device('already-revoked', 'a', '2026-12-30T11:00:00Z'),
      ]
    );
    expect(goes.stops.map((item) => item.name)).toEqual([
      'granted-by-a',
      'granted-by-b',
    ]);
  });
});
