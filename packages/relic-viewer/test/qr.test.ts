import { createHash } from 'node:crypto';
import { expect, test } from 'bun:test';
import { encodeQr, formatBits, qrPath, reedSolomon } from '../src/qr.ts';

test('format bits for level M match the table in ISO/IEC 18004', () => {
  expect([0, 1, 2, 3, 4, 5, 6, 7].map(formatBits)).toEqual([
    0b101010000010010, 0b101000100100101, 0b101111001111100, 0b101101101001011,
    0b100010111111001, 0b100000011001110, 0b100111110010111, 0b100101010100000,
  ]);
});

test('Reed-Solomon matches the published 1-M "HELLO WORLD" block', () => {
  const data = new Uint8Array([
    32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17,
  ]);
  expect([...reedSolomon(data, 10)]).toEqual([
    196, 35, 39, 119, 235, 215, 231, 226, 93, 23,
  ]);
});

test('takes the smallest version that holds the bytes, up to 213', () => {
  expect(encodeQr('a'.repeat(14)).version).toBe(1);
  expect(encodeQr('a'.repeat(15)).version).toBe(2);
  expect(encodeQr('a'.repeat(213)).version).toBe(10);
  expect(encodeQr('a'.repeat(213)).size).toBe(57);
  // Bytes, not characters.
  expect(encodeQr('\u00e9'.repeat(8)).version).toBe(2);
  expect(() => encodeQr('a'.repeat(214))).toThrow(RangeError);
});

test('an approval link draws the same code', () => {
  // Recorded from a matrix that Chrome's BarcodeDetector decoded back to
  // exactly this text. A change here needs decoding again.
  const code = encodeQr(
    'https://relik.link/authorize-browser#a=k3vtn8xq0r5mwy2hfd7cjb4ase.7qk4m2xd9rte4hwn6pzcvb3j8ygk5dfs'
  );
  expect([code.version, code.mask]).toEqual([6, 7]);
  expect(createHash('sha256').update(qrPath(code)).digest('hex')).toBe(
    '2a09703997d45d98a915be7997bf68099e7c65051c23ec5f9a07b50b7f9e5e11'
  );
});
