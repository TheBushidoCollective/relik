import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const launcher = join(root, '.github/scripts/run-agent-container.sh');
const scanner = join(root, 'packages/relic-ops/bin/autofix-scan.ts');
const token = '0123456789abcdef'.repeat(4);
let temp: string;
let runner: string;
let env: Record<string, string>;

async function put(path: string, content: string, executable = false) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  if (executable) await chmod(path, 0o755);
}
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), 'relik-gateway-path-'));
  runner = join(temp, 'runner');
  const fakeBin = join(temp, 'bin');
  await mkdir(join(runner, 'autofix-work/.git'), { recursive: true });
  await mkdir(join(runner, 'omp-native'), { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  await put(join(runner, 'autofix-prompt'), 'fixture prompt\n');
  await put(join(runner, 'omp-19.2.1/omp'), '#!/bin/sh\nexit 0\n', true);
  await put(join(fakeBin, 'sudo'), '#!/bin/sh\nexit 0\n', true);
  await put(join(fakeBin, 'timeout'), '#!/bin/sh\nshift 2\nexec "$@"\n', true);
  await put(
    join(fakeBin, 'docker'),
    `#!/usr/bin/env bash
set -eu
case "\${1:-} \${2:-}" in
  'network create') exit 0 ;;
  'network inspect') echo '127.0.0.1 127.0.0.0/8'; exit 0 ;;
  'network rm'|'kill '*) exit 0 ;;
esac
[[ "$1" == run ]]
args=" $* "
[[ "$args" == *'--env OMP_GATEWAY_TOKEN '* ]]
[[ "$args" != *"$OMP_GATEWAY_TOKEN"* ]]
[[ "$args" != *'--env GITHUB_TOKEN'* && "$args" != *'--env ACTIONS_'* ]]
[[ "$args" == *"src=$RUNNER_TEMP/omp-agent,dst=$RUNNER_TEMP/omp-agent"* ]]
[[ "$args" == *'--add-host gateway.omp.waldrip.net:127.0.0.1'* ]]
[[ "$args" == *"src=$RUNNER_TEMP/omp-native,dst=$RUNNER_TEMP/omp-native,readonly"* ]]
[[ ! -e "$RUNNER_TEMP/omp-agent/agent.db" ]]
`,
    true
  );
  env = {
    PATH: `${fakeBin}:${process.env.PATH}`,
    HOME: temp,
    RUNNER_TEMP: runner,
    GITHUB_WORKSPACE: root,
    GITHUB_REPOSITORY: 'TheBushidoCollective/relik',
    OMP_GATEWAY_TOKEN: token,
    GITHUB_TOKEN: 'fake-github-token',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fake-oidc-token',
  };
});
afterAll(async () => {
  await rm(temp, { recursive: true, force: true });
});

test('passes only a token variable to the container and prepares empty agent state', async () => {
  const result = spawnSync(
    'bash',
    [
      launcher,
      join(runner, 'autofix-work'),
      join(runner, 'autofix-prompt'),
      join(runner, 'omp-19.2.1/omp'),
      process.execPath,
    ],
    { env, encoding: 'utf8' }
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout + result.stderr).not.toContain(token);
  expect((await stat(join(runner, 'omp-agent'))).mode & 0o777).toBe(0o700);
  for (const name of ['RULES.md', 'config.yml', 'models.yml'])
    expect((await stat(join(runner, 'omp-agent', name))).mode & 0o777).toBe(
      0o600
    );
});

test('the patch scanner rejects a token fragment from the sandbox', async () => {
  const patch = join(temp, 'patch.diff');
  await writeFile(
    patch,
    `diff --git a/packages/relic-server/src/a.ts b/packages/relic-server/src/a.ts\nindex 3367afd..3e75765 100644\n--- a/packages/relic-server/src/a.ts\n+++ b/packages/relic-server/src/a.ts\n@@ -1 +1 @@\n-old\n+${token.slice(4, 20)}\n`
  );
  const result = spawnSync('bun', [scanner, patch], { env, encoding: 'utf8' });
  expect(result.status).not.toBe(0);
  expect(result.stderr.trim()).toBe('Autofix patch refused');
  expect(result.stdout + result.stderr).not.toContain(token);
});
