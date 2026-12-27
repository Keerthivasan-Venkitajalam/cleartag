// Makes tests/fixtures/scanned.pdf from the other fixtures: three pages that are only pictures,
// the way an office scanner or a phone leaves them. Page 1 is tilted, grainy and shadowed; page 2
// went through sideways; page 3 has a stamped number, which is its only real text.
//
//   node scripts/make-scan.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const FIX = join(resolve(import.meta.dirname, '..'), 'tests', 'fixtures');
const DPI = 170;

// The same grain every time.
let seed = 7;
const random = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};

async function drawn(file, index) {
  const pdf = await getDocument({ data: new Uint8Array(readFileSync(join(FIX, file))), verbosity: 0 }).promise;
  const page = await pdf.getPage(index + 1);
  const viewport = page.getViewport({ scale: DPI / 72 });
  const canvas = createCanvas(Math.round(viewport.width), Math.round(viewport.height));
  await page.render({ canvas, viewport }).promise;
  await pdf.destroy();
  return canvas;
}

function scanned(source, { tilt = 0, turn = 0, shadow = 0, grain = 0, paper = 250 }) {
  const side = turn % 2 === 1;
  const canvas = createCanvas(side ? source.height : source.width, side ? source.width : source.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((turn * Math.PI) / 2 + (tilt * Math.PI) / 180);
  ctx.drawImage(source, -source.width / 2, -source.height / 2);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  for (let y = 0, k = 0; y < canvas.height; y++)
    for (let x = 0; x < canvas.width; x++, k += 4) {
      const grey = image.data[k] * 0.3 + image.data[k + 1] * 0.59 + image.data[k + 2] * 0.11;
      const light = 1 - shadow * ((0.6 * x) / canvas.width + (0.4 * y) / canvas.height);
      const v = (35 + (grey * (paper - 35)) / 255) * light + (random() - 0.5) * grain;
      image.data[k] = image.data[k + 1] = image.data[k + 2] = v;
    }
  ctx.putImageData(image, 0, 0);
  return canvas.encode('jpeg', 55);
}

const out = await PDFDocument.create({ updateMetadata: false });
const add = async (jpeg) => {
  const image = await out.embedJpg(jpeg);
  const size = [(image.width * 72) / DPI, (image.height * 72) / DPI];
  const page = out.addPage(size);
  page.drawImage(image, { x: 0, y: 0, width: size[0], height: size[1] });
  return page;
};
await add(await scanned(await drawn('untagged-rich.pdf', 0), { tilt: 1.4, shadow: 0.3, grain: 34, paper: 232 }));
await add(await scanned(await drawn('untagged.pdf', 0), { turn: 1, tilt: -0.6, grain: 18, paper: 240 }));
const last = await add(await scanned(await drawn('writer.pdf', 0), { grain: 12, paper: 246 }));
last.drawText('CITY-000123', { x: last.getWidth() - 110, y: 18, size: 9, font: await out.embedFont(StandardFonts.Courier) });
const bytes = await out.save();
writeFileSync(join(FIX, 'scanned.pdf'), bytes);
console.log(`scanned.pdf: ${out.getPageCount()} pages, ${Math.round(bytes.length / 1024)} KB`);
