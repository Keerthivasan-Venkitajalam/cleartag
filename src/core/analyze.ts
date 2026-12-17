import { PDFDocument } from 'pdf-lib';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { type Audit, type AuditExtras, audit } from './checks';
import { buildModel, type Model } from './model';
import { indexText, type TextIndex } from './text';

export interface Analysis {
  bytes: Uint8Array;
  model: Model;
  audit: Audit;
  text?: TextIndex;
  /** pdf.js document, for drawing pages (absent when pdf.js could not open the file). */
  pdf?: PDFDocumentProxy;
  encrypted: boolean;
  /** Measurements made after reading (contrast), kept so the audit can be redone. */
  extras: AuditExtras;
}

export type OpenPdf = (bytes: Uint8Array) => Promise<PDFDocumentProxy>;

/** Reads and checks a PDF. Everything happens in this process; nothing is sent anywhere. */
export async function analyze(
  bytes: Uint8Array,
  open: OpenPdf,
  onProgress?: (message: string, fraction: number) => void,
  extras: AuditExtras = {},
): Promise<Analysis> {
  onProgress?.('Reading the structure…', 0.1);
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
  } catch (e) {
    throw new Error(`This file could not be read as a PDF (${e instanceof Error ? e.message : String(e)}).`);
  }
  const encrypted = doc.isEncrypted;
  const model = buildModel(doc);
  let pdf: PDFDocumentProxy | undefined;
  let text: TextIndex | undefined;
  try {
    // pdf.js takes ownership of the buffer it gets, so give it a copy.
    pdf = await open(bytes.slice());
    onProgress?.('Reading the text…', 0.4);
    if (!encrypted) text = await indexText(pdf, (done, total) => onProgress?.(`Reading the text… page ${done} of ${total}`, 0.4 + 0.5 * (done / total)));
  } catch (e) {
    console.warn('[ClearTag] pdf.js could not read the file:', e instanceof Error ? `${e.name}: ${e.message}` : e);
  }
  onProgress?.('Checking…', 0.95);
  return { bytes, model, audit: audit(model, text?.get, encrypted, extras), text, pdf, encrypted, extras };
}
