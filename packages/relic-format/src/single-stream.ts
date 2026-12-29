/**
 * Encrypt one file as records, without ever holding its content or its
 * ciphertext as one array. The output is byte-identical to `encryptRelic` over
 * the same content, key and salt.
 */

import { encodeEnvelope } from './envelope.ts';
import { ContentTooLargeError, MalformedContainerError } from './errors.ts';
import { FORMAT_VERSION } from './fragment.ts';
import { PLAINTEXT_CAP_BYTES } from './limits.ts';
import {
  deriveKeys,
  encodeHeader,
  encryptRecord,
  RECORD_SIZE,
  recordCapacity,
  SALT_BYTES,
} from './rfc8188.ts';

export interface EncryptRelicStreamInput {
  /** The exact plaintext length. A source yielding any other length fails. */
  readonly size: number;
  /** The content, in order. Chunk boundaries do not affect the output. */
  readonly chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  readonly filename: string;
  readonly mimetype: string;
  readonly key: Uint8Array;
  readonly rs?: number;
  /** Test seam. Production always draws from the platform CSPRNG. */
  readonly salt?: Uint8Array;
}

export function encryptRelicStream(
  input: EncryptRelicStreamInput
): ReadableStream<Uint8Array> {
  const { size } = input;
  if (!Number.isSafeInteger(size) || size < 0 || size > PLAINTEXT_CAP_BYTES) {
    throw new ContentTooLargeError(size, PLAINTEXT_CAP_BYTES);
  }
  const rs = input.rs ?? RECORD_SIZE;
  const capacity = recordCapacity(rs);
  const envelopeBytes = encodeEnvelope({
    version: FORMAT_VERSION,
    entries: [
      {
        filename: input.filename,
        mimetype: input.mimetype,
        offset: 0,
        length: size,
      },
    ],
  });
  if (envelopeBytes.length > capacity) {
    throw new MalformedContainerError(
      `envelope header is ${envelopeBytes.length} bytes, over the ` +
        `${capacity} a record can carry`
    );
  }
  const salt = input.salt ?? crypto.getRandomValues(new Uint8Array(SALT_BYTES));

  async function* records(): AsyncGenerator<Uint8Array> {
    const keys = await deriveKeys(input.key, salt);
    yield encodeHeader(salt, rs);
    yield await encryptRecord(
      keys,
      0,
      envelopeBytes,
      size === 0,
      size === 0 ? envelopeBytes.length : capacity
    );
    // One record buffer: `encryptRecord` copies before it encrypts.
    const buffer = new Uint8Array(Math.min(capacity, size));
    let filled = 0;
    let seen = 0;
    let sequence = 1;
    for await (const chunk of input.chunks) {
      if (!(chunk instanceof Uint8Array)) {
        throw new MalformedContainerError('source yielded a non-byte chunk');
      }
      seen += chunk.length;
      if (seen > size) break;
      let offset = 0;
      while (offset < chunk.length) {
        if (filled === buffer.length) {
          yield await encryptRecord(keys, sequence++, buffer, false);
          filled = 0;
        }
        const take = Math.min(buffer.length - filled, chunk.length - offset);
        buffer.set(chunk.subarray(offset, offset + take), filled);
        offset += take;
        filled += take;
      }
    }
    if (seen !== size) {
      throw new MalformedContainerError(
        `source length does not match the declared ${size} bytes`
      );
    }
    if (size > 0) {
      yield await encryptRecord(
        keys,
        sequence,
        buffer.subarray(0, filled),
        true
      );
    }
  }

  const iterator = records();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return(undefined);
    },
  });
}
