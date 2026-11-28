import { lstat, readFile } from 'node:fs/promises';
import { baselineHashes } from '../src/baseline-hashes.ts';
import { checkPatch, hasCredential } from '../src/patch-policy.ts';

try {
  if (process.argv.length !== 3) throw new Error('arguments');
  const token = process.env.OMP_GATEWAY_TOKEN;
  if (!token || !/^[0-9a-f]{64}$/.test(token)) throw new Error('token');
  const patchPath = process.argv[2]!;
  const stat = await lstat(patchPath);
  if (!stat.isFile() || stat.size > 200_000) throw new Error('file');
  const patch = new TextDecoder('utf-8', { fatal: true }).decode(
    await readFile(patchPath)
  );
  checkPatch(patch, baselineHashes(patch));
  if (hasCredential(patch, [token])) throw new Error('credential');
} catch {
  process.stderr.write('Autofix patch refused\n');
  process.exitCode = 1;
}
