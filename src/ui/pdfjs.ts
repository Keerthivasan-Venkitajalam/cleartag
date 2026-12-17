// The legacy build: the default one needs JavaScript from 2025-26 (Map.getOrInsert,
// Math.sumPrecise, Uint8Array.fromBase64) that Firefox ESR 140, older Chromebooks and
// managed school browsers do not have yet.
import { GlobalWorkerOptions, getDocument, PDFWorker } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = workerUrl;

/** Character maps and standard fonts ship with the app (copied to public/pdfjs by scripts/copy-pdfjs.mjs). */
const base = new URL('pdfjs/', document.baseURI).href;

// One worker for every document: automatic tagging and batch fixes open and close many, and a
// worker each would start (and on close, cut off) a fresh worker script every time.
let worker: PDFWorker | undefined;

export async function openPdf(bytes: Uint8Array): Promise<PDFDocumentProxy> {
  worker ??= new PDFWorker();
  return getDocument({
    data: bytes,
    worker,
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${base}standard_fonts/`,
    verbosity: 0,
  }).promise;
}
