/**
 * The link-preview cover of a public copy, made from the version already open
 * in the owner's browser. Nothing here uploads; the owner sees the returned
 * image before approving it.
 */
import type { CoverKind } from '@relic/format/cover';
import {
  type CoverPreviewResult,
  type CoverPreviewSource,
  generateCoverPreview,
  storedCoverPreview,
} from './publish-cover.ts';
import type { ReadyView } from './viewer.ts';

/** A folder is previewed by its default entry: that is what visitors open. */
function coverSource(view: ReadyView): CoverPreviewSource {
  const folder = view.folder;
  if (!folder) {
    const { content } = view;
    return {
      name: view.filename,
      mimetype: view.declaredMimetype,
      size: content.size,
      async read(maxBytes) {
        return content.size <= maxBytes
          ? content.blob(view.declaredMimetype)
          : undefined;
      },
    };
  }
  const entry = folder.manifest.entries[folder.manifest.defaultIndex];
  if (!entry) throw new RangeError('Invalid folder entry');
  return {
    name: entry.path.slice(entry.path.lastIndexOf('/') + 1),
    mimetype: entry.mimetype,
    size: entry.length,
    folderEntry: true,
    async read(maxBytes) {
      return entry.length <= maxBytes
        ? folder.whole
            .blob(entry.mimetype)
            .slice(entry.offset, entry.offset + entry.length, entry.mimetype)
        : undefined;
    },
  };
}

/**
 * `original` is a link relik's stored cover for exactly this version, or null.
 * That image is already public and was drawn by a real browser, so it is
 * preferred; if it cannot be fetched, the cover is drawn here instead.
 */
export async function renderPublicCopyCover(
  view: ReadyView,
  original: { readonly path: string; readonly kind: CoverKind } | null
): Promise<CoverPreviewResult> {
  if (original) {
    try {
      const response = await fetch(original.path);
      if (response.ok) {
        const preview = await storedCoverPreview(
          await response.blob(),
          original.kind
        );
        if (preview) return { status: 'ready', preview };
      }
    } catch {
      // Fall through to a locally drawn cover.
    }
  }
  return generateCoverPreview(coverSource(view), { rich: true });
}
