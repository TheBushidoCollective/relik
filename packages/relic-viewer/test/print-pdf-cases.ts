import type { SigningBox } from '@relic/format/signing';
import { getDocument } from 'pdfjs-dist';
import {
  layoutCiphertextSha256,
  sealSigningLayout,
  type SigningCertificate,
  type SigningRequestJSON,
} from '@relic/format/signing';
import {
  attestationChallenge,
  encodeBase64url,
  parseStatement,
  signStatement,
  statementBytes,
} from '@relic/format/private';
import {
  buildCertificate,
  RELIC_ID,
  VERSION,
  type Built,
} from '../../relic-format/test/support/signing-builder.ts';
import {
  toBuffer,
  virtualPasskey,
} from '../../relic-format/test/support/virtual-passkey.ts';
import { contentFromBytes } from '../src/content.ts';
import type { SigningBoxAppearance } from '../src/signing/boxes.ts';
import { renderPdfPrint } from '../src/signing/print-pdf.ts';
import { mountSigning } from '../src/signing/controller.ts';
import type { ReadyView, ViewerDeps } from '../src/viewer.ts';

function fixture(): Uint8Array {
  const streams = [
    '1 0 0 rg 0 0 300 400 re f\n',
    '0 1 0 rg 0 0 240 360 re f\n',
    '0 0 1 rg 0 0 300 400 re f\n',
  ];
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /OpenAction 9 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R] /Count 3 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 4 0 R >>',
    `<< /Length ${streams[0]!.length} >>\nstream\n${streams[0]}endstream`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 360] /Rotate 90 /Contents 6 0 R >>',
    `<< /Length ${streams[1]!.length} >>\nstream\n${streams[1]}endstream`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 8 0 R >>',
    `<< /Length ${streams[2]!.length} >>\nstream\n${streams[2]}endstream`,
    '<< /S /JavaScript /JS <6170702e616c657274282273686f756c646e742072756e2229> >>',
  ];
  return makePdf(objects);
}

function makePdf(objects: readonly string[]): Uint8Array {
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets)
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

function annotationFixture(): Uint8Array {
  const hidden = '1 0 0 rg 0 0 60 60 re f\n';
  const visible = '0 1 0 rg 0 0 60 60 re f\n';
  return makePdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [4 0 R 5 0 R] >>',
    '<< /Type /Annot /Subtype /Square /Rect [20 20 80 80] /F 36 /AP << /N 6 0 R >> >>',
    '<< /Type /Annot /Subtype /Square /Rect [100 20 160 80] /F 4 /AP << /N 7 0 R >> >>',
    `<< /Type /XObject /Subtype /Form /BBox [0 0 60 60] /Resources << >> /Length ${hidden.length} >>\nstream\n${hidden}endstream`,
    `<< /Type /XObject /Subtype /Form /BBox [0 0 60 60] /Resources << >> /Length ${visible.length} >>\nstream\n${visible}endstream`,
  ]);
}

function pixelAt(
  image: CanvasImageSource,
  x: number,
  y: number
): Uint8ClampedArray {
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext('2d');
  check(context, 'canvas context missing');
  context.drawImage(image, x, y, 1, 1, 0, 0, 1, 1);
  return context.getImageData(0, 0, 1, 1).data;
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function close(actual: number, expected: number, message: string): void {
  check(
    Math.abs(actual - expected) < 1,
    `${message}: ${actual} != ${expected}`
  );
}

function pixel(image: HTMLImageElement): Uint8ClampedArray {
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext('2d');
  check(context, 'canvas context missing');
  context.drawImage(image, 0, 0, 1, 1);
  return context.getImageData(0, 0, 1, 1).data;
}

export async function printPdfCases(): Promise<void> {
  check(matchMedia('print').matches, 'test did not enable print media');
  const bytes = fixture();
  const boxes: SigningBox[] = [
    { signer: 0, page: 2, rect: { x: 0.25, y: 0.1, w: 0.5, h: 0.2 } },
    { signer: 1, page: 1, rect: { x: 0.1, y: 0.1, w: 0.3, h: 0.1 } },
    { signer: 2, page: 1, rect: { x: 0.5, y: 0.1, w: 0.3, h: 0.1 } },
    { signer: 3, page: 3, rect: { x: 0.1, y: 0.6, w: 0.3, h: 0.1 } },
    { signer: 4, page: 3, rect: { x: 0.5, y: 0.6, w: 0.3, h: 0.1 } },
  ];
  const malicious = { name: '<img src=x onerror=alert(1)>', strokes: null };
  const originalAlert = window.alert;
  let pdfAlerted = false;
  window.alert = () => {
    pdfAlerted = true;
  };
  const job = await renderPdfPrint({
    content: contentFromBytes(bytes),
    boxes,
    appearance(signer): SigningBoxAppearance | undefined {
      if (signer === 0)
        return {
          state: 'signed',
          mark: malicious,
          caption: 'signer@example.test · 2026-01-01 00:00 UTC',
        };
      if (signer === 4)
        return {
          state: 'signed',
          mark: { name: 'Drawn', strokes: [[0.1, 0.2, 0.8, 0.9]] },
          caption: 'drawn@example.test',
        };
      // Deliberately bypass TypeScript to prove only the verified state draws a mark.
      if (signer === 1)
        return {
          state: 'unverified',
          mark: malicious,
          caption: 'unverified@example.test',
        } as SigningBoxAppearance;
      if (signer === 2)
        return {
          state: 'withheld',
          mark: malicious,
          caption: 'withheld@example.test',
        } as SigningBoxAppearance;
      return undefined;
    },
    summary: {
      version: 7,
      ciphertextSha256: '0123456789abcdef'.repeat(4),
      member: null,
      signers: [
        {
          email: 'signer@example.test',
          state: 'signed',
          signedAt: Date.UTC(2026, 0, 1),
        },
        {
          email: 'unverified@example.test',
          state: 'unverified',
        },
        { email: 'withheld@example.test', state: 'withheld' },
        { email: 'waiting@example.test', state: 'unsigned' },
        { email: 'drawn@example.test', state: 'signed' },
      ],
    },
  }).finally(() => {
    window.alert = originalAlert;
  });
  try {
    check(!pdfAlerted, 'the PDF open action executed');
    check(
      job.root.isConnected &&
        document.documentElement.classList.contains('printing'),
      'print root not active'
    );
    check(
      job.pageSize.width === 300 && job.pageSize.height === 400,
      'first page point dimensions'
    );
    const pages = Array.from(
      job.root.querySelectorAll<HTMLElement>('.print-pdf-page')
    );
    check(pages.length === 3, 'not every PDF page rendered');
    check(
      job.root.querySelectorAll('.print-pdf-summary').length === 1,
      'summary missing'
    );
    const images = pages.map((page) =>
      page.querySelector<HTMLImageElement>('img')
    );
    check(images[0] && images[1] && images[2], 'page images missing');
    check(
      images[0].naturalWidth === 600 && images[0].naturalHeight === 800,
      'first page not rendered at 2x'
    );
    check(
      images[1].naturalWidth === 720 && images[1].naturalHeight === 480,
      'rotated page not rendered at 2x'
    );
    const first = pixel(images[0]);
    const second = pixel(images[1]);
    const third = pixel(images[2]);
    check(first[0]! > 240 && first[1]! < 15, 'first page content is not red');
    check(
      second[1]! > 240 && second[0]! < 15,
      'second page content is not green'
    );
    check(third[2]! > 240 && third[0]! < 15, 'third page content is not blue');
    const rotated = pages[1]!;
    check(
      rotated.style.width === '360pt' && rotated.style.height === '240pt',
      'rotation was not reflected in page size'
    );
    const mark = rotated.querySelector<HTMLElement>(
      '.print-pdf-box[data-signer="0"]'
    );
    check(mark, 'verified mark missing from page two');
    const pageBounds = rotated.getBoundingClientRect();
    const markBounds = mark.getBoundingClientRect();
    close(markBounds.left - pageBounds.left, pageBounds.width * 0.25, 'mark x');
    close(markBounds.top - pageBounds.top, pageBounds.height * 0.1, 'mark y');
    close(markBounds.width, pageBounds.width * 0.5, 'mark width');
    close(markBounds.height, pageBounds.height * 0.2, 'mark height');
    check(
      mark.querySelector('svg text')?.textContent === malicious.name,
      'typed mark missing'
    );
    check(
      pages[2]
        ?.querySelector('.print-pdf-box[data-signer="4"] svg path')
        ?.getAttribute('d') === 'M 100 60 L 800 270',
      'drawn mark missing from page three'
    );
    check(
      !job.root.querySelector('svg img, svg script'),
      'mark interpreted as markup'
    );
    check(
      job.root.querySelectorAll('.print-pdf-box[data-state="unverified"] svg')
        .length === 0,
      'unverified mark rendered'
    );
    check(
      job.root.querySelectorAll('.print-pdf-box[data-state="withheld"] svg')
        .length === 0,
      'withheld mark rendered'
    );
    check(
      job.root.querySelector('.print-pdf-box[data-state="unsigned"]')
        ?.textContent === 'Not signed',
      'unsigned state missing'
    );
    const summary = job.root.querySelector<HTMLElement>('.print-pdf-summary');
    check(summary, 'print summary missing');
    check(
      summary?.textContent?.includes('Version 7 · 0123456789abcdef'),
      'summary fingerprint missing'
    );
    check(
      summary?.textContent?.includes('0123456789abcdef'.repeat(4)),
      'full summary digest missing'
    );
    check(
      summary.textContent?.includes('Signed · 2026-01-01 00:00 UTC'),
      'verified time missing'
    );
    const invalidRow = Array.from(summary.querySelectorAll('li')).find((row) =>
      row.textContent?.includes('unverified@example.test')
    );
    check(
      invalidRow?.textContent?.includes('Signature unverified') &&
        !invalidRow.textContent.includes('2026-01-01'),
      'unverified time misrepresented'
    );
    const style = job.root.querySelector('style');
    check(style?.sheet, 'print stylesheet missing');
    const pageRules = Array.from(style.sheet.cssRules).filter(
      (rule) => rule instanceof CSSPageRule
    );
    check(
      pageRules.some((rule) => rule.cssText.includes('360pt 240pt')),
      'rotated sheet size missing'
    );
    check(
      rotated.style.getPropertyValue('page').length > 0,
      'rotated page lacks its named sheet'
    );
    check(
      summary.style.breakAfter === 'auto',
      'print job ends with a page break'
    );
    for (const bad of [
      { ...boxes[0]!, page: 4 },
      { ...boxes[0]!, rect: { x: 0.8, y: 0, w: 0.4, h: 0.1 } },
    ]) {
      let rejected = false;
      try {
        await renderPdfPrint({
          content: contentFromBytes(bytes),
          boxes: [bad],
        });
      } catch {
        rejected = true;
      }
      check(rejected, 'invalid box was silently dropped or clipped');
    }
    check(
      document.querySelectorAll('.print-pdf-root').length === 1,
      'failed job leaked a print root'
    );
  } finally {
    job.dispose();
  }
  check(
    !job.root.isConnected &&
      !document.documentElement.classList.contains('printing'),
    'print root not disposed'
  );
  const unsigned = await renderPdfPrint({
    content: contentFromBytes(bytes),
    boxes: [],
  });
  try {
    check(
      unsigned.root.querySelectorAll('.print-pdf-page').length === 3,
      'repeat print did not render pages'
    );
    check(
      !unsigned.root.querySelector('.print-pdf-summary'),
      'unsolicited summary was added'
    );
  } finally {
    unsigned.dispose();
  }
  const annotations = annotationFixture();
  const task = getDocument({ data: annotations.slice() });
  const pdf = await task.promise;
  const page = await pdf.getPage(1);
  const viewport = page.getViewport({ scale: 1 });
  const screen = document.createElement('canvas');
  screen.width = viewport.width;
  screen.height = viewport.height;
  const context = screen.getContext('2d');
  check(context, 'screen canvas unavailable');
  await page.render({ canvas: screen, canvasContext: context, viewport })
    .promise;
  const annotationPrint = await renderPdfPrint({
    content: contentFromBytes(annotations),
    boxes: [],
  });
  try {
    const image =
      annotationPrint.root.querySelector<HTMLImageElement>('.print-pdf-image');
    check(image, 'annotation print image missing');
    const screenHidden = pixelAt(screen, 50, 150);
    const printHidden = pixelAt(image, 100, 300);
    const screenVisible = pixelAt(screen, 130, 150);
    const printVisible = pixelAt(image, 260, 300);
    check(
      screenHidden[0]! > 240 &&
        screenHidden[1]! > 240 &&
        printHidden[0]! > 240 &&
        printHidden[1]! > 240,
      'print-only annotation appeared on screen or in print'
    );
    check(
      screenVisible[1]! > 240 &&
        screenVisible[0]! < 15 &&
        printVisible[1]! > 240 &&
        printVisible[0]! < 15,
      'visible annotation missing from screen or print'
    );
  } finally {
    annotationPrint.dispose();
    await task.destroy();
  }

  const blocked = Promise.withResolvers<Uint8Array>();
  const abort = new AbortController();
  const pending = renderPdfPrint({
    content: { ...contentFromBytes(bytes), read: () => blocked.promise },
    boxes: [],
    signal: abort.signal,
  });
  abort.abort();
  let error: unknown;
  try {
    await pending;
  } catch (caught) {
    error = caught;
  }
  blocked.resolve(bytes);
  check(
    error instanceof DOMException && error.name === 'AbortError',
    'blocked read was not aborted'
  );
  check(
    !document.querySelector('.print-root') &&
      !document.documentElement.classList.contains('printing'),
    'aborted print leaked its root or printing state'
  );
  await abortAfterImageAllocation(bytes);
  await abortMountedController(bytes);
  await folderPrintCases(bytes);
}

async function abortAfterImageAllocation(bytes: Uint8Array): Promise<void> {
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const originalDecode = HTMLImageElement.prototype.decode;
  const created: string[] = [];
  const revoked: string[] = [];
  const decoding = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  URL.createObjectURL = (blob) => {
    const url = originalCreate.call(URL, blob);
    created.push(url);
    return url;
  };
  URL.revokeObjectURL = (url) => {
    revoked.push(url);
    originalRevoke.call(URL, url);
  };
  HTMLImageElement.prototype.decode = () => {
    decoding.resolve();
    return release.promise;
  };
  const abort = new AbortController();
  try {
    const pending = renderPdfPrint({
      content: contentFromBytes(bytes),
      boxes: [],
      signal: abort.signal,
    });
    await decoding.promise;
    abort.abort();
    let error: unknown;
    try {
      await pending;
    } catch (caught) {
      error = caught;
    }
    check(
      error instanceof DOMException && error.name === 'AbortError',
      'allocated print was not aborted'
    );
    check(
      created.length > 0 && created.every((url) => revoked.includes(url)),
      'aborted print leaked an object URL'
    );
    check(
      !document.querySelector('.print-root') &&
        !document.documentElement.classList.contains('printing'),
      'aborted print leaked its root'
    );
  } finally {
    abort.abort();
    release.resolve();
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
    HTMLImageElement.prototype.decode = originalDecode;
  }
}

async function abortMountedController(bytes: Uint8Array): Promise<void> {
  const built = await buildCertificate({
    access: 'public',
    signers: 2,
    content: bytes,
  });
  const cert = built.cert as unknown as SigningCertificate;
  const statement = parseStatement('signing_request', cert.request.statement);
  const signature = cert.signatures[0]!;
  const request = {
    request_id: statement.request_id,
    version: VERSION,
    status: 'complete',
    completed_at: '1999-01-01T00:00:00Z',
    request: cert.request,
    owner: cert.owner,
    signers: statement.signers.map((signer, index) => ({
      index,
      email: signer.email,
      identity: null,
      status: 'signed',
      signature: {
        statement: signature.statement,
        identity_signature: signature.identity_signature,
        mark_ciphertext: signature.mark_ciphertext,
        webauthn: signature.webauthn,
        recorded_at: '1999-01-01T00:00:00Z',
        opened_receipt: null,
      },
    })),
  } as unknown as SigningRequestJSON;
  const source = contentFromBytes(bytes);
  const blocked = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let block = false;
  const content = {
    ...source,
    async read(start: number, end: number) {
      if (block) {
        started.resolve();
        await blocked.promise;
      }
      return source.read(start, end);
    },
  };
  const view = {
    content,
    route: 'pdf',
    version: VERSION,
    versionDigest: cert.ciphertext_sha256,
    keyFor: async () => Uint8Array.from({ length: 16 }, (_, i) => i + 1),
  } as unknown as ReadyView;
  const deps = {
    serviceOrigin: built.origin,
    fetch: async (url: string | URL | Request) =>
      Response.json(
        String(url).includes('/signing/read')
          ? { requests: [request], me: null, locked_versions: [VERSION] }
          : { email: null }
      ),
  } as unknown as ViewerDeps;
  const stage = document.createElement('main');
  const page = document.createElement('canvas');
  page.className = 'relic-page';
  page.dataset['pageCount'] = '3';
  stage.appendChild(page);
  document.body.appendChild(stage);
  let prints = 0;
  const printed = Promise.withResolvers<string[]>();
  const originalPrint = window.print;
  window.print = () => {
    prints++;
    printed.resolve(
      [...document.querySelectorAll('.print-pdf-summary li')].map(
        (row) => row.textContent ?? ''
      )
    );
  };
  const dispose = mountSigning({
    view,
    deps,
    relicId: RELIC_ID,
    usercontentOrigin: 'https://usercontent.invalid',
    stage,
    onAvailable: () => {},
    onOpenVersion: () => {},
    onSignIn: () => {},
  });
  try {
    const ready = Promise.withResolvers<HTMLButtonElement>();
    const observer = new MutationObserver(() => {
      const print = [...stage.querySelectorAll('button')].find(
        (button) => button.textContent === 'Print with signatures'
      );
      if (print) {
        observer.disconnect();
        ready.resolve(print);
      }
    });
    observer.observe(stage, { childList: true, subtree: true });
    const print = await ready.promise;
    check(
      stage
        .querySelector('.signing-lock')
        ?.textContent?.includes('could not all be verified'),
      'unverified signer was presented as a completed signature'
    );
    check(
      stage
        .querySelector('.signing-lock')
        ?.textContent?.includes('service reports'),
      'unverified lock was not attributed to the service'
    );
    print.click();
    const rows = await printed.promise;
    check(
      rows[0]?.includes('signer0@harbor.test') &&
        rows[0]?.includes('Signed · 2026-01-01 00:01 UTC') &&
        !rows[0]?.includes('1999'),
      'verified signer did not print its signed timestamp'
    );
    check(
      rows[1]?.includes('signer1@harbor.test') &&
        rows[1]?.includes('Signature unverified') &&
        !rows[1]?.includes('UTC'),
      'misattributed record appeared in the print summary'
    );
    window.dispatchEvent(new Event('afterprint'));
    const done = Promise.withResolvers<void>();
    setTimeout(done.resolve, 0);
    await done.promise;
    const failed = Promise.withResolvers<void>();
    const failureObserver = new MutationObserver(() => {
      if (print.textContent === 'Unable to prepare print') {
        failureObserver.disconnect();
        failed.resolve();
      }
    });
    failureObserver.observe(print, { childList: true });
    window.print = () => {
      throw new Error('print refused');
    };
    print.click();
    await failed.promise;
    check(
      !document.querySelector('.print-root') &&
        !document.documentElement.classList.contains('printing'),
      'failed print dialog leaked a print root'
    );
    const reset = Promise.withResolvers<void>();
    setTimeout(reset.resolve, 0);
    await reset.promise;
    print.textContent = 'Print with signatures';
    window.print = () => {
      prints++;
    };
    prints = 0;
    block = true;
    print.click();
    await started.promise;
    dispose();
    blocked.resolve();
    const tick = Promise.withResolvers<void>();
    setTimeout(tick.resolve, 0);
    await tick.promise;
    check(prints === 0, 'disposed controller opened the print dialog');
    check(
      !document.querySelector('.print-root') &&
        !document.documentElement.classList.contains('printing'),
      'disposed controller leaked a print root'
    );
  } finally {
    blocked.resolve();
    dispose();
    stage.remove();
    window.print = originalPrint;
  }
  await completionCases(bytes, built);
  await malformedRosterCases(bytes, built);
}

async function completionCases(bytes: Uint8Array, built: Built): Promise<void> {
  const cert = built.cert as unknown as SigningCertificate;
  const statement = parseStatement('signing_request', cert.request.statement);
  const request = {
    request_id: statement.request_id,
    version: VERSION,
    status: 'complete',
    completed_at: '1999-01-01T00:00:00Z',
    owner: cert.owner,
    request: cert.request,
    signers: statement.signers.map((signer, index) => {
      const record = cert.signatures[index]!;
      return {
        index,
        email: signer.email,
        identity: record.signer_identity,
        status: 'signed',
        signature: {
          statement: record.statement,
          identity_signature: record.identity_signature,
          mark_ciphertext: record.mark_ciphertext,
          webauthn: record.webauthn,
          recorded_at: record.recorded_at,
          opened_receipt: null,
        },
      };
    }),
  } as unknown as SigningRequestJSON;
  const variants = [
    { request, accepted: true },
    {
      request: {
        ...request,
        request: { ...request.request, layout_ciphertext: 'invalid' },
      },
      accepted: false,
    },
    {
      request: {
        ...request,
        signers: [request.signers[0]!, { ...request.signers[1]!, index: 0 }],
      },
      accepted: false,
    },
    ...([undefined, null] as const).map((statement) => ({
      request: {
        ...request,
        signers: [
          request.signers[0]!,
          {
            ...request.signers[1]!,
            signature: {
              ...request.signers[1]!.signature!,
              statement,
            },
          },
        ],
      } as unknown as SigningRequestJSON,
      accepted: false,
      malformed: true,
    })),
  ];
  for (const variant of variants) {
    const stage = document.createElement('main');
    const page = document.createElement('canvas');
    page.className = 'relic-page';
    page.dataset['pageCount'] = '3';
    stage.appendChild(page);
    document.body.appendChild(stage);
    const available = Promise.withResolvers<() => void>();
    const view = {
      content: contentFromBytes(bytes),
      route: 'pdf',
      version: VERSION,
      versionDigest: cert.ciphertext_sha256,
      keyFor: async () => Uint8Array.from({ length: 16 }, (_, i) => i + 1),
    } as unknown as ReadyView;
    const deps = {
      serviceOrigin: built.origin,
      fetch: async (url: RequestInfo | URL) =>
        Response.json(
          String(url).includes('/signing/read')
            ? {
                requests: [variant.request],
                me: null,
                locked_versions: [VERSION],
              }
            : { email: null }
        ),
    } as unknown as ViewerDeps;
    const dispose = mountSigning({
      view,
      deps,
      relicId: RELIC_ID,
      usercontentOrigin: 'https://usercontent.invalid',
      stage,
      onAvailable: (open) => {
        if (open) available.resolve(open);
      },
      onOpenVersion: () => {},
      onSignIn: () => {},
    });
    try {
      const open = await available.promise;
      const banner = stage.querySelector('.signing-lock')?.textContent ?? '';
      check(
        banner.includes('service reports') && !banner.includes('1999'),
        'lock banner trusted the unsigned completion date'
      );
      check(
        variant.accepted
          ? banner.includes('Everyone signed')
          : !banner.includes('Everyone signed'),
        'lock banner misrepresented signer verification'
      );
      if ('malformed' in variant && variant.malformed) {
        open();
        const status = document.querySelector<HTMLElement>(
          'aside.signing-panel[aria-label="Signing"]'
        );
        check(status, 'signing status panel missing');
        check(
          status?.textContent?.includes('Signature unverified'),
          'malformed signature hid the signing action or appeared verified'
        );
        status.remove();
      }
    } finally {
      dispose();
      stage.remove();
    }
  }
}

async function folderPrintCases(bytes: Uint8Array): Promise<void> {
  const whole = new Uint8Array(bytes.length + 16);
  whole.set(bytes, 16);
  const built = await buildCertificate({
    access: 'public',
    signers: 1,
    content: whole,
  });
  const cert = built.cert as unknown as SigningCertificate;
  const layout = {
    v: 2,
    member: 'lease.pdf',
    boxes: [{ signer: 0, page: 1, rect: { x: 0.1, y: 0.1, w: 0.3, h: 0.1 } }],
  };
  const ciphertext = await sealSigningLayout({
    signingKey: built.signingKey,
    relicId: RELIC_ID,
    version: VERSION,
    signerCount: 1,
    paged: 'pdf',
    member: 'lease.pdf',
    layout,
  });
  const statement = {
    ...parseStatement('signing_request', cert.request.statement),
    layout_sha256: layoutCiphertextSha256(ciphertext),
  };
  const statementData = statementBytes('signing_request', statement);
  const signature = await signStatement(
    async (data) =>
      new Uint8Array(
        await crypto.subtle.sign(
          { name: 'ECDSA', hash: 'SHA-256' },
          built.owner.sig.privateKey,
          toBuffer(data)
        )
      ),
    statementData
  );
  const passkey = await virtualPasskey();
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const credential = await passkey.assert({
    challenge: encodeBase64url(
      await attestationChallenge(nonce, [statementData])
    ),
    origin: built.origin,
    rpId: built.rpId,
  });
  const bound = {
    ...cert.request,
    statement,
    signature,
    layout_ciphertext: ciphertext,
    attestation: {
      nonce: encodeBase64url(nonce),
      credential,
      credential_id: passkey.credentialId,
      public_key_jwk: passkey.publicKeyJwk,
      alg: -7,
      passkey_registered_at: null,
    },
  };
  const originalPrint = window.print;
  const printed = Promise.withResolvers<{ summary: string; color: number[] }>();
  window.print = () => {
    const image = document.querySelector<HTMLImageElement>('.print-pdf-image');
    check(image, 'folder member did not render');
    printed.resolve({
      summary: document.querySelector('.print-pdf-summary')?.textContent ?? '',
      color: [...pixel(image)],
    });
  };
  try {
    for (const [payload, index, expected] of [
      [bound, 0, 'here'],
      [bound, 1, 'elsewhere'],
      [cert.request, 0, 'unbound'],
    ] as const) {
      const request = {
        request_id: statement.request_id,
        version: VERSION,
        status: 'complete',
        request: payload,
        owner: cert.owner,
        signers: [
          {
            index: 0,
            email: statement.signers[0]!.email,
            identity: null,
            status: 'ready',
            signature: null,
          },
        ],
      } as unknown as SigningRequestJSON;
      const stage = document.createElement('main');
      const page = document.createElement('canvas');
      page.className = 'relic-page';
      page.dataset['pageCount'] = '3';
      stage.appendChild(page);
      document.body.appendChild(stage);
      const available = Promise.withResolvers<void>();
      let openStatus: (() => void) | undefined;
      const view = {
        content: contentFromBytes(bytes),
        folder: {
          whole: contentFromBytes(whole),
          manifest: { entries: [{ path: 'lease.pdf' }, { path: 'other.pdf' }] },
          index,
        },
        route: 'pdf',
        version: VERSION,
        versionDigest: cert.ciphertext_sha256,
        keyFor: async () => Uint8Array.from({ length: 16 }, (_, i) => i + 1),
      } as unknown as ReadyView;
      const deps = {
        serviceOrigin: built.origin,
        fetch: async (url: string | URL | Request) =>
          Response.json(
            String(url).includes('/signing/read')
              ? { requests: [request], me: null, locked_versions: [] }
              : { email: null }
          ),
      } as unknown as ViewerDeps;
      const dispose = mountSigning({
        view,
        deps,
        relicId: RELIC_ID,
        usercontentOrigin: 'https://usercontent.invalid',
        stage,
        onAvailable: (open) => {
          if (open) {
            openStatus = open;
            available.resolve();
          }
        },
        onOpenVersion: () => {},
        onSignIn: () => {},
      });
      try {
        await available.promise;
        check(openStatus, 'signing status was unavailable');
        openStatus();
        const statusPanel = document.querySelector<HTMLElement>(
          'aside.signing-panel[aria-label="Signing"]'
        );
        check(statusPanel, 'signing status did not open');
        if (expected === 'elsewhere')
          check(
            statusPanel.textContent?.includes('Boxes in lease.pdf'),
            'completed request did not identify its bound member'
          );
        if (expected === 'unbound')
          check(
            statusPanel.textContent?.includes(
              'Signature block after the document'
            ),
            'legacy unbound request did not identify its signature block'
          );
        statusPanel.remove();
        const print = [...stage.querySelectorAll('button')].find(
          (button) => button.textContent === 'Print with signatures'
        );
        if (expected === 'here') {
          check(print, 'bound folder member did not offer print');
          print.click();
          const output = await printed.promise;
          check(
            output.summary.includes('File: lease.pdf'),
            'folder summary did not identify the member'
          );
          check(
            output.color[0]! > 240 && output.color[1]! < 15,
            'print rendered the folder stream instead of the PDF member'
          );
          window.dispatchEvent(new Event('afterprint'));
        } else {
          check(!print, `${expected} folder request offered print`);
          check(
            stage.querySelector('.sig-block'),
            `${expected} folder request omitted its signature block`
          );
        }
      } finally {
        dispose();
        stage.remove();
      }
    }
  } finally {
    window.print = originalPrint;
  }
}

async function malformedRosterCases(
  bytes: Uint8Array,
  built: Built
): Promise<void> {
  const cert = built.cert as unknown as SigningCertificate;
  const statement = parseStatement('signing_request', cert.request.statement);
  const rows = statement.signers.map((signer, index) => ({
    index,
    email: signer.email,
    identity: null,
    status: 'ready',
    signature: null,
  }));
  for (const roster of [null, {}, [null, rows[1]], [rows[0], null]]) {
    const request = {
      request_id: statement.request_id,
      version: VERSION,
      status: 'open',
      owner: cert.owner,
      request: cert.request,
      signers: roster,
    } as unknown as SigningRequestJSON;
    const stage = document.createElement('main');
    document.body.appendChild(stage);
    const available = Promise.withResolvers<() => void>();
    const view = {
      content: contentFromBytes(bytes),
      route: 'pdf',
      version: VERSION,
      versionDigest: cert.ciphertext_sha256,
      keyFor: async () => Uint8Array.from({ length: 16 }, (_, i) => i + 1),
    } as unknown as ReadyView;
    const deps = {
      serviceOrigin: built.origin,
      fetch: async (url: RequestInfo | URL) =>
        Response.json(
          String(url).includes('/signing/read')
            ? {
                requests: [request],
                me: { signer_index: 0 },
                locked_versions: [],
              }
            : { email: statement.signers[0]!.email }
        ),
    } as unknown as ViewerDeps;
    const dispose = mountSigning({
      view,
      deps,
      relicId: RELIC_ID,
      usercontentOrigin: 'https://usercontent.invalid',
      stage,
      onAvailable: (open) => {
        if (open) available.resolve(open);
      },
      onOpenVersion: () => {},
      onSignIn: () => {},
    });
    try {
      const open = await available.promise;
      open();
      const refusal = document.querySelector<HTMLElement>(
        'aside.signing-panel[aria-label="Signing request refused"]'
      );
      check(refusal, 'signing refusal panel missing');
      check(
        refusal?.textContent?.includes(
          "This signing request could not be verified. Don't sign it."
        ),
        'a rejected roster suppressed the signing refusal'
      );
      check(
        !stage.querySelector('.sig-block') &&
          !stage.querySelector('.signing-strip') &&
          !document.querySelector('aside.signing-panel[aria-label="Sign"]'),
        'an untrusted roster exposed a signing action'
      );
      refusal.remove();
    } finally {
      dispose();
      stage.remove();
    }
  }
}
