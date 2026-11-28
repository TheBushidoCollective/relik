import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const workflow = Bun.YAML.parse(
  await readFile(
    new URL('../../../.github/workflows/autofix-sandbox.yml', import.meta.url),
    'utf8'
  )
) as {
  jobs: {
    sandbox: { steps: Array<{ name?: string; if?: string; run?: string }> };
  };
};
const step = workflow.jobs.sandbox.steps.find(
  (item) => item.name === 'Remove credential material'
);

test('always cleanup removes agent state without following links', async () => {
  expect(step?.if).toBe('always()');
  const root = await mkdtemp(join(tmpdir(), 'relik-agent-cleanup-'));
  try {
    const runner = join(root, 'runner');
    const workspace = join(root, 'workspace');
    const agent = join(runner, 'omp-agent');
    await mkdir(agent, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await writeFile(join(agent, 'agent.db'), 'fixture state');
    const outside = join(root, 'outside');
    await writeFile(outside, 'untouched');
    await chmod(outside, 0o400);
    await symlink(outside, join(agent, 'outside-link'));
    await chmod(agent, 0o000);
    const result = spawnSync('bash', ['-e', '-c', step!.run!], {
      env: { ...process.env, RUNNER_TEMP: runner, GITHUB_WORKSPACE: workspace },
      encoding: 'utf8',
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(existsSync(agent)).toBe(false);
    expect(await readFile(outside, 'utf8')).toBe('untouched');
    expect((await stat(outside)).mode & 0o777).toBe(0o400);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
