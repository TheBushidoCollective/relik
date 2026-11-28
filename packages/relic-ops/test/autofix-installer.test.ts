import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const installer = fileURLToPath(
  new URL('../../../.github/scripts/install-autofix-omp.sh', import.meta.url)
);

test('installer rejects a tampered release before creating an executable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relik-omp-install-'));
  try {
    const bin = join(root, 'bin');
    const runner = join(root, 'runner');
    await mkdir(bin);
    await mkdir(runner);
    const curl = join(bin, 'curl');
    await writeFile(
      curl,
      '#!/bin/bash\nset -eu\nwhile (( $# )); do if [[ "$1" == --output ]]; then shift; printf tampered > "$1"; exit; fi; shift; done\nexit 1\n'
    );
    await chmod(curl, 0o755);
    const result = spawnSync('bash', [installer], {
      env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: runner },
      encoding: 'utf8',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('OMP checksum refused');
    expect(existsSync(join(runner, 'omp-19.2.1/omp'))).toBe(false);
    expect(existsSync(join(runner, 'omp-19.2.1/omp.download'))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
