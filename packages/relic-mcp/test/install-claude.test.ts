import { expect, test } from 'bun:test';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const source = new URL('../src/', import.meta.url);

test('the legacy repository marketplace keeps the matching published plugin', async () => {
  const marketplace = await Bun.file(
    new URL('../../../.claude-plugin/marketplace.json', import.meta.url)
  ).json();

  expect(marketplace.name).toBe('relic');
  expect(marketplace.plugins).toHaveLength(1);
  expect(marketplace.plugins[0].name).toBe('relic');
  expect(marketplace.plugins[0].source).toEqual({
    source: 'npm',
    package: 'relic-mcp',
    version: '0.22.0',
  });
});

test('Claude installer uses the packaged marketplace and relik identity', async () => {
  const scratch = await realpath(
    await mkdtemp(join(tmpdir(), 'relik-install-'))
  );
  const root = join(scratch, 'package');
  const home = join(scratch, 'home');
  const bin = join(scratch, 'bin');
  const calls = join(scratch, 'claude-calls');
  try {
    await mkdir(join(root, 'src'), { recursive: true });
    await mkdir(join(root, '.claude-plugin'), { recursive: true });
    await mkdir(join(root, 'node_modules', '@relic', 'format'), {
      recursive: true,
    });
    await mkdir(home);
    await mkdir(bin);
    for (const file of ['installer.ts', 'install.ts', 'origin.ts']) {
      await copyFile(new URL(file, source), join(root, 'src', file));
    }
    await writeFile(join(root, '.claude-plugin', 'marketplace.json'), '{}');
    await writeFile(
      join(root, 'node_modules', '@relic', 'format', 'package.json'),
      JSON.stringify({ type: 'module', exports: './index.js' })
    );
    await writeFile(
      join(root, 'node_modules', '@relic', 'format', 'index.js'),
      "export const HOSTED_SERVICE_ORIGIN = 'https://example.test';\n"
    );
    await writeFile(
      join(root, 'run.ts'),
      "import { runInstall } from './src/installer.ts';\nawait runInstall(process.argv.slice(2));\n"
    );
    await writeFile(
      join(bin, 'claude'),
      '#!/bin/sh\nprintf "%s\\n" "$@" >> "$FAKE_CLAUDE_CALLS"\n',
      { mode: 0o700 }
    );

    const invoke = async (...args: string[]) => {
      const child = Bun.spawn(
        [
          process.execPath,
          join(root, 'run.ts'),
          '--client',
          'claude-code',
          ...args,
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            XDG_CONFIG_HOME: join(home, '.config'),
            CLAUDE_CONFIG_DIR: join(home, '.claude'),
            RELIC_PUBLISH_STATE: join(home, 'state.json'),
            RELIC_SERVICE_ORIGIN: '',
            FAKE_CLAUDE_CALLS: calls,
            PATH: bin,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        }
      );
      const [stdout, stderr, exit] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' });
      return stdout;
    };

    expect(await invoke('--dry-run')).toBe(
      `Would add marketplace ${root} and install relik@relik\n`
    );
    expect(await Bun.file(calls).exists()).toBe(false);
    expect(await invoke()).toContain('Restart Claude Code');
    expect((await readFile(calls, 'utf8')).trimEnd().split('\n')).toEqual([
      'plugin',
      'marketplace',
      'add',
      root,
      'plugin',
      'install',
      'relik@relik',
    ]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
