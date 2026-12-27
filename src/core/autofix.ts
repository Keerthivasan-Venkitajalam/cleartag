import { PDFDocument } from 'pdf-lib';
import { type Analysis, analyze, type OpenPdf } from './analyze';
import { autoTag } from './autotag';
import { type Audit, type FixId, headingTexts } from './checks';
import { applyFixes } from './fixes';
import { fieldsOf, suggestFieldNames } from './forms';
import { allText, detectLanguage } from './lang';
import { buildModel } from './model';
import { addTextLayer, ocrApplied, type PageRead, pagesToRead, type ToRead } from './ocr';

// Everything ClearTag can fix without a person, in one go, for batch work: tags for untagged
// files, then title, language, field names, bookmarks, heading levels and the other repairs.
// It never declares PDF/UA conformance and never writes alternative text: those need a person.

/** Fixes that are safe to apply without review. */
export const SAFE_FIXES: FixId[] = [
  'title',
  'language',
  'display-title',
  'xmp',
  'mark-tagged',
  'heading-styles',
  'headings',
  'th-scope',
  'link-contents',
  'tab-order',
  'bookmarks',
  'field-names',
  'decorations',
];

export interface FixAllResult {
  bytes: Uint8Array;
  applied: string[];
  before: Audit;
  after: Audit;
  /** Tags were added automatically. */
  autoTagged: boolean;
  /** Scanned pages whose text was read. */
  readPages: number;
}

/** Whether automatic tagging makes sense: untagged, readable, and not only scanned pictures. */
export function shouldAutoTag(a: Pick<Analysis, 'audit' | 'model' | 'encrypted'>): boolean {
  return !a.audit.tagged && !a.encrypted && a.model.pages.some((p) => p.scan.textOps > 0);
}

/** A title from the file name: "budget_report-2026.pdf" → "Budget report 2026". */
export function titleFromName(name: string): string {
  const t = name
    .replace(/\.pdf$/i, '')
    .replace(/[_\s-]+/g, ' ')
    .trim();
  return t ? t[0].toUpperCase() + t.slice(1) : 'Untitled document';
}

export async function fixAll(
  bytes: Uint8Array,
  name: string,
  open: OpenPdf,
  options: {
    lang?: string;
    /** Reads scanned pages, when the person wants that done too. */
    read?: (a: Analysis, scans: ToRead) => Promise<PageRead[]>;
  } = {},
  onProgress?: (message: string) => void,
): Promise<FixAllResult> {
  onProgress?.('Checking…');
  const first = await analyze(bytes, open);
  if (first.encrypted) throw new Error('Encrypted: save an unencrypted copy first.');
  const applied: string[] = [];
  let work = first;
  let autoTagged = false;
  let source = bytes;
  let readPages = 0;
  const scans = options.read && pagesToRead(first);
  if (options.read && scans) {
    onProgress?.('Reading the scanned pages…');
    const { bytes: read, layer } = await addTextLayer(bytes, await options.read(first, scans));
    if (layer.words.length) {
      source = read;
      readPages = layer.pages.length;
      applied.push(...ocrApplied(layer));
    }
  }
  if (readPages || shouldAutoTag(first)) {
    onProgress?.('Adding tags…');
    const tagged = await autoTag(source, open);
    applied.push(...tagged.applied);
    work = await analyze(tagged.bytes, open);
    autoTagged = true;
  }
  onProgress?.('Fixing…');
  const a = work.audit;
  const fixes = new Set<FixId>(['title', 'language', 'display-title', 'xmp']);
  for (const c of a.results) if (c.fix && c.status !== 'pass' && SAFE_FIXES.includes(c.fix)) fixes.add(c.fix);
  const doc = await PDFDocument.load(work.bytes, { updateMetadata: false, throwOnInvalidObject: false });
  const model = buildModel(doc);
  const title = a.title || headingTexts(work.model, work.text?.get)[0]?.text || titleFromName(name);
  const lang = a.lang || detectLanguage(allText(work.text)) || options.lang || 'en';
  const result = await applyFixes(model, {
    fixes,
    title,
    lang,
    mcText: work.text?.get,
    fieldNames: suggestFieldNames(fieldsOf(work.model), work.text),
  });
  applied.push(...result.applied);
  onProgress?.('Checking again…');
  const after = await analyze(result.bytes, open);
  for (const p of new Set([first, work, after])) await p.pdf?.destroy();
  return { bytes: result.bytes, applied, before: first.audit, after: after.audit, autoTagged, readPages };
}
