import { describe, expect, test } from 'bun:test';
import {
  isSigningFrameAnchor,
  isSigningFrameEvent,
  isSigningFrameMessage,
  isSigningParentEvent,
  isSigningParentMessage,
} from '../src/signing/frame-protocol.ts';
import {
  resolveDocxSigningBox,
  selectDocxAnchorBlock,
} from '../src/signing/docx-layer.ts';

const hash = 'a'.repeat(64);
const anchor = { block: 4, offset: -0.125, sha256: hash };
const rect = { x: 0.1, y: 0.6, w: 0.3, h: 0.1 };
const box = {
  index: 0,
  signer: 0,
  page: 1,
  rect,
  anchor,
  state: 'mine',
} as const;
const layer = {
  type: 'relic:signing-layer',
  generation: 7,
  editable: true,
  signer: 0,
  boxes: [box],
};

describe('DOCX signing protocol', () => {
  test('accepts signed marks only in a signed box, and bounds all mark data', () => {
    for (const generation of [
      undefined,
      -1,
      1.5,
      Number.NaN,
      Number.MAX_SAFE_INTEGER + 1,
    ])
      expect(isSigningParentMessage({ ...layer, generation })).toBe(false);
    expect(isSigningParentMessage({ ...layer, generation: 0 })).toBe(true);
    expect(isSigningParentMessage(layer)).toBe(true);
    const mark = { name: 'Alice', strokes: [[0, 0.5, 1, 1]] };
    const signed = {
      ...box,
      state: 'signed',
      mark,
      caption: 'alice@example.com · 2026-12-02 10:00 UTC',
    };
    expect(isSigningParentMessage({ ...layer, boxes: [signed] })).toBe(true);
    for (const bad of [
      { ...signed, state: 'unverified' },
      { ...signed, state: 'withheld' },
      { ...signed, mark: { name: '', strokes: null } },
      { ...signed, mark: { name: 'A\u202e', strokes: null } },
      { ...signed, mark: { name: 'Alice', strokes: [[0, Number.NaN]] } },
      { ...signed, mark: { name: 'Alice', strokes: [[0, 1.001]] } },
      { ...signed, mark: { name: 'Alice', strokes: [[0, 0.1234]] } },
      { ...signed, mark: { name: 'Alice', strokes: [[]] } },
      {
        ...signed,
        mark: {
          name: 'Alice',
          strokes: Array.from({ length: 65 }, () => [0, 0]),
        },
      },
      { ...signed, mark: { name: 'Alice', strokes: [Array(4098).fill(0)] } },
      { ...signed, caption: 'bad\ncaption' },
    ])
      expect(isSigningParentMessage({ ...layer, boxes: [bad] })).toBe(false);
  });

  test('bounds indices, pages, rectangles, anchors and signer counts', () => {
    expect(isSigningFrameAnchor(anchor)).toBe(true);
    for (const bad of [
      { ...anchor, block: -1 },
      { ...anchor, block: 50_000 },
      { ...anchor, offset: 1.001 },
      { ...anchor, offset: 0.0001 },
      { ...anchor, sha256: 'A'.repeat(64) },
      { ...anchor, sha256: 'a'.repeat(63) },
    ])
      expect(isSigningFrameAnchor(bad)).toBe(false);
    for (const bad of [
      { ...box, index: 1 },
      { ...box, signer: 20 },
      { ...box, page: 0 },
      { ...box, page: 10_001 },
      { ...box, rect: { ...rect, w: 0 } },
      { ...box, rect: { ...rect, x: Number.NaN } },
      { ...box, rect: { ...rect, x: 0.9 } },
      { ...box, anchor: { ...anchor, sha256: 'A'.repeat(64) } },
    ])
      expect(isSigningParentMessage({ ...layer, boxes: [bad] })).toBe(false);
    const tooMany = Array.from({ length: 21 }, (_, index) => ({
      ...box,
      index,
    }));
    expect(isSigningParentMessage({ ...layer, boxes: tooMany })).toBe(false);
    expect(isSigningParentMessage({ ...layer, boxes: [box, { ...box }] })).toBe(
      false
    );
  });

  test('bounds placement epochs without changing the print protocol', () => {
    const placed = {
      type: 'relic:signing-placed',
      results: [{ index: 0, page: 1, anchored: true }],
    };
    expect(isSigningParentMessage(layer)).toBe(true);
    expect(isSigningFrameMessage(placed, 1, 1)).toBe(true);
    for (const placementEpoch of [
      -1,
      0.5,
      Number.NaN,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(isSigningParentMessage({ ...layer, placementEpoch })).toBe(false);
      expect(isSigningFrameMessage({ ...placed, placementEpoch }, 1, 1)).toBe(
        false
      );
    }
    expect(isSigningParentMessage({ ...layer, placementEpoch: 7 })).toBe(true);
    expect(isSigningFrameMessage({ ...placed, placementEpoch: 7 }, 1, 1)).toBe(
      true
    );
  });

  test('checks channel readiness, current page and box bounds', () => {
    const pageMessage = { type: 'relic:document-pages', count: 3, current: 2 };
    // MessagePort events have no Window source.
    const event = { source: null, data: pageMessage } as MessageEvent<unknown>;
    expect(isSigningFrameEvent(event, true, 0, 0)).toBe(true);
    expect(isSigningFrameEvent(event, false, 0, 0)).toBe(false);
    expect(
      isSigningParentEvent(
        { source: null, data: layer } as MessageEvent<unknown>,
        true
      )
    ).toBe(true);
    expect(
      isSigningParentEvent(
        { source: null, data: layer } as MessageEvent<unknown>,
        false
      )
    ).toBe(false);
    expect(isSigningFrameMessage({ ...pageMessage, current: 4 }, 0, 0)).toBe(
      false
    );
    expect(
      isSigningFrameMessage(
        { type: 'relic:signing-box-activate', index: 1 },
        3,
        1
      )
    ).toBe(false);
    expect(
      isSigningFrameMessage(
        {
          type: 'relic:signing-box-drawn',
          generation: 7,
          signer: 0,
          page: 4,
          rect,
          anchor,
        },
        3,
        1
      )
    ).toBe(false);
    expect(
      isSigningFrameMessage(
        {
          type: 'relic:signing-box-drawn',
          generation: 7,
          signer: 0,
          page: 1,
          rect,
          anchor,
        },
        3,
        1
      )
    ).toBe(true);
    expect(
      isSigningFrameMessage(
        {
          type: 'relic:signing-box-changed',
          generation: 7,
          index: 0,
          removed: true,
        },
        3,
        1
      )
    ).toBe(true);
    expect(
      isSigningFrameMessage(
        {
          type: 'relic:signing-box-changed',
          generation: 7,
          index: 0,
          removed: true,
          page: 1,
        },
        3,
        1
      )
    ).toBe(false);
  });

  test('requires a valid revision and drawn signer on authoring replies', () => {
    const drawn = {
      type: 'relic:signing-box-drawn',
      generation: 0,
      signer: 0,
      page: 1,
      rect,
      anchor,
    };
    const changed = {
      type: 'relic:signing-box-changed',
      generation: 0,
      index: 0,
      page: 1,
      rect,
      anchor,
    };
    const removed = {
      type: 'relic:signing-box-changed',
      generation: 0,
      index: 0,
      removed: true,
    };
    for (const message of [drawn, changed, removed]) {
      expect(isSigningFrameMessage(message, 2, 1)).toBe(true);
      for (const generation of [
        undefined,
        -1,
        0.5,
        Number.NaN,
        Number.MAX_SAFE_INTEGER + 1,
      ])
        expect(isSigningFrameMessage({ ...message, generation }, 2, 1)).toBe(
          false
        );
    }
    for (const signer of [undefined, -1, 20, 0.5])
      expect(isSigningFrameMessage({ ...drawn, signer }, 2, 1)).toBe(false);
  });

  test('reports unconfirmed and unresolvable placements without losing a box', () => {
    expect(
      isSigningFrameMessage(
        {
          type: 'relic:signing-placed',
          results: [{ index: 0, page: 2, anchored: true }],
        },
        2,
        1
      )
    ).toBe(true);
    expect(
      isSigningFrameMessage(
        {
          type: 'relic:signing-placed',
          results: [{ index: 0, page: 1, anchored: false }],
        },
        2,
        1
      )
    ).toBe(true);
    expect(
      isSigningFrameMessage(
        {
          type: 'relic:signing-placed',
          results: [{ index: 0, page: null, anchored: false }],
        },
        2,
        1
      )
    ).toBe(true);
    expect(
      isSigningFrameMessage(
        {
          type: 'relic:signing-placed',
          results: [{ index: 0, page: null, anchored: true }],
        },
        2,
        1
      )
    ).toBe(false);
    expect(
      isSigningFrameMessage({ type: 'relic:signing-placed', results: [] }, 2, 1)
    ).toBe(false);
    expect(
      isSigningFrameMessage(
        {
          type: 'relic:signing-placed',
          results: [{ index: 0, page: 3, anchored: false }],
        },
        2,
        1
      )
    ).toBe(false);
  });

  test('rejects the legacy print message', () => {
    expect(
      isSigningParentMessage({ type: 'relic:print', summary: 'Signed\nAlice' })
    ).toBe(false);
  });
});

describe('DOCX anchor positioning', () => {
  test('prefers an overlapping preceding block and falls back to the first block', () => {
    const blocks = [
      { index: 0, top: 0.1, left: 0.1, right: 0.4 },
      { index: 1, top: 0.5, left: 0.6, right: 0.9 },
      { index: 2, top: 0.8, left: 0.1, right: 0.4 },
    ];
    expect(selectDocxAnchorBlock(rect, blocks)?.index).toBe(0);
    expect(selectDocxAnchorBlock({ ...rect, x: 0.6 }, blocks)?.index).toBe(1);
    expect(
      selectDocxAnchorBlock({ ...rect, x: 0.45, w: 0.1 }, blocks)?.index
    ).toBe(1);
    expect(selectDocxAnchorBlock({ ...rect, y: 0 }, blocks)?.index).toBe(0);
    expect(selectDocxAnchorBlock(rect, [])).toBeUndefined();
  });

  test('confirms only matching anchors within the page tolerance', () => {
    const resolved = resolveDocxSigningBox(
      box,
      { page: 2, top: 0.8, sha256: hash },
      2
    );
    expect(resolved.page).toBe(2);
    expect(resolved.anchored).toBe(true);
    expect(resolved.rect.y).toBeCloseTo(0.675, 5);

    for (const top of [-0.0009, 0.9009]) {
      const result = resolveDocxSigningBox(
        { ...box, anchor: { ...anchor, offset: 0 } },
        { page: 2, top, sha256: hash },
        2
      );
      expect(result.page).toBe(2);
      expect(result.anchored).toBe(true);
      expect(result.rect.y).toBeCloseTo(Math.max(0, Math.min(0.9, top)), 5);
    }
    for (const top of [-0.0011, 0.9011, 1.9]) {
      const result = resolveDocxSigningBox(
        { ...box, anchor: { ...anchor, offset: 0 } },
        { page: 2, top, sha256: hash },
        2
      );
      expect(result.page).toBe(2);
      expect(result.anchored).toBe(false);
      expect(result.rect.y).toBeCloseTo(Math.max(0, Math.min(0.9, top)), 5);
    }
  });

  test('hash mismatch uses only an explicitly approximate fallback', () => {
    expect(
      resolveDocxSigningBox(
        box,
        { page: 2, top: 0.4, sha256: 'b'.repeat(64) },
        2
      )
    ).toEqual({ page: 1, rect, anchored: false });
    expect(resolveDocxSigningBox({ ...box, page: 3 }, undefined, 2)).toEqual({
      page: null,
      rect,
      anchored: false,
    });
    expect(resolveDocxSigningBox({ page: 1, rect }, undefined, 2)).toEqual({
      page: 1,
      rect,
      anchored: false,
    });
  });
});
