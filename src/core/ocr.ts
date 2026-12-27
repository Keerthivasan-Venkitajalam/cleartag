import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString } from 'pdf-lib';
import type { OcrPage } from '../ocr/engine';
import { findTargets, insertAt, STRIP } from './autotag';
import { type Matrix, multiply, tokenize } from './content';
import type { Analysis } from './analyze';
import { joinStreams, type Model, pageContents, type PageInfo, resourcesOf } from './model';
import type { Box } from './text';

// Puts the text read from a scanned page back into the PDF, as invisible text exactly over the
// words in the picture. The page looks the same, but the words can now be selected, searched and
// tagged. The font has no shapes at all, only widths, so nothing can ever show through.
//
// Each stretch of a line is one text operation, because automatic tagging gives each operation a
// tag of its own, and tables are found from the stretches. A comment in front of it carries its
// number, so a word corrected later is replaced in place and every tag stays.

// ---------- which pages ----------

export interface ScannedPages {
  /** Pictures without any text. */
  scans: number[];
  /** Page-sized pictures with only a stamp, a page number or the like as real text. */
  stamped: number[];
}

/** The pages whose text is only in a picture. Works on the structure alone, without drawing anything. */
export function scannedPages(model: Model): ScannedPages {
  const scans: number[] = [];
  const stamped: number[] = [];
  for (const p of model.pages) {
    if (!p.scan.images) continue;
    if (p.scan.textOps === 0) scans.push(p.index);
    else if (p.scan.textOps <= 3 && pictureShare(p) > 0.85) stamped.push(p.index);
  }
  return { scans, stamped };
}

export interface ToRead {
  pages: number[];
  /** Real text already on some of them (stamps, page numbers), by page. */
  taken: Map<number, Box[]>;
}

/** What text recognition would read in this file, or nothing: tagged and encrypted files are left alone. */
export function pagesToRead(a: Pick<Analysis, 'audit' | 'model' | 'encrypted'> & Partial<Pick<Analysis, 'text'>>): ToRead | undefined {
  if (a.audit.tagged || a.encrypted) return undefined;
  const { scans, stamped } = scannedPages(a.model);
  if (!scans.length && !stamped.length) return undefined;
  const taken = new Map(stamped.map((p) => [p, (a.text?.pages[p]?.runs ?? []).map((r) => r.box)]));
  return { pages: [...scans, ...stamped].sort((x, y) => x - y), taken };
}

/** What was done, for the list of changes. */
export function ocrApplied(layer: OcrLayer): string[] {
  const n = layer.pages.length;
  const list = (pages: number[]) => pages.map((p) => p + 1).join(', ');
  return [
    `Text read on ${n} scanned page${n === 1 ? '' : 's'} (${layer.words.length} words${layer.poor.length ? `; page${layer.poor.length === 1 ? '' : 's'} ${list(layer.poor)} could hardly be read` : ''})`,
    ...(layer.turned.length ? [`Page${layer.turned.length === 1 ? '' : 's'} ${list(layer.turned)} turned upright`] : []),
  ];
}

/** Words the engine was unsure of, in reading order. Lone marks are not worth a person's time. */
export const doubtfulWords = (layer: OcrLayer): number[] =>
  layer.words.flatMap((w, k) => (w.text && w.confidence < DOUBTFUL && /[\p{L}\p{N}]/u.test(w.text) ? [k] : []));

function pictureShare(p: PageInfo): number {
  const view = viewOf(p.dict);
  let all: Box | undefined;
  for (const b of p.scan.imageBoxes)
    all = all ? { x0: Math.min(all.x0, b.x0), y0: Math.min(all.y0, b.y0), x1: Math.max(all.x1, b.x1), y1: Math.max(all.y1, b.y1) } : b;
  if (!all) return 0;
  const w = Math.min(all.x1, view.x1) - Math.max(all.x0, view.x0);
  const h = Math.min(all.y1, view.y1) - Math.max(all.y0, view.y0);
  return (Math.max(0, w) * Math.max(0, h)) / ((view.x1 - view.x0) * (view.y1 - view.y0) || 1);
}

/** The visible part of a page: its crop box, within the media box. */
function viewOf(page: PDFDict): Box {
  const boxOf = (key: string): Box | undefined => {
    for (let d: PDFDict | undefined = page, k = 0; d && k < 32; d = d.lookupMaybe(PDFName.of('Parent'), PDFDict), k++) {
      const a = d.lookup(PDFName.of(key));
      if (!(a instanceof PDFArray) || a.size() !== 4) continue;
      const [x0, y0, x1, y1] = a.asArray().map((_, i) => {
        const v = a.lookup(i);
        return v instanceof PDFNumber ? v.asNumber() : 0;
      });
      return { x0: Math.min(x0, x1), y0: Math.min(y0, y1), x1: Math.max(x0, x1), y1: Math.max(y0, y1) };
    }
    return undefined;
  };
  const media = boxOf('MediaBox') ?? { x0: 0, y0: 0, x1: 612, y1: 792 };
  const crop = boxOf('CropBox');
  if (!crop) return media;
  const both = { x0: Math.max(media.x0, crop.x0), y0: Math.max(media.y0, crop.y0), x1: Math.min(media.x1, crop.x1), y1: Math.min(media.y1, crop.y1) };
  return both.x1 > both.x0 && both.y1 > both.y0 ? both : media;
}

// ---------- the layer ----------

export interface PageRead {
  page: number;
  read: OcrPage;
  /** From pixels of the picture that was read to the page's user space. */
  toPdf: Matrix;
  /** Where the page has real text already: recognised words there are left out. */
  taken?: Box[];
}

/** A recognised word, where it now is in the file. */
export interface LayerWord {
  text: string;
  confidence: number;
  page: number;
  segment: number;
  /** Along the baseline, in points from the start of the segment. */
  start: number;
  end: number;
  /** Around the word, in user space. */
  box: Box;
}

interface Segment {
  page: number;
  /** Font size in points. */
  size: number;
  words: number[];
}

/** What was recognised and where it was written: kept while the file is open, to correct words. */
export interface OcrLayer {
  words: LayerWord[];
  segments: Segment[];
  /** Every character used, after a letter for its width, in the order of its code in the font. */
  chars: string[];
  pages: number[];
  /** Pages where nothing was found. */
  empty: number[];
  /** Pages turned upright. */
  turned: number[];
  /** Pages that could hardly be read: handwriting, very faint print, or a language not chosen. */
  poor: number[];
}

/** Below this mean confidence what was read of a page is mostly guesses. */
const POOR = 55;

/** Words the engine was this sure of or less are shown to a person. */
export const DOUBTFUL = 80;

/** Resource names of the font, plain and bold. */
const NAMES = ['CTocr', 'CTocrB'] as const;
const SCAN = 'CTscan';
/** Fonts of recognised text: ClearTag's, Tesseract's and OCRmyPDF's, Acrobat's. */
const OCR_FONT = /ClearTagBlank|GlyphLess|HiddenHorzOCR|HiddenVertOCR/i;

/** Pages (from 0) whose text was read from a picture, by ClearTag or another program. */
export const ocrPages = (model: Model): number[] =>
  [...new Set(model.fonts.filter((f) => OCR_FONT.test(f.name)).flatMap((f) => f.pages))].sort((a, b) => a - b);

const PUA = /[\p{Cc}\p{Cs}]/gu;

export async function addTextLayer(bytes: Uint8Array, reads: PageRead[]): Promise<{ bytes: Uint8Array; layer: OcrLayer }> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: false });
  if (doc.isEncrypted) throw new Error('Encrypted PDFs can not be changed here.');
  const layer: OcrLayer = { words: [], segments: [], chars: [], pages: [], empty: [], turned: [], poor: [] };
  const codes = new Map<string, number>();
  const pages = doc.getPages();
  const prepared = reads.map((r) => prepare(r, pages[r.page].node, pages[r.page].getRotation().angle));
  const type = typeSizes(prepared.flatMap((p) => p.lines));
  const fonts = [doc.context.nextRef(), doc.context.nextRef()];
  const used = new Set<0 | 1>();

  for (const p of prepared) {
    const { node } = pages[p.read.page];
    if (p.bake) {
      node.set(PDFName.of('Rotate'), PDFNumber.of(0));
      const box = doc.context.obj([0, 0, p.bake.width, p.bake.height]);
      for (const key of ['MediaBox', 'CropBox']) node.set(PDFName.of(key), box);
      for (const key of ['BleedBox', 'TrimBox', 'ArtBox']) node.delete(PDFName.of(key));
      if (p.read.read.turns) layer.turned.push(p.read.page);
    }
    if (!p.lines.length && !p.bake) {
      layer.empty.push(p.read.page);
      continue;
    }
    if (p.lines.length) {
      layer.pages.push(p.read.page);
      if (p.read.read.confidence < POOR) layer.poor.push(p.read.page);
    } else layer.empty.push(p.read.page);

    // The text, block by block, with the pictures among it.
    const out: string[] = [];
    const weights = new Set<0 | 1>();
    const pictures = p.lines.length && p.bare ? p.pictures : [];
    for (const item of [...p.lines.map((l) => ({ block: l.block, line: l })), ...pictures.map((x) => ({ block: x.block, picture: x.box }))].sort(
      (a, b) => a.block - b.block,
    )) {
      if ('picture' in item) {
        const b = item.picture;
        out.push(`q ${num(b.x0)} ${num(b.y0)} ${num(b.x1 - b.x0)} ${num(b.y1 - b.y0)} re W n${matrix(p.bake?.matrix)} /${SCAN} Do Q`);
        continue;
      }
      const { line } = item;
      const size = type.size(line);
      const bold = type.bold(line);
      weights.add(bold ? 1 : 0);
      for (const words of segmentsOf(line, size)) out.push(write(layer, codes, p.read.page, words, size, bold));
    }

    const original = joinStreams(pageContents(node));
    const res = node.Resources();
    const strips = findTargets(original, resourcesOf(doc, res)).filter((t) => t.kind === 'strip');
    const clean = strips.length ? insertAt(original, strips.map(STRIP)) : original;
    let body: Uint8Array = enclose(clean);
    const resources = ownResources(doc, node, res);
    if (pictures.length) {
      // Drawn once as the page, and again, cut to each picture on it, so that a tag can point at it.
      const old = p.view;
      const form = doc.context.flateStream(clean, {
        Type: 'XObject',
        Subtype: 'Form',
        BBox: [old.x0, old.y0, old.x1, old.y1],
        Resources: res ?? {},
      });
      entry(doc, resources, 'XObject').set(PDFName.of(SCAN), doc.context.register(form));
      body = enc.encode(`/${SCAN} Do`);
    }
    if (weights.size) {
      const font = entry(doc, resources, 'Font');
      for (const w of weights) {
        font.set(PDFName.of(NAMES[w]), fonts[w]);
        used.add(w);
      }
    }
    // A page that is nothing but a picture of itself is decoration under its text.
    const scan = p.bare && p.lines.length > 0;
    const stream = concat(
      enc.encode(`${scan ? '/Artifact BMC\n' : ''}q${matrix(p.bake?.matrix)}\n`),
      body,
      enc.encode(`\nQ\n${scan ? 'EMC\n' : ''}${out.join('\n')}\n`),
    );
    node.set(PDFName.of('Contents'), doc.context.register(doc.context.flateStream(stream)));
  }
  layer.chars = [...codes.keys()];
  writeFonts(
    doc,
    [...used].map((w) => ({ ref: fonts[w], bold: w === 1 })),
    layer.chars,
  );
  return { bytes: await doc.save({ useObjectStreams: false }), layer };
}

/**
 * Replaces recognised words in a file that carries the layer (whatever tags and fixes were added
 * since). An empty correction takes the word out. The layer itself is updated once per call, so
 * pass every file that needs the change together.
 */
export async function correctWords(files: Uint8Array[], layer: OcrLayer, corrections: Map<number, string>): Promise<{ files: Uint8Array[]; layer: OcrLayer }> {
  const words = layer.words.map((w, k) => (corrections.has(k) ? { ...w, text: tidy(corrections.get(k)!), confidence: 100 } : w));
  const codes = new Map(layer.chars.map((c, k) => [c, k + 1]));
  const next: OcrLayer = { ...layer, words };
  const changed = new Map<number, string>();
  for (const k of corrections.keys()) {
    const s = layer.words[k]?.segment;
    if (s !== undefined && !changed.has(s)) changed.set(s, show(next, codes, layer.segments[s]));
  }
  next.chars = [...codes.keys()];
  const out: Uint8Array[] = [];
  for (const bytes of files) {
    const doc = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: false });
    const pages = doc.getPages();
    for (const page of new Set([...changed.keys()].map((s) => layer.segments[s].page))) {
      const { node } = pages[page];
      // One byte per character, so nothing but the text operations changes.
      const content = bytesToText(joinStreams(pageContents(node))).replace(
        /(%ocr (\d+)\n(?:[^%]*? BDC\n)?)<[0-9A-F]*> Tj/g,
        (all, head: string, id: string) => {
          const fresh = changed.get(Number(id));
          return fresh === undefined ? all : `${head}${fresh}`;
        },
      );
      node.set(PDFName.of('Contents'), doc.context.register(doc.context.flateStream(textToBytes(content))));
    }
    const refs = new Map<string, { ref: PDFRef; bold: boolean }>();
    for (const p of layer.pages) {
      const font = pages[p].node.Resources()?.lookupMaybe(PDFName.of('Font'), PDFDict);
      for (const [k, name] of NAMES.entries()) {
        const ref = font?.get(PDFName.of(name));
        if (ref instanceof PDFRef) refs.set(ref.toString(), { ref, bold: k === 1 });
      }
    }
    writeFonts(doc, [...refs.values()], next.chars);
    out.push(await doc.save({ useObjectStreams: false }));
  }
  return { files: out, layer: next };
}

// ---------- from pixels to the page ----------

interface PlacedWord {
  text: string;
  confidence: number;
  /** Baseline at the start and the end of the word, in user space. */
  a: [number, number];
  b: [number, number];
}

interface PlacedLine {
  words: PlacedWord[];
  /** Height of the type in points. */
  height: number;
  stroke: number;
  block: number;
  paragraph: string;
}

interface Prepared {
  read: PageRead;
  lines: PlacedLine[];
  pictures: Array<{ box: Box; block: number }>;
  /** The page's visible box before any turning. */
  view: Box;
  bake?: { matrix: Matrix; width: number; height: number };
  /** The page has no text of its own. */
  bare: boolean;
}

function prepare(r: PageRead, node: PDFDict, rotation: number): Prepared {
  const view = viewOf(node);
  const quarter = (((Math.round(rotation / 90) + r.read.turns) % 4) + 4) % 4;
  const annots = node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  // Links and fields are placed on the page as it is, so a page that has some is not turned.
  const turning = (rotation % 360 !== 0 || r.read.turns !== 0) && !annots?.size();
  const bake = turning ? turnBox(view, quarter) : undefined;
  const m = bake ? multiply(r.toPdf, bake.matrix) : r.toPdf;
  const scale = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
  const at = (x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  const taken = (r.taken ?? []).map((b) => (bake ? mapBox(b, bake.matrix) : b));
  const lines: PlacedLine[] = [];
  for (const l of r.read.lines) {
    const height = l.height * scale;
    const words = l.words
      .map((w) => ({ text: tidy(w.text), confidence: w.confidence, a: at(w.x0, w.y0), b: at(w.x1, w.y1) }))
      .filter((w) => w.text && !taken.some((t) => coveredBy(wordBox(w.a, w.b, height), t)));
    if (words.length) lines.push({ words, height, stroke: l.stroke, block: l.block, paragraph: `${r.page}.${l.paragraph}` });
  }
  const page = (view.x1 - view.x0) * (view.y1 - view.y0);
  const pictures = r.read.pictures
    .map(({ box: [x0, y0, x1, y1], block }) => {
      const [ax, ay] = at(x0, y0);
      const [bx, by] = at(x1, y1);
      return { block, box: { x0: Math.min(ax, bx), y0: Math.min(ay, by), x1: Math.max(ax, bx), y1: Math.max(ay, by) } };
    })
    // Smudges, rules and stains are not pictures.
    .filter(({ box: b }) => b.x1 - b.x0 >= 30 && b.y1 - b.y0 >= 30 && (b.x1 - b.x0) * (b.y1 - b.y0) >= page * 0.01);
  return { read: r, lines, pictures, view, bake, bare: !r.taken };
}

/** The page after `quarter` turns clockwise: where a point goes, and the new size. */
export function turnBox(v: Box, quarter: number): { matrix: Matrix; width: number; height: number } {
  const w = v.x1 - v.x0;
  const h = v.y1 - v.y0;
  if (quarter === 1) return { matrix: [0, -1, 1, 0, -v.y0, v.x1], width: h, height: w };
  if (quarter === 2) return { matrix: [-1, 0, 0, -1, v.x1, v.y1], width: w, height: h };
  if (quarter === 3) return { matrix: [0, 1, -1, 0, v.y1, -v.x0], width: h, height: w };
  return { matrix: [1, 0, 0, 1, -v.x0, -v.y0], width: w, height: h };
}

function mapBox(b: Box, m: Matrix): Box {
  const xs = [b.x0, b.x1].flatMap((x) => [b.y0, b.y1].map((y) => m[0] * x + m[2] * y + m[4]));
  const ys = [b.x0, b.x1].flatMap((x) => [b.y0, b.y1].map((y) => m[1] * x + m[3] * y + m[5]));
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

/** Around a word, from its baseline and the height of its line. */
function wordBox(a: [number, number], b: [number, number], height: number): Box {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  // Up from the baseline, in the direction the letters stand.
  const ux = (-(b[1] - a[1]) / len) * height;
  const uy = ((b[0] - a[0]) / len) * height;
  const pts = [a, b].flatMap(([x, y]) => [
    [x - ux * 0.24, y - uy * 0.24],
    [x + ux * 0.8, y + uy * 0.8],
  ]);
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

function coveredBy(b: Box, t: Box): boolean {
  const w = Math.min(b.x1, t.x1) - Math.max(b.x0, t.x0);
  const h = Math.min(b.y1, t.y1) - Math.max(b.y0, t.y0);
  return w > 0 && h > 0 && w * h > 0.5 * (b.x1 - b.x0) * (b.y1 - b.y0);
}

/** A line cut where the gaps are too wide to be spaces: the cells of a table row, a page number at the edge. */
function segmentsOf(line: PlacedLine, size: number): PlacedWord[][] {
  const out: PlacedWord[][] = [];
  for (const w of line.words) {
    const last = out.at(-1)?.at(-1);
    if (last && Math.hypot(w.a[0] - last.b[0], w.a[1] - last.b[1]) <= size * 1.05) out.at(-1)!.push(w);
    else out.push([w]);
  }
  return out;
}

// ---------- type size and weight ----------

const lettersIn = (l: PlacedLine) => l.words.reduce((n, w) => n + [...w.text].length, 0);

/**
 * The engine measures each line a little differently, and headings are told from type size, so
 * lines of a paragraph share a size, and sizes close to the body's (or each other's) become one.
 */
export function typeSizes(lines: PlacedLine[]): { size: (l: PlacedLine) => number; bold: (l: PlacedLine) => boolean } {
  const paragraphs = new Map<string, PlacedLine[]>();
  for (const l of lines) (paragraphs.get(l.paragraph) ?? paragraphs.set(l.paragraph, []).get(l.paragraph)!).push(l);
  const own = new Map<PlacedLine, number>();
  for (const group of paragraphs.values()) {
    const middle = median(group.map((l) => [l.height, lettersIn(l)]));
    // A few letters do not measure well (brackets are tall, "on a" is low): they go with the rest.
    for (const l of group) own.set(l, Math.abs(l.height / middle - 1) <= 0.15 || lettersIn(l) < 12 ? middle : l.height);
  }
  // The body is the size most of the letters are near.
  const weights = lines.map((l) => [own.get(l)!, lettersIn(l)] as [number, number]);
  const near = (h: number, tolerance: number) => weights.filter(([x]) => Math.abs(x / h - 1) <= tolerance);
  const total = (w: Array<[number, number]>) => w.reduce((n, [, k]) => n + k, 0);
  let body = 0;
  let most = 0;
  for (const [h] of weights) {
    const n = total(near(h, 0.08));
    if (n > most) [body, most] = [h, n];
  }
  if (body) body = median(near(body, 0.08));
  const steps: number[] = [];
  const snapped = (h: number) => {
    if (Math.abs(h / body - 1) <= 0.13) return body;
    const step = steps.find((s) => Math.abs(h / s - 1) <= 0.08);
    if (step) return step;
    steps.push(h);
    return h;
  };
  const sizes = new Map<PlacedLine, number>();
  for (const l of [...lines].sort((a, b) => lettersIn(b) - lettersIn(a))) sizes.set(l, Math.max(1, Math.round((snapped(own.get(l)!) / TYPE_HEIGHT) * 10) / 10));

  // Blur and ink spread thicken small type more than large, so weight is compared at the same size.
  const stroke = (h: number) => {
    const inked = lines.filter((l) => l.stroke > 0);
    const same = inked.filter((l) => Math.abs(l.height / h - 1) <= 0.2);
    return median((same.reduce((n, l) => n + lettersIn(l), 0) >= 200 ? same : inked).map((l) => [l.stroke, lettersIn(l)]));
  };
  const bold = (l: PlacedLine) => lettersIn(l) >= 3 && l.stroke > 0 && l.stroke > stroke(l.height) * BOLDER;
  return { size: (l) => sizes.get(l) ?? 10, bold };
}

/** From the deepest descender to the tallest ascender, as a share of the font size. */
const TYPE_HEIGHT = 0.92;
/** How much thicker than usual the strokes of bold type are. */
const BOLDER = 1.2;

function median(values: Array<[number, number]>): number {
  const sorted = values.filter(([, w]) => w > 0).sort((a, b) => a[0] - b[0]);
  const half = sorted.reduce((n, [, w]) => n + w, 0) / 2;
  let acc = 0;
  for (const [v, w] of sorted) {
    acc += w;
    if (acc >= half) return v;
  }
  return 0;
}

// ---------- writing text ----------

const enc = new TextEncoder();
const num = (v: number) => String(Math.round(v * 1000) / 1000);
const matrix = (m?: Matrix) => (m ? ` ${m.map((v) => String(Math.round(v * 1e6) / 1e6)).join(' ')} cm` : '');
const tidy = (t: string) => t.normalize('NFC').replace(PUA, '').replace(/\s+/g, ' ').trim();

/** Widths of the blank glyphs, in thousandths of the font size (scripts/make-blank-font.py). */
const NARROWEST = 100;
const WIDEST = 1200;
const STEP = 50;
const classOf = (w: number) => Math.round((Math.min(WIDEST, Math.max(NARROWEST, w)) - NARROWEST) / STEP);
const widthOf = (cls: number) => NARROWEST + cls * STEP;
/** About how wide a printed letter is. */
const usualWidth = (c: string) =>
  /[ijlI.,;:'!|’‘·]/.test(c)
    ? 280
    : /[ftr()[\]-]/.test(c)
      ? 340
      : /[mwMW—]/.test(c)
        ? 850
        : /[A-Z0-9]/.test(c)
          ? 640
          : /[^\p{Script=Latin}\p{P}\p{N}]/u.test(c)
            ? 700
            : 520;

/** The font's code for a character at one of its widths: a character has a code per width used. */
const codeOf = (codes: Map<string, number>, c: string, cls: number) => {
  const key = String.fromCharCode(0x41 + cls) + c;
  const k = codes.get(key) ?? codes.size + 1;
  codes.set(key, k);
  return k.toString(16).toUpperCase().padStart(4, '0');
};

/** One stretch of a line as a text operation; records its words. */
function write(layer: OcrLayer, codes: Map<string, number>, page: number, words: PlacedWord[], size: number, bold: boolean): string {
  const [ox, oy] = words[0].a;
  const [ex, ey] = words.at(-1)!.b;
  const length = Math.hypot(ex - ox, ey - oy) || 1;
  const cos = (ex - ox) / length;
  const sin = (ey - oy) / length;
  const along = ([x, y]: [number, number]) => (x - ox) * cos + (y - oy) * sin;
  const id = layer.segments.length;
  const segment: Segment = { page, size, words: [] };
  for (const w of words) {
    segment.words.push(layer.words.length);
    layer.words.push({
      text: w.text,
      confidence: w.confidence,
      page,
      segment: id,
      start: along(w.a),
      end: along(w.b),
      box: wordBox(w.a, w.b, size * TYPE_HEIGHT),
    });
  }
  layer.segments.push(segment);
  const tm = [cos, sin, -sin, cos].map((v) => String(Math.round(v * 1e5) / 1e5)).join(' ');
  return `BT 3 Tr /${NAMES[bold ? 1 : 0]} ${num(size)} Tf ${tm} ${num(ox)} ${num(oy)} Tm\n%ocr ${id}\n${show(layer, codes, segment)}\nET`;
}

/**
 * The words of a segment, with spaces between them and after the last. Every letter takes the
 * width that brings the end of its word closest to where it ends on the page, and every space
 * reaches to the next word, so what a reader highlights is what is printed there.
 */
function show(layer: OcrLayer, codes: Map<string, number>, s: Segment): string {
  const words = s.words.map((k) => layer.words[k]).filter((w) => w.text);
  const em = 1000 / s.size;
  let hex = '';
  let at = 0;
  const put = (c: string, width: number) => {
    const cls = classOf(width);
    hex += codeOf(codes, c, cls);
    at += widthOf(cls);
  };
  for (const [k, w] of words.entries()) {
    const next = words[k + 1];
    const letters = [...w.text];
    // A space of at least a fifth of the size stays between words, however tightly they are set.
    const end = next ? Math.min(w.end * em, next.start * em - 200) : w.end * em;
    let left = letters.reduce((n, c) => n + usualWidth(c), 0);
    for (const c of letters) {
      const share = usualWidth(c);
      put(c, ((end - at) * share) / left);
      left -= share;
    }
    put(' ', next ? Math.max(200, next.start * em - at) : 250);
  }
  return `<${hex || codeOf(codes, ' ', classOf(250))}> Tj`;
}

/** The original content between q and Q, whatever it leaves open or closes too often. */
function enclose(data: Uint8Array): Uint8Array {
  let depth = 0;
  let lowest = 0;
  for (const t of tokenize(data)) {
    if (t.kind !== 'op') continue;
    if (t.value === 'q') depth++;
    else if (t.value === 'Q') lowest = Math.min(lowest, --depth);
  }
  if (!depth && !lowest) return data;
  return concat(enc.encode('q '.repeat(-lowest)), data, enc.encode(` ${'Q '.repeat(depth - lowest)}`));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function bytesToText(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
}
const textToBytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

/** The page's resources as a dictionary of its own: pages often share one, or inherit it. */
function ownResources(doc: PDFDocument, node: PDFDict, res: PDFDict | undefined): PDFDict {
  const own = doc.context.obj({}) as PDFDict;
  for (const [k, v] of res?.entries() ?? []) own.set(k, v);
  node.set(PDFName.of('Resources'), own);
  return own;
}

/** A category of the resources (fonts, XObjects), copied so a shared one is not changed. */
function entry(doc: PDFDocument, resources: PDFDict, category: string): PDFDict {
  const own = doc.context.obj({}) as PDFDict;
  const old = resources.lookup(PDFName.of(category));
  if (old instanceof PDFDict) for (const [k, v] of old.entries()) own.set(k, v);
  resources.set(PDFName.of(category), own);
  return own;
}

// ---------- the font ----------

/** Made by scripts/make-blank-font.py: empty glyphs, 100 to 1200 wide. */
const BLANK_FONT =
  'AAEAAAAKAIAAAwAgT1MvMkV2RRAAAAEoAAAAYGNtYXABNP//AAAB6AAAADxnbHlmAAAAAAAAAlgAAAABaGVhZCnsaWAAAACsAAAANmhoZWEDhgPtAAAA5AAAACRobXR4PFoAAAAAAYgAAABgbG9jYQAAAAAAAAIkAAAAMm1heHAAGQACAAABCAAAACBuYW1lB1IXQQAAAlwAAACAcG9zdAADAAAAAALcAAAAIAABAAAAAQAANc0GwF8PPPUAAwPoAAAAAOVrFEAAAAAA5WsUQAAAAAAAAAAAAAAAAwACAAAAAAAAAAEAAAOE/yQAAASwAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAYAAEAAAAYAAAAAAAAAAAAAgAAAAAAAAAAAAAAAAAAAAAAAwKEAZAABQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAAAAAAAAAAAAAAAAPz8/PwAAACAAoAOE/yQAAAOEANwAAAAAAAAAAAAAAAAAAAAgAAAB9AAAAGQAAACWAAAAyAAAAPoAAAEsAAABXgAAAZAAAAHCAAAB9AAAAiYAAAJYAAACigAAArwAAALuAAADIAAAA1IAAAOEAAADtgAAA+gAAAQaAAAETAAABH4AAASwAAAAAAACAAAAAwAAABQAAwABAAAAFAAEACgAAAAGAAQAAQACACAAoP//AAAAIACg////5P9kAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQANgADAAEECQABABwAAAADAAEECQACAA4AHAADAAEECQAFAAYAKgADAAEECQAGABoAMABDAGwAZQBhAHIAVABhAGcAIABCAGwAYQBuAGsAUgBlAGcAdQBsAGEAcgAxAC4AMABDAGwAZQBhAHIAVABhAGcAQgBsAGEAbgBrAAMAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

function writeFonts(doc: PDFDocument, fonts: Array<{ ref: PDFRef; bold: boolean }>, chars: string[]): void {
  const ctx = doc.context;
  const file = ctx.register(ctx.flateStream(Uint8Array.from(atob(BLANK_FONT), (c) => c.charCodeAt(0))));
  const gids = new Uint8Array((chars.length + 1) * 2);
  const widths: number[] = [500];
  for (const [k, c] of chars.entries()) {
    const cls = c.charCodeAt(0) - 0x41;
    gids[(k + 1) * 2 + 1] = cls + 1;
    widths.push(widthOf(cls));
  }
  const map = ctx.register(ctx.flateStream(gids));
  const unicode = ctx.register(ctx.flateStream(toUnicode(chars)));
  // Bold is only a name here: it tells tagging (and other tools) what the printed type looks like.
  for (const { ref, bold } of fonts) {
    const name = bold ? 'ClearTagBlank-Bold' : 'ClearTagBlank';
    ctx.assign(
      ref,
      ctx.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: name, Encoding: 'Identity-H', ToUnicode: unicode, DescendantFonts: [descendant(name, bold)] }),
    );
  }

  function descendant(name: string, bold: boolean): PDFRef {
    const descriptor = ctx.register(
      ctx.obj({
        Type: 'FontDescriptor',
        FontName: name,
        Flags: 4,
        FontBBox: [0, -220, 1000, 900],
        ItalicAngle: 0,
        Ascent: 900,
        Descent: -220,
        CapHeight: 700,
        StemV: bold ? 140 : 80,
        FontFile2: file,
      }),
    );
    return ctx.register(
      ctx.obj({
        Type: 'Font',
        Subtype: 'CIDFontType2',
        BaseFont: name,
        CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 },
        FontDescriptor: descriptor,
        DW: 500,
        W: [0, widths],
        CIDToGIDMap: map,
      }),
    );
  }
}

function toUnicode(chars: string[]): Uint8Array {
  const utf16 = (c: string) => PDFHexString.fromText(c).asString().replace(/^FEFF/i, '');
  const lines = chars.map((c, k) => `<${(k + 1).toString(16).toUpperCase().padStart(4, '0')}> <${utf16(c.slice(1))}>`);
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i += 100) {
    const part = lines.slice(i, i + 100);
    blocks.push(`${part.length} beginbfchar\n${part.join('\n')}\nendbfchar`);
  }
  return enc.encode(
    `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${blocks.join('\n')}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n`,
  );
}
