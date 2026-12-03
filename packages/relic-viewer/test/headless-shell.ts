import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CdpConnection } from '../../relic-mcp/src/cover/cdp.ts';
import { validateBrowserHeadlessCommandLine } from '../../relic-mcp/test/browser-headless.ts';

export const chromeRequired = process.env['RELIC_REQUIRE_CHROME'] === '1';

/** Match the other viewer browser tests' explicit, Playwright and Linux discovery. */
export function findHeadlessShell(): string | undefined {
  const configured = process.env['RELIC_CHROME_PATH'];
  if (configured && existsSync(configured)) return configured;
  const base = join(process.env['HOME'] ?? '', 'Library/Caches/ms-playwright');
  if (existsSync(base)) {
    const versions = readdirSync(base)
      .filter((name) => name.startsWith('chromium_headless_shell-'))
      .sort()
      .reverse();
    for (const version of versions) {
      const path = join(
        base,
        version,
        'chrome-headless-shell-mac-arm64/chrome-headless-shell'
      );
      if (existsSync(path)) return path;
    }
  }
  return [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].find(existsSync);
}

/** Verify the owned browser's actual launch switches, not its product string. */
export async function assertHeadlessChrome(browser: {
  readonly cdp: Pick<CdpConnection, 'send'>;
}): Promise<void> {
  const response = await browser.cdp.send('Browser.getBrowserCommandLine');
  const args = response['arguments'];
  if (!Array.isArray(args)) throw new Error('Browser returned no command line');
  const headlessSwitch = args.find(
    (arg) => arg === '--headless' || arg === '--headless=new'
  );
  const profileArg = args.find(
    (arg) => typeof arg === 'string' && arg.startsWith('--user-data-dir=')
  );
  if (
    (headlessSwitch !== '--headless' && headlessSwitch !== '--headless=new') ||
    typeof profileArg !== 'string'
  ) {
    throw new Error('Browser did not report headless and profile switches');
  }
  validateBrowserHeadlessCommandLine(response, {
    args: [],
    headlessSwitch,
    profile: profileArg.slice('--user-data-dir='.length),
  });
}
