import { execFileSync } from 'node:child_process';

/** Only public digests already in the checked-out base commit may bypass the long-token guard. */
export function baselineHashes(patch: string): ReadonlySet<string> {
  if (!/^\+(?!\+).*\b[0-9a-f]{64}\b/m.test(patch)) return new Set();
  const sha = process.env.GITHUB_SHA;
  const workspace = process.env.GITHUB_WORKSPACE;
  if (!sha || !/^[0-9a-f]{40}$/.test(sha) || !workspace) return new Set();
  let output: string;
  try {
    output = execFileSync(
      'git',
      [
        'grep',
        '-I',
        '-h',
        '-o',
        '-E',
        '(^|[^[:alnum:]])[0-9a-f]{64}([^[:alnum:]]|$)',
        sha,
        '--',
      ],
      {
        cwd: workspace,
        encoding: 'utf8',
        maxBuffer: 8_000_000,
        env: {
          PATH: process.env.PATH,
          LC_ALL: 'C',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
        },
      }
    );
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'status' in error &&
      error.status === 1
    )
      return new Set();
    throw error;
  }
  return new Set(output.match(/[0-9a-f]{64}/g) ?? []);
}
