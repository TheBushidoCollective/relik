import { expect, test as bunTest } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromeRequired, findHeadlessShell } from './headless-shell.ts';

const shell = findHeadlessShell();
const test = bunTest.skipIf(!shell && !chromeRequired);

test('folder placement and completion claims require verified signing evidence', async () => {
  if (!shell) throw new Error('A headless Chrome executable is required');
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, 'signing-reader-cases.ts')],
    target: 'browser',
    format: 'esm',
  });
  if (!build.success) throw new Error(build.logs.map(String).join('\n'));
  const source = await build.outputs[0]!.text();
  const result = Promise.withResolvers<{ error?: string }>();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === '/case.js') {
        return new Response(source, {
          headers: { 'content-type': 'text/javascript' },
        });
      }
      if (path === '/result') {
        result.resolve(await request.json());
        return new Response('ok');
      }
      return new Response(
        `<script type="module">import {signingReaderCases} from '/case.js'; try {await signingReaderCases(); await fetch('/result',{method:'POST',body:'{}'});} catch(e) {await fetch('/result',{method:'POST',body:JSON.stringify({error:e.stack||String(e)})});}</script>`,
        { headers: { 'content-type': 'text/html' } }
      );
    },
  });
  const profile = join(tmpdir(), `relik-reader-test-${crypto.randomUUID()}`);
  const browser = spawn(
    shell,
    [
      '--headless',
      '--disable-gpu',
      '--no-sandbox',
      `--user-data-dir=${profile}`,
      `http://127.0.0.1:${server.port}/`,
    ],
    { stdio: 'ignore' }
  );
  const timeout = Promise.withResolvers<never>();
  // A real-process watchdog prevents a broken browser from hanging the suite.
  const timer = setTimeout(
    () => timeout.reject(new Error('signing reader browser did not report')),
    30000
  );
  const exited = Promise.withResolvers<never>();
  browser.once('error', exited.reject);
  browser.once('exit', (code) =>
    exited.reject(new Error(`headless browser exited: ${code}`))
  );
  try {
    const outcome = await Promise.race([
      result.promise,
      timeout.promise,
      exited.promise,
    ]);
    if (outcome.error) throw new Error(outcome.error);
    expect(outcome.error).toBeUndefined();
  } finally {
    clearTimeout(timer);
    browser.kill('SIGKILL');
    if (browser.exitCode === null && browser.signalCode === null)
      await once(browser, 'exit');
    server.stop(true);
    await rm(profile, { recursive: true, force: true });
  }
}, 60000);
