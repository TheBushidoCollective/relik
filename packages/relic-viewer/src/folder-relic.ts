import {
  decodeManifest,
  type FolderHeader,
  type FolderManifest,
  StrictParseError,
} from '@relic/format';
import { contentFromBlob, type RelicContent } from './content.ts';
import { routeContent, type ReadyView } from './viewer.ts';

export interface FolderRelic {
  readonly header: FolderHeader;
  readonly manifest: FolderManifest;
  readonly whole: RelicContent;
  readonly index: number;
  /** The query and fragment of the link that opened this file, if one did. */
  readonly address?: FolderAddress | undefined;
}

export interface FolderAddress {
  readonly search: string;
  readonly fragment: string;
}

/** Reads only the bounded manifest; entry bodies remain in the shared Blob. */
export async function openFolderRelic(
  header: FolderHeader,
  whole: RelicContent
): Promise<FolderRelic> {
  if (whole.size !== header.contentLength)
    throw new StrictParseError('folder content length mismatch');
  const manifest = decodeManifest(
    await whole.read(0, header.manifestLength),
    header
  );
  return { header, manifest, whole, index: manifest.defaultIndex };
}

export async function entryView(
  view: ReadyView,
  index: number,
  signal?: AbortSignal,
  address?: FolderAddress
): Promise<ReadyView> {
  signal?.throwIfAborted();
  const folder = view.folder;
  const entry = folder?.manifest.entries[index];
  if (!folder || !entry) throw new RangeError('Invalid folder entry');
  const filename = entry.path.slice(entry.path.lastIndexOf('/') + 1);
  const content = await contentFromBlob(
    folder.whole
      .blob('application/octet-stream')
      .slice(entry.offset, entry.offset + entry.length)
  );
  signal?.throwIfAborted();
  const route = await routeContent(filename, entry.mimetype, content, signal);
  signal?.throwIfAborted();
  return {
    ...view,
    filename,
    declaredMimetype: entry.mimetype,
    content,
    document: route.document,
    route: route.route,
    documentKind: route.documentKind,
    modelFormat: route.modelFormat,
    downgradeNotice: route.notice,
    componentModule: route.componentModule,
    missingEntry: undefined,
    folder: { ...folder, index, address },
  };
}

/**
 * Open a folder at the file a deep link names, or at the folder's default
 * when the link names none or names a file this version does not hold. The
 * second case is marked on the view so the reader is told, rather than
 * silently shown a different file than the one they were sent.
 */
export async function openRequestedEntry(
  base: ReadyView,
  requested: string | undefined,
  signal?: AbortSignal
): Promise<ReadyView> {
  const folder = base.folder;
  if (!folder) throw new RangeError('Not a folder');
  const found =
    requested === undefined
      ? -1
      : folder.manifest.entries.findIndex((entry) => entry.path === requested);
  const view = await entryView(base, found >= 0 ? found : folder.index, signal);
  return requested !== undefined && found < 0
    ? { ...view, missingEntry: requested }
    : view;
}
