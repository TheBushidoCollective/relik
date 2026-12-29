import { isSignablePath } from '@relic/format/renderer-class';
import type { ReadyView } from '../viewer.ts';

/** The owner asks for signatures only where signing is on and makes sense. */
export function mayRequestSignatures(view: ReadyView): boolean {
  return (
    view.manage === true &&
    view.settings?.signing === true &&
    isSignableView(view)
  );
}

/** A folder is signed whole, so one signable document inside it is enough. */
export function isSignableView(view: ReadyView): boolean {
  if (view.folder)
    return view.folder.manifest.entries.some((entry) =>
      isSignablePath(entry.path)
    );
  return (
    view.route === 'pdf' ||
    view.route === 'markdown' ||
    view.documentKind === 'docx'
  );
}
