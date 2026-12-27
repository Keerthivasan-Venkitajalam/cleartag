import type { PDFDocumentProxy } from 'pdfjs-dist';
import wasmUrl from 'tesseract.js-core/tesseract-core-simd-lstm.wasm?url';
import type { Matrix } from '../core/content';
import type { PageRead } from '../core/ocr';
import type { Box } from '../core/text';
import type { OcrPage } from '../ocr/engine';
import type { FromWorker, ToWorker } from '../ocr/worker';

// Reads scanned pages in the browser: each page is drawn at 300 dpi and handed to a few workers.
// The engine and its languages ship with the app (public/ocr, from scripts/copy-ocr.mjs).

export interface OcrLanguage {
  /** File name in public/ocr, and Tesseract's own code. */
  code: string;
  name: string;
  /** Language tag for the document. */
  tag: string;
  /** Read together with these: scripts that are usually mixed with English. */
  with?: string[];
  /** Opened by the person from their own disk. */
  data?: Uint8Array;
}

export const OCR_LANGUAGES: OcrLanguage[] = [
  { code: 'eng', name: 'English', tag: 'en' },
  { code: 'spa', name: 'Spanish', tag: 'es' },
  { code: 'fra', name: 'French', tag: 'fr' },
  { code: 'deu', name: 'German', tag: 'de' },
  { code: 'por', name: 'Portuguese', tag: 'pt' },
  { code: 'ita', name: 'Italian', tag: 'it' },
  { code: 'hin', name: 'Hindi', tag: 'hi', with: ['eng'] },
  { code: 'tam', name: 'Tamil', tag: 'ta', with: ['eng'] },
];

/** The language to start with: the document's, or the browser's, or English. */
export function guessLanguage(...tags: Array<string | undefined>): OcrLanguage {
  for (const t of tags) {
    const hit = t && OCR_LANGUAGES.find((l) => l.tag === t.toLowerCase().split('-')[0]);
    if (hit) return hit;
  }
  return OCR_LANGUAGES[0];
}

/** A language file from the person's disk (any of Tesseract's hundred-odd .traineddata files). */
export async function languageFromFile(file: File): Promise<OcrLanguage> {
  const code = /^([\w-]+?)\.traineddata(\.gz)?$/i.exec(file.name)?.[1];
  if (!code) throw new Error('Choose a Tesseract language file: its name ends in .traineddata.');
  return { code, name: code, tag: '', data: await unpack(new Uint8Array(await file.arrayBuffer())) };
}

async function unpack(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  // Some servers unpack .gz files on the way, so the first bytes decide, not the name.
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
}

const loaded = new Map<string, Promise<Uint8Array>>();
function languageData(code: string): Promise<Uint8Array> {
  const known = loaded.get(code);
  if (known) return known;
  const data = fetch(new URL(`ocr/${code}.traineddata.gz`, document.baseURI)).then(async (r) => {
    if (!r.ok) throw new Error('The language file is missing from this copy of ClearTag.');
    return unpack(new Uint8Array(await r.arrayBuffer()));
  });
  data.catch(() => loaded.delete(code));
  loaded.set(code, data);
  return data;
}

const DPI = 300;
/** Large sheets are drawn smaller than 300 dpi, so one page never takes hundreds of megabytes. */
const MOST_PIXELS = 18e6;

export interface ReadOptions {
  language: OcrLanguage;
  /** Real text already on some pages, by page index: recognised words there are left out. */
  taken?: Map<number, Box[]>;
  onPage?: (done: number, total: number, secondsLeft: number | undefined) => void;
  signal?: AbortSignal;
}

export async function readPages(pdf: PDFDocumentProxy, pages: number[], o: ReadOptions): Promise<PageRead[]> {
  const parts = [o.language, ...(o.language.with ?? []).map((c) => OCR_LANGUAGES.find((l) => l.code === c)!)];
  const [wasm, ...data] = await Promise.all([fetch(wasmUrl).then((r) => r.arrayBuffer()), ...parts.map((l) => l.data ?? languageData(l.code))]);
  const languages = parts.map((l, k) => ({ code: l.code, data: data[k] }));
  // Half the cores, so the computer stays usable; each reader needs a few hundred megabytes.
  const memory = (navigator as { deviceMemory?: number }).deviceMemory ?? 8;
  const count = Math.max(1, Math.min(pages.length, memory < 4 ? 1 : 4, Math.floor((navigator.hardwareConcurrency || 2) / 2)));
  const readers = Array.from({ length: count }, () => new Reader());
  const stop = () => {
    for (const r of readers) r.close(new DOMException('Stopped', 'AbortError'));
  };
  o.signal?.addEventListener('abort', stop);
  const out: PageRead[] = [];
  const queue = [...pages];
  const began = performance.now();
  try {
    await Promise.all(
      readers.map(async (r) => {
        await r.start(wasm, languages);
        for (let page = queue.shift(); page !== undefined; page = queue.shift()) {
          o.signal?.throwIfAborted();
          const { image, toPdf } = await draw(pdf, page);
          o.signal?.throwIfAborted();
          out.push({ page, read: await r.read(image), toPdf, taken: o.taken?.get(page) });
          const spent = (performance.now() - began) / 1000;
          o.onPage?.(out.length, pages.length, out.length >= count ? (spent / out.length) * (pages.length - out.length) : undefined);
        }
      }),
    );
  } finally {
    o.signal?.removeEventListener('abort', stop);
    for (const r of readers) r.close();
  }
  return out.sort((a, b) => a.page - b.page);
}

/** A page as grey pixels, and the way back from them to the page. */
async function draw(pdf: PDFDocumentProxy, index: number) {
  const page = await pdf.getPage(index + 1);
  const one = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: Math.min(DPI / 72, Math.sqrt(MOST_PIXELS / (one.width * one.height))) });
  const width = Math.max(1, Math.round(viewport.width));
  const height = Math.max(1, Math.round(viewport.height));
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  // annotationMode 0: what is typed into form fields or on notes is real text already.
  await page.render({ canvasContext: ctx, canvas, viewport, annotationMode: 0 } as never).promise;
  page.cleanup();
  const px = ctx.getImageData(0, 0, width, height).data;
  const data = new Uint8Array(width * height);
  for (let i = 0, k = 0; i < data.length; i++, k += 4) data[i] = (px[k] * 77 + px[k + 1] * 150 + px[k + 2] * 29) >> 8;
  return { image: { data, width, height }, toPdf: invert(viewport.transform as Matrix) };
}

export function invert([a, b, c, d, e, f]: Matrix): Matrix {
  const det = a * d - b * c;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

class Reader {
  private worker = new Worker(new URL('../ocr/worker.ts', import.meta.url), { type: 'module' });
  private waiting?: { resolve: (m: FromWorker) => void; reject: (e: unknown) => void };

  constructor() {
    this.worker.onmessage = ({ data }: MessageEvent<FromWorker>) => {
      const w = this.waiting;
      this.waiting = undefined;
      if (data.type === 'error') w?.reject(new Error(data.message));
      else w?.resolve(data);
    };
    this.worker.onerror = (e) => {
      e.preventDefault();
      this.close(new Error(e.message || 'The text recogniser could not start in this browser.'));
    };
  }

  private ask(m: ToWorker, transfer: Transferable[] = []): Promise<FromWorker> {
    return new Promise((resolve, reject) => {
      this.waiting = { resolve, reject };
      this.worker.postMessage(m, transfer);
    });
  }

  async start(wasm: ArrayBuffer, languages: Array<{ code: string; data: Uint8Array }>) {
    await this.ask({ type: 'start', wasm, languages });
  }

  async read(image: { data: Uint8Array<ArrayBuffer>; width: number; height: number }): Promise<OcrPage> {
    const m = await this.ask({ type: 'read', image }, [image.data.buffer]);
    if (m.type !== 'page') throw new Error('Unexpected answer from the text recogniser.');
    return m.page;
  }

  close(reason?: unknown) {
    this.worker.terminate();
    this.waiting?.reject(reason);
    this.waiting = undefined;
  }
}

// ---------- pictures of words ----------

const CROP_SCALE = 2.5;
let drawn: { pdf: PDFDocumentProxy; page: number; canvas: Promise<{ canvas: OffscreenCanvas; scale: number; toPage: (b: Box) => number[] }> } | undefined;

/** Draws a word as it is printed, with what stands beside it and a line under the word itself. */
export async function cropWord(pdf: PDFDocumentProxy, index: number, box: Box, into: HTMLCanvasElement): Promise<void> {
  // The words come page by page, so the last page drawn is nearly always the one needed.
  if (drawn?.pdf !== pdf || drawn.page !== index) drawn = { pdf, page: index, canvas: drawPage(pdf, index) };
  const { canvas, toPage } = await drawn.canvas;
  const [ax, ay, bx, by] = toPage(box);
  const x0 = Math.min(ax, bx);
  const x1 = Math.max(ax, bx);
  const y0 = Math.min(ay, by);
  const y1 = Math.max(ay, by);
  const h = y1 - y0;
  const side = Math.max(h * 2, 30);
  const left = Math.max(0, Math.floor(x0 - side));
  const top = Math.max(0, Math.floor(y0 - h * 0.35));
  const width = Math.max(1, Math.min(canvas.width, Math.ceil(x1 + side)) - left);
  const height = Math.max(1, Math.min(canvas.height, Math.ceil(y1 + h * 0.45)) - top);
  into.width = width;
  into.height = height;
  const ctx = into.getContext('2d')!;
  ctx.drawImage(canvas, left, top, width, height, 0, 0, width, height);
  ctx.fillStyle = '#c2410c';
  ctx.fillRect(x0 - left, Math.min(height - 3, y1 - top + 1), x1 - x0, 3);
}

async function drawPage(pdf: PDFDocumentProxy, index: number) {
  const page = await pdf.getPage(index + 1);
  const one = page.getViewport({ scale: 1 });
  const scale = Math.min(CROP_SCALE, Math.sqrt(8e6 / (one.width * one.height)));
  const viewport = page.getViewport({ scale });
  const canvas = new OffscreenCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
  await page.render({ canvasContext: canvas.getContext('2d')!, canvas, viewport } as never).promise;
  page.cleanup();
  return { canvas, scale, toPage: (b: Box) => viewport.convertToViewportRectangle([b.x0, b.y0, b.x1, b.y1]) as number[] };
}
