import { describe, expect, test } from 'bun:test';
import {
  confirmedDocxPrintPlacements,
  isDocxPrintRenderMessage,
} from '../src/signing/docx-print-protocol.ts';
import type { SigningFrameBox } from '../src/signing/frame-protocol.ts';
import { formatSignedAt } from '../src/signing/print-summary.ts';

const boxes: SigningFrameBox[] = [
  {
    index: 0,
    signer: 0,
    page: 1,
    rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.1 },
    anchor: { block: 0, offset: 0, sha256: 'a'.repeat(64) },
    state: 'signed',
    mark: { name: 'Signer', strokes: null },
  },
  {
    index: 1,
    signer: 1,
    page: 2,
    rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.1 },
    anchor: { block: 1, offset: 0.1, sha256: 'b'.repeat(64) },
    state: 'other',
  },
];

const summary = {
  version: 7,
  ciphertextSha256: 'a'.repeat(64),
  member: 'contracts/agreement.docx',
  signers: [
    { email: 'signer@example.test', state: 'signed', signedAt: 1767225600000 },
  ],
};

const render = {
  type: 'relic:docx-print-render',
  entries: [['word/document.xml', new Uint8Array([1, 2])]],
  layer: {
    type: 'relic:signing-layer',
    generation: 0,
    editable: false,
    signer: 0,
    boxes,
  },
  summary,
};

describe('DOCX print frame input', () => {
  test('admits DOCX entries and a read-only layer', () => {
    expect(isDocxPrintRenderMessage(render)).toBe(true);
  });

  test('refuses HTML, JSX, executable modules and editable layers', () => {
    expect(
      isDocxPrintRenderMessage({ type: 'relic:render', html: '<script />' })
    ).toBe(false);
    expect(
      isDocxPrintRenderMessage({ type: 'relic:render-jsx', code: 'alert(1)' })
    ).toBe(false);
    expect(isDocxPrintRenderMessage({ ...render, module: 'alert(1)' })).toBe(
      false
    );
    expect(
      isDocxPrintRenderMessage({
        ...render,
        layer: { ...render.layer, editable: true },
      })
    ).toBe(false);
  });

  test('rejects duplicate entries, non-bytes and invalid summaries', () => {
    expect(
      isDocxPrintRenderMessage({
        ...render,
        entries: [
          ['a', new Uint8Array()],
          ['a', new Uint8Array()],
        ],
      })
    ).toBe(false);
    expect(
      isDocxPrintRenderMessage({ ...render, entries: [['a', '<script>']] })
    ).toBe(false);
    expect(
      isDocxPrintRenderMessage({
        ...render,
        summary: { ...summary, member: 'x'.repeat(1_025) },
      })
    ).toBe(false);
    expect(isDocxPrintRenderMessage({ ...render, summary: 'Signatures' })).toBe(
      false
    );
    expect(
      isDocxPrintRenderMessage({
        ...render,
        layer: { ...render.layer, generation: 1 },
      })
    ).toBe(false);
  });

  test('requires a bounded structured summary with no ambiguous fields', () => {
    const accepts = (value: unknown) =>
      isDocxPrintRenderMessage({ ...render, summary: value });
    expect(accepts({ ...summary, member: null })).toBe(true);
    expect(
      accepts({
        ...summary,
        signers: [
          { email: 'signed@example.test', state: 'signed' },
          { email: 'withheld@example.test', state: 'withheld', signedAt: 1 },
          { email: 'unverified@example.test', state: 'unverified' },
          { email: 'unsigned@example.test', state: 'unsigned' },
        ],
      })
    ).toBe(true);
    expect(
      accepts({
        ...summary,
        signers: [{ email: 'signer@example.test', state: 'unknown' }],
      })
    ).toBe(false);
    expect(accepts({ ...summary, extra: true })).toBe(false);
    expect(accepts({ ...summary, version: 0 })).toBe(false);
    expect(accepts({ ...summary, version: 1.5 })).toBe(false);
    expect(accepts({ ...summary, ciphertextSha256: 'A'.repeat(64) })).toBe(
      false
    );
    expect(accepts({ ...summary, ciphertextSha256: 'a'.repeat(63) })).toBe(
      false
    );
    expect(accepts({ ...summary, signers: [] })).toBe(false);
    expect(accepts({ ...summary, signers: new Array(1) })).toBe(false);
    expect(
      accepts({ ...summary, signers: Array(21).fill(summary.signers[0]) })
    ).toBe(false);
    for (const email of [
      '',
      'a'.repeat(321),
      'é'.repeat(161),
      'a\nb',
      'a\u202eb',
    ]) {
      expect(
        accepts({ ...summary, signers: [{ email, state: 'signed' }] })
      ).toBe(false);
    }
    expect(
      accepts({
        ...summary,
        signers: [{ ...summary.signers[0], extra: true }],
      })
    ).toBe(false);
    for (const state of ['unverified', 'unsigned']) {
      expect(
        accepts({
          ...summary,
          signers: [{ email: 'signer@example.test', state, signedAt: 1 }],
        })
      ).toBe(false);
    }
    for (const signedAt of [
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1.5,
      9_000_000_000_000_000,
    ]) {
      expect(
        accepts({
          ...summary,
          signers: [
            { email: 'signer@example.test', state: 'signed', signedAt },
          ],
        })
      ).toBe(false);
    }
  });

  test('formats the verified signature timestamp in UTC', () => {
    expect(formatSignedAt(1767225600000)).toBe('2026-01-01 00:00 UTC');
  });

  test('does not accept a mark on an unverified signature', () => {
    expect(
      isDocxPrintRenderMessage({
        ...render,
        layer: {
          ...render.layer,
          boxes: [{ ...boxes[0], state: 'unverified' }],
        },
      })
    ).toBe(false);
  });
});

describe('DOCX print placement gate', () => {
  const confirmed = [
    { index: 0, page: 1, anchored: true },
    { index: 1, page: 2, anchored: true },
  ];
  test('accepts each requested box only at a confirmed anchor', () => {
    expect(confirmedDocxPrintPlacements(confirmed, 2, boxes)).toBe(true);
    expect(confirmedDocxPrintPlacements([], 1, [])).toBe(true);
  });
  test('rejects approximate or unresolved placements', () => {
    expect(
      confirmedDocxPrintPlacements(
        [{ ...confirmed[0], anchored: false }, confirmed[1]],
        2,
        boxes
      )
    ).toBe(false);
    expect(
      confirmedDocxPrintPlacements(
        [confirmed[0], { index: 1, page: null, anchored: false }],
        2,
        boxes
      )
    ).toBe(false);
    const withoutAnchor: SigningFrameBox = {
      index: 0,
      signer: 0,
      page: 1,
      rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.1 },
      state: 'other',
    };
    expect(
      confirmedDocxPrintPlacements(confirmed, 2, [withoutAnchor, boxes[1]!])
    ).toBe(false);
  });
  test('rejects omitted, repeated and unrelated box indices', () => {
    expect(confirmedDocxPrintPlacements([confirmed[0]], 2, boxes)).toBe(false);
    expect(
      confirmedDocxPrintPlacements([confirmed[0], confirmed[0]], 2, boxes)
    ).toBe(false);
    expect(
      confirmedDocxPrintPlacements(
        [confirmed[0], { index: 2, page: 2, anchored: true }],
        2,
        boxes
      )
    ).toBe(false);
  });
});
