/**
 * The publish flow.
 *
 * This runs on the publisher's machine and it is the only place the plaintext
 * and the key ever exist together. The app server is structurally not in
 * either leg: the client PUTs ciphertext straight to storage under a signed
 * grant.
 *
 * There is no server-returned script anywhere in here, and that is a locked
 * frame constraint rather than a style preference. CVE-2025-6514 earned CVSS
 * 9.6 for the accidental version of exactly the shape a returned script would
 * make deliberate.
 */

import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import {
  deriveRendererClass,
  deriveShareProof,
  encodeKey,
  encryptRelicParts,
  generateKey,
  generateRelicId,
  guessMimetype,
  indexOtioZip,
  MAX_INFLATED_ZIP_BYTES,
  OTIO_DOCUMENT_MAX_BYTES,
  modelFormatFromFilename,
  normalizeTitle,
  PLAINTEXT_CAP_BYTES,
  parseOtioJson,
  type RendererClass,
  relicUrl,
  shareVerifierFor,
} from '@relic/format';
import type {
  CoverOutcome,
  CoverReport,
  CoverSource,
} from '@relic/format/cover';
import { keyToMnemonic } from '@relic/format/mnemonic';
import { uploadCover } from './cover/upload.ts';
import { bundleOtiod } from './otio-bundle.ts';
import {
  folderDefaultBytes,
  folderReport,
  prepareFolderPublish,
} from './folder-publish-source.ts';
import { encryptPreparedFolder, FolderContentError } from './folder-content.ts';
import type { FolderReport } from './folder-source.ts';
import { prepareZipPublish } from './zip-source.ts';
import type { ProgramPolicy } from './program/policy.ts';
import type { ProgramRenderer } from './program/render.ts';
import type { ProgramReport } from './program/report.ts';
import { buildProgramArchive } from './program/build.ts';
import {
  loadPrivatePublishState,
  loadPublishedSource,
  resolveSourceIdentity,
  type SourceIdentity,
  savePublishState,
} from './state.ts';
import {
  buildCachedFormat,
  saveCachedVersionFormat,
  versionFormatFor,
  withVersionFormat,
} from './suggestion-format.ts';
import type { ObjectUploader } from './upload.ts';
import type { SecureEnclaveSeam } from './device.ts';
import {
  postAsPublisher,
  type PublisherOwner,
  publisherOwner,
} from './publisher.ts';

/**
 * Codes for the legs the app server is not in.
 *
 * `spec/service.md` 1.1 owns app-server-originated failures. A purely local
 * file error and a failure on the client-to-storage upload leg have no
 * app-server status, so they get codes here, and these never collide with the
 * server's. The state codes join them for the same reason: the publish state
 * is this machine's alone, so its failures are this machine's to report.
 *
 * The `local_comment_*` codes take the `local_` prefix `spec/publish.md` 2.2
 * reserves for a client-side refusal with no leg, rather than a bare
 * `comment_` one. The service owns its own comment refusals, and an
 * unprefixed name here would eventually collide with one of them.
 */
export type ClientCode =
  | 'source_not_found'
  | 'source_is_directory'
  | 'source_not_regular_file'
  | 'folder_empty'
  | 'all-excluded'
  | 'zip_encrypted'
  | 'zip_unsupported'
  | 'zip_duplicate'
  | 'zip_unsafe_name'
  | 'zip_name_not_utf8'
  | 'zip_too_many_entries'
  | 'zip_expands_too_large'
  | 'zip_corrupt'
  | 'path_collision'
  | 'too_many_files'
  | 'gitignore_unavailable'
  | 'file_changed_during_publish'
  | 'path_escapes_root'
  | 'folder_publish_unsupported_platform'
  | 'private_folder_unsupported'
  | 'file_list_too_large'
  | 'open_first_not_found'
  | 'folder_stream_size_mismatch'
  | 'source_unreadable'
  | 'source_already_published'
  | 'local_size_precheck_failed'
  | 'upload_failed'
  | 'service_unreachable'
  | 'grant_missing_publish_token'
  | 'no_local_publish_state'
  | 'local_state_unreadable'
  | 'local_state_write_failed'
  | 'local_comment_body_empty'
  | 'local_comment_body_too_long'
  | 'local_comment_name_too_long'
  | 'local_comment_ciphertext_too_long'
  | 'local_comment_anchor_invalid'
  | 'local_comment_anchor_unsupported'
  | 'local_comment_anchor_kind_unknown'
  | 'local_comment_anchor_quote_empty'
  | 'local_comment_anchor_quote_too_long'
  | 'local_comment_anchor_context_invalid'
  | 'local_comment_anchor_context_too_long'
  | 'local_comment_anchor_pin_invalid'
  | 'local_comment_anchor_rect_invalid'
  | 'local_comment_anchor_rect_out_of_bounds'
  | 'local_comment_anchor_rect_zero_area'
  | 'local_comment_anchor_rect_overhang'
  | 'local_comment_anchor_time_missing'
  | 'local_comment_anchor_time_invalid'
  | 'local_comment_anchor_time_out_of_range'
  | 'local_comment_anchor_time_span_invalid'
  | 'local_comment_anchor_otio_invalid'
  | 'local_comment_anchor_otio_too_long'
  | 'local_comment_anchor_page_missing'
  | 'local_comment_anchor_page_out_of_range'
  | 'local_comment_addresses_invalid'
  | 'local_comment_addresses_too_long'
  | 'local_share_emails_invalid'
  | 'unaddressed_comments'
  | 'duplicate_version'
  | 'empty_acknowledgement_note'
  | 'invalid_acknowledgement_comment_id'
  | 'duplicate_acknowledgement'
  | 'unknown_comment_id'
  | 'unreadable_comment_cannot_be_addressed'
  | 'invalid_acknowledgements'
  | 'invalid_suggestion_outcome'
  | 'suggestion_outcome_requires_suggestion'
  | 'suggestion_outcome_requires_republish'
  | 'suggestion_outcome_requires_new_version'
  | 'suggestion_outcome_required'
  | 'outcome_not_applicable'
  | 'addresses_unsupported_on_private'
  | 'local_version_scope_invalid'
  | 'current_version_unavailable'
  | 'local_comment_not_found'
  | 'local_comment_unreadable'
  | 'app_response_unusable'
  | 'signing_request_not_found'
  | 'certificate_not_ready'
  | 'unsignable_type'
  | 'otio_bundle_invalid'
  | 'version_digest_mismatch'
  | 'program_refused'
  | 'device_not_enrolled'
  | 'device_already_enrolled'
  | 'device_already_confirmed'
  | 'device_enrollment_pending'
  | 'device_enrollment_expired'
  | 'device_enrollment_invalid'
  | 'device_owner_fingerprint_mismatch'
  | 'device_not_eligible'
  | 'device_key_unavailable'
  | 'local_device_label_invalid'
  | 'local_browser_label_invalid'
  | 'browser_authority_required'
  | 'owner_pin_mismatch'
  | 'recipient_key_mismatch'
  | 'recipient_uncertified_device'
  | 'recipient_forged_grant'
  | 'recovery_unsigned'
  | 'recovery_ambiguous'
  | 'recipients_stale'
  | 'private_unsupported'
  | 'private_policy_violation'
  | 'private_ttl_out_of_range'
  | 'sharing_unavailable'
  | 'recipient_forged_link'
  | 'local_link_name_invalid'
  | 'local_link_invalid'
  | 'local_id_invalid'
  | 'seal_signature_invalid'
  | 'seal_key_mismatch'
  | 'wrap_unopenable'
  | 'version_conflict';
export class PublishError extends Error {
  override readonly name = 'PublishError';
  constructor(
    readonly code: ClientCode,
    message: string,
    readonly details: Readonly<Record<string, unknown>> = {}
  ) {
    super(message);
  }
}

/** A refusal the app server originated, carrying its problem document. */
/**
 * The one refusal for a value that is not a relik id. It never repeats the
 * value: a pasted share URL carries a secret, and an error message is copied,
 * forwarded and logged.
 */
export const NOT_A_RELIC_ID =
  'That value is not a relik id. These tools take the 26-character id the ' +
  'original publish returned, never the share URL: the URL carries the key in ' +
  'its fragment, and passing it would put the key in this transcript for nothing.';

/** The same refusal for every other id argument. */
export const NOT_A_TOOL_ID =
  'That value is not an id a relik tool returned. Pass the id itself, never a ' +
  'URL: a share URL carries a secret.';

export class ServerRefusal extends Error {
  override readonly name = 'ServerRefusal';
  constructor(
    readonly code: string,
    readonly status: number,
    readonly problem: Readonly<Record<string, unknown>>
  ) {
    super(String(problem['detail'] ?? code));
  }
}

export interface SourceFile {
  readonly bytes: Uint8Array;
  readonly basename: string;
  readonly resolvedPath: string;
}

export interface ConfinedBundleFile {
  /** Size returned by fstat on the held native descriptor. */
  readonly size: number;
  /** Fills target from the held descriptor. target.length must equal size; a file that changed while held is refused. */
  readInto(target: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

export interface ConfinedBundleDirectory {
  /**
   * Opens a bundle-relative regular file under the pinned root descriptor.
   * The implementation must not reopen or resolve a string pathname in JS.
   */
  openRegular(relativePath: string): Promise<ConfinedBundleFile>;
  close(): Promise<void>;
}

/** Filesystem access, injected so the flow is testable without a disk. */
export interface FileReader {
  stat(
    path: string
  ): Promise<
    | { kind: 'file'; size: number }
    | { kind: 'directory' }
    | { kind: 'symlink' }
    | { kind: 'other' }
  >;
  read(path: string): Promise<Uint8Array>;
  resolve(path: string): string;
  basename(path: string): string;
  /** Required for .otiod. It is the only authority for bundle descendants. */
  openBundleRoot(path: string): Promise<ConfinedBundleDirectory>;
}

export interface PublishInput {
  readonly path: string;
  readonly filename?: string | undefined;
  readonly expand?: boolean | undefined;
  readonly open_first?: string | undefined;
  /**
   * Optional plaintext title shown in link previews and the browser tab.
   * Defaults to the filename. Stored by the service in the clear so unfurlers
   * can render a card. Pass "" to publish without a title.
   */
  readonly title?: string | undefined;
  /**
   * A publisher-chosen lifetime in days. Undefined means the relic is kept
   * until someone deletes it. The field is omitted from the grant entirely
   * when unset, so the server's default decides, never a zero that happens
   * to survive the wire.
   */
  readonly ttl_days?: number | undefined;
  /**
   * Bypass prior-publish refusal only when a second independent URL is
   * intentional. False and undefined both preserve the existing URL.
   */
  readonly force_new?: boolean | undefined;
  /**
   * Optional cover image flag. Defaults to true. Pass false to decline
   * rendering and uploading a cover image for link previews.
   */
  readonly cover?: boolean | undefined;
  /**
   * Ask for decisions (approve or reject, confirmed with a passkey) on this
   * relic. Defaults to false: the viewer shows no Decisions control unless
   * the author asked. Sent only when true.
   */
  readonly decisions?: boolean | undefined;
}

export interface PublishResult {
  readonly shape: 'file' | 'folder';
  readonly folder?: FolderReport | undefined;
  readonly url: string;
  readonly relic_id: string;
  /**
   * Always 1 here: a fresh id is a fresh relic, and the client knows it
   * without asking. Republish counts upward from the local state file.
   */
  readonly version: number;
  /** Lowercase hex SHA-256 digest of the encrypted ciphertext container. */
  readonly version_digest: string;
  /** Null when the relic has no lifetime, which is now the default. */
  readonly relic_expires_at: string | null;
  readonly renderer_class: RendererClass;
  readonly filename: string;
  /**
   * Stored by the service in the clear for link previews. Null when published
   * without a title.
   */
  readonly title: string | null;
  readonly resolved_path: string;
  readonly report_url: string;
  readonly disclosure_url: string;
  readonly key_phrase: string;
  readonly cover: CoverReport;
  /** The program: rendered per timeline, or focus-only with the reasons. */
  readonly program?: ProgramReport;
  /** The owner the service recorded, when its grant named one. */
  readonly owner?: PublisherOwner;
}

export interface PublishDeps {
  readonly serviceOrigin: string;
  readonly relicOrigin: string;
  readonly files: FileReader;
  readonly fetch: typeof globalThis.fetch;
  readonly upload: ObjectUploader;
  readonly clientName: string;
  /** Test seam for a filesystem that does not exist outside memory. */
  readonly identifySource?: (path: string) => Promise<SourceIdentity>;
  /** Retries on a colliding ID, which format.md 1.4 obliges the client to do. */
  readonly maxCollisionRetries?: number;
  /** Path to ffmpeg binary, or null to simulate ffmpeg being absent. */
  readonly ffmpegPath?: string | null;
  readonly renderCover: (source: CoverSource) => Promise<CoverOutcome>;
  /**
   * Local program rendering in the publisher's own Chrome. Absent is reported
   * as status not_run, never skipped silently.
   */
  readonly renderProgram?: ProgramRenderer | undefined;
  /** Lowers the program cap, and turns on proof-only knobs. Never raises a cap. */
  readonly programPolicy?: ProgramPolicy | undefined;
  /**
   * The platform's Secure Enclave helper, when this build has one. Absent or
   * unavailable means device keys use the 0600 file backend.
   */
  readonly secureEnclave?: SecureEnclaveSeam | undefined;
}

export interface RepublishToolCall {
  readonly name: 'relic_republish';
  readonly arguments: {
    readonly relic_id: string;
    readonly path: string;
  };
}

export interface PriorPublish {
  readonly relic_id: string;
  readonly version: number;
  readonly source: SourceIdentity;
  readonly shape: 'file' | 'folder';
}

export interface PublishedSourceLookup {
  readonly resolved_path: string;
  readonly source: SourceIdentity;
  readonly match?: PriorPublish | undefined;
}

/** The complete call an agent can make without retaining an earlier session. */
export function republishToolCall(
  relicId: string,
  path: string
): RepublishToolCall {
  return {
    name: 'relic_republish',
    arguments: { relic_id: relicId, path },
  };
}

async function lookupResolvedSource(
  resolvedPath: string,
  deps: PublishDeps
): Promise<PublishedSourceLookup> {
  let source: SourceIdentity;
  try {
    source = await (deps.identifySource ?? resolveSourceIdentity)(resolvedPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new PublishError(
      code === 'ENOENT' ? 'source_not_found' : 'source_unreadable',
      `could not resolve source identity for ${resolvedPath}: ` +
        (error as Error).message,
      { path: resolvedPath }
    );
  }

  try {
    const published = await loadPublishedSource(source);
    return {
      resolved_path: resolvedPath,
      source,
      ...(published === undefined
        ? {}
        : {
            match: {
              relic_id: published.relic_id,
              version: published.version,
              shape: published.shape,
              source: published.source,
            },
          }),
    };
  } catch (error) {
    throw new PublishError('local_state_unreadable', (error as Error).message);
  }
}

/** Look up a path in local state without reading its bytes or calling a server. */
export async function lookupPublishedSource(
  path: string,
  deps: PublishDeps
): Promise<PublishedSourceLookup> {
  return lookupResolvedSource(deps.files.resolve(path), deps);
}

/**
 * The server's program size limit from a challenge. Anything other than a
 * positive safe integer is refused before any grant or render, so no byte is
 * planned against a value the server did not state.
 */
export function challengeSizeLimit(
  challenge: Readonly<Record<string, unknown>>
): number {
  const value = challenge['size_limit_bytes'];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new PublishError(
      'app_response_unusable',
      'The Relik service returned a challenge with no usable size limit.',
      { leg: 'challenge' }
    );
  }
  return value;
}

/** Whether this machine holds the relic as a private one, which the public paths must not read. */
export async function isPrivateRelic(relicId: string): Promise<boolean> {
  return (await loadPrivatePublishState(relicId)) !== undefined;
}

export async function publish(
  input: PublishInput,
  deps: PublishDeps
): Promise<PublishResult> {
  const resolved = deps.files.resolve(input.path);
  const sourceStat = await deps.files.stat(resolved);
  const isFolder =
    sourceStat.kind === 'directory' &&
    !deps.files.basename(resolved).toLowerCase().endsWith('.otiod');
  const folderSource = isFolder
    ? await prepareFolderPublish(
        resolved,
        deps.files,
        input.filename,
        input.title,
        input.open_first
      )
    : sourceStat.kind === 'file' &&
        deps.files.basename(resolved).toLowerCase().endsWith('.zip') &&
        input.expand !== false
      ? await prepareZipPublish(
          resolved,
          deps.files,
          input.filename,
          input.title,
          input.open_first
        )
      : undefined;
  let source: SourceFile = folderSource
    ? {
        basename: folderSource.basename,
        resolvedPath: folderSource.resolvedPath,
        bytes: new Uint8Array(),
      }
    : await readSource(input.path, deps.files);
  let sourceLookup: PublishedSourceLookup;
  try {
    sourceLookup = await lookupResolvedSource(source.resolvedPath, deps);
  } catch (error) {
    await folderSource?.close();
    throw error;
  }
  if (sourceLookup.match !== undefined && input.force_new !== true) {
    await folderSource?.close();
    const match = sourceLookup.match;
    const republishCall = republishToolCall(
      match.relic_id,
      source.resolvedPath
    );
    const cost = 'a second URL that nobody holding the first one will ever see';
    throw new PublishError(
      'source_already_published',
      `${match.source.description} is already version ${match.version} of ` +
        `relik ${match.relic_id}. Publishing it as new would cost ${cost}. ` +
        `Call relic_republish(${JSON.stringify(republishCall.arguments)}) ` +
        'instead. Set force_new to true only when you intend a separate relik.',
      {
        relic_id: match.relic_id,
        version: match.version,
        source_identity: match.source.identity,
        source_description: match.source.description,
        cost,
        republish_call: republishCall,
      }
    );
  }
  const firstFolderKey = folderSource ? generateKey() : undefined;
  let firstFolderContainer: Uint8Array | undefined;
  if (folderSource && firstFolderKey) {
    try {
      firstFolderContainer = await encryptPreparedFolder(
        folderSource.folder,
        folderSource.filename,
        firstFolderKey,
        folderSource.title,
        folderSource.digest
      );
      source = { ...source, bytes: await folderDefaultBytes(folderSource) };
    } catch (error) {
      if (error instanceof FolderContentError)
        throw new PublishError(error.code, error.code, error.details);
      throw error;
    } finally {
      await folderSource.close();
    }
  }

  // 1. Challenge. This returns the cap before a grant is requested, so the
  //    precheck below uses a number that came from the server moments ago
  //    rather than a compiled-in constant that goes stale. Policy is never
  //    cached locally; the one thing publish now keeps on disk is state, in
  //    state.ts, and it is secrets, not policy.
  const challenge = await postJson(
    deps,
    `${deps.serviceOrigin}/api/challenge`,
    {}
  );
  const sizeLimit = challengeSizeLimit(challenge);
  const sizeBasis = String(challenge['size_basis']);

  const declaredSize =
    folderSource?.folder.contentLength ?? source.bytes.length;
  if (declaredSize > sizeLimit) {
    throw new PublishError(
      'local_size_precheck_failed',
      `${source.basename} is ${declaredSize} bytes, over the ` +
        `${sizeLimit}-byte cap`,
      {
        size_limit_bytes: sizeLimit,
        declared_size_bytes: declaredSize,
        size_basis: sizeBasis,
      }
    );
  }

  const filename = input.filename ?? source.basename;
  const coverSubject = {
    bytes: source.bytes,
    basename: source.basename,
    filename,
    folderEntry:
      folderSource?.folder.entries[folderSource.folder.defaultIndex]!.path,
  };
  const normalizedTitle = normalizeTitle(input.title ?? filename);
  // The class is derived from bytes this process already holds, never taken as
  // a tool input. Exposing it as a parameter would make the taxonomy
  // model-attested, and the metric's second clause would then have an
  // unreliable narrator reporting its only input.
  const rendererClass = folderSource
    ? ('folder' as RendererClass)
    : coverTarget(coverSubject).coverClass;
  // What this version's plaintext is, recorded so the next republish from
  // this machine can tell a change from a re-upload of the same thing.
  const digest =
    folderSource?.digest ??
    (await contentDigest({
      content: source.bytes,
      filename,
      title: normalizedTitle,
    }));

  const requested = input.cover !== false;
  const coverOutcome: CoverOutcome = requested
    ? await renderPreviewCover(deps, coverSubject)
    : {
        status: 'skipped',
        reason: 'browser_disabled',
        detail: 'declined by publisher',
      };

  // The program goes into the archive before encryption, so the grant pins the
  // exact bytes that get encrypted. Whatever cannot be delivered is focus-only,
  // and the result says why; nothing here is skipped silently.
  if (folderSource) source = { ...source, bytes: new Uint8Array() };
  const programBuild = folderSource
    ? {
        parts: [],
        length: folderSource.folder.contentLength,
        report: { status: 'not_applicable' as const, timelines: [] },
      }
    : await buildProgramArchive({
        archive: source.bytes,
        sourceName: source.basename,
        sizeLimit,
        policy: deps.programPolicy ?? { forceEncoderAbsent: false },
        renderer: deps.renderProgram,
        clientName: deps.clientName,
      });
  if (programBuild.length > sizeLimit) {
    throw new PublishError(
      'local_size_precheck_failed',
      `${source.basename} with its program is ${programBuild.length} bytes, over the ` +
        `${sizeLimit}-byte cap`,
      {
        size_limit_bytes: sizeLimit,
        declared_size_bytes: programBuild.length,
        size_basis: sizeBasis,
      }
    );
  }

  const retries = deps.maxCollisionRetries ?? 3;
  let lastCollision: ServerRefusal | undefined;

  for (let attempt = 0; attempt <= retries; attempt++) {
    // 2. The client owns the ID and the key before anything leaves the
    //    machine, drawn independently from the platform CSPRNG. Neither
    //    derives from the other: deriving the key from the ID would put the
    //    key in the operator's hands, since the operator has every ID.
    const relicId = generateRelicId();
    const key = firstFolderKey ?? generateKey();

    // Encrypt before requesting the grant, so the grant can pin the object's
    // exact byte length. A fresh salt is drawn per attempt, so this has to sit
    // inside the retry loop alongside the id and the key.
    const container = folderSource
      ? firstFolderContainer!
      : await encryptRelicParts({
          parts: programBuild.parts,
          filename,
          mimetype: guessMimetype(filename, rendererClass),
          key,
        });

    let grant: Record<string, unknown>;
    try {
      const shareVerifier = await shareVerifierFor(await deriveShareProof(key));
      grant = await postAsPublisher(deps, '/api/grant', {
        challenge_nonce: challenge['challenge_nonce'],
        relic_id: relicId,
        renderer_class: rendererClass,
        publishing_client: deps.clientName,
        declared_size_bytes: programBuild.length,
        declared_ciphertext_bytes: container.length,
        title: normalizedTitle,
        // Omitted rather than sent as anything, so an unset lifetime is the
        // server's default (kept until deleted) and never a value this
        // client guessed on the publisher's behalf.
        ...(input.ttl_days === undefined ? {} : { ttl_days: input.ttl_days }),
        ...(input.decisions === true ? { decisions: true } : {}),
        share_verifier: shareVerifier,
      });
    } catch (error) {
      if (
        error instanceof ServerRefusal &&
        error.code === 'relic_id_collision'
      ) {
        // Astronomical bad luck or a broken RNG. Both should fail loudly if
        // they persist, which is why the retry count is small.
        lastCollision = error;
        continue;
      }
      throw error;
    }
    // The grant hands the publish token over exactly once, here. Without it
    // this machine can never issue another version of the relic, so a grant
    // missing it is refused before any bytes move, rather than after the
    // object exists and the omission is somebody's support ticket.
    const publishToken = grant['publish_token'];
    if (typeof publishToken !== 'string' || publishToken.length === 0) {
      throw new PublishError(
        'grant_missing_publish_token',
        'the grant carried no publish_token, so the relik would never be ' +
          'republishable from this machine',
        { relic_id: relicId }
      );
    }

    // 3. Straight to storage, then report completion. Both legs are shared
    //    with republish, because a version-2 object earns the same handling
    //    a version-1 one does.
    const localVersionDigest = createHash('sha256')
      .update(container)
      .digest('hex');
    await putContainer(deps, relicId, String(grant['upload_url']), container);
    const complete = await reportComplete(deps, relicId);
    const serverDigest = complete?.['version_digest'];
    const version =
      typeof complete?.['version'] === 'number'
        ? (complete['version'] as number)
        : 1;

    if (
      typeof serverDigest === 'string' &&
      serverDigest !== localVersionDigest
    ) {
      throw new PublishError(
        'version_digest_mismatch',
        `the version digest computed by the server (${serverDigest}) does not match the local container digest (${localVersionDigest})`,
        {
          relic_id: relicId,
          version,
          local: localVersionDigest,
          server: serverDigest,
        }
      );
    }
    const resolvedVersionDigest =
      typeof serverDigest === 'string' ? serverDigest : localVersionDigest;

    const url = relicUrl(deps.relicOrigin, relicId, key);
    const relicExpiresAt =
      grant['relic_expires_at'] == null
        ? null
        : String(grant['relic_expires_at']);

    // 4. Record what a republish needs, before success is reported. State a
    //    human cannot rebuild by hand only exists once it is on disk; a
    //    publish that returns without this step is a link that can never be
    //    updated from here, silently.
    //
    //    The filename, the timestamp, and the lifetime are recorded with it.
    //    None is needed to republish, and all three are what makes the relic
    //    findable afterwards: without them an inventory has to spend one of
    //    the relic's finite opens to learn its own name back, and the
    //    publish date is knowledge the service will not hand a client at all,
    //    so a publish that does not write it down loses it for good.
    try {
      await savePublishState(relicId, {
        key: encodeKey(key),
        publish_token: publishToken,
        version: 1,
        shape: folderSource ? 'folder' : 'file',
        version_formats: withVersionFormat(
          {},
          1,
          versionFormatFor(folderSource ? 'folder' : 'file', filename)
        ),
        source: sourceLookup.source,
        filename,
        content_sha256: digest,
        published_at: new Date().toISOString(),
        expires_at: relicExpiresAt,
        cover_uploaded: false,
      });
    } catch (error) {
      // The relic itself is live and the URL works, so both are handed over
      // in the failure rather than lost to the error path. What failed is
      // only the local record, but that failure is permanent for this
      // machine, so it is reported as a failure.
      throw new PublishError(
        'local_state_write_failed',
        'the relik is published and the link works, but recording it for ' +
          `later republishing failed, so it cannot be republished from this ` +
          `machine: ${(error as Error).message}`,
        { relic_id: relicId, url }
      );
    }

    if (folderSource) {
      try {
        await saveCachedVersionFormat(
          relicId,
          1,
          key,
          buildCachedFormat(
            { shape: 'folder' },
            folderSource.folder.entries.map((entry) => entry.path),
            key,
            relicId,
            1
          )
        );
      } catch (error) {
        throw new PublishError(
          'local_state_write_failed',
          'the relik is published, but its encrypted folder format cache could not be recorded: ' +
            (error as Error).message,
          { relic_id: relicId, url, version: 1 }
        );
      }
    }

    let coverReport: CoverReport;
    if (!requested) {
      coverReport = { status: 'declined' };
    } else {
      coverReport = await uploadPreviewCover(deps, coverOutcome, {
        relicId,
        publishToken,
        version: 1,
      });
      if (coverReport.status === 'uploaded') {
        try {
          await savePublishState(relicId, {
            key: encodeKey(key),
            publish_token: publishToken,
            version: 1,
            shape: folderSource ? 'folder' : 'file',
            version_formats: withVersionFormat(
              {},
              1,
              versionFormatFor(folderSource ? 'folder' : 'file', filename)
            ),
            source: sourceLookup.source,
            filename,
            content_sha256: digest,
            published_at: new Date().toISOString(),
            expires_at: relicExpiresAt,
            cover_uploaded: true,
          });
        } catch {
          // If the second write fails the publish still succeeds
        }
      }
    }

    const owner = publisherOwner(grant);
    return {
      shape: folderSource ? 'folder' : 'file',
      ...(folderSource ? { folder: folderReport(folderSource) } : {}),
      url,
      relic_id: relicId,
      version: 1,
      version_digest: resolvedVersionDigest,
      // Null is a real state now, the default one; String(null) would hand
      // the caller the four characters "null" where a date used to be.
      relic_expires_at: relicExpiresAt,
      renderer_class: rendererClass,
      filename,
      title: normalizedTitle.length === 0 ? null : normalizedTitle,
      resolved_path: source.resolvedPath,
      report_url: String(grant['report_url']),
      disclosure_url: String(grant['disclosure_url']),
      key_phrase: keyToMnemonic(key).join(' '),
      cover: coverReport,
      ...(programBuild.report.status === 'not_applicable'
        ? {}
        : { program: programBuild.report }),
      ...(owner === undefined ? {} : { owner }),
    };
  }

  throw (
    lastCollision ??
    new PublishError('service_unreachable', 'could not obtain a grant')
  );
}

/** What a preview picture is made from. */
export interface CoverSubject {
  readonly bytes: Uint8Array;
  /** The source's own name. */
  readonly basename: string;
  /** The published name, which a caller may have overridden. */
  readonly filename: string;
  /** A folder's default entry path; its bytes are the ones in `bytes`. */
  readonly folderEntry?: string | undefined;
}

function coverTarget(subject: CoverSubject): {
  readonly coverFilename: string;
  readonly coverClass: RendererClass;
} {
  // A display-name override must not hide the source's model extension from
  // the public-cover guard.
  const coverFilename =
    subject.folderEntry !== undefined
      ? subject.folderEntry.split('/').pop()!
      : modelFormatFromFilename(subject.basename) === undefined
        ? subject.filename
        : subject.basename;
  return {
    coverFilename,
    coverClass: deriveRendererClass(subject.bytes, coverFilename),
  };
}

/** Render the preview picture on this machine. A failure is reported, never thrown. */
export async function renderPreviewCover(
  deps: PublishDeps,
  subject: CoverSubject
): Promise<CoverOutcome> {
  const { coverFilename, coverClass } = coverTarget(subject);
  if (subject.folderEntry !== undefined && coverClass === 'archive') {
    return {
      status: 'skipped',
      reason: 'no_cover_for_class',
      detail: 'default_entry_has_no_preview',
    };
  }
  try {
    return await deps.renderCover({
      bytes: subject.bytes,
      filename: coverFilename,
      mimetype: guessMimetype(coverFilename, coverClass),
      rendererClass: coverClass,
    });
  } catch (error) {
    return {
      status: 'skipped',
      reason: 'render_failed',
      detail: (error as Error).message,
    };
  }
}

/** Upload a rendered picture for one version, or report why there is none. */
export async function uploadPreviewCover(
  deps: PublishDeps,
  outcome: CoverOutcome,
  target: {
    readonly relicId: string;
    readonly publishToken: string;
    readonly version: number;
  }
): Promise<CoverReport> {
  if (outcome.status === 'skipped') {
    return {
      status: 'skipped',
      reason: outcome.reason,
      detail: outcome.detail,
    };
  }
  return uploadCover(deps, {
    ...target,
    kind: outcome.kind,
    type: outcome.type,
    bytes: outcome.bytes,
  });
}

/**
 * Name one version's plaintext, so the next one can be recognised as the
 * same.
 *
 * Over the name and title as well as the bytes, because those two ride in
 * the envelope and show on the card: retitling a relic changes what a
 * recipient is handed even when the content does not, so it is a real
 * version. The header is JSON and cannot contain a NUL, which is what keeps
 * the separator unambiguous without a length prefix.
 *
 * Never sent anywhere. It is a local record of what this machine last put
 * behind the link; the service is not asked and does not know.
 */
export async function contentDigest(input: {
  readonly content: Uint8Array;
  readonly filename: string;
  readonly title: string;
}): Promise<string> {
  return createHash('sha256')
    .update(`${JSON.stringify([input.filename, input.title])}\0`, 'utf8')
    .update(input.content)
    .digest('hex');
}

function inflateRawBounded(compressed: Uint8Array, budget: number): Uint8Array {
  const result = inflateRawSync(compressed, {
    maxOutputLength: Math.max(1, budget),
  });
  const inflated = new Uint8Array(
    result.buffer,
    result.byteOffset,
    result.byteLength
  );
  if (inflated.length > budget) {
    throw new Error(`Inflated ZIP entry exceeds byte budget of ${budget}`);
  }
  return inflated;
}

export async function readSource(
  path: string,
  files: FileReader
): Promise<SourceFile> {
  const resolvedPath = files.resolve(path);
  const stat = await files.stat(resolvedPath);

  if (stat.kind === 'symlink') {
    throw new PublishError(
      'source_not_regular_file',
      `${resolvedPath} is a symlink`
    );
  }

  if (stat.kind === 'directory') {
    const base = files.basename(resolvedPath);
    if (base.toLowerCase().endsWith('.otiod')) {
      // Securely package the .otiod bundle into a standard deterministic .otioz archive.
      const bundled = await bundleOtiod(resolvedPath, files);
      return {
        bytes: bundled.bytes,
        basename: bundled.defaultFilename,
        resolvedPath: bundled.resolvedPath,
      };
    }
    // The caller classified a file before this read; its path may have changed.
    throw new PublishError(
      'source_is_directory',
      `${resolvedPath} is now a directory. Retry the operation to publish it as a folder.`
    );
  }

  if (stat.kind === 'other') {
    // A FIFO, socket, or device node is readable and has no stable size,
    // which breaks the declared-size contract before it starts.
    throw new PublishError(
      'source_not_regular_file',
      `${resolvedPath} is not a regular file`
    );
  }

  if (
    !Number.isSafeInteger(stat.size) ||
    stat.size < 0 ||
    stat.size > PLAINTEXT_CAP_BYTES
  ) {
    throw new PublishError(
      'local_size_precheck_failed',
      `${resolvedPath} size (${stat.size} bytes) exceeds the ${PLAINTEXT_CAP_BYTES}-byte plaintext cap`,
      {
        size_limit_bytes: PLAINTEXT_CAP_BYTES,
        ...(Number.isSafeInteger(stat.size) && stat.size >= 0
          ? { declared_size_bytes: stat.size }
          : {}),
        size_basis: 'plaintext',
      }
    );
  }
  const base = files.basename(resolvedPath).toLowerCase();
  if (base.endsWith('.otio') && stat.size > OTIO_DOCUMENT_MAX_BYTES) {
    throw new PublishError(
      'local_size_precheck_failed',
      `${resolvedPath} exceeds the ${OTIO_DOCUMENT_MAX_BYTES}-byte OTIO document limit`,
      {
        size_limit_bytes: OTIO_DOCUMENT_MAX_BYTES,
        declared_size_bytes: stat.size,
      }
    );
  }

  let bytes: Uint8Array;
  try {
    bytes = await files.read(resolvedPath);
  } catch (error) {
    throw new PublishError(
      'source_unreadable',
      `could not read ${resolvedPath}: ${(error as Error).message}`
    );
  }

  if (bytes.length > PLAINTEXT_CAP_BYTES) {
    throw new PublishError(
      'local_size_precheck_failed',
      `${resolvedPath} changed beyond the ${PLAINTEXT_CAP_BYTES}-byte plaintext cap while being read`
    );
  }

  if (base.endsWith('.otio') && bytes.length > OTIO_DOCUMENT_MAX_BYTES) {
    throw new PublishError(
      'local_size_precheck_failed',
      `${resolvedPath} changed beyond the ${OTIO_DOCUMENT_MAX_BYTES}-byte OTIO document limit while being read`,
      {
        size_limit_bytes: OTIO_DOCUMENT_MAX_BYTES,
        declared_size_bytes: bytes.length,
      }
    );
  }
  if (base.endsWith('.otioz')) {
    // Validate existing .otioz archive structurally before grant/upload.
    try {
      await indexOtioZip(bytes, {
        maxExpandedBytes: PLAINTEXT_CAP_BYTES,
        maxInflatedBytes: MAX_INFLATED_ZIP_BYTES,
        inflater: async (compressed, _uncompressedSize, maxBytes) =>
          inflateRawBounded(compressed, maxBytes),
      });
    } catch (err) {
      throw new PublishError(
        'otio_bundle_invalid',
        `Invalid .otioz archive: ${(err as Error).message}`
      );
    }
  } else if (base.endsWith('.otio')) {
    // Validate raw .otio JSON structurally.
    try {
      const parsed = parseOtioJson(bytes);
      if (typeof parsed !== 'object' || parsed === null) {
        throw new Error('root must be a JSON object');
      }
    } catch (err) {
      throw new PublishError(
        'otio_bundle_invalid',
        `Invalid .otio JSON: ${(err as Error).message}`
      );
    }
  }

  return { bytes, basename: files.basename(resolvedPath), resolvedPath };
}

export async function postJson(
  deps: PublishDeps,
  url: string,
  body: unknown
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await deps.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new PublishError(
      'service_unreachable',
      `could not reach ${url}: ${(error as Error).message}`
    );
  }

  const parsed = await readJson(response);
  // Every publish leg answers with an object. A body that is not one is read
  // as empty rather than crashing the caller on its first member read.
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

/**
 * POST a JSON body and return the service's answer as it came. Used for the
 * legs whose answer is an array, such as a private relic's comment list.
 */
export async function postValue(
  deps: PublishDeps,
  url: string,
  body: unknown
): Promise<unknown> {
  let response: Response;
  try {
    response = await deps.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new PublishError(
      'service_unreachable',
      `could not reach ${url}: ${(error as Error).message}`
    );
  }
  return readJson(response);
}

/**
 * PATCH a JSON document on the app server.
 *
 * The comment edit and resolve legs are the callers, and both answer with a
 * single comment object, so the shape is narrowed there rather than here. The
 * leg is otherwise identical to `postJson`: the token rides in the body, and a
 * service refusal throws as a named problem document.
 */
export async function patchJson(
  deps: PublishDeps,
  url: string,
  body: unknown
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await deps.fetch(url, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new PublishError(
      'service_unreachable',
      `could not reach ${url}: ${(error as Error).message}`
    );
  }

  const parsed = await readJson(response);
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

/**
 * GET a JSON document from the app server.
 *
 * Separate from `postJson` only because the payload may legitimately be an
 * array: the comment list is one. The refusal handling is the same leg and
 * the same rules, so it is shared rather than restated.
 */
export async function getJson(
  deps: PublishDeps,
  url: string
): Promise<unknown> {
  let response: Response;
  try {
    response = await deps.fetch(url);
  } catch (error) {
    throw new PublishError(
      'service_unreachable',
      `could not reach ${url}: ${(error as Error).message}`
    );
  }
  return readJson(response);
}

/**
 * Throw the app server's refusal, or hand back whatever it answered with.
 *
 * The shape is deliberately `unknown`: the grant legs answer with an object
 * and the comment list answers with an array, so narrowing belongs to the
 * caller that knows which it asked for.
 */
async function readJson(response: Response): Promise<unknown> {
  const parsed = await response.json().catch(() => undefined);

  if (!response.ok) {
    // Clients key on `code`, never on prose. RFC 9457 says so about its own
    // `detail` member: consumers should not parse it for information. A body
    // that is not a problem document still has to produce a refusal, so an
    // unusable one degrades to `unknown` rather than throwing here.
    const problem =
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    throw new ServerRefusal(
      String(problem['code'] ?? 'unknown'),
      response.status,
      problem
    );
  }

  return parsed;
}

/**
 * PUT the ciphertext to storage under a signed URL.
 *
 * Shared by publish and republish because the leg is identical and its
 * details are load-bearing: the grant signed this exact length, so it is
 * sent explicitly rather than left to whatever the runtime infers from the
 * body.
 */
export async function putContainer(
  deps: PublishDeps,
  relicId: string,
  uploadUrl: string,
  container: Uint8Array
): Promise<void> {
  let upload: { readonly status: number };
  try {
    upload = await deps.upload(
      uploadUrl,
      { 'content-length': String(container.length) },
      container
    );
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new PublishError('upload_failed', 'could not upload ciphertext', {
      relic_id: relicId,
      cause:
        uploadUrl.length > 0
          ? cause.split(uploadUrl).join('[signed upload URL]')
          : cause,
    });
  }
  if (upload.status < 200 || upload.status >= 300) {
    throw new PublishError(
      'upload_failed',
      `upload returned ${upload.status}`,
      {
        relic_id: relicId,
        status: upload.status,
      }
    );
  }
}

/**
 * Report a finished upload, so the server has a true publish timestamp.
 *
 * An optimization, never a requirement: the confirmation is the message
 * that gets lost, which is why the client owns the ID and the key before
 * anything leaves the machine. The first mint anchors the timestamp if
 * this call disappears.
 */
export async function reportComplete(
  deps: PublishDeps,
  relicId: string
): Promise<Record<string, unknown> | undefined> {
  try {
    return await postJson(
      deps,
      `${deps.serviceOrigin}/api/relics/${relicId}/complete`,
      {}
    );
  } catch {
    // Deliberately swallowed. The object is uploaded and the link is valid.
    return undefined;
  }
}
