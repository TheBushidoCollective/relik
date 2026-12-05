import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { guardLauncherSource } from '../bin/autofix-workflow-guard.ts';

const source = await readFile(
  new URL('../../../.github/scripts/run-agent-container.sh', import.meta.url),
  'utf8'
);
test('launcher refuses mutations to container isolation and secret output controls', () => {
  expect(() => guardLauncherSource(source)).not.toThrow();
  const variants = [
    source.replace('--cap-drop ALL', '--privileged'),
    source.replace('--network "$network"', '--network host'),
    source.replace(
      '--add-host "gateway.omp.waldrip.net:$gateway"',
      '--add-host "gateway.omp.waldrip.net:127.0.0.1"'
    ),
    source.replace(
      'sudo iptables -t nat -I PREROUTING 1 -s "$subnet" -j "$nat_chain"',
      'true'
    ),
    source.replace(
      '--mount "type=bind,src=$RUNNER_TEMP/omp-native,dst=$RUNNER_TEMP/omp-native,readonly"',
      '--mount "type=bind,src=$RUNNER_TEMP/omp-native,dst=$RUNNER_TEMP/omp-native"'
    ),
    source.replace(
      '--mount "type=bind,src=$agent,dst=$agent"',
      '--mount "type=bind,src=$agent,dst=$agent,readonly"'
    ),
    source.replace('mkdir -m 700 "$agent"', 'mkdir -m 777 "$agent"'),
    source.replace(
      'install -m 0600 "$source" "$agent/$name"',
      'install -m 0644 "$source" "$agent/$name"'
    ),
    source.replace(
      'for name in RULES.md config.yml models.yml; do',
      'for name in agent.db; do'
    ),
    source.replace(
      '--env OMP_GATEWAY_TOKEN',
      '--env "OMP_GATEWAY_TOKEN=$OMP_GATEWAY_TOKEN"'
    ),
    source.replace('--env OMP_GATEWAY_TOKEN', ''),
    source.replace('! -S /var/run/docker.sock', 'true'),
    source.replace('! command -v sudo', 'true'),
    source.replace('--log-driver=none', '--log-driver=json-file'),
    source.replace('--ulimit fsize=1048576:1048576', ''),
    source.replace(
      '--env HOME=/home/agent',
      '--env GITHUB_TOKEN=x --env HOME=/home/agent'
    ),
    source.replace('docker network create --internal', 'docker network create'),
    source.replace('timeout --verbose --kill-after=5s 45m docker', 'docker'),
    source.replace(
      '--no-tools --tools read,grep,edit,bash --no-skills --no-extensions',
      '--tools read,grep,edit,bash,task'
    ),
    source.replace('docker rm -f "$container"', 'true'),
    source.replace('.State.OOMKilled', '.State.Running'),
  ];
  for (const changed of variants) {
    expect(changed).not.toBe(source);
    expect(() => guardLauncherSource(changed)).toThrow();
  }
});

test('copies only checked-in policy into a new agent directory', () => {
  expect(source).toContain('! -e "$agent" && ! -L "$agent"');
  expect(source).toContain('! -L "$source"');
  expect(source).not.toContain('agent.db');
});
