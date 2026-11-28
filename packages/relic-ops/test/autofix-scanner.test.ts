import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPatch } from '../src/patch-policy.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const scanner = join(root, 'packages/relic-ops/bin/autofix-scan.ts');
const token = '0123456789abcdef'.repeat(4);
const known =
  '562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b';
const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
  cwd: root,
  encoding: 'utf8',
}).trim();
let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'relik-scan-test-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

function diff(value: string): string {
  return `diff --git a/packages/relic-server/src/a.ts b/packages/relic-server/src/a.ts\nindex 3367afd..3e75765 100644\n--- a/packages/relic-server/src/a.ts\n+++ b/packages/relic-server/src/a.ts\n@@ -1 +1 @@\n-old\n+${value}\n`;
}
async function scan(value: string, override: Record<string, string> = {}) {
  const path = join(dir, 'patch.diff');
  await writeFile(path, diff(value));
  return spawnSync('bun', [scanner, path], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_WORKSPACE: root,
      GITHUB_SHA: sha,
      OMP_GATEWAY_TOKEN: token,
      ...override,
    },
  });
}

test('accepts a safe patch and does not print the client token', async () => {
  const result = await scan('new');
  expect(result.status).toBe(0);
  expect(result.stdout + result.stderr).not.toContain(token);
});

test('refuses literal, fragmented and encoded token values without printing them', async () => {
  const values = [
    token,
    token.slice(4, 20),
    [...token.slice(4, 20)].join("' + '"),
    Buffer.from(token).toString('base64').slice(0, 16),
  ];
  for (const value of values) {
    const result = await scan(`const value = '${value}'`);
    expect(result.status).not.toBe(0);
    expect(result.stderr.trim()).toBe('Autofix patch refused');
    expect(result.stdout + result.stderr).not.toContain(token);
  }
});

test('allows an existing base digest but refuses a new 64-hex value', async () => {
  expect((await scan(`const digest = '${known}'`)).status).toBe(0);
  expect((await scan(known)).status).toBe(0);
  const unknown = '0123456789abcde0'.repeat(4);
  expect(() => checkPatch(diff(`const digest = '${unknown}'`))).toThrow();
  expect((await scan(`const digest = '${unknown}'`)).status).not.toBe(0);
  expect(
    (await scan(`const digest = '${known}'`, { OMP_GATEWAY_TOKEN: known }))
      .status
  ).not.toBe(0);
  expect(
    (await scan(`const digest = '${known}'`, { GITHUB_SHA: 'invalid' })).status
  ).not.toBe(0);
});

test('refuses missing or malformed gateway tokens and unsafe patch files', async () => {
  for (const value of ['', 'not-a-client-token']) {
    const result = await scan('new', { OMP_GATEWAY_TOKEN: value });
    expect(result.status).not.toBe(0);
    expect(result.stderr.trim()).toBe('Autofix patch refused');
  }
  const link = join(dir, 'link.diff');
  await symlink(join(dir, 'patch.diff'), link);
  const result = spawnSync('bun', [scanner, link], {
    encoding: 'utf8',
    env: { ...process.env, OMP_GATEWAY_TOKEN: token },
  });
  expect(result.status).not.toBe(0);
});
