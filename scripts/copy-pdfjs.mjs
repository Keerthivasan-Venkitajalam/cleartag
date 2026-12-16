// Copies pdf.js character maps (for CJK and other non-Latin text) and standard font data into
// public/pdfjs, so the app reads every PDF without fetching anything from the network.
import { cpSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const from = join(ROOT, 'node_modules', 'pdfjs-dist');
const to = join(ROOT, 'public', 'pdfjs');
rmSync(to, { recursive: true, force: true });
cpSync(join(from, 'cmaps'), join(to, 'cmaps'), { recursive: true });
cpSync(join(from, 'standard_fonts'), join(to, 'standard_fonts'), { recursive: true });
console.log('pdf.js data copied to public/pdfjs');
