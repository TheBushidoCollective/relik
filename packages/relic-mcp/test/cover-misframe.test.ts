import { describe, expect, test } from 'bun:test';
import { deflateSync } from 'node:zlib';
import { crc32 } from '@relic/format/cover';
import { findMisframedCover } from '../src/cover/misframe.ts';

const W = 1200;
const H = 630;

type Rgb = readonly [number, number, number];

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/**
 * An RGB PNG whose pixel at (x, y) is paint(x, y). Rows are stored unfiltered
 * (0), or with the Sub filter (1) or the Up filter (2), as Chrome's encoder does.
 */
function png(paint: (x: number, y: number) => Rgb, filter = 0): Uint8Array {
  const raw = new Uint8Array(H * (1 + W * 3));
  for (let y = 0; y < H; y++) {
    const row = y * (1 + W * 3);
    raw[row] = filter;
    for (let x = 0; x < W; x++) {
      const px = paint(x, y);
      const left = x > 0 ? paint(x - 1, y) : ([0, 0, 0] as Rgb);
      const up = y > 0 ? paint(x, y - 1) : ([0, 0, 0] as Rgb);
      for (let k = 0; k < 3; k++) {
        const base = filter === 1 ? left[k] : filter === 2 ? up[k] : 0;
        raw[row + 1 + x * 3 + k] = ((px[k] ?? 0) - (base ?? 0)) & 0xff;
      }
    }
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, W);
  view.setUint32(4, H);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const WHITE: Rgb = [255, 255, 255];
const DARK: Rgb = [22, 27, 34];
const INK: Rgb = [230, 237, 243];

describe('findMisframedCover', () => {
  test('flags a card painted into the top-left quarter of a white canvas', () => {
    const bad = png((x, y) => (x < W / 2 && y < H / 2 ? DARK : WHITE));
    expect(findMisframedCover(bad)).toContain('top-left 600x315');
  });

  test('flags it whatever the surrounding flat colour is', () => {
    const bad = png((x, y) => (x < W / 2 && y < H / 2 ? WHITE : DARK));
    expect(findMisframedCover(bad)).toBeDefined();
  });

  test('flags a white page whose header and text were cut off at the quarter boundary', () => {
    const bad = png((x, y) => {
      if (x >= W / 2 || y >= H / 2) return WHITE;
      if (y < 60) return DARK;
      return x > 40 && x < 300 && y > 200 && y < 315 ? INK : WHITE;
    });
    expect(findMisframedCover(bad)).toBeDefined();
  });

  test('flags a white page whose only ink is a bar along the cut-off bottom', () => {
    const bad = png((x, y) => (x < W / 2 && y === H / 2 - 1 ? DARK : WHITE));
    expect(findMisframedCover(bad)).toBeDefined();
  });

  test('flags a card with content in it, so long as its inner edges are hard', () => {
    const bad = png((x, y) => {
      if (x >= W / 2 || y >= H / 2) return WHITE;
      return x > 40 && x < 300 && y > 40 && y < 60 ? INK : DARK;
    });
    expect(findMisframedCover(bad)).toBeDefined();
  });

  test('reads PNGs that use the Sub and Up row filters', () => {
    const paint = (x: number, y: number): Rgb =>
      x < W / 2 && y < H / 2 ? DARK : WHITE;
    expect(findMisframedCover(png(paint, 1))).toBeDefined();
    expect(findMisframedCover(png(paint, 2))).toBeDefined();
    expect(findMisframedCover(png(() => DARK, 1))).toBeUndefined();
  });

  test('flags a cut-off page with a one-pixel border line running past the boundary', () => {
    const bad = png((x, y) => {
      if (y === H / 2 && x > 10 && x < W / 2 - 10) return DARK;
      return x < W / 2 && y < H / 2 ? DARK : WHITE;
    });
    expect(findMisframedCover(bad)).toBeDefined();
  });

  test('passes a page whose heading runs a little way into the top-right quarter', () => {
    const ok = png((x, y) => {
      if (y > 120 && y < 175 && x > 64 && x < 645) return INK;
      return WHITE;
    });
    expect(findMisframedCover(ok)).toBeUndefined();
  });

  test('passes a page with real content spread across the other quarters', () => {
    const ok = png((x, y) => {
      if (x < W / 2 && y < H / 2) return DARK;
      return y > H / 2 + 50 && y < H / 2 + 150 && x > 100 ? INK : WHITE;
    });
    expect(findMisframedCover(ok)).toBeUndefined();
  });

  test('passes a page that fills the canvas', () => {
    expect(findMisframedCover(png(() => DARK))).toBeUndefined();
  });

  test('passes a plain white page', () => {
    expect(findMisframedCover(png(() => WHITE))).toBeUndefined();
  });

  test('passes a white page with text near the top-left corner', () => {
    const ok = png((x, y) =>
      x > 40 && x < 400 && y > 40 && y < 70 ? INK : WHITE
    );
    expect(findMisframedCover(ok)).toBeUndefined();
  });

  test('passes a page with a header band across the top and nothing else', () => {
    const ok = png((_, y) => (y < H / 2 ? DARK : WHITE));
    expect(findMisframedCover(ok)).toBeUndefined();
  });

  test('passes a two-colour page whose right and bottom are not flat', () => {
    const ok = png((x, y) => {
      if (x < W / 2 && y < H / 2) return DARK;
      return (x + y) % 2 === 0 ? WHITE : INK;
    });
    expect(findMisframedCover(ok)).toBeUndefined();
  });

  test('cannot judge, and so passes, something that is not an 8-bit RGB PNG', () => {
    expect(findMisframedCover(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))).toBe(
      undefined
    );
    expect(findMisframedCover(new Uint8Array(0))).toBeUndefined();
  });
});
