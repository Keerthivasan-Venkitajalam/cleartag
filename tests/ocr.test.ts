import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { degrees, PDFDocument, PDFName } from 'pdf-lib';
import { beforeAll, describe, expect, it } from 'vitest';
import TesseractCore from 'tesseract.js-core/tesseract-core-simd-lstm.js';
import { type Analysis, analyze } from '../src/core/analyze';
import { fixAll } from '../src/core/autofix';
import { autoTag } from '../src/core/autotag';
import { batchRow } from '../src/core/batch';
import { audit } from '../src/core/checks';
import type { Matrix } from '../src/core/content';
import { announcements } from '../src/core/html';
import {
  addTextLayer,
  correctWords,
  DOUBTFUL,
  doubtfulWords,
  ocrApplied,
  type OcrLayer,
  type PageRead,
  pagesToRead,
  turnBox,
  typeSizes,
} from '../src/core/ocr';
import { evenLight, type Grey, marksIn, OcrEngine, type OcrLine, type OcrPage, picturesIn, quarterTurn, rotate, unrotate, unturn } from '../src/ocr/engine';
import { check, fixture, openPdf } from './helpers';

const require = createRequire(import.meta.url);
const failed = (a: Analysis) => a.audit.results.filter((c) => c.status === 'fail').map((c) => c.id);
const said = (a: Analysis) => announcements(a.model, a.text).map((x) => `[${x.label}] ${x.text}`.trim());

/** What the engine reads from a page, the way the studio does it: 300 dpi, grey. */
async function read(engine: OcrEngine, a: Analysis, page: number, taken?: PageRead['taken']): Promise<PageRead> {
  const p = await a.pdf!.getPage(page + 1);
  const toPdf = inverse(p.getViewport({ scale: 300 / 72 }).transform as Matrix);
  return { page, read: engine.read(await pageImage(a, page)), toPdf, taken };
}
async function pageImage(a: Analysis, page: number): Promise<Grey> {
  const p = await a.pdf!.getPage(page + 1);
  const viewport = p.getViewport({ scale: 300 / 72 });
  const canvas = createCanvas(Math.round(viewport.width), Math.round(viewport.height));
  await p.render({ canvas, viewport } as never).promise;
  const px = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  const data = new Uint8Array(canvas.width * canvas.height);
  for (let i = 0; i < data.length; i++) data[i] = px[i * 4];
  return { data, width: canvas.width, height: canvas.height };
}
const inverse = ([a, b, c, d, e, f]: Matrix): Matrix => {
  const k = a * d - b * c;
  return [d / k, -b / k, -c / k, a / k, (c * f - d * e) / k, (b * e - a * f) / k];
};

/** A page as if it had been read: lines of words at given places, 10 pixels a letter. */
const line = (text: string, x: number, y: number, more: Partial<OcrLine> = {}): OcrLine => {
  let at = x;
  return {
    height: 20,
    stroke: 0.1,
    block: 0,
    paragraph: 1,
    words: text.split(' ').map((t) => {
      const w = { text: t, confidence: 95, x0: at, x1: at + t.length * 10, y0: y, y1: y };
      at = w.x1 + 6;
      return w;
    }),
    ...more,
  };
};
const pageOf = (lines: OcrLine[], more: Partial<OcrPage> = {}): OcrPage => ({ lines, pictures: [], turns: 0, skew: 0, confidence: 95, ...more });

/** A PDF of one page that is only a grey picture, 612 by 792 points. */
async function picturePdf(change?: (doc: PDFDocument) => void): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const canvas = createCanvas(612, 792);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#eee';
  ctx.fillRect(0, 0, 612, 792);
  const image = await doc.embedPng(await canvas.encode('png'));
  doc.addPage([612, 792]).drawImage(image, { x: 0, y: 0, width: 612, height: 792 });
  change?.(doc);
  return doc.save();
}
/** Pixels of a 612 by 792 picture to an upright page of that size. */
const FLIP: Matrix = [1, 0, 0, -1, 0, 792];

describe('reading a scanned file', () => {
  let engine: OcrEngine;
  let scan: Analysis;
  let layer: OcrLayer;
  let layered: Uint8Array;
  let tagged: Uint8Array;
  let result: Analysis;

  beforeAll(async () => {
    const module = await TesseractCore({
      wasmBinary: readFileSync(require.resolve('tesseract.js-core/tesseract-core-simd-lstm.wasm')),
      print: () => {},
      printErr: () => {},
    });
    const data = gunzipSync(readFileSync(new URL('../node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz', import.meta.url)));
    engine = new OcrEngine(module, [{ code: 'eng', data }]);
    scan = await check('scanned.pdf');
    const todo = pagesToRead(scan)!;
    expect(todo.pages).toEqual([0, 1, 2]);
    // Page 3 carries a stamped number as real text.
    expect([...todo.taken.keys()]).toEqual([2]);
    const reads: PageRead[] = [];
    for (const p of todo.pages) reads.push(await read(engine, scan, p, todo.taken.get(p)));
    ({ bytes: layered, layer } = await addTextLayer(fixture('scanned.pdf'), reads));
    tagged = (await autoTag(layered, openPdf)).bytes;
    result = await analyze(tagged, openPdf);
  }, 120_000);

  it('finds the pages before, and none after', () => {
    expect(failed(scan)).toContain('scanned');
    expect(failed(result)).not.toContain('scanned');
    expect(failed(result)).not.toContain('untagged-content');
    expect(failed(result)).not.toContain('structure-tree');
    expect(pagesToRead(result)).toBeUndefined();
  });

  it('reads headings, text and a picture from a tilted, shadowed page', () => {
    const page = said(result);
    expect(page).toContain('[Heading level 1] Annual Report');
    expect(page.some((t) => t.startsWith('[Heading level 2]') && t.includes('Summary'))).toBe(true);
    expect(page.some((t) => t.includes('completed forty projects this year'))).toBe(true);
    expect(page.filter((t) => t === '[Graphic]').length).toBeGreaterThanOrEqual(1);
  });

  it('keeps words that touch a rule or a bullet, and marks them as doubtful', () => {
    const all = said(result).join('\n');
    expect(all).toContain('Online permits for all building work');
    // The "1" of "Page 1 of 3" reads as a bare stroke; with it, the line is known for a page number.
    expect(layer.words.map((w) => w.text).join(' ')).toContain('Page 1 of 3');
    expect(all).not.toContain('Page');
    const doubtful = doubtfulWords(layer).map((k) => layer.words[k].text);
    expect(doubtful).toContain('Online');
    expect(doubtful).toContain('1');
  });

  it('gives a picture its own box, not the box of the whole page', () => {
    const { scan: drawn, width } = result.model.pages[0];
    const figures = drawn.imageBoxes.filter((b) => b.mcid !== undefined);
    expect(figures).toHaveLength(1);
    expect(figures[0].x1 - figures[0].x0).toBeLessThan(width * 0.6);
  });

  it('reads a page that went through upside down', async () => {
    const upright = await pageImage(scan, 2);
    const flipped = engine.read(quarterTurn(upright, 2));
    expect(flipped.turns).toBe(2);
    expect(flipped.lines.flatMap((l) => l.words.map((w) => w.text)).join(' ')).toContain('descriptive statistics, probability');
  }, 30_000);

  it('finds digits that stand alone in a table, which the engine passes over', () => {
    // A font of the project's own: what a machine calls sans-serif differs, and it may have none at all.
    const font = fileURLToPath(new URL('../node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf', import.meta.url));
    expect(GlobalFonts.registerFromPath(font, 'Test Sans')).toBeTruthy();
    const w = 2550;
    const h = 1100;
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#111';
    ctx.font = '46px "Test Sans"';
    const rows = [
      ['Monday', 'Story hour for children', '4'],
      ['Wednesday', 'Science club in the garden', '7'],
      ['Thursday', 'Chess for all ages', '2'],
      ['Friday', 'Film in the afternoon', '3'],
    ];
    for (const [i, [a, b, c]] of rows.entries()) {
      const y = 250 + i * 110;
      ctx.fillText(a, 300, y);
      ctx.fillText(b, 800, y);
      ctx.fillText(c, 2050, y);
    }
    const px = ctx.getImageData(0, 0, w, h).data;
    const { lines } = engine.read({ data: Uint8Array.from({ length: w * h }, (_, i) => px[i * 4]), width: w, height: h });
    // One character alone may be misread, but it is never missing without a word: it is right, or shown to a person.
    for (const [day, , digit] of rows) {
      const last = lines.find((l) => l.words[0].text === day)!.words.at(-1)!;
      expect(last.x0).toBeGreaterThan(2000);
      expect(last.text === digit || last.confidence < DOUBTFUL).toBe(true);
    }
  });

  it('does not turn a page that reads badly every way up', async () => {
    // Scribbles: marks the size of letters that are none.
    const w = 1700;
    const h = 2200;
    const canvas = createCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.lineWidth = 5;
    let s = 5;
    const next = () => {
      s = (s * 16807) % 2147483647;
      return s / 2147483647;
    };
    for (let y = 200; y < 2000; y += 90)
      for (let x = 150; x < 1500; x += 34) {
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.bezierCurveTo(x + next() * 40, y - next() * 50, x + next() * 30, y + next() * 30, x + next() * 36, y - next() * 44);
        ctx.stroke();
      }
    const px = ctx.getImageData(0, 0, w, h).data;
    const data = Uint8Array.from({ length: w * h }, (_, i) => px[i * 4]);
    expect(engine.read({ data, width: w, height: h }).turns).toBe(0);
  }, 60_000);

  it('does not fail the contrast of blurred print, and has a person look', () => {
    const contrast = { measured: 9, pages: 3, pageCount: 3, failing: [], uncertain: 0, faintScans: [0] };
    const { results } = audit(result.model, result.text!.get, false, { contrast });
    expect(results.find((c) => c.id === 'contrast')?.status).toBe('pass');
    expect(results.find((c) => c.id === 'review-contrast-scan')).toMatchObject({ status: 'review', pages: [1] });
  });

  it('turns a sideways page upright', () => {
    expect(layer.turned).toEqual([1]);
    const [before, after] = [scan, result].map((a) => a.model.pages[1]);
    expect([after.width, after.height]).toEqual([before.height, before.width]);
    expect(said(result)).toContain('[Heading level 1] Quarterly Budget Report');
  });

  it('leaves real text on a scan alone and does not write it twice', () => {
    const all = said(result).join('\n');
    expect(all.match(/CITY-000123/g)).toHaveLength(1);
    expect(layer.words.some((w) => w.text.includes('000123'))).toBe(false);
  });

  it('asks a person to compare the text, and names the unsure words', () => {
    const review = result.audit.results.find((c) => c.id === 'review-ocr');
    expect(review?.status).toBe('review');
    expect(review?.pages).toEqual([1, 2, 3]);
    const unsure = doubtfulWords(layer);
    expect(unsure.length).toBeGreaterThan(0);
    expect(unsure.length).toBeLessThan(layer.words.length / 3);
  });

  it('draws the page exactly as before', async () => {
    const pixels = async (bytes: Uint8Array) => {
      const pdf = await openPdf(bytes.slice());
      const p = await pdf.getPage(1);
      const viewport = p.getViewport({ scale: 1 });
      const canvas = createCanvas(Math.round(viewport.width), Math.round(viewport.height));
      await p.render({ canvas, viewport } as never).promise;
      const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
      await pdf.destroy();
      return data;
    };
    const [a, b] = [await pixels(fixture('scanned.pdf')), await pixels(tagged)];
    let worst = 0;
    for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i] - b[i]));
    // The picture on the page is drawn twice, cut to itself; its edge may differ by a shade.
    expect(worst).toBeLessThan(40);
    expect(a.length).toBe(b.length);
  });

  it('corrects a word in place, with the tags kept', async () => {
    const k = layer.words.findIndex((w) => w.text === 'Annual');
    const fixed = await correctWords([layered, tagged], layer, new Map([[k, 'Biënnial']]));
    expect(fixed.layer.words[k].text).toBe('Biënnial');
    const after = await analyze(fixed.files[1], openPdf);
    expect(said(after).join('\n')).toContain('Biënnial');
    expect(after.model.all.length).toBe(result.model.all.length);
    expect(failed(after)).toEqual(failed(result));
    // And again on top of the first, now taking the word out.
    const gone = await correctWords([fixed.files[1]], fixed.layer, new Map([[k, '']]));
    expect(said(await analyze(gone.files[0], openPdf)).join('\n')).not.toContain('Biënnial');
  });

  it('is part of Fix all when asked, and not otherwise', async () => {
    const without = await fixAll(fixture('scanned.pdf'), 'scanned.pdf', openPdf);
    expect(without.readPages).toBe(0);
    const reads: PageRead[] = [
      { page: 0, read: pageOf([line('Annual Report', 60, 100, { height: 40 }), line('The city completed forty projects', 60, 200)]), toPdf: FLIP },
    ];
    const asked = await fixAll(fixture('scanned.pdf'), 'scanned.pdf', openPdf, { read: async () => reads });
    expect(asked.readPages).toBe(1);
    expect(asked.applied[0]).toMatch(/^Text read on 1 scanned page/);
  });
});

describe('the text layer', () => {
  const lines = [line('Hello invisible world', 72, 100), line('A second line here', 72, 130)];

  it('puts every word where it is printed, with spaces between', async () => {
    const { bytes, layer } = await addTextLayer(await picturePdf(), [{ page: 0, read: pageOf(lines), toPdf: FLIP }]);
    const a = await analyze(bytes, openPdf);
    const runs = a.text!.pages[0].runs;
    expect(runs.map((r) => r.str.trim()).join(' ')).toBe('Hello invisible world A second line here');
    expect(runs[0].box.x0).toBeCloseTo(72, 0);
    // "Hello invisible world" is 50 + 6 + 90 + 6 + 50 pixels wide.
    expect(Math.max(...runs.filter((r) => r.box.y0 > 680).map((r) => r.box.x1))).toBeGreaterThan(272);
    expect(layer.words[1].box.x0).toBeCloseTo(128, 0);
    expect(layer.words[1].box.x1).toBeCloseTo(218, 0);
    expect(failed(a)).not.toContain('fonts-embedded');
    expect(failed(a)).not.toContain('fonts-unicode');
  });

  it('keeps text over a scan that is tilted together in its paragraph', async () => {
    const tilt = Math.tan(0.03);
    const tilted = Array.from({ length: 5 }, (_, i) => {
      const l = line('several words that run right across the width of the page', 60, 100 + i * 26);
      for (const w of l.words) [w.y0, w.y1] = [w.y0 + w.x0 * tilt, w.y1 + w.x1 * tilt];
      return l;
    });
    const { bytes } = await addTextLayer(await picturePdf(), [{ page: 0, read: pageOf(tilted), toPdf: FLIP }]);
    const { summary } = await autoTag(bytes, openPdf);
    expect(summary.paragraphs).toBe(1);
  });

  it('writes any script, and turns presentation forms into letters', async () => {
    const { bytes } = await addTextLayer(await picturePdf(), [{ page: 0, read: pageOf([line('வணக்கம் नमस्ते €5 𝑥', 72, 100)]), toPdf: FLIP }]);
    const a = await analyze(bytes, openPdf);
    const text = a.text!.pages[0].runs.map((r) => r.str).join('');
    for (const part of ['வணக்கம்', 'नमस्ते', '€5', '𝑥']) expect(text).toContain(part);
  });

  it('makes a table from cells that stand apart', async () => {
    const rows = [
      ['Item', 'Share'],
      ['Homework', '30'],
      ['Midterm', '30'],
      ['Final', '40'],
    ].map(([a, b], i) => {
      const l = line(a, 60, 100 + i * 24);
      l.words.push(...line(b, 260, 100 + i * 24).words);
      return l;
    });
    const { bytes } = await addTextLayer(await picturePdf(), [{ page: 0, read: pageOf(rows), toPdf: FLIP }]);
    expect((await autoTag(bytes, openPdf)).summary.tables).toBe(1);
  });

  it('turns pages stored on their side, and leaves pages with links as they are', async () => {
    const turned = await picturePdf((d) => d.getPage(0).setRotation(degrees(90)));
    const toPdf = inverse([0, 1, 1, 0, 0, 0]);
    const { bytes } = await addTextLayer(turned, [{ page: 0, read: pageOf(lines), toPdf }]);
    const page = (await PDFDocument.load(bytes)).getPage(0);
    expect(page.getRotation().angle).toBe(0);
    expect(page.getSize()).toEqual({ width: 792, height: 612 });

    const linked = await picturePdf((d) => {
      const p = d.getPage(0);
      p.setRotation(degrees(90));
      p.node.set(PDFName.of('Annots'), d.context.obj([d.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [10, 10, 50, 50] })]));
    });
    const kept = (await PDFDocument.load((await addTextLayer(linked, [{ page: 0, read: pageOf(lines), toPdf }])).bytes)).getPage(0);
    expect(kept.getRotation().angle).toBe(90);
  });

  it('says which pages could hardly be read', async () => {
    const { layer } = await addTextLayer(await picturePdf(), [{ page: 0, read: pageOf(lines, { confidence: 38 }), toPdf: FLIP }]);
    expect(layer.poor).toEqual([0]);
    expect(ocrApplied(layer)[0]).toContain('page 1 could hardly be read');
  });

  it('leaves a page with nothing on it untouched', async () => {
    const { layer } = await addTextLayer(await picturePdf(), [{ page: 0, read: pageOf([]), toPdf: FLIP }]);
    expect(layer).toMatchObject({ words: [], pages: [], empty: [0] });
  });

  it('gives lines of about the same height one size, and headings another', () => {
    const placed = (height: number, letters: number, paragraph: string, stroke = 0.1) => ({
      words: [{ text: 'x'.repeat(letters), confidence: 90, a: [0, 0] as [number, number], b: [1, 0] as [number, number] }],
      height,
      stroke,
      block: 0,
      paragraph,
    });
    const body = [placed(10, 60, 'a'), placed(10.6, 60, 'a'), placed(9.5, 60, 'b')];
    const title = placed(16, 20, 'c');
    const heavy = placed(10.2, 20, 'd', 0.15);
    const type = typeSizes([...body, title, heavy]);
    expect(new Set([...body, heavy].map(type.size)).size).toBe(1);
    expect(type.size(title)).toBeGreaterThan(type.size(body[0]) * 1.3);
    expect(type.bold(heavy)).toBe(true);
    expect(type.bold(body[0])).toBe(false);
  });

  it('counts a scan as work, not a rebuild, and says how many pages', async () => {
    const a = await check('scanned.pdf');
    expect(batchRow('scanned.pdf', 1, a.audit, pagesToRead(a)?.pages.length)).toMatchObject({ effort: 'Needs work', scanned: 3 });
  });

  it('accepts a page that is only a picture when its alternative text says so', async () => {
    const { bytes } = await addTextLayer(await picturePdf(), [{ page: 0, read: pageOf([line('x y', 60, 100)]), toPdf: FLIP }]);
    expect(failed(await analyze(await picturePdf(), openPdf))).toContain('scanned');
    expect(failed(await analyze(bytes, openPdf))).not.toContain('scanned');
  });
});

describe('pixels', () => {
  const g: Grey = { data: Uint8Array.from({ length: 12 }, (_, i) => i), width: 4, height: 3 };

  it('turns pictures and finds the way back', () => {
    for (const t of [0, 1, 2, 3]) {
      const u = quarterTurn(g, t);
      for (let y = 0; y < u.height; y++)
        for (let x = 0; x < u.width; x++) {
          const [ox, oy] = unturn(x + 0.5, y + 0.5, u, t);
          expect(g.data[Math.floor(oy) * g.width + Math.floor(ox)]).toBe(u.data[y * u.width + x]);
        }
    }
  });

  it('levels a tilted line, whichever way it leans', () => {
    for (const angle of [0.03, -0.03]) {
      const w = 600;
      const h = 300;
      const data = new Uint8Array(w * h).fill(255);
      for (let x = 20; x < 580; x++) {
        const y = Math.round(150 + (x - 300) * Math.tan(angle));
        for (let d = 0; d < 4; d++) data[(y + d) * w + x] = 0;
      }
      const level = rotate({ data, width: w, height: h }, angle);
      const rows = new Set<number>();
      for (let y = 0; y < h; y++) for (let x = 60; x < 540; x++) if (level.data[y * w + x] < 100) rows.add(y);
      expect(rows.size).toBeLessThanOrEqual(6);
      const [bx, by] = unrotate(500, 150, angle, level);
      expect(by).toBeCloseTo(150 + (bx - 300) * Math.tan(angle), 0);
    }
  });

  it('evens out a shadow and keeps the ink dark', () => {
    const w = 480;
    const h = 240;
    const data = Uint8Array.from({ length: w * h }, (_, i) => {
      const x = i % w;
      const paper = 240 - (x / w) * 90;
      return x % 40 < 6 && Math.floor(i / w) % 40 < 20 ? paper * 0.2 : paper;
    });
    const out = evenLight({ data, width: w, height: h });
    const at = (x: number, y: number) => out.data[y * w + x];
    expect(Math.abs(at(20, 100) - at(460, 100))).toBeLessThan(12);
    expect(at(442, 85)).toBeLessThan(90);
  });

  it('tells pictures from text, rules and tables', () => {
    const w = 1200;
    const h = 1600;
    const data = new Uint8Array(w * h).fill(250);
    const fill = (x0: number, y0: number, x1: number, y1: number) => {
      for (let y = y0; y < y1; y++) data.fill(40, y * w + x0, y * w + x1);
    };
    // Bars of a chart, a rule, and a line of words.
    for (const x of [200, 280, 360]) fill(x, 500, x + 50, 700);
    fill(100, 300, 1100, 303);
    const words = Array.from({ length: 8 }, (_, i) => ({ x0: 100 + i * 120, y0: 100, x1: 200 + i * 120, y1: 130 }));
    for (const b of words) fill(b.x0, b.y0, b.x1, b.y1);
    const found = picturesIn({ data, width: w, height: h }, words);
    expect(found).toHaveLength(1);
    expect(found[0].x0).toBeLessThanOrEqual(200);
    expect(found[0].x1).toBeGreaterThanOrEqual(410);
    expect(found[0].y0).toBeGreaterThan(400);
  });

  it('finds letter-sized ink that no word covers, and not specks or rules', () => {
    const w = 1000;
    const h = 1000;
    const data = new Uint8Array(w * h).fill(250);
    const fill = (x0: number, y0: number, x1: number, y1: number) => {
      for (let y = y0; y < y1; y++) data.fill(30, y * w + x0, y * w + x1);
    };
    fill(500, 500, 520, 532); // a digit
    fill(700, 500, 704, 504); // a speck
    fill(100, 700, 900, 703); // a rule
    fill(200, 500, 300, 532); // a word, read already
    const found = marksIn({ data, width: w, height: h }, [{ x0: 200, y0: 500, x1: 300, y1: 532 }], 46);
    expect(found).toEqual([{ x0: 500, y0: 500, x1: 520, y1: 532 }]);
  });

  it('keeps a turned page inside its new box', () => {
    const view = { x0: 10, y0: 20, x1: 210, y1: 320 };
    for (const q of [0, 1, 2, 3]) {
      const { matrix: m, width, height } = turnBox(view, q);
      for (const [x, y] of [
        [10, 20],
        [210, 320],
        [10, 320],
      ]) {
        const px = m[0] * x + m[2] * y + m[4];
        const py = m[1] * x + m[3] * y + m[5];
        expect(px === 0 || px === width).toBe(true);
        expect(py === 0 || py === height).toBe(true);
      }
    }
  });
});
