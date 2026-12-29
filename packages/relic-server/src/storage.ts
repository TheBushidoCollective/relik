/**
 * Object storage, behind an interface.
 *
 * The app server is structurally not in either data path: the publishing
 * client PUTs ciphertext straight to storage under a signed grant, and the
 * recipient GETs it straight from storage under a signed URL. That is what
 * upgrades the zero-knowledge claim from "we promise" to "we structurally
 * cannot" (`preconditions.md` section 4).
 *
 * What the server does hold is bucket-mutating credentials, because
 * delete-by-ID is a v1 abuse control.
 */
import { createHash } from 'node:crypto';
import { Crc32c } from '@relic/format';

export interface SignedUpload {
  readonly url: string;
  readonly method: 'PUT';
  /**
   * Headers the signature pins. A client cannot alter or add a signed header
   * without invalidating the signature.
   *
   * No `x-goog-meta-*` appears here. `docs/decisions.md` item 6: nothing needs
   * custom object metadata, and `format.md` 3.2 bars anything
   * content-descriptive from living in it anyway.
   */
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: number;
  /**
   * The exact object length the signature pins.
   *
   * Not a ceiling. `Content-Length` is ignored on a signed PUT unless it is
   * one of the signed headers, and once signed it must match exactly, so
   * there is no such thing as signing an upper bound.
   */
  readonly contentLength: number;
}

export interface ObjectStat {
  readonly length: number;
  /**
   * Base64 CRC32C, read from non-editable metadata GCS computes itself.
   *
   * Its only job is separating transport corruption from everything else,
   * which matters because a tag failure is otherwise indistinguishable from a
   * wrong key. It removes one branch and cannot remove the others. It is 32
   * bits and is never used as the abuse blocklist hash.
   */
  readonly crc32c: string;
  readonly generation?: string | undefined;
}

export interface ObjectStorage {
  /** `createOnly` pins the grant to a key that holds nothing yet. */
  signUpload(
    relicId: string,
    contentLength: number,
    validitySeconds: number,
    now: number,
    customTime?: number,
    createOnly?: boolean
  ): Promise<SignedUpload>;
  /** `generation` binds the grant to those exact bytes. */
  signDownload(
    relicId: string,
    validitySeconds: number,
    now: number,
    generation?: string
  ): Promise<{ url: string; expiresAt: number }>;
  stat(relicId: string): Promise<ObjectStat | undefined>;
  delete(relicId: string): Promise<void>;
  /**
   * Sets the object's customTime, the date the lifecycle rule counts from
   * (decision 7: a private ciphertext erases one day after its relic expires).
   * Fails when the object does not exist yet, as the bucket does.
   */
  setCustomTime(relicId: string, customTime: number): Promise<void>;
  /** Streaming sha256 hex of the object at that key; undefined iff absent; throws on other errors. */
  digest(relicId: string): Promise<string | undefined>;
}

/** In-memory storage, for tests and local development. */
export class MemoryStorage implements ObjectStorage {
  private readonly objects = new Map<
    string,
    { bytes: Uint8Array; crc32c: string; generation: string }
  >();
  private nextGeneration = 1;
  private readonly uploads = new Map<
    string,
    { maxBytes: number; customTime?: number }
  >();
  private readonly pendingCustomTimes = new Map<string, number>();

  private readonly customTimes = new Map<string, number>();
  constructor(private readonly origin = 'https://storage.invalid') {}

  async signUpload(
    relicId: string,
    contentLength: number,
    validitySeconds: number,
    now: number,
    customTime?: number,
    createOnly?: boolean
  ): Promise<SignedUpload> {
    const token = `${relicId}.${now}`;
    this.uploads.set(token, {
      maxBytes: contentLength,
      ...(customTime === undefined ? {} : { customTime }),
    });
    if (customTime !== undefined)
      this.pendingCustomTimes.set(relicId, customTime);
    return {
      url: `${this.origin}/upload/${relicId}?token=${token}`,
      method: 'PUT',
      headers: {
        'content-length': String(contentLength),
        ...(customTime === undefined
          ? {}
          : { 'x-goog-custom-time': new Date(customTime).toISOString() }),
        ...(createOnly ? { 'x-goog-if-generation-match': '0' } : {}),
      },
      expiresAt: now + validitySeconds * 1000,
      contentLength,
    };
  }

  async signDownload(
    relicId: string,
    validitySeconds: number,
    now: number,
    generation?: string
  ): Promise<{ url: string; expiresAt: number }> {
    const expiresAt = now + validitySeconds * 1000;
    const bound = generation === undefined ? '' : `&generation=${generation}`;
    return {
      url: `${this.origin}/o/${relicId}?expires=${expiresAt}${bound}`,
      expiresAt,
    };
  }

  async stat(relicId: string): Promise<ObjectStat | undefined> {
    const object = this.objects.get(relicId);
    if (object === undefined) return undefined;
    const { bytes, crc32c, generation } = object;
    return { length: bytes.length, crc32c, generation };
  }

  async read(relicId: string): Promise<Uint8Array | undefined> {
    return this.objects.get(relicId)?.bytes;
  }

  async setCustomTime(relicId: string, customTime: number): Promise<void> {
    if (!this.objects.has(relicId)) {
      throw new Error(`no object to set a customTime on: ${relicId}`);
    }
    const existing = this.customTimes.get(relicId);
    this.customTimes.set(relicId, Math.max(existing ?? customTime, customTime));
  }

  /** The customTime an object carries, as the lifecycle rule will read it. */
  customTimeOf(relicId: string): number | undefined {
    return this.customTimes.get(relicId);
  }

  async delete(relicId: string): Promise<void> {
    this.objects.delete(relicId);
  }

  async digest(relicId: string): Promise<string | undefined> {
    const object = await this.stat(relicId);
    if (object === undefined) return undefined;
    const bytes = this.objects.get(relicId)?.bytes;
    if (bytes === undefined) return undefined;
    const hash = createHash('sha256');
    let bytesHashed = 0;
    hash.update(bytes);
    bytesHashed += bytes.byteLength;
    if (bytesHashed !== object.length) {
      throw new Error(
        `digest length mismatch: stat=${object.length}, hashed=${bytesHashed}`
      );
    }
    return hash.digest('hex');
  }
  /** Test seam: stand in for the client's direct-to-storage PUT. Treat bytes as immutable. */
  put(relicId: string, bytes: Uint8Array): void {
    const customTime = this.pendingCustomTimes.get(relicId);
    if (customTime !== undefined) this.customTimes.set(relicId, customTime);
    this.objects.set(relicId, {
      bytes,
      crc32c: new Crc32c().update(bytes).base64(),
      generation: String(this.nextGeneration++),
    });
  }
}
