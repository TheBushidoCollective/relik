import { describe, expect, test } from 'bun:test';
import { encryptRelic, openRelic } from '../src/container.ts';
import { recordCapacity, RECORD_SIZE } from '../src/rfc8188.ts';
import { encryptRelicStream } from '../src/single-stream.ts';

const KEY = new Uint8Array(16).fill(7);
const SALT = new Uint8Array(16).fill(9);
const META = { filename: 'notes.md', mimetype: 'text/markdown' };

/** Content whose bytes differ across record boundaries. */
function content(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (i * 31 + (i >>> 8)) & 0xff);
}

/** The same bytes in uneven pieces, including empty ones. */
async function* pieces(bytes: Uint8Array, size: number) {
  yield new Uint8Array();
  for (let at = 0; at < bytes.length; at += size) {
    yield bytes.subarray(at, at + size);
  }
}

async function collect(
  stream: ReadableStream<Uint8Array>
): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe('encryptRelicStream', () => {
  const capacity = recordCapacity(RECORD_SIZE);
  for (const length of [
    0,
    1,
    capacity - 1,
    capacity,
    capacity + 1,
    capacity * 3,
  ]) {
    test(`matches encryptRelic for ${length} bytes`, async () => {
      const plain = content(length);
      const whole = await encryptRelic({
        content: plain,
        key: KEY,
        salt: SALT,
        ...META,
      });
      const streamed = await collect(
        encryptRelicStream({
          size: length,
          chunks: pieces(plain, 10_007),
          key: KEY,
          salt: SALT,
          ...META,
        })
      );
      expect(Buffer.from(streamed).equals(Buffer.from(whole))).toBe(true);
      expect((await openRelic(streamed, KEY)).content).toEqual(plain);
    });
  }

  for (const [name, declared] of [
    ['shorter', 101],
    ['longer', 99],
  ] as const) {
    test(`fails when the source is ${name} than declared`, async () => {
      const stream = encryptRelicStream({
        size: declared,
        chunks: [content(100)],
        key: KEY,
        ...META,
      });
      await expect(collect(stream)).rejects.toThrow('does not match');
    });
  }
});
