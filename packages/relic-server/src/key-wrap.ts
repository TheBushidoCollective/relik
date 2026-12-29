/**
 * Wrapping the content key of a public copy.
 *
 * The key is the one secret this service holds that opens content. It is only
 * ever stored wrapped, and the wrap is bound to the copy it belongs to, so a
 * wrapped key moved to another row does not open.
 */

export interface KeyWrapper {
  /** Returns the wrapped key in base64. */
  wrap(key: Uint8Array, aad: Uint8Array): Promise<string>;
  unwrap(wrapped: string, aad: Uint8Array): Promise<Uint8Array>;
}

const AAD_LABEL = 'relic/public-copy-key/v1';

/** `relic/public-copy-key/v1 || 0x00 || copyId || u32be(1)`. */
export function publicCopyKeyAad(copyId: string): Uint8Array {
  const head = new TextEncoder().encode(`${AAD_LABEL}\0${copyId}`);
  const out = new Uint8Array(head.length + 4);
  out.set(head);
  new DataView(out.buffer).setUint32(head.length, 1, false);
  return out;
}

export interface KmsKeyWrapperOptions {
  /** `projects/{p}/locations/{l}/keyRings/{r}/cryptoKeys/{k}`, no version. */
  readonly keyName: string;
  readonly getAccessToken: () => Promise<string>;
  readonly fetch?: typeof globalThis.fetch;
}

export function kmsKeyWrapper(options: KmsKeyWrapperOptions): KeyWrapper {
  const doFetch = options.fetch ?? globalThis.fetch;

  async function call(
    method: 'encrypt' | 'decrypt',
    body: Record<string, string>,
    field: 'ciphertext' | 'plaintext'
  ): Promise<string> {
    const response = await doFetch(
      `https://cloudkms.googleapis.com/v1/${options.keyName}:${method}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await options.getAccessToken()}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      }
    );
    if (!response.ok) {
      throw new Error(`kms ${method} returned ${response.status}`);
    }
    const result: unknown = await response.json();
    const value: unknown =
      typeof result === 'object' && result !== null
        ? Reflect.get(result, field)
        : undefined;
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`kms ${method} returned no ${field}`);
    }
    return value;
  }

  return {
    wrap(key, aad) {
      return call(
        'encrypt',
        {
          plaintext: Buffer.from(key).toString('base64'),
          additionalAuthenticatedData: Buffer.from(aad).toString('base64'),
        },
        'ciphertext'
      );
    },
    async unwrap(wrapped, aad) {
      const plaintext = await call(
        'decrypt',
        {
          ciphertext: wrapped,
          additionalAuthenticatedData: Buffer.from(aad).toString('base64'),
        },
        'plaintext'
      );
      return new Uint8Array(Buffer.from(plaintext, 'base64'));
    },
  };
}

/**
 * A random in-process AES-GCM key, for tests and local development. Every
 * wrap dies with the process.
 */
export function memoryKeyWrapper(): KeyWrapper {
  const master = crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  ) as Promise<CryptoKey>;
  return {
    async wrap(key, aad) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: aad as BufferSource },
        await master,
        key as BufferSource
      );
      return Buffer.concat([iv, new Uint8Array(sealed)]).toString('base64');
    },
    async unwrap(wrapped, aad) {
      const bytes = new Uint8Array(Buffer.from(wrapped, 'base64'));
      return new Uint8Array(
        await crypto.subtle.decrypt(
          {
            name: 'AES-GCM',
            iv: bytes.subarray(0, 12),
            additionalData: aad as BufferSource,
          },
          await master,
          bytes.subarray(12)
        )
      );
    },
  };
}
