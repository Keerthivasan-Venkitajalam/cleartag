// Builds the test PDFs in tests/fixtures:
//   untagged.pdf  – pdf-lib, no tags, a standard (unembedded) font, a link, a drawn box
//   contrast.pdf  – pdf-lib, text in colors above and below the WCAG contrast minimums
//   untagged-rich.pdf – pdf-lib, no tags, three pages with a running header and page numbers,
//                   headings, bullet and numbered lists, an image, an inline link and a form field
//   columns.pdf   – pdf-lib, no tags, two columns whose frames are drawn out of reading order
//   writer.pdf    – a tagged PDF exported by LibreOffice from tests/fixtures/source.html, with
//                   deliberate problems (a skipped heading level, an image without alt text)
// The Typst PDF/UA file (typst-ua.pdf) is copied from Chat2PDF's test output when present.
//
//   node scripts/make-fixtures.mjs            (all)
//   ONLY=untagged-rich node scripts/make-fixtures.mjs
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { PDFDocument, PDFName, PDFString, rgb, StandardFonts } from 'pdf-lib';

const ROOT = resolve(import.meta.dirname, '..');
const OUT = join(ROOT, 'tests', 'fixtures');
const only = process.env.ONLY?.split(',');
const want = (name) => !only || only.includes(name);

// ---- untagged.pdf ----
if (want('untagged')) {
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

// ---- contrast.pdf: faint text, a near-threshold heading, and good text ----
if (want('contrast')) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const page = doc.addPage([595, 842]);
  const grey = (hex) => rgb(...[0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255));
  page.drawText('Course Handbook', { x: 56, y: 770, size: 26, font: bold, color: grey('222222') });
  // #8a8a8a on white is 3.45:1: enough for large or bold text only.
  page.drawText('Office hours and contacts', { x: 56, y: 730, size: 16, font, color: grey('8a8a8a') });
  // #595959 on white is 7.0:1: passes.
  page.drawText('Write to the course team with any question about the schedule.', { x: 56, y: 700, size: 11, font, color: grey('595959') });
  // #aaaaaa on white is 2.32:1: fails.
  page.drawText('Late work loses ten percent per day unless agreed in advance.', { x: 56, y: 680, size: 11, font, color: grey('aaaaaa') });
  // White text on a dark band: 15.3:1, passes.
  page.drawRectangle({ x: 50, y: 610, width: 495, height: 40, color: grey('1f2a44') });
  page.drawText('Exams are held in the main hall.', { x: 56, y: 625, size: 14, font, color: rgb(1, 1, 1) });
  writeFileSync(join(OUT, 'contrast.pdf'), await doc.save({ useObjectStreams: false }));
  console.log('contrast.pdf');
}

// ---- untagged-rich.pdf: what an untagged report usually has ----
if (want('untagged-rich')) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const png = await doc.embedPng(chartPng(120, 80));
  const form = doc.getForm();
  const body = (page, y, text) => page.drawText(text, { x: 56, y, size: 11, font });
  for (let p = 0; p < 3; p++) {
    const page = doc.addPage([595, 842]);
    page.drawText('City of Example – Annual Report 2026', { x: 56, y: 806, size: 9, font });
    page.drawLine({ start: { x: 56, y: 800 }, end: { x: 539, y: 800 }, thickness: 0.5 });
    page.drawText(`Page ${p + 1} of 3`, { x: 270, y: 30, size: 9, font });
    if (p === 0) {
      page.drawText('Annual Report', { x: 56, y: 740, size: 26, font: bold });
      page.drawText('1. Summary', { x: 56, y: 700, size: 16, font: bold });
      body(page, 676, 'The city completed forty projects this year, on time and within budget.');
      body(page, 662, 'Spending on parks rose, while energy costs fell for the second year.');
      page.drawText('Highlights', { x: 56, y: 630, size: 11, font: bold });
      body(page, 612, '• New library branch opened in March');
      body(page, 596, '• Bus routes extended to the east side');
      body(page, 580, '• Online permits for all building work');
      page.drawImage(png, { x: 56, y: 420, width: 240, height: 140 });
      body(page, 404, 'Figure 1: Spending by department, 2026.');
      body(page, 380, 'Read the full budget at budget.example.org before the council meeting.');
      // The link covers only the address, inside the line.
      const link = doc.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: [
          56 + font.widthOfTextAtSize('Read the full budget at ', 11),
          377,
          56 + font.widthOfTextAtSize('Read the full budget at budget.example.org', 11),
          390,
        ],
        Border: [0, 0, 0],
        A: { Type: 'Action', S: 'URI', URI: PDFString.of('https://budget.example.org') },
      });
      page.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(link)]));
    } else if (p === 1) {
      page.drawText('2. Projects', { x: 56, y: 740, size: 16, font: bold });
      body(page, 716, 'Projects were chosen in three steps:');
      body(page, 698, '1. Residents proposed ideas online.');
      body(page, 682, '2. A panel scored each idea for cost and reach.');
      body(page, 666, '3. The council voted on the final list.');
      page.drawText('2.1 Parks', { x: 56, y: 630, size: 13, font: bold });
      body(page, 610, 'Six parks were renovated, with new play areas and lighting.');
      // A table: a header row and three rows, columns separated by space, with rules.
      const cols = [56, 220, 360];
      const rows = [
        ['Park', 'Work done', 'Cost'],
        ['Riverside', 'New play area', '$120,000'],
        ['Hill Street', 'Lighting', '$45,000'],
        ['Oak Grove', 'Paths and benches', '$80,000'],
      ];
      rows.forEach((row, r) => {
        const y = 570 - r * 20;
        for (const [c, cell] of row.entries()) page.drawText(cell, { x: cols[c], y, size: 11, font: r === 0 ? bold : font });
        page.drawLine({ start: { x: 52, y: y - 6 }, end: { x: 470, y: y - 6 }, thickness: 0.5 });
      });
      body(page, 470, 'All work finished before the summer.');
    } else {
      page.drawText('3. Feedback', { x: 56, y: 740, size: 16, font: bold });
      body(page, 716, 'Tell us what you think of this report.');
      page.drawText('Your email', { x: 56, y: 690, size: 11, font });
      const field = form.createTextField('email_address');
      field.addToPage(page, { x: 130, y: 684, width: 200, height: 18, font });
    }
  }
  writeFileSync(join(OUT, 'untagged-rich.pdf'), await doc.save({ useObjectStreams: false }));
  console.log('untagged-rich.pdf');
}

// ---- columns.pdf: a two-column page whose text frames are drawn out of reading order ----
if (want('columns')) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const page = doc.addPage([595, 842]);
  const left = [
    ['Left one: the library opens', 'its new branch in March, with', 'longer hours on weekends.'],
    ['Left two: volunteers are', 'welcome to help with the', 'opening day.'],
    ['Left three: parking is free', 'for the first month.'],
  ];
  const right = [
    ['Right one: the bus routes', 'now reach the east side,', 'every fifteen minutes.'],
    ['Right two: the night bus', 'runs until one in the', 'morning on Fridays.'],
    ['Right three: tickets can be', 'bought on the phone app.'],
  ];
  // Frame by frame in the wrong order, as layout programs can: the right column, then the
  // title, then the left column.
  const column = (paras, x) => {
    let y = 720;
    for (const p of paras) {
      for (const line of p) {
        page.drawText(line, { x, y, size: 11, font });
        y -= 14;
      }
      y -= 12;
    }
  };
  column(right, 310);
  page.drawText('Newsletter', { x: 56, y: 770, size: 24, font: bold });
  column(left, 56);
  writeFileSync(join(OUT, 'columns.pdf'), await doc.save({ useObjectStreams: false }));
  console.log('columns.pdf');
}

/** A small bar chart as a PNG (RGB, no filtering), so the fixture has a real picture. */
function chartPng(w, h) {
  const rows = [];
  const bars = [0.4, 0.7, 0.55, 0.9];
  for (let y = 0; y < h; y++) {
    const row = [0];
    for (let x = 0; x < w; x++) {
      const bar = Math.floor(x / (w / bars.length));
      const inBar = x % (w / bars.length) > 4 && x % (w / bars.length) < w / bars.length - 4 && h - y < bars[bar] * h;
      row.push(...(inBar ? [40, 90, 160] : [245, 247, 250]));
    }
    rows.push(...row);
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.from(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- writer.pdf (LibreOffice) ----
const soffice = ['C:/Program Files/LibreOffice/program/soffice.exe', '/usr/bin/soffice', '/Applications/LibreOffice.app/Contents/MacOS/soffice'].find((p) =>
  existsSync(p),
);
if (soffice && want('writer')) {
  const tmp = mkdtempSync(join(tmpdir(), 'cleartag-'));
  const html = join(tmp, 'writer.html');
  writeFileSync(html, readFileSync(join(OUT, 'source.html')));
  const filter = 'pdf:writer_web_pdf_Export:{"UseTaggedPDF":{"type":"boolean","value":"true"}}';
  execFileSync(soffice, ['--headless', '--convert-to', filter, '--outdir', tmp, html], { stdio: 'ignore', timeout: 120_000 });
  renameSync(join(tmp, 'writer.pdf'), join(OUT, 'writer.pdf'));
  console.log('writer.pdf');
} else if (want('writer')) console.log('LibreOffice not found: writer.pdf not rebuilt');

// ---- typst-ua.pdf ----
const typst = resolve(ROOT, '..', 'Chat2pdf', 'out', 'studio-light.pdf');
if (existsSync(typst) && want('typst')) {
  copyFileSync(typst, join(OUT, 'typst-ua.pdf'));
  console.log('typst-ua.pdf');
}
