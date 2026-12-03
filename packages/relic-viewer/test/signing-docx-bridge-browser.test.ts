import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromeRequired, findHeadlessShell } from './headless-shell.ts';

const shell = findHeadlessShell();

async function runBrowserCase(
  caseName:
    | 'runDocxBridgeCase'
    | 'runDocxEarlyNavigationCase'
    | 'runDocxBlankNavigationCase'
): Promise<void> {
  if (!shell) throw new Error('Headless Chrome is required');
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, 'signing-docx-bridge-cases.ts')],
    target: 'browser',
    format: 'esm',
  });
  if (!build.success) throw new Error(build.logs.map(String).join('\n'));
  const source = await build.outputs[0]!.text();
  const result = Promise.withResolvers<{ error?: string }>();
  const frameLoad = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === '/case.js')
        return new Response(source, {
          headers: {
            'content-type': 'text/javascript',
            'access-control-allow-origin': '*',
          },
        });
      if (path === '/result') {
        result.resolve(await req.json());
        return new Response('ok');
      }
      if (path === '/frame-load') {
        await frameLoad.promise;
        return new Response(null, { status: 204 });
      }
      if (path === '/release-frame-load') {
        frameLoad.resolve();
        return new Response('ok');
      }
      if (path === '/frame')
        return new Response(
          `<script type="module">import {runDocxBridgeFrame} from '/case.js'; runDocxBridgeFrame();</script><img src="/frame-load">`,
          { headers: { 'content-type': 'text/html' } }
        );
      return new Response(
        `<script type="module">import {${caseName}} from '/case.js'; try {await ${caseName}(); await fetch('/result',{method:'POST',body:'{}'});} catch(e) {await fetch('/result',{method:'POST',body:JSON.stringify({error:e.stack||String(e)})});}</script>`,
        { headers: { 'content-type': 'text/html' } }
      );
    },
  });
  const profile = join(tmpdir(), `relik-docx-bridge-${crypto.randomUUID()}`);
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
  const exited = once(browser, 'exit').then(([code, signal]) => {
    throw new Error(
      `Headless Chrome exited before reporting (${code ?? signal})`
    );
  });
  try {
    const outcome = await Promise.race([result.promise, exited]);
    if (outcome.error) throw new Error(outcome.error);
    expect(outcome.error).toBeUndefined();
  } finally {
    frameLoad.resolve();
    browser.kill('SIGKILL');
    if (browser.exitCode === null && browser.signalCode === null)
      await once(browser, 'exit');
    server.stop(true);
    await rm(profile, { recursive: true, force: true });
  }
}

const chromeTest = test.skipIf(!shell && !chromeRequired);
chromeTest(
  'signing composer binds members and rejects stale DOCX authoring replies',
  () => runBrowserCase('runDocxBridgeCase'),
  60000
);
chromeTest(
  'a navigation before the first load cannot authorize a later signing host',
  () => runBrowserCase('runDocxEarlyNavigationCase'),
  60000
);
chromeTest(
  'an inert replacement suspends DOCX signing without calling navigation',
  () => runBrowserCase('runDocxBlankNavigationCase'),
  60000
);
