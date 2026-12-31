/**
 * A person who pastes a share URL where an id belongs must not have the
 * credential repeated back: the refusal is copied, forwarded and logged.
 * Every tool in tools/list is driven, so a new one is covered by default.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleMessage } from '../src/server.ts';
import {
  FakeService,
  makeDevice,
  makePerson,
  ORIGIN,
  pinDevice,
  publishFixture,
} from './private-fixtures.ts';

const CANARY = 'CANARYsecretFragment00';
const PASTED = `https://relik.link/0123456789abcdefghjkmnpqrs#s1${CANARY}`;
const GOOD_ID = '0123456789abcdefghjkmnpqrs';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'relic-id-refusal-'));
  process.env['RELIC_DEVICE_KEYS'] = join(dir, 'device-keys.json');
  process.env['RELIC_PUBLISH_STATE'] = join(dir, 'publish-state.json');
});

afterEach(async () => {
  delete process.env['RELIC_DEVICE_KEYS'];
  delete process.env['RELIC_PUBLISH_STATE'];
  await rm(dir, { recursive: true, force: true });
});

interface Schema {
  readonly type?: string | readonly string[];
  readonly enum?: readonly unknown[];
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly items?: Schema;
}

interface Tool {
  readonly name: string;
  readonly inputSchema: Schema & { readonly required?: readonly string[] };
}

/** An argument that names something by id, so a URL can be pasted into it. */
function isIdArgument(name: string): boolean {
  return /(^|_)id$|^accept$|^reply_to$/.test(name);
}

function plausible(name: string, schema: Schema): unknown {
  if (schema.enum !== undefined) return schema.enum[0];
  if (name === 'relic_id') return GOOD_ID;
  if (name === 'path') return '/work/report.md';
  if (name === 'emails') return ['ada@example.test'];
  if (name === 'signers') return [{ email: 'ada@example.test' }];
  if (schema.type === 'boolean') return true;
  if (schema.type === 'integer' || schema.type === 'number') return 1;
  if (schema.type === 'array') return [];
  if (schema.type === 'object') return {};
  return 'x';
}

async function deps() {
  const owner = await makePerson('owner@example.com');
  const device = await makeDevice('test');
  await pinDevice(ORIGIN, owner, device);
  return publishFixture(
    new FakeService({ owner, device }),
    new TextEncoder().encode('# Report\n')
  ).deps;
}

describe('a pasted link is never repeated', () => {
  test('by any tool, in any id argument', async () => {
    const d = await deps();
    const listed = await handleMessage(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      d
    );
    const { tools } = listed?.result as { tools: readonly Tool[] };
    const echoed: string[] = [];
    let driven = 0;
    for (const tool of tools) {
      const properties = tool.inputSchema.properties ?? {};
      for (const target of Object.keys(properties).filter(isIdArgument)) {
        const args: Record<string, unknown> = {};
        for (const name of tool.inputSchema.required ?? []) {
          args[name] = plausible(name, properties[name] as Schema);
        }
        args[target] = properties[target]?.type === 'array' ? [PASTED] : PASTED;
        const response = await handleMessage(
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: tool.name, arguments: args },
          },
          d
        );
        driven += 1;
        if (JSON.stringify(response).includes(CANARY)) {
          echoed.push(`${tool.name}.${target}`);
        }
      }
    }
    expect(driven).toBeGreaterThan(15);
    expect(echoed).toEqual([]);
  });

  test('by a nested or later id, which is never sent to the service either', async () => {
    const d = await deps();
    const sentToService: string[] = [];
    const recording = {
      ...d,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        sentToService.push(`${String(url)} ${String(init?.body ?? '')}`);
        return d.fetch(url, init);
      }) as typeof globalThis.fetch,
    };
    for (const [name, args] of [
      ['relic_resolve_comment', { comment_id: PASTED, resolved: true }],
      ['relic_edit_comment', { comment_id: PASTED, body: 'x' }],
      ['relic_revoke_link', { link_id: PASTED }],
      [
        'relic_apply_suggestions',
        { path: '/work/report.md', accept: [PASTED] },
      ],
      [
        'relic_republish',
        {
          path: '/work/report.md',
          addresses: [{ comment_id: PASTED, note: 'done' }],
        },
      ],
    ] as const) {
      const response = await handleMessage(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name, arguments: { relic_id: GOOD_ID, ...args } },
        },
        recording
      );
      expect(JSON.stringify(response)).toContain('local_id_invalid');
      expect(JSON.stringify(response)).not.toContain(CANARY);
    }
    expect(sentToService).toEqual([]);
  });

  test('by a resource read', async () => {
    const d = await deps();
    for (const uri of [
      PASTED,
      `relik://${PASTED}`,
      `relik://relics/${encodeURIComponent(PASTED)}/comments`,
    ]) {
      const response = await handleMessage(
        { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri } },
        d
      );
      expect(JSON.stringify(response)).not.toContain(CANARY);
    }
  });
});
