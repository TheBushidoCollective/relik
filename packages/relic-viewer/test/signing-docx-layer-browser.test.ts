import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import {
  launchChrome,
  type RunningChrome,
} from '../../relic-mcp/src/cover/chrome.ts';
import { chromeRequired, findHeadlessShell } from './headless-shell.ts';

const shell = findHeadlessShell();

test.skipIf(!shell && !chromeRequired)(
  'DOCX signing survives hostile document CSS in screen and print media',
  async () => {
    if (!shell) throw new Error('Headless Chrome is required');
    const build = await Bun.build({
      entrypoints: [resolve(import.meta.dir, 'signing-docx-layer-cases.ts')],
      target: 'browser',
      format: 'esm',
    });
    if (!build.success) throw new Error(build.logs.map(String).join('\n'));
    const source = await build.outputs[0]!.text();
    const results = {
      screen: Promise.withResolvers<string>(),
      print: Promise.withResolvers<string>(),
    };
    const failures: string[] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/case.js')
          return new Response(source, {
            headers: { 'content-type': 'text/javascript' },
          });
        if (url.pathname === '/result') {
          const media = url.searchParams.get('media');
          if (media === 'screen' || media === 'print')
            results[media].resolve(await req.text());
          return new Response('ok');
        }
        return new Response(
          `<!doctype html><script type="module">
            const media = new URL(location.href).searchParams.get('media');
            try {
              if (matchMedia('print').matches !== (media === 'print')) throw new Error('wrong media');
              // Import inside the try so a browser module failure is reported to the runner.
              const { docxSigningCases } = await import('/case.js');
              await docxSigningCases();
              await fetch('/result?media=' + media, {method:'POST', body:'ok'});
            } catch(e) {
              await fetch('/result?media=' + media, {method:'POST', body:e.stack || String(e)});
            }
          </script>`,
          { headers: { 'content-type': 'text/html' } }
        );
      },
    });
    let browser: RunningChrome | undefined;
    const timeout = Promise.withResolvers<never>();
    // A watchdog is needed for an external Chrome process that cannot share Bun's fake clock.
    const timer = setTimeout(
      () =>
        timeout.reject(
          new Error(`DOCX browser timed out: ${failures.join('; ')}`)
        ),
      30000
    );
    try {
      browser = await launchChrome(shell, {
        startupTimeoutMs: 10000,
        extraArgs: [
          '--no-sandbox',
          '--proxy-bypass-list=127.0.0.1',
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        ],
      });
      const target = await browser.cdp.send('Target.createTarget', {
        url: 'about:blank',
      });
      if (typeof target['targetId'] !== 'string')
        throw new Error('Chrome did not create a page');
      const attached = await browser.cdp.send('Target.attachToTarget', {
        targetId: target['targetId'],
        flatten: true,
      });
      const sessionId = attached['sessionId'];
      if (typeof sessionId !== 'string')
        throw new Error('Chrome did not attach to its page');
      browser.cdp.onEvent((event) => {
        if (
          event.sessionId === sessionId &&
          event.method === 'Runtime.exceptionThrown'
        )
          failures.push(JSON.stringify(event.params));
      });
      await browser.cdp.send('Runtime.enable', {}, sessionId);
      for (const media of ['screen', 'print'] as const) {
        await browser.cdp.send(
          'Emulation.setEmulatedMedia',
          { media },
          sessionId
        );
        const navigation = await browser.cdp.send(
          'Page.navigate',
          { url: `http://127.0.0.1:${server.port}/?media=${media}` },
          sessionId
        );
        if (typeof navigation['errorText'] === 'string')
          throw new Error(navigation['errorText']);
        expect(
          await Promise.race([results[media].promise, timeout.promise])
        ).toBe('ok');
      }
    } finally {
      clearTimeout(timer);
      await browser?.close();
      server.stop(true);
    }
  },
  60000
);
