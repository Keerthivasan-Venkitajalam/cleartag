// Copies the text recogniser's language files into public/ocr, so scanned pages are read without
// fetching anything from the network. The engine itself is bundled with the app's code.
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const LANGUAGES = ['eng', 'spa', 'fra', 'deu', 'por', 'ita', 'hin', 'tam'];
const to = join(ROOT, 'public', 'ocr');
rmSync(to, { recursive: true, force: true });
mkdirSync(to, { recursive: true });
for (const l of LANGUAGES)
  copyFileSync(join(ROOT, 'node_modules', '@tesseract.js-data', l, '4.0.0_best_int', `${l}.traineddata.gz`), join(to, `${l}.traineddata.gz`));
console.log(`text recognition languages copied to public/ocr: ${LANGUAGES.join(', ')}`);
