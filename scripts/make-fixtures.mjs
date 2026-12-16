// Builds the test PDFs in tests/fixtures:
//   untagged.pdf  – pdf-lib, no tags, a standard (unembedded) font, a link, a drawn box
//   writer.pdf    – a tagged PDF exported by LibreOffice from tests/fixtures/source.html, with
//                   deliberate problems (a skipped heading level, an image without alt text)
// The Typst PDF/UA file (typst-ua.pdf) is copied from Chat2PDF's test output when present.
//
//   node scripts/make-fixtures.mjs
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PDFDocument, PDFName, PDFString, rgb, StandardFonts } from 'pdf-lib';

const ROOT = resolve(import.meta.dirname, '..');
const OUT = join(ROOT, 'tests', 'fixtures');

// ---- untagged.pdf ----
{
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  for (let p = 0; p < 2; p++) {
    const page = doc.addPage([595, 842]);
    page.drawText(p === 0 ? 'Quarterly Budget Report' : 'Appendix', { x: 56, y: 770, size: 24, font: bold });
    page.drawText('Spending rose by four percent this quarter, mostly on maintenance.', { x: 56, y: 730, size: 11, font });
    page.drawText('The board will review the capital plan in March.', { x: 56, y: 714, size: 11, font });
    page.drawRectangle({ x: 56, y: 600, width: 200, height: 80, color: rgb(0.9, 0.93, 0.97), borderColor: rgb(0.2, 0.3, 0.5), borderWidth: 1 });
    if (p === 0) {
      page.drawText('Details: https://example.org/budget', { x: 56, y: 560, size: 11, font });
      const link = doc.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: [56, 556, 260, 572],
        Border: [0, 0, 0],
        A: { Type: 'Action', S: 'URI', URI: PDFString.of('https://example.org/budget') },
      });
      page.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(link)]));
    }
  }
  writeFileSync(join(OUT, 'untagged.pdf'), await doc.save({ useObjectStreams: false }));
  console.log('untagged.pdf');
}

// ---- writer.pdf (LibreOffice) ----
const soffice = ['C:/Program Files/LibreOffice/program/soffice.exe', '/usr/bin/soffice', '/Applications/LibreOffice.app/Contents/MacOS/soffice'].find((p) =>
  existsSync(p),
);
if (soffice) {
  const tmp = mkdtempSync(join(tmpdir(), 'cleartag-'));
  const html = join(tmp, 'writer.html');
  writeFileSync(html, readFileSync(join(OUT, 'source.html')));
  const filter = 'pdf:writer_web_pdf_Export:{"UseTaggedPDF":{"type":"boolean","value":"true"}}';
  execFileSync(soffice, ['--headless', '--convert-to', filter, '--outdir', tmp, html], { stdio: 'ignore', timeout: 120_000 });
  renameSync(join(tmp, 'writer.pdf'), join(OUT, 'writer.pdf'));
  console.log('writer.pdf');
} else console.log('LibreOffice not found: writer.pdf not rebuilt');

// ---- typst-ua.pdf ----
const typst = resolve(ROOT, '..', 'Chat2pdf', 'out', 'studio-light.pdf');
if (existsSync(typst)) {
  copyFileSync(typst, join(OUT, 'typst-ua.pdf'));
  console.log('typst-ua.pdf');
}
