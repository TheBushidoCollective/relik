import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { Document, Packer, Paragraph } from 'docx';
import JSZip from 'jszip';
import { connectPipe } from '../../relic-mcp/src/cover/cdp.ts';
import {
  attestBrowserHeadless,
  createBrowserHeadlessLaunch,
} from '../../relic-mcp/test/browser-headless.ts';
import { chromeRequired, findHeadlessShell } from './headless-shell.ts';

const shell = findHeadlessShell();

function pdfFixture(): Uint8Array {
  const streams = ['1 0 0', '0 1 0', '0 0 1'].map(
    (color, index) =>
      `${color} rg 0 0 612 792 re f\n0 0 0 rg BT /F1 24 Tf 60 700 Td (Page ${index + 1}) Tj ET\n`
  );
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R] /Count 3 >>',
    ...streams.flatMap((stream, i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 9 0 R >> >> >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
    ]),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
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

async function docxFixture(): Promise<[string, number[]][]> {
  const document = new Document({
    sections: [
      {
        properties: { page: { size: { width: 12240, height: 15840 } } },
        children: Array.from(
          { length: 3 },
          (_, i) =>
            new Paragraph({
              text: `Page ${i + 1}: a real paginated document for the reading surface.`,
              pageBreakBefore: i > 0,
            })
        ),
      },
    ],
  });
  const zip = await JSZip.loadAsync(await Packer.toBuffer(document));
  return Promise.all(
    Object.values(zip.files)
      .filter((entry) => !entry.dir)
      .map(
        async (entry): Promise<[string, number[]]> => [
          entry.name,
          Array.from(await entry.async('uint8array')),
        ]
      )
  );
}

type State = {
  active: string;
  page: number;
  count: number;
  scroll: number;
  markers: number[];
  height: number;
  pixel?: number[];
  key?: { key: string; prevented: boolean; trusted: boolean };
};

test.skipIf(!shell && !chromeRequired)(
  'real PDF, DOCX, and EPUB surfaces respond to focused arrow keys',
  async () => {
    if (!shell) throw new Error('Headless Chrome is required');
    const build = await Bun.build({
      entrypoints: [resolve(import.meta.dir, 'page-keys-browser-cases.ts')],
      target: 'browser',
      format: 'esm',
      plugins: [
        {
          name: 'docx-entry-archive',
          setup(builder) {
            builder.onResolve({ filter: /^jszip$/ }, () => ({
              path: resolve(import.meta.dir, '../src/frame-zip-entries.ts'),
            }));
          },
        },
      ],
    });
    if (!build.success) throw new Error(build.logs.map(String).join('\n'));
    const source = await build.outputs[0]!.text();
    const docx = await docxFixture();
    const pdf = pdfFixture();
    const worker = Bun.file(
      resolve(
        import.meta.dir,
        '../node_modules/pdfjs-dist/build/pdf.worker.min.mjs'
      )
    );
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === '/case.js')
          return new Response(source, {
            headers: { 'content-type': 'text/javascript' },
          });
        if (url.pathname === '/assets/pdf.worker.js')
          return new Response(worker, {
            headers: { 'content-type': 'text/javascript' },
          });
        if (url.pathname === '/fixture.docx.json') return Response.json(docx);
        if (url.pathname === '/fixture.pdf')
          return new Response(pdf.buffer as ArrayBuffer, {
            headers: { 'content-type': 'application/pdf' },
          });
        if (url.pathname === '/reader')
          return new Response(
            '<style>html,body{margin:0}body{font:16px/1.5 sans-serif}</style><script type="module" src="/case.js"></script>',
            { headers: { 'content-type': 'text/html' } }
          );
        const query = url.searchParams.toString();
        const frames = url.searchParams.get('compare') === '1' ? 2 : 1;
        return new Response(
          `<style>body{margin:0;display:flex}iframe{width:${100 / frames}%;height:700px;border:0}</style>${Array.from({ length: frames }, () => `<iframe src="/reader?${query}"></iframe>`).join('')}`,
          { headers: { 'content-type': 'text/html' } }
        );
      },
    });
    const profile = await mkdtemp(join(tmpdir(), 'relik-page-keys-'));
    const launch = createBrowserHeadlessLaunch(
      [
        '--headless',
        '--disable-gpu',
        '--no-sandbox',
        '--remote-debugging-pipe',
        `--user-data-dir=${profile}`,
        'about:blank',
      ],
      profile
    );
    const browser = spawn(shell, launch.args, {
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    });
    const cdp = connectPipe(
      browser.stdio[3] as Writable,
      browser.stdio[4] as Readable
    );
    try {
      await attestBrowserHeadless(cdp, launch);
      const { targetId } = await cdp.send('Target.createTarget', {
        url: 'about:blank',
      });
      const attached = await cdp.send('Target.attachToTarget', {
        targetId,
        flatten: true,
      });
      if (typeof attached['sessionId'] !== 'string')
        throw new Error('Missing browser session');
      const sessionId = attached['sessionId'];
      await cdp.send('Page.enable', {}, sessionId);
      await cdp.send(
        'Emulation.setDeviceMetricsOverride',
        { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
        sessionId
      );
      async function evaluate<T>(expression: string): Promise<T> {
        const response = await cdp.send(
          'Runtime.evaluate',
          { expression, returnByValue: true, awaitPromise: true },
          sessionId
        );
        if (response['exceptionDetails'])
          throw new Error(JSON.stringify(response['exceptionDetails']));
        const result = response['result'] as { value: T };
        return result.value;
      }
      async function open(kind: string, compare = false): Promise<void> {
        const loaded = cdp.waitForEvent('Page.loadEventFired', {
          sessionId,
          timeoutMs: 10_000,
        });
        await cdp.send(
          'Page.navigate',
          {
            url: `http://127.0.0.1:${server.port}/?kind=${kind}${compare ? '&compare=1' : ''}`,
          },
          sessionId
        );
        await loaded;
        await evaluate(`Promise.all([...document.querySelectorAll('iframe')].map(f => {
          if (!f.contentWindow.mountPromise) throw new Error('Reader fixture did not start');
          return f.contentWindow.mountPromise;
        })).then(() => true)`);
      }
      async function state(frame = 0): Promise<State> {
        return evaluate<State>(`(() => {
          const w = document.querySelectorAll('iframe')[${frame}].contentWindow;
          const d = w.document, root = d.querySelector('#relic-document');
          const canvas = root.querySelector('canvas');
          let pages = [...root.querySelectorAll('.docx-wrapper > section.docx')];
          if (!pages.length) pages = ${"location.search.includes('epub-fixed')"} ? [...root.querySelectorAll('article[data-epub-chapter]')] : ['ep-0-p1','ep-0-p2','ep-0-p3'].map(id => d.getElementById(id)).filter(Boolean);
          let page = 1; pages.forEach((node, i) => { if (node.getBoundingClientRect().top <= w.innerHeight * .25) page = i + 1; });
          const aligned = pages.findIndex(node => Math.abs(node.getBoundingClientRect().top) <= 1);
          if (w.scrollY === 0) page = 1;
          else if (aligned >= 0) page = aligned + 1;
          if (pages.length && w.scrollY > 0 && w.scrollY + w.innerHeight >= d.documentElement.scrollHeight - 1 && pages.at(-1).getBoundingClientRect().top < w.innerHeight) page = pages.length;
          return {active: d.activeElement?.id || d.activeElement?.tagName, page: canvas ? Number(canvas.dataset.pageNumber) : page, count: canvas ? Number(canvas.dataset.pageCount) : pages.length, scroll: w.scrollY, markers: pages.map(node => node.getBoundingClientRect().top), height: w.innerHeight, pixel: canvas ? Array.from(canvas.getContext('2d').getImageData(10, 10, 1, 1).data).slice(0, 3) : undefined, key: w.keyEvents.at(-1)};
        })()`);
      }
      async function focus(
        frame = 0,
        selector = '#relic-document'
      ): Promise<void> {
        await evaluate(
          `document.querySelectorAll('iframe')[${frame}].contentWindow.document.querySelector(${JSON.stringify(selector)}).focus()`
        );
      }
      async function press(
        key: 'ArrowLeft' | 'ArrowRight' | 'PageUp' | 'PageDown' | 'Tab',
        modifiers = 0,
        frame = 0
      ): Promise<State> {
        const before = await state(frame);
        const code = {
          ArrowLeft: 37,
          ArrowRight: 39,
          PageUp: 33,
          PageDown: 34,
          Tab: 9,
        }[key];
        await cdp.send(
          'Input.dispatchKeyEvent',
          {
            type: 'keyDown',
            key,
            code: key,
            windowsVirtualKeyCode: code,
            nativeVirtualKeyCode: code,
            modifiers,
          },
          sessionId
        );
        await cdp.send(
          'Input.dispatchKeyEvent',
          {
            type: 'keyUp',
            key,
            code: key,
            windowsVirtualKeyCode: code,
            nativeVirtualKeyCode: code,
            modifiers,
          },
          sessionId
        );
        await evaluate(`new Promise(resolve => {
          const w = document.querySelectorAll('iframe')[${frame}].contentWindow;
          let frames = 0;
          function settled() {
            const canvas = w.document.querySelector('canvas');
            const page = canvas && Number(canvas.dataset.pageNumber);
            const changed = page && page !== ${before.page};
            const pixel = changed && canvas.getContext('2d').getImageData(10, 10, 1, 1).data;
            const painted = pixel && [0,1,2].every(i => pixel[i] === (i === page - 1 ? 255 : 0));
            if (!canvas || !w.keyEvents.at(-1)?.prevented || painted || ++frames >= 60) resolve(true);
            else w.requestAnimationFrame(settled);
          }
          w.requestAnimationFrame(settled);
        })`);
        const after = await state(frame);
        expect(after.key?.key).toBe(key);
        if (after.pixel && after.page !== before.page)
          expect(after.pixel).toEqual(
            [0, 1, 2].map((i) => (i === after.page - 1 ? 255 : 0))
          );
        expect(after.key?.trusted).toBe(true);
        return after;
      }
      for (const kind of [
        'pdf',
        'docx',
        'epub-reflow',
        'epub-short',
        'epub-short-first',
        'epub-fixed',
        'epub-rtl',
      ]) {
        await open(kind);
        await evaluate(`document.body.tabIndex = -1; document.body.focus()`);
        await cdp.send(
          'Input.dispatchKeyEvent',
          {
            type: 'keyDown',
            key: 'ArrowRight',
            code: 'ArrowRight',
            windowsVirtualKeyCode: 39,
          },
          sessionId
        );
        await cdp.send(
          'Input.dispatchKeyEvent',
          {
            type: 'keyUp',
            key: 'ArrowRight',
            code: 'ArrowRight',
            windowsVirtualKeyCode: 39,
          },
          sessionId
        );
        expect((await state()).page).toBe(1);
        expect(
          await evaluate<number>(
            `document.querySelector('iframe').contentWindow.keyEvents.length`
          )
        ).toBe(0);
        const point = await evaluate<{ x: number; y: number }>(`(() => {
          const frame = document.querySelector('iframe');
          const outer = frame.getBoundingClientRect();
          const target = frame.contentWindow.document.querySelector('canvas, section.docx, article[data-epub-chapter]');
          const rect = target.getBoundingClientRect();
          return { x: outer.left + rect.left + Math.min(rect.width / 2, 30), y: outer.top + Math.max(10, rect.top + 10) };
        })()`);
        await cdp.send(
          'Input.dispatchMouseEvent',
          { type: 'mousePressed', button: 'left', clickCount: 1, ...point },
          sessionId
        );
        await cdp.send(
          'Input.dispatchMouseEvent',
          { type: 'mouseReleased', button: 'left', clickCount: 1, ...point },
          sessionId
        );
        expect((await state()).active).toBe('relic-document');
        await evaluate(
          `(() => { const body=document.querySelector('iframe').contentWindow.document.body; body.tabIndex=-1; body.focus(); })()`
        );
        let s = await press('Tab');
        expect(s.active).toBe('relic-document');
        expect(s.count).toBe(3);
        if (kind === 'pdf') expect(s.pixel).toEqual([255, 0, 0]);
        const forward = kind === 'epub-rtl' ? 'ArrowLeft' : 'ArrowRight';
        const backward = kind === 'epub-rtl' ? 'ArrowRight' : 'ArrowLeft';
        s = await press(backward);
        expect([s.page, s.key?.prevented]).toEqual([1, false]);
        for (const modifier of [1, 2, 4, 8]) {
          s = await press(forward, modifier);
          expect([s.page, s.key?.prevented]).toEqual([1, false]);
        }
        let previousScroll = s.scroll;
        s = await press(forward);
        expect([s.page, s.key?.prevented]).toEqual([2, true]);
        if (kind !== 'pdf') {
          expect(s.scroll).toBeGreaterThan(previousScroll);
          expect(Math.abs(s.markers[1]!)).toBeLessThanOrEqual(1);
        }
        previousScroll = s.scroll;
        s = await press(forward);
        expect([s.page, s.key?.prevented]).toEqual([3, true]);
        if (kind !== 'pdf') {
          expect(s.scroll).toBeGreaterThan(previousScroll);
          expect(s.markers[2]!).toBeGreaterThanOrEqual(-1);
          expect(s.markers[2]!).toBeLessThan(s.height);
        }
        s = await press(forward);
        expect([s.page, s.key?.prevented]).toEqual([3, false]);
        previousScroll = s.scroll;
        s = await press(backward);
        expect([s.page, s.key?.prevented]).toEqual([2, true]);
        if (kind !== 'pdf') {
          expect(s.scroll).toBeLessThan(previousScroll);
          expect(Math.abs(s.markers[1]!)).toBeLessThanOrEqual(1);
        }
        previousScroll = s.scroll;
        s = await press(backward);
        expect([s.page, s.key?.prevented]).toEqual([1, true]);
        if (kind !== 'pdf') expect(s.scroll).toBeLessThan(previousScroll);
        if (kind === 'pdf') {
          s = await press('PageDown');
          expect([s.page, s.key?.prevented]).toEqual([2, true]);
          s = await press('PageUp');
          expect([s.page, s.key?.prevented]).toEqual([1, true]);
        }
        await evaluate(
          `(() => { const d=document.querySelector('iframe').contentWindow.document; const input=d.createElement('input'); input.id='edit'; input.value='text'; d.querySelector('#relic-document').append(input); input.focus(); })()`
        );
        const editingPage = (await state()).page;
        s = await press(forward);
        expect([s.active, s.page, s.key?.prevented]).toEqual([
          'edit',
          editingPage,
          false,
        ]);
        await focus();
        const selected = await evaluate<boolean>(
          `(() => { const w=document.querySelector('iframe').contentWindow; const walker=w.document.createTreeWalker(w.document.querySelector('#relic-document'), NodeFilter.SHOW_TEXT); let node; while ((node=walker.nextNode()) && !node.textContent.trim()) {} if(!node) return false; const range=w.document.createRange(); range.setStart(node,0); range.setEnd(node,1); w.getSelection().removeAllRanges(); w.getSelection().addRange(range); return !w.getSelection().isCollapsed; })()`
        );
        expect(selected).toBe(true);
        const selectedPage = (await state()).page;
        s = await press(forward);
        expect([s.page, s.key?.prevented]).toEqual([selectedPage, false]);
        console.log(
          `${kind}: forward 1>2>3, backward 3>2>1, bounds/modifier/editor/selection honored`
        );
      }
      await open('epub-unpaginated');
      expect(
        await evaluate<number>(
          `document.querySelector('iframe').contentWindow.document.querySelector('#relic-document').tabIndex`
        )
      ).toBe(-1);
      await evaluate(
        `(() => { const body=document.querySelector('iframe').contentWindow.document.body; body.tabIndex=-1; body.focus(); })()`
      );
      const unpaginated = await press('ArrowRight');
      expect(unpaginated.key?.prevented).toBe(false);
      console.log('unpaginated EPUB: trusted arrow is not intercepted');
      for (const kind of ['docx', 'epub-reflow', 'epub-fixed', 'epub-rtl']) {
        await open(kind, true);
        const regions = await evaluate<number[]>(
          `[...document.querySelectorAll('iframe')].map(f=>f.contentWindow.document.querySelector('#relic-document').tabIndex)`
        );
        expect(regions).toEqual([-1, -1]);
        for (const frame of [0, 1]) {
          await evaluate(
            `(() => { const body=document.querySelectorAll('iframe')[${frame}].contentWindow.document.body; body.tabIndex=-1; body.focus(); })()`
          );
          const before = await state(frame);
          const after = await press('ArrowRight', 0, frame);
          expect([after.page, after.key?.prevented]).toEqual([
            before.page,
            false,
          ]);
        }
        console.log(
          `${kind} comparison: trusted arrows do not trigger page navigation in either frame`
        );
      }
    } finally {
      cdp.dispose();
      browser.kill('SIGKILL');
      if (browser.exitCode === null && browser.signalCode === null)
        await once(browser, 'exit');
      server.stop(true);
      await rm(profile, { recursive: true, force: true });
    }
  },
  60_000
);
