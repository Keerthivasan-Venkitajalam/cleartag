import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { analyze } from '../src/core/analyze';

GlobalWorkerOptions.workerSrc = new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;

export const fixture = (name: string) => new Uint8Array(readFileSync(join(import.meta.dirname, 'fixtures', name)));

export const openPdf = async (bytes: Uint8Array) =>
  (await getDocument({ data: bytes, useSystemFonts: false, verbosity: 0 }).promise) as unknown as PDFDocumentProxy;

export const check = (name: string | Uint8Array) => analyze(typeof name === 'string' ? fixture(name) : name, openPdf);
