// The legacy build: the default one needs JavaScript from 2025-26 (Map.getOrInsert,
// Math.sumPrecise, Uint8Array.fromBase64) that Firefox ESR 140, older Chromebooks and
// managed school browsers do not have yet.
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = workerUrl;

/** Character maps and standard fonts ship with the app (copied to public/pdfjs by scripts/copy-pdfjs.mjs). */
const base = new URL('pdfjs/', document.baseURI).href;

export async function openPdf(bytes: Uint8Array): Promise<PDFDocumentProxy> {
  return getDocument({
    data: bytes,
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${base}standard_fonts/`,
    verbosity: 0,
  }).promise;
}
