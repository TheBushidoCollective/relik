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
  await put(
    join(fakeBin, 'timeout'),
    `#!/bin/bash
if [[ "\${FAKE_TIMEOUT:-0}" == 1 ]]; then
  echo "timeout: sending signal TERM to command 'docker'" >&2
  exit 124
fi
shift 3
exec "$@"
`,
    true
  );
  await put(
    join(fakeBin, 'docker'),
    `#!/usr/bin/env bash
set -eu
case "\${1:-} \${2:-}" in
  'network create') exit 0 ;;
  'network inspect') echo '127.0.0.1 127.0.0.0/8'; exit 0 ;;
  'network rm'|'rm -f') exit 0 ;;
  'inspect --format')
    [[ "\${FAKE_STATE:-present}" != missing ]] || exit 1
    echo "\${FAKE_CONTAINER_EXIT:-0} \${FAKE_OOM:-false} exited"
    exit 0 ;;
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
exit "\${FAKE_RUN_EXIT:-0}"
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

async function runLauncher(overrides: Record<string, string> = {}) {
  await rm(join(runner, 'omp-agent'), { recursive: true, force: true });
  return spawnSync(
    'bash',
    [
      launcher,
      join(runner, 'autofix-work'),
      join(runner, 'autofix-prompt'),
      join(runner, 'omp-19.2.1/omp'),
      process.execPath,
    ],
    { env: { ...env, ...overrides }, encoding: 'utf8' }
  );
}

test('passes only a token variable to the container and prepares empty agent state', async () => {
  const result = await runLauncher();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout + result.stderr).not.toContain(token);
  expect(result.stdout).toContain(
    'docker_exit=0 container_exit=0 oom=false timeout=false'
  );
  expect((await stat(join(runner, 'omp-agent'))).mode & 0o777).toBe(0o700);
  for (const name of ['RULES.md', 'config.yml', 'models.yml'])
    expect((await stat(join(runner, 'omp-agent', name))).mode & 0o777).toBe(
      0o600
    );
});

test('reports only bounded exit, OOM and timeout diagnostics', async () => {
  const oom = await runLauncher({
    FAKE_RUN_EXIT: '137',
    FAKE_CONTAINER_EXIT: '137',
    FAKE_OOM: 'true',
  });
  expect(oom.status).not.toBe(0);
  expect(oom.stdout).toContain(
    'docker_exit=137 container_exit=137 oom=true timeout=false'
  );
  const timeout = await runLauncher({
    FAKE_TIMEOUT: '1',
    FAKE_STATE: 'missing',
  });
  expect(timeout.status).not.toBe(0);
  expect(timeout.stdout).toContain(
    'docker_exit=124 container_exit=unknown oom=unknown timeout=true'
  );
  const malformed = await runLauncher({ FAKE_CONTAINER_EXIT: 'not-a-number' });
  expect(malformed.status).not.toBe(0);
  expect(malformed.stdout).toContain(
    'docker_exit=0 container_exit=unknown oom=unknown timeout=false'
  );
  expect(
    oom.stdout + oom.stderr + timeout.stdout + timeout.stderr
  ).not.toContain(token);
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
