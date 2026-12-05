/**
 * Runs before every test file, once per `bun test` process.
 *
 * `packages/relic-viewer/src/sandbox.ts` starts itself when it is evaluated:
 * if `window` and `document` both exist it registers its listeners and posts
 * `window.parent.postMessage`. Bun evaluates a module the first time any test
 * file imports it and reuses that evaluation for every later file. So what the
 * sandbox does depends on which file happens to import it first.
 *
 * Many viewer tests stub `globalThis.window` and `globalThis.document` and some
 * leave the stub behind, and the order `bun test` visits files in changes when
 * files are added to the repository. When a leaked stub with no `parent` was
 * still there at the first import, the sandbox threw `undefined is not an
 * object (evaluating 'window.parent.postMessage')` in every file that imports
 * it, and a change that touched none of that code went red.
 *
 * Importing it here evaluates it first, before any test has stubbed anything,
 * which is the evaluation the suite has always relied on when it passed. No
 * test depends on the sandbox starting itself under a stub: that evaluation is
 * the one that threw.
 */
import '../packages/relic-viewer/src/sandbox.ts';
