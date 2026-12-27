import { PDFDocument } from 'pdf-lib';
import { acrHtml, featuresOf } from '../../core/acr';
import { type Analysis, analyze } from '../../core/analyze';
import { fixAll, shouldAutoTag } from '../../core/autofix';
import { autoTag } from '../../core/autotag';
import { type BatchRow, batchHtml, batchRow, errorRow, sortRows, toCsv } from '../../core/batch';
import { audit, type CheckResult, type FixId, headingTexts, pageList } from '../../core/checks';
import { hex } from '../../core/contrast';
import { applyFixes, EDITABLE_ROLES, type TagEdit, type TagGroup } from '../../core/fixes';
import { fieldsOf, KIND_LABEL, suggestFieldNames } from '../../core/forms';
import { type Announcement, announcements, toHtml } from '../../core/html';
import { buildModel, type McRef, nodeKey, type StructNode } from '../../core/model';
import { allText, detectLanguage } from '../../core/lang';
import { addTextLayer, correctWords, doubtfulWords, type OcrLayer, ocrPages, ocrApplied, pagesToRead, type ToRead } from '../../core/ocr';
import { reportHtml } from '../../core/report';
import { type Area, tagAreas } from '../../core/tagbox';
import type { Box } from '../../core/text';
import { aiStatus, cropRegion, draftAlt } from '../../ui/ai';
import { measureContrast } from '../../ui/contrast';
import { takeFile } from '../../ui/handoff';
import { cropWord, guessLanguage, languageFromFile, OCR_LANGUAGES, type OcrLanguage, readPages } from '../../ui/ocr';
import { openPdf } from '../../ui/pdfjs';
import { installSpringEasings, Spring, SPRINGS } from '../../ui/spring';
import { type PageLayers, PageView } from '../../ui/viewer';
import { zip } from '../../core/zip';

installSpringEasings();

const VERSION = '0.8.0';
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {},
  ...kids: Array<Node | string>
) => {
  const e = document.createElement(tag);
  const { class: cls, ...rest } = props;
  if (cls) e.className = cls;
  Object.assign(e, rest);
  e.append(...kids);
  return e;
};

interface State {
  name: string;
  /** The file as it was opened. */
  source: Uint8Array;
  /** What fixes start from: the source, or the source with tags added automatically. */
  original: Uint8Array;
  /** What automatic tagging did, when it ran. */
  autoTagged?: string[];
  /** Text read from scanned pages: what was written, and the words a person has looked at. */
  ocr?: { layer: OcrLayer; checked: Set<number>; corrected: number };
  /** The language the text looks like, for documents that do not say. */
  detectedLang?: string;
  current: Analysis;
  /** Present after fixes: the analysis of the untouched file, for before/after. */
  before?: Analysis;
  applied: string[];
  page: number;
  items: Announcement[];
  selected?: number;
  overlays: Map<number, PageLayers>;
  /** Tag edits made by hand, applied with the fixes (always to the original file). */
  edits: Map<string, TagEdit>;
  /** Areas drawn on the page to tag what they take in, applied with the fixes. */
  areas: Array<Area & { label: string }>;
  /** Elements grouped by hand into lists and tables, applied with the fixes. */
  groups: TagGroup[];
  /** Elements picked to group (element keys, in reading order). */
  picked: string[];
}

let state: State | undefined;
const view = new PageView($('viewer'));
view.onSelect = (ref) => selectAnnouncement(ref, true);

// ---------- loading ----------

const fileInput = $<HTMLInputElement>('file');
fileInput.addEventListener('change', () => {
  const files = [...(fileInput.files ?? [])];
  openFiles(files);
  fileInput.value = '';
});

const pdfFiles = (list: Iterable<File>) => [...list].filter((x) => x.type === 'application/pdf' || x.name.toLowerCase().endsWith('.pdf'));

function openFiles(files: File[]) {
  const pdfs = pdfFiles(files);
  if (pdfs.length > 1) runBatch(pdfs);
  else if (pdfs.length === 1) loadFile(pdfs[0]);
  else if (files.length) toast('That is not a PDF.');
}
const drop = $('drop');
for (const t of ['dragenter', 'dragover'])
  drop.addEventListener(t, (e) => {
    e.preventDefault();
    drop.classList.add('over');
  });
for (const t of ['dragleave', 'drop']) drop.addEventListener(t, () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  openFiles([...((e as DragEvent).dataTransfer?.files ?? [])]);
});
// Drop anywhere once a document is open.
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  if ((e.target as HTMLElement).closest('#drop')) return;
  e.preventDefault();
  openFiles([...((e as DragEvent).dataTransfer?.files ?? [])]);
});
$('open-another').addEventListener('click', () => fileInput.click());

async function loadFile(f: File) {
  await load(new Uint8Array(await f.arrayBuffer()), f.name);
}

async function load(bytes: Uint8Array, name: string) {
  const from: View = $('batch').hidden ? 'start' : 'batch';
  show('busy');
  contrastRun++;
  try {
    if (!isPdf(bytes)) throw new Error('This file does not start like a PDF.');
    const analysis = await analyze(bytes, openPdf, (m) => ($('busy-msg').textContent = m));
    state = {
      name,
      source: bytes,
      original: bytes,
      current: analysis,
      applied: [],
      page: 0,
      items: [],
      overlays: new Map(),
      edits: new Map(),
      areas: [],
      groups: [],
      picked: [],
    };
    backToBatch = from === 'batch';
    document.title = `${name} – ClearTag`;
    present();
    selectTab('checks');
    startContrast();
  } catch (e) {
    show(from);
    toast(e instanceof Error ? e.message : String(e), true);
  }
}

const isPdf = (b: Uint8Array) => {
  const head = new TextDecoder('latin1').decode(b.subarray(0, 1024));
  return head.includes('%PDF-');
};

type View = 'start' | 'busy' | 'work' | 'batch';
let backToBatch = false;

function show(which: View) {
  $('start').hidden = which !== 'start';
  $('busy').hidden = which !== 'busy';
  $('work').hidden = which !== 'work';
  $('batch').hidden = which !== 'batch';
  $('open-another').hidden = which !== 'work' && which !== 'batch';
  $('back-to-batch').hidden = !(which === 'work' && backToBatch);
}

// ---------- presenting ----------

function present() {
  if (!state) return;
  const a = state.current;
  state.items = announcements(a.model, a.text);
  if (!a.audit.lang) state.detectedLang ??= detectLanguage(allText(a.text));
  state.overlays = buildOverlays(state);
  state.selected = undefined;
  state.page = Math.min(state.page, a.model.pages.length - 1);
  show('work');
  renderSummary();
  renderChecks();
  renderReader();
  renderFix();
  renderExport();
  // Areas can be tagged by hand in tagged documents (untagged ones are tagged automatically first).
  drawButton.hidden = !a.audit.tagged || a.encrypted;
  if (drawButton.hidden && view.drawing) setDrawing(false);
  renderPage();
}

function buildOverlays(s: State) {
  const out = new Map<number, PageLayers>();
  const idx = s.current.text;
  const get = (p: number) => out.get(p) ?? out.set(p, { boxes: [], untagged: [], contrast: [], areas: [] }).get(p)!;
  let order = 0;
  s.items.forEach((item, ref) => {
    if (!item.mcs.length) return;
    const byPage = boxesOf(s, item.mcs);
    if (!byPage.size) return;
    order++;
    for (const [page, box] of byPage)
      get(page).boxes.push({ box, order, kind: kindOf(item.label), label: `${item.label}${item.text ? `: ${item.text.slice(0, 80)}` : ''}`, ref });
  });
  if (s.current.audit.tagged && idx)
    idx.pages.forEach((p, i) => {
      for (const l of p.loose)
        if (l.str.trim())
          get(i).untagged.push({ x0: l.x, y0: l.y - l.size * 0.22, x1: l.x + Math.max(l.size, l.str.length * l.size * 0.5), y1: l.y + l.size * 0.9 });
    });
  // Images drawn outside both tags and artifacts.
  if (s.current.audit.tagged)
    s.current.model.pages.forEach((p, i) => {
      for (const b of p.scan.imageBoxes) if (b.mcid === undefined && !b.artifact) get(i).untagged.push(b);
    });
  for (const a of s.areas) get(a.page).areas?.push({ box: a.rect, label: a.label });
  for (const f of s.current.extras.contrast?.failing ?? [])
    get(f.page).contrast.push({
      box: f.box,
      label: `${f.ratio.toFixed(2)}:1 – ${hex(f.fg)} on ${hex(f.bg)}, needs ${f.need}:1${f.boldDependent ? ' (enough only if bold)' : ''}`,
      soft: !!f.boldDependent,
    });
  return out;
}

/** Where marked content sits on each page: its text and any images it draws. */
function boxesOf(s: State, mcs: McRef[]): Map<number, Box> {
  const byPage = new Map<number, Box>();
  const add = (page: number, box: Box) => {
    const prev = byPage.get(page);
    byPage.set(page, prev ? union(prev, box) : box);
  };
  for (const mc of mcs) {
    if (mc.page === undefined) continue;
    const box = s.current.text?.pages[mc.page]?.byMcid.get(mc.mcid)?.box;
    if (box) add(mc.page, box);
    for (const b of s.current.model.pages[mc.page]?.scan.imageBoxes ?? []) if (b.mcid === mc.mcid) add(mc.page, b);
  }
  return byPage;
}

const union = (a: Box, b: Box): Box => ({ x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) });

function kindOf(label: string): string {
  if (label.startsWith('Heading')) return 'heading';
  if (label === 'Graphic' || label === 'Math') return 'figure';
  if (label === 'Header' || label.startsWith('Header') || label === 'Cell') return 'table';
  if (label === 'Item') return 'list';
  if (label === 'Link') return 'link';
  return 'text';
}

function renderSummary() {
  const s = state!;
  const a = s.current.audit;
  const automated = a.results.filter((c) => c.status === 'pass' || c.status === 'fail' || c.status === 'warn');
  const passed = automated.filter((c) => c.status === 'pass').length;
  const ratio = automated.length ? passed / automated.length : 0;
  const host = $('summary');
  const ring = el('div', { class: 'ring' });
  ring.style.setProperty('--p', '0');
  ring.setAttribute('role', 'img');
  ring.setAttribute('aria-label', `${passed} of ${automated.length} automated checks passed`);
  ring.append(el('b', {}, `${passed}/${automated.length}`), el('span', {}, 'checks passed'));
  const before = s.before?.audit.summary;
  host.replaceChildren(
    ring,
    el(
      'div',
      { class: 'summary-text' },
      el('h2', { class: 'file' }, s.name),
      el(
        'p',
        { class: 'meta' },
        `${a.pageCount} page${a.pageCount === 1 ? '' : 's'} · ${a.tagged ? 'tagged' : 'not tagged'}${a.lang ? ` · ${a.lang}` : ''}${a.title ? ` · “${a.title}”` : ''}`,
      ),
      el(
        'p',
        { class: 'counts' },
        chip('fail', `${a.summary.fail} failed`),
        chip('warn', `${a.summary.warn} warning${a.summary.warn === 1 ? '' : 's'}`),
        chip('review', `${a.summary.review} to review`),
      ),
      ...(before
        ? [
            el(
              'p',
              { class: 'improved' },
              `Fixed copy: ${before.fail} → ${a.summary.fail} failed checks. ${s.applied.length} change${s.applied.length === 1 ? '' : 's'} applied.`,
            ),
          ]
        : []),
      ...nextStep(s),
    ),
  );
  // The ring fills with a spring.
  const fill = new Spring(0, (v) => ring.style.setProperty('--p', String(v)), SPRINGS.smooth);
  requestAnimationFrame(() => fill.to(ratio));
}

/** The one thing to do first with a file that has no tags: read its scans, or tag it. */
function nextStep(s: State): HTMLElement[] {
  const scans = s.ocr ? undefined : pagesToRead(s.current);
  if (scans && s.current.pdf) return [ocrButton(scansText(s, scans))];
  if (shouldAutoTag(s.current)) return [autoTagButton('No tags yet. ClearTag can add them from the layout, on this computer.')];
  return [];
}

function scansText(s: State, scans: ToRead): string {
  const n = scans.pages.length;
  const all = n === s.current.audit.pageCount;
  const which = all
    ? n === 1
      ? 'This page is a scan'
      : 'These pages are scans'
    : `${n} of ${s.current.audit.pageCount} pages ${n === 1 ? 'is a scan' : 'are scans'}`;
  return `${which}: ${n === 1 ? 'a picture' : 'pictures'}, with no text for a screen reader. ClearTag can read ${n === 1 ? 'it' : 'them'} on this computer and add tags.`;
}

// ---------- reading scanned pages ----------

/** Language files the person opened from their own disk, for this visit. */
const ownLanguages: OcrLanguage[] = [];
let ocrLanguage: OcrLanguage | undefined;

/** Chooses the language of the scans. The same choice shows wherever it is offered. */
function ocrLanguageSelect(): HTMLElement {
  ocrLanguage ??= guessLanguage(state?.current.audit.lang, navigator.language);
  const sel = el('select', { class: 'ocr-lang' });
  sel.setAttribute('aria-label', 'Language of the scanned pages');
  const fill = () => {
    sel.replaceChildren(
      ...[...OCR_LANGUAGES, ...ownLanguages].map((l) => el('option', { value: l.code, selected: l.code === ocrLanguage?.code }, l.name)),
      el('option', { value: '' }, 'Another language…'),
    );
  };
  fill();
  const file = el('input', { type: 'file', accept: '.traineddata,.gz', hidden: true });
  sel.addEventListener('change', () => {
    const chosen = [...OCR_LANGUAGES, ...ownLanguages].find((l) => l.code === sel.value);
    if (chosen) {
      ocrLanguage = chosen;
      for (const other of document.querySelectorAll<HTMLSelectElement>('.ocr-lang')) other.value = chosen.code;
      return;
    }
    fill();
    toast('Choose a Tesseract language file (.traineddata). There is one for more than a hundred languages at github.com/tesseract-ocr/tessdata_fast.');
    file.click();
  });
  file.addEventListener('change', async () => {
    const f = file.files?.[0];
    file.value = '';
    if (!f) return;
    try {
      const l = await languageFromFile(f);
      if (!ownLanguages.some((x) => x.code === l.code)) ownLanguages.push(l);
      ocrLanguage = l;
      fill();
      toast(`${l.name} is ready.`);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), true);
    }
  });
  return el('span', { class: 'ocr-language' }, sel, file);
}

function ocrButton(text: string) {
  const b = el('button', { type: 'button', class: 'primary small read-scans' }, 'Read the text');
  b.addEventListener('click', runOcr);
  return el('p', { class: 'cta' }, el('span', {}, text), ocrLanguageSelect(), b);
}

/** Shows how far a long job is, with a way out. Returns what puts the screen back. */
function longJob(stop: () => void) {
  const bar = $<HTMLProgressElement>('busy-bar');
  const button = $<HTMLButtonElement>('busy-stop');
  bar.value = 0;
  bar.hidden = false;
  button.hidden = false;
  button.addEventListener('click', stop);
  return () => {
    bar.hidden = true;
    button.hidden = true;
    button.removeEventListener('click', stop);
  };
}

const timeLeft = (seconds: number | undefined) =>
  seconds === undefined
    ? ''
    : seconds > 90
      ? `, about ${Math.round(seconds / 60)} minutes left`
      : seconds > 5
        ? `, about ${Math.ceil(seconds / 5) * 5} seconds left`
        : '';

/** Reads the scanned pages, writes the text under the pictures, and tags the result. */
async function runOcr() {
  const s = state;
  const scans = s && pagesToRead(s.current);
  if (!s || !scans || !s.current.pdf) return;
  const language = ocrLanguage ?? guessLanguage(s.current.audit.lang, navigator.language);
  stopSpeaking();
  contrastRun++;
  show('busy');
  const progress = (m: string) => ($('busy-msg').textContent = m);
  const stop = new AbortController();
  const done = longJob(() => stop.abort());
  try {
    progress(`Reading ${plural(scans.pages.length, 'scanned page')}…`);
    const reads = await readPages(s.current.pdf, scans.pages, {
      language,
      taken: scans.taken,
      signal: stop.signal,
      onPage: (n, total, left) => {
        $<HTMLProgressElement>('busy-bar').value = n / total;
        progress(`Read ${n} of ${plural(total, 'scanned page')}${timeLeft(left)}`);
      },
    });
    done();
    progress('Writing the text under the pages…');
    const { bytes, layer } = await addTextLayer(s.source, reads);
    const ocr = { layer, checked: new Set<number>(), corrected: 0 };
    if (!layer.words.length) {
      state = { ...s, ocr };
      present();
      startContrast();
      toast('No text was found on these pages. If they are photos or drawings, they need alternative text.');
      return;
    }
    const tagged = await autoTag(bytes, openPdf, progress);
    const after = await analyze(tagged.bytes, openPdf, progress);
    const applied = [...ocrApplied(layer), ...tagged.applied];
    state = {
      ...s,
      original: tagged.bytes,
      current: after,
      before: s.before ?? s.current,
      ocr,
      autoTagged: applied,
      applied,
      detectedLang: detectLanguage(allText(after.text)) ?? (language.tag || undefined),
      edits: new Map(),
      areas: [],
      groups: [],
      picked: [],
      items: [],
      overlays: new Map(),
    };
    present();
    const unsure = doubtfulWords(layer).length;
    selectTab(unsure ? 'fix' : 'reader');
    if (unsure) {
      $('pane-fix').scrollTo({ top: 0 });
      $('ocr-heading').focus({ preventScroll: true });
      // On a narrow screen the panel is under the page, not beside it.
      if (matchMedia('(max-width: 960px)').matches) $('ocr-heading').scrollIntoView({ block: 'start' });
    }
    startContrast();
    toast(
      unsure
        ? `${plural(layer.words.length, 'word')} read and tagged. ${unsure} could be wrong: compare them with the page here.`
        : `${plural(layer.words.length, 'word')} read and tagged. Check the text and the reading order here.`,
    );
  } catch (e) {
    done();
    show('work');
    startContrast();
    if (!stop.signal.aborted) toast(`Could not read the scanned pages: ${e instanceof Error ? e.message : String(e)}`, true);
  }
}

const WORDS_AT_ONCE = 24;

/** The words the recogniser was unsure of, each beside its picture, and any other word by search. */
function ocrCard(s: State): HTMLElement[] {
  const { layer, checked } = s.ocr!;
  const waiting = doubtfulWords(layer).filter((k) => !checked.has(k));
  const inputs = new Map<number, HTMLInputElement>();
  const list = el('div', { class: 'ocr-words' });
  const empty = el('p', { class: 'hint' });
  const save = el('button', { type: 'button', class: 'primary small ocr-save' }, 'These words are right now');
  save.addEventListener('click', () => saveWords(new Map([...inputs].map(([k, i]) => [k, i.value]))));
  const fill = (words: number[], none: string) => {
    inputs.clear();
    empty.textContent = words.length ? '' : none;
    save.hidden = !words.length;
    const shown = words.slice(0, WORDS_AT_ONCE);
    list.replaceChildren(
      ...shown.map((k) => {
        const w = layer.words[k];
        const input = el('input', { value: w.text, spellcheck: true, maxLength: 200 });
        input.setAttribute('aria-label', `Word on page ${w.page + 1}, read as ${w.text}`);
        inputs.set(k, input);
        input.addEventListener('focus', () => {
          if (state?.page !== w.page) goToPage(w.page);
        });
        // Enter goes to the next word; the form's own button applies fixes, which is not what is meant here.
        input.addEventListener('keydown', (e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          const next = [...inputs.values()][[...inputs.keys()].indexOf(k) + 1];
          (next ?? save).focus();
          next?.select();
        });
        const picture = el('canvas', { class: 'ocr-crop' });
        picture.setAttribute('role', 'img');
        picture.setAttribute('aria-label', 'The word as it is printed');
        if (s.current.pdf) cropWord(s.current.pdf, w.page, w.box, picture).catch(() => picture.remove());
        return el('div', { class: 'ocr-word' }, picture, el('div', {}, input, el('small', {}, `Page ${w.page + 1}`)));
      }),
    );
    if (words.length > shown.length) empty.textContent = `${words.length - shown.length} more after these.`;
  };
  fill(waiting, checked.size ? 'All of them are checked.' : 'It was sure of every word. Names and numbers are still worth a look.');
  const search = el('input', { type: 'search', placeholder: 'Find any word to correct' });
  search.setAttribute('aria-label', 'Find any recognised word to correct');
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.preventDefault();
  });
  search.addEventListener('input', () => {
    const q = search.value.trim().toLowerCase();
    if (!q) fill(waiting, 'All of them are checked.');
    else
      fill(
        layer.words.flatMap((w, k) => (w.text.toLowerCase().includes(q) ? [k] : [])),
        'No word like that was read.',
      );
  });
  return [
    el('h3', { id: 'ocr-heading', tabIndex: -1 }, waiting.length ? `Words to check (${waiting.length})` : 'Recognised text'),
    el(
      'p',
      { class: 'hint' },
      waiting.length
        ? 'Text recognition makes mistakes, and these are the words it was least sure of. Correct what is wrong; clear a box to take out something that is not text.'
        : 'Text recognition makes mistakes. Read the text against the page in the Screen reader tab, and correct any word here.',
    ),
    ...(layer.empty.length ? [el('p', { class: 'hint' }, `Nothing was found on ${pageList(layer.empty.map((p) => p + 1))}.`)] : []),
    ...(layer.poor.length
      ? [
          el(
            'p',
            { class: 'ocr-poor' },
            `${pageList(layer.poor.map((p) => p + 1)).replace(/^p/, 'P')} could hardly be read: handwriting, very faint print, or another language than the one chosen. Most of the text there is guesses, so type what matters yourself, or start over with another language.`,
          ),
        ]
      : []),
    search,
    list,
    empty,
    save,
  ];
}

/** Puts corrected words into the file, in place: tags and edits stay as they are. */
async function saveWords(values: Map<number, string>) {
  const s = state;
  if (!s?.ocr) return;
  const changes = new Map([...values].filter(([k, v]) => v.trim() !== s.ocr!.layer.words[k].text));
  const checked = new Set([...s.ocr.checked, ...values.keys()]);
  try {
    if (changes.size) {
      show('busy');
      $('busy-msg').textContent = 'Correcting the text…';
      const same = s.current.bytes === s.original;
      const { files, layer } = await correctWords(same ? [s.original] : [s.original, s.current.bytes], s.ocr.layer, changes);
      const contrast = s.current.extras.contrast;
      contrastRun++;
      const current = await analyze(files.at(-1)!, openPdf, undefined, contrast ? { contrast } : {});
      const corrected = s.ocr.corrected + changes.size;
      const line = `${plural(corrected, 'recognised word')} corrected by hand`;
      const withLine = (list: string[]) => {
        const rest = list.filter((x) => !/recognised words? corrected by hand$/.test(x));
        return [rest[0], line, ...rest.slice(1)];
      };
      state = {
        ...s,
        original: files[0],
        current,
        ocr: { layer, checked, corrected },
        autoTagged: withLine(s.autoTagged ?? []),
        applied: withLine(s.applied),
        items: [],
        overlays: new Map(),
      };
      present();
      if (!contrast) startContrast();
    } else {
      state = { ...s, ocr: { ...s.ocr, checked } };
      renderFix();
    }
    selectTab('fix');
    $('ocr-heading').focus();
    toast(changes.size ? `${plural(changes.size, 'word')} corrected.` : `${plural(values.size, 'word')} checked.`);
  } catch (e) {
    show('work');
    toast(`Could not correct the text: ${e instanceof Error ? e.message : String(e)}`, true);
  }
}

function autoTagButton(text: string) {
  const b = el('button', { type: 'button', class: 'primary small' }, 'Add tags automatically');
  b.addEventListener('click', runAutoTag);
  return el('p', { class: 'cta' }, el('span', {}, text), b);
}

/** Tags an untagged file from its layout, then shows the result for review. */
async function runAutoTag() {
  const s = state;
  if (!s) return;
  stopSpeaking();
  show('busy');
  const progress = (m: string) => ($('busy-msg').textContent = m);
  try {
    const result = await autoTag(s.source, openPdf, progress);
    contrastRun++;
    // Tagging never changes how pages look, so the contrast measurement still holds.
    const contrast = s.current.extras.contrast;
    const after = await analyze(result.bytes, openPdf, progress, contrast ? { contrast } : {});
    const before = s.before ?? s.current;
    state = {
      ...s,
      original: result.bytes,
      current: after,
      before,
      autoTagged: result.applied,
      applied: result.applied,
      edits: new Map(),
      areas: [],
      groups: [],
      picked: [],
      items: [],
      overlays: new Map(),
    };
    present();
    selectTab('reader');
    startContrast();
    toast('Tags added. Check the reading order and the headings here, then add alt text and the title in Fix.');
  } catch (e) {
    show('work');
    toast(`Could not add tags: ${e instanceof Error ? e.message : String(e)}`, true);
  }
}

/** Back to the file as it was opened. */
async function startOver() {
  const s = state;
  if (!s) return;
  const from = backToBatch;
  await load(s.source, s.name);
  backToBatch = from;
  show('work');
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const chip = (kind: string, label: string) => el('span', { class: `chip ${kind}` }, label);

function status(message: string | undefined) {
  const line = $('status-line');
  line.hidden = !message;
  line.textContent = message ?? '';
}

// ---------- contrast, measured after the first results are on screen ----------

let contrastRun = 0;

async function startContrast() {
  const s = state;
  const a = s?.current;
  if (!a?.pdf || !a.text || a.encrypted || a.extras.contrast) return;
  const run = ++contrastRun;
  const cancelled = () => run !== contrastRun;
  status('Measuring text contrast…');
  try {
    const summary = await measureContrast(
      a.pdf,
      a.text,
      (done, total) => !cancelled() && status(`Measuring text contrast… page ${done} of ${total}`),
      cancelled,
      new Set(ocrPages(a.model)),
    );
    if (cancelled() || !summary || !state) return;
    a.extras.contrast = summary;
    if (state.current === a) {
      a.audit = audit(a.model, a.text.get, a.encrypted, a.extras);
      state.overlays = buildOverlays(state);
      renderSummary();
      renderChecks();
      renderExport();
      renderPage();
    }
    status(
      summary.failing.length
        ? `Contrast measured: ${plural(summary.failing.filter((f) => !f.boldDependent).length, 'text run')} too faint (outlined in orange on the page).`
        : `Contrast measured on ${plural(summary.measured, 'text run')}.`,
    );
    setTimeout(() => run === contrastRun && status(undefined), 6000);
  } catch (e) {
    console.warn('[ClearTag] contrast', e);
    if (!cancelled()) status(undefined);
  }
}

// ---------- checks ----------

const GROUPS: Array<[CheckResult['status'], string]> = [
  ['fail', 'Failed'],
  ['warn', 'Warnings'],
  ['review', 'Needs a person'],
  ['pass', 'Passed'],
];

function renderChecks() {
  const a = state!.current.audit;
  const pane = $('pane-checks');
  const parts: HTMLElement[] = [];
  for (const [status, heading] of GROUPS) {
    const list = a.results.filter((c) => c.status === status);
    if (!list.length) continue;
    const details = el('details', { class: `group ${status}`, open: status !== 'pass' });
    details.append(el('summary', {}, el('h3', {}, `${heading} `, el('span', { class: 'n' }, String(list.length)))));
    const ul = el('ul', { class: 'checks' });
    for (const c of list) ul.append(checkItem(c));
    details.append(ul);
    parts.push(details);
  }
  pane.replaceChildren(...parts);
}

function checkItem(c: CheckResult): HTMLElement {
  const li = el('li', { class: `check ${c.status}` });
  const refs = el('span', { class: 'refs' });
  if (c.matterhorn)
    refs.append(
      el('a', { href: 'https://pdfa.org/resource/the-matterhorn-protocol/', target: '_blank', rel: 'noopener', class: 'ref' }, `PDF/UA ${c.matterhorn}`),
    );
  for (const w of c.wcag ?? []) refs.append(el('a', { href: wcagUrl(w), target: '_blank', rel: 'noopener', class: 'ref' }, `WCAG ${w}`));
  const pages = el('span', { class: 'pages' });
  for (const p of (c.pages ?? []).slice(0, 12)) {
    const b = el('button', { type: 'button', class: 'page-chip' }, `p. ${p}`);
    b.addEventListener('click', () => goToPage(p - 1));
    pages.append(b);
  }
  li.append(
    el('span', { class: 'dot', ariaHidden: 'true' }),
    el(
      'div',
      { class: 'check-body' },
      el('p', { class: 'check-title' }, c.title, ...(c.fix && c.status !== 'pass' ? [el('span', { class: 'fixable' }, 'Can fix')] : [])),
      el('p', { class: 'check-detail' }, c.detail),
      el('p', { class: 'check-help' }, c.help),
      el('div', { class: 'check-foot' }, refs, pages),
    ),
  );
  return li;
}

const WCAG_SLUGS: Record<string, string> = {
  '1.1.1': 'non-text-content',
  '1.3.1': 'info-and-relationships',
  '1.3.2': 'meaningful-sequence',
  '1.4.1': 'use-of-color',
  '1.4.3': 'contrast-minimum',
  '1.4.5': 'images-of-text',
  '2.4.2': 'page-titled',
  '2.4.3': 'focus-order',
  '2.4.4': 'link-purpose-in-context',
  '2.4.5': 'multiple-ways',
  '2.4.6': 'headings-and-labels',
  '3.1.1': 'language-of-page',
  '4.1.2': 'name-role-value',
};
const wcagUrl = (sc: string) => `https://www.w3.org/WAI/WCAG21/Understanding/${WCAG_SLUGS[sc] ?? ''}`;

// ---------- screen reader preview ----------

let speaking = false;

function renderReader() {
  const s = state!;
  const pane = $('pane-reader');
  if (!s.current.audit.tagged) {
    pane.replaceChildren(
      el(
        'p',
        { class: 'empty' },
        'This PDF has no tags, so a screen reader has no headings, lists or tables to announce: it reads whatever text it finds, in the order it was drawn. The Export tab can rebuild a readable HTML version from the layout.',
      ),
    );
    return;
  }
  const controls = el('div', { class: 'reader-bar' });
  const play = el('button', { type: 'button', class: 'primary small' }, 'Read aloud');
  const stop = el('button', { type: 'button', class: 'ghost small' }, 'Stop');
  const canSpeak = 'speechSynthesis' in window;
  play.disabled = !canSpeak;
  play.addEventListener('click', () => speakFrom(s.selected ?? 0));
  stop.addEventListener('click', stopSpeaking);
  controls.append(
    play,
    stop,
    el('span', { class: 'hint' }, `${s.items.length} items in reading order. Select one to see it on the page; Shift-click several to group them.`),
  );
  const list = el('ol', { class: 'reader', id: 'reader-list' });
  s.items.forEach((item, i) => {
    const li = el('li', { class: `ann${item.problem ? ' problem' : ''}`, tabIndex: -1 });
    li.dataset.i = String(i);
    li.style.setProperty('--depth', String(Math.min(item.depth, 6)));
    li.append(
      el('span', { class: 'ann-label' }, item.label),
      el('span', { class: 'ann-text' }, item.text || (item.problem ? '' : '')),
      ...(item.problem ? [el('span', { class: 'ann-problem' }, item.problem)] : []),
    );
    li.addEventListener('click', (e) => {
      // Shift-click (or Ctrl-click) picks elements to group into a list or a table.
      if ((e.shiftKey || e.ctrlKey || e.metaKey) && item.node && editable(item.node)) togglePick(i);
      else selectAnnouncement(i, false);
    });
    if (item.node && s.picked.includes(nodeKey(s.current.model, item.node))) li.classList.add('picked');
    if (item.node && s.edits.has(nodeKey(s.current.model, item.node))) li.classList.add('edited');
    list.append(li);
  });
  list.setAttribute('aria-label', 'Reading order');
  const edits = el('div', { class: 'edit-bar', id: 'edit-bar' });
  const grouping = el('div', { class: 'edit-bar group-bar', id: 'group-bar' });
  pane.replaceChildren(controls, edits, grouping, list);
  renderEditBar();
  renderGroupBar();
  if (s.selected !== undefined) showEditor(s.selected);
}

// ---------- tag editor ----------

const EDIT_LABELS: Record<string, string> = {
  P: 'Paragraph (P)',
  H1: 'Heading 1',
  H2: 'Heading 2',
  H3: 'Heading 3',
  H4: 'Heading 4',
  H5: 'Heading 5',
  H6: 'Heading 6',
  Caption: 'Caption',
  Note: 'Note',
  BlockQuote: 'Block quote',
  Quote: 'Quote',
  Code: 'Code',
  Figure: 'Figure',
  Formula: 'Formula',
  Span: 'Span',
  Div: 'Div (group)',
};

function editable(node: StructNode | undefined): node is StructNode {
  return !!node && (EDITABLE_ROLES.includes(node.role) || node.role === 'H');
}

function showEditor(i: number) {
  const s = state!;
  for (const old of document.querySelectorAll('#reader-list .editor')) old.remove();
  const item = s.items[i];
  const node = item?.node;
  const li = document.querySelector<HTMLElement>(`#reader-list [data-i="${i}"]`);
  if (!li || !editable(node)) return;
  const key = nodeKey(s.current.model, node);
  const edit = s.edits.get(key) ?? {};
  const select = el('select');
  select.setAttribute('aria-label', 'Tag this element as');
  for (const r of EDITABLE_ROLES) select.append(el('option', { value: r, selected: r === (edit.role ?? node.role) }, EDIT_LABELS[r] ?? r));
  const up = el('button', { type: 'button', class: 'ghost small' }, 'Move earlier');
  const down = el('button', { type: 'button', class: 'ghost small' }, 'Move later');
  const note = el('span', { class: 'hint' });
  const describe = () => {
    const e = s.edits.get(key);
    const parts: string[] = [];
    if (e?.role && e.role !== node.role) parts.push(`will be tagged ${e.role}`);
    if (e?.move) parts.push(`will move ${Math.abs(e.move)} place${Math.abs(e.move) > 1 ? 's' : ''} ${e.move < 0 ? 'earlier' : 'later'}`);
    if (e?.artifact) parts.push('will become decoration, skipped by screen readers');
    note.textContent = parts.length ? `Pending: ${parts.join(', ')}.` : 'Changes wait until you apply them.';
  };
  const update = (patch: TagEdit) => {
    const next = { ...(s.edits.get(key) ?? {}), ...patch };
    if ((!next.role || next.role === node.role) && !next.move && !next.artifact) s.edits.delete(key);
    else s.edits.set(key, next);
    li.classList.toggle('edited', s.edits.has(key));
    describe();
    renderEditBar();
  };
  select.addEventListener('change', () => update({ role: select.value }));
  up.addEventListener('click', () => update({ move: (s.edits.get(key)?.move ?? 0) - 1 }));
  down.addEventListener('click', () => update({ move: (s.edits.get(key)?.move ?? 0) + 1 }));
  const decor = el('button', { type: 'button', class: 'ghost small' }, edit.artifact ? 'Keep as content' : 'Mark as decoration');
  decor.title = 'Decoration (an artifact) is skipped by screen readers: use it for ornaments, repeated logos and rules.';
  decor.addEventListener('click', () => {
    update({ artifact: !s.edits.get(key)?.artifact });
    decor.textContent = s.edits.get(key)?.artifact ? 'Keep as content' : 'Mark as decoration';
  });
  const pick = el('button', { type: 'button', class: 'ghost small' }, s.picked.includes(key) ? 'Unpick' : 'Pick for a group');
  pick.title = 'Pick several items to make them a list or a table (Shift-click does the same)';
  pick.addEventListener('click', () => {
    togglePick(i);
    pick.textContent = s.picked.includes(key) ? 'Unpick' : 'Pick for a group';
  });
  const box = el('div', { class: 'editor' }, el('label', { class: 'editor-tag' }, el('span', {}, 'Tag'), select), up, down, decor, pick, note);
  box.addEventListener('click', (e) => e.stopPropagation());
  describe();
  li.append(box);
}

/** Picks or unpicks an element for grouping. */
function togglePick(i: number) {
  const s = state!;
  const node = s.items[i]?.node;
  if (!node) return;
  const key = nodeKey(s.current.model, node);
  s.picked = s.picked.includes(key) ? s.picked.filter((k) => k !== key) : [...s.picked, key];
  document.querySelector(`#reader-list [data-i="${i}"]`)?.classList.toggle('picked', s.picked.includes(key));
  renderGroupBar();
}

function renderGroupBar() {
  const s = state!;
  const bar = document.getElementById('group-bar');
  if (!bar) return;
  if (!s.picked.length) {
    bar.hidden = true;
    bar.replaceChildren();
    return;
  }
  bar.hidden = false;
  const byKey = new Map(s.current.model.all.map((n) => [nodeKey(s.current.model, n), n]));
  const nodes = s.picked.map((k) => byKey.get(k)).filter((n): n is StructNode => !!n);
  const siblings = nodes.length > 1 && nodes.every((n) => n.parent === nodes[0].parent);
  const list = el('button', { type: 'button', class: 'primary small' }, 'Make a list');
  const columns = el('input', { type: 'number', min: '1', max: '12', value: String(Math.min(3, Math.max(2, nodes.length))), className: 'columns' });
  columns.setAttribute('aria-label', 'Columns');
  const table = el('button', { type: 'button', class: 'ghost small' }, 'Make a table');
  const clear = el('button', { type: 'button', class: 'ghost small' }, 'Clear');
  list.disabled = table.disabled = !siblings;
  const add = (g: TagGroup) => {
    s.groups.push(g);
    s.picked = [];
    for (const li of document.querySelectorAll('#reader-list .picked')) li.classList.remove('picked');
    renderGroupBar();
    renderEditBar();
    toast(`${g.kind === 'list' ? 'List' : 'Table'} of ${g.keys.length} items waiting. Apply it with the other edits.`);
  };
  // Keys in reading order, whatever order they were picked in.
  const ordered = () => [...s.picked].sort((a, b) => s.items.findIndex((it) => it.node === byKey.get(a)) - s.items.findIndex((it) => it.node === byKey.get(b)));
  list.addEventListener('click', () => add({ kind: 'list', keys: ordered() }));
  table.addEventListener('click', () => add({ kind: 'table', keys: ordered(), columns: Number(columns.value) || 2 }));
  clear.addEventListener('click', () => {
    s.picked = [];
    for (const li of document.querySelectorAll('#reader-list .picked')) li.classList.remove('picked');
    renderGroupBar();
  });
  bar.replaceChildren(
    el(
      'span',
      {},
      siblings
        ? `${plural(nodes.length, 'item')} picked.`
        : nodes.length < 2
          ? 'Pick one more item to group.'
          : 'Pick items from the same level to group them.',
    ),
    list,
    table,
    el('label', { class: 'columns-label' }, el('span', {}, 'columns'), columns),
    clear,
  );
}

function renderEditBar() {
  const s = state!;
  const bar = document.getElementById('edit-bar');
  if (!bar) return;
  const n = s.edits.size + s.areas.length + s.groups.length;
  if (!n) {
    bar.replaceChildren();
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const apply = el('button', { type: 'button', class: 'primary small' }, 'Apply and check again');
  apply.addEventListener('click', () => {
    const form = document.querySelector<HTMLFormElement>('#pane-fix form');
    if (form) runFixes(form);
  });
  const discard = el('button', { type: 'button', class: 'ghost small' }, 'Discard');
  discard.addEventListener('click', () => {
    s.edits.clear();
    s.areas = [];
    s.groups = [];
    state!.overlays = buildOverlays(state!);
    renderPage();
    for (const li of document.querySelectorAll('#reader-list .edited')) li.classList.remove('edited');
    renderEditBar();
    if (s.selected !== undefined) showEditor(s.selected);
  });
  bar.replaceChildren(el('span', {}, `${n} tag edit${n > 1 ? 's' : ''} waiting.`), apply, discard);
  const editBar = document.getElementById('edit-bar');
  if (editBar) editBar.hidden = false;
}

function selectAnnouncement(i: number, fromPage: boolean) {
  const s = state;
  if (!s) return;
  s.selected = i;
  const item = s.items[i];
  for (const li of document.querySelectorAll('#reader-list .ann')) li.classList.toggle('active', (li as HTMLElement).dataset.i === String(i));
  if (!speaking) showEditor(i);
  if (fromPage) {
    selectTab('reader');
    document.querySelector<HTMLElement>(`#reader-list [data-i="${i}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  const page = item.mcs.find((m) => m.page !== undefined)?.page ?? item.page;
  if (page !== undefined && page !== s.page) goToPage(page);
  else renderPage();
}

function speakFrom(start: number) {
  const s = state!;
  stopSpeaking();
  speaking = true;
  const next = (i: number) => {
    if (!speaking || i >= s.items.length) return;
    const item = s.items[i];
    selectAnnouncement(i, false);
    document.querySelector<HTMLElement>(`#reader-list [data-i="${i}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    const u = new SpeechSynthesisUtterance(`${item.label}. ${item.text}`);
    if (s.current.audit.lang) u.lang = s.current.audit.lang;
    u.onend = () => next(i + 1);
    speechSynthesis.speak(u);
  };
  next(start);
}

function stopSpeaking() {
  speaking = false;
  if ('speechSynthesis' in window) speechSynthesis.cancel();
}

// ---------- page view ----------

function renderPage() {
  const s = state;
  // Nothing open yet (a window resize can get here first).
  if (!s || $('work').hidden) return;
  if (!s.current.pdf) {
    view.message('This PDF can not be displayed.');
    return;
  }
  const n = s.current.model.pages.length;
  $('page-label').textContent = `Page ${s.page + 1} of ${n}`;
  $<HTMLButtonElement>('prev').disabled = s.page === 0;
  $<HTMLButtonElement>('next').disabled = s.page >= n - 1;
  const layers = s.overlays.get(s.page) ?? { boxes: [], untagged: [], contrast: [], areas: [] };
  view.show(s.current.pdf, s.page, layers, {
    order: $<HTMLInputElement>('show-order').checked,
    untagged: $<HTMLInputElement>('show-untagged').checked,
    contrast: $<HTMLInputElement>('show-contrast').checked,
    highlight: s.selected,
  });
}

function goToPage(p: number) {
  if (!state) return;
  state.page = Math.max(0, Math.min(p, state.current.model.pages.length - 1));
  renderPage();
}
$('prev').addEventListener('click', () => goToPage((state?.page ?? 0) - 1));
$('next').addEventListener('click', () => goToPage((state?.page ?? 0) + 1));
$('show-order').addEventListener('change', renderPage);
$('show-untagged').addEventListener('change', renderPage);
$('show-contrast').addEventListener('change', renderPage);

// ---------- tagging an area by hand ----------

const drawButton = $<HTMLButtonElement>('draw-area');
const AREA_ROLES: Array<[string, string]> = [
  ['P', 'Paragraph'],
  ['H1', 'Heading 1'],
  ['H2', 'Heading 2'],
  ['H3', 'Heading 3'],
  ['H4', 'Heading 4'],
  ['Figure', 'Figure'],
  ['Caption', 'Caption'],
  ['Note', 'Note'],
  ['Artifact', 'Decoration (skipped by screen readers)'],
];

function setDrawing(on: boolean) {
  view.drawing = on;
  drawButton.setAttribute('aria-pressed', String(on));
  drawButton.textContent = on ? 'Drawing: drag on the page' : 'Tag an area';
  closeAreaPopover();
  renderPage();
}
drawButton.addEventListener('click', () => setDrawing(!view.drawing));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && view.drawing) setDrawing(false);
});

function closeAreaPopover() {
  document.querySelector('.area-popover')?.remove();
}

/** The element just above an area on its page: the new one goes after it in the reading order. */
function elementAbove(s: State, page: number, rect: Box): string | undefined {
  let best: StructNode | undefined;
  s.items.forEach((item) => {
    // Top-level elements only: a link or list item above would put the new element inside its parent.
    if (!item.node || !item.mcs.length || item.depth > 0) return;
    const box = boxesOf(s, item.mcs).get(page);
    if (box && box.y1 >= rect.y1 - 1) best = item.node;
  });
  return best ? nodeKey(s.current.model, best) : undefined;
}

view.onDraw = (rect, at) => {
  const s = state;
  if (!s) return;
  closeAreaPopover();
  const select = el('select');
  select.setAttribute('aria-label', 'Tag this area as');
  for (const [v, label] of AREA_ROLES) select.append(el('option', { value: v }, label));
  const add = el('button', { type: 'button', class: 'primary small' }, 'Add');
  const cancel = el('button', { type: 'button', class: 'ghost small' }, 'Cancel');
  const pop = el(
    'div',
    { class: 'area-popover' },
    el('p', {}, 'What is in this area? Untagged text and images inside it are tagged when you apply.'),
    select,
    add,
    cancel,
  );
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', 'Tag an area');
  pop.style.left = `${Math.min(at.x, window.innerWidth - 360)}px`;
  pop.style.top = `${Math.min(at.y + 8, window.innerHeight - 140)}px`;
  add.addEventListener('click', () => {
    const role = select.value;
    const label = AREA_ROLES.find(([v]) => v === role)?.[1].split(' (')[0] ?? role;
    s.areas.push({ page: s.page, rect, role, label, after: role === 'Artifact' ? undefined : elementAbove(s, s.page, rect) });
    closeAreaPopover();
    s.overlays = buildOverlays(s);
    renderPage();
    renderEditBar();
    toast(`${label} area added. Draw more, or apply in the Screen reader tab.`);
  });
  cancel.addEventListener('click', closeAreaPopover);
  document.body.append(pop);
  select.focus();
};
let resizeTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(renderPage, 150);
});
document.addEventListener('keydown', (e) => {
  if (!state || (e.target as HTMLElement).closest('input, textarea, select')) return;
  if (e.key === 'PageDown' || (e.key === 'ArrowRight' && e.altKey)) goToPage(state.page + 1);
  if (e.key === 'PageUp' || (e.key === 'ArrowLeft' && e.altKey)) goToPage(state.page - 1);
});

// ---------- fix ----------

const FIX_LABELS: Partial<Record<FixId, string>> = {
  'mark-tagged': 'Mark the document as tagged',
  'display-title': 'Show the title in the window',
  xmp: 'Write XMP metadata',
  'heading-styles': 'Tag heading styles as headings',
  headings: 'Correct skipped heading levels',
  'th-scope': 'Give table header cells a scope',
  'link-contents': 'Describe links',
  'tab-order': 'Set tab order to follow the tags',
  bookmarks: 'Make bookmarks from the headings',
  decorations: 'Mark untagged lines, fills and shading as decoration',
};

function renderFix() {
  const s = state!;
  const a = s.current.audit;
  const pane = $('pane-fix');
  if (a.encrypted) {
    pane.replaceChildren(el('p', { class: 'empty' }, 'Encrypted PDFs can not be changed here. Save an unencrypted copy and open that.'));
    return;
  }
  const failing = a.results.filter((c) => c.fix && c.status !== 'pass' && c.status !== 'na');
  const form = el('form', { class: 'fix-form' });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    runFixes(form);
  });

  const scans = s.ocr ? undefined : pagesToRead(s.current);
  if (scans && s.current.pdf) form.append(el('h3', {}, 'Scanned pages'), el('div', { class: 'auto-card' }, ocrButton(scansText(s, scans))));
  if (s.ocr?.layer.words.length) form.append(...ocrCard(s));
  if (shouldAutoTag(s.current))
    form.append(
      el('h3', {}, 'Tags'),
      el(
        'div',
        { class: 'auto-card' },
        el(
          'p',
          {},
          'This PDF has no tags. ClearTag can add them from the layout: headings from type size and weight, paragraphs, lists, figures, links and form fields. Running headers, footers, page numbers and decorations become artifacts. The pages look exactly the same.',
        ),
        autoTagButton('Takes a few seconds; nothing leaves this computer.'),
      ),
    );
  else if (s.ocr && !s.ocr.layer.words.length)
    form.append(el('h3', {}, 'Tags'), el('p', { class: 'hint' }, 'No text was found on these pages, so there is nothing to tag from.'));
  if (s.autoTagged) {
    const undo = el('button', { type: 'button', class: 'link' }, 'Remove them and start over');
    undo.addEventListener('click', startOver);
    form.append(
      el('h3', {}, 'Tags'),
      el('div', { class: 'auto-card done' }, el('p', {}, `${s.autoTagged.join('. ')}. Check them in the Screen reader tab.`), undo),
    );
  }

  // Title and language are always offered: they are the most common failures.
  const suggested = a.title || headingTexts(s.current.model, s.current.text?.get)[0]?.text || s.name.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ');
  const detected = !a.lang ? s.detectedLang : undefined;
  form.append(
    el('h3', {}, 'Document'),
    field(
      'Title',
      el('input', { name: 'title', value: suggested, required: true, maxLength: 300 }),
      'What the document is, as it should appear in the window title.',
    ),
    field(
      'Language',
      langSelect(a.lang || detected),
      detected ? `The main language of the text. Detected from the text: ${languageName(detected)}.` : 'The main language of the text.',
    ),
  );

  const auto = failing.filter((c) => c.fix && FIX_LABELS[c.fix]);
  if (auto.length) {
    form.append(el('h3', {}, 'Automatic fixes'));
    const box = el('div', { class: 'fix-list' });
    const seen = new Set<FixId>();
    for (const c of auto) {
      if (seen.has(c.fix!)) continue;
      seen.add(c.fix!);
      const input = el('input', { type: 'checkbox', name: 'fix', value: c.fix!, checked: true });
      box.append(el('label', { class: 'fix-row' }, input, el('span', {}, el('b', {}, FIX_LABELS[c.fix!]!), el('small', {}, c.detail))));
    }
    form.append(box);
  }

  // Alternative text for figures and formulas.
  const targets = s.current.model.all.map((n, i) => ({ n, i })).filter(({ n }) => (n.role === 'Figure' || n.role === 'Formula') && !n.alt && !n.actualText);
  if (targets.length) {
    form.append(
      el('h3', {}, `Alternative text (${targets.length})`),
      el('p', { class: 'hint' }, 'Describe what each image shows or why it is there. Leave empty to skip.'),
    );
    for (const { n } of targets.slice(0, 60)) {
      const page = n.page ?? n.mcids[0]?.page;
      const go = el('button', { type: 'button', class: 'link' }, page !== undefined ? `Show page ${page + 1}` : 'Page unknown');
      if (page !== undefined) go.addEventListener('click', () => goToPage(page));
      const ta = el('textarea', {
        // Keyed by object number, which survives saving, so edits that reorder tags do not mix them up.
        name: `alt-${nodeKey(s.current.model, n)}`,
        rows: 2,
        placeholder:
          n.role === 'Formula' ? 'e.g. x squared plus y squared equals r squared' : 'e.g. Bar chart: enrollment rose from 2,100 to 2,600 between 2022 and 2025',
      });
      const head = el('div', { class: 'alt-head' }, el('b', {}, n.role === 'Formula' ? 'Formula' : 'Figure'), go);
      form.append(el('div', { class: 'alt-row' }, head, ta));
      offerDraft(head, ta, n);
    }
  }

  // Names for form fields, from the label printed next to each one.
  const unnamed = fieldsOf(s.current.model).filter((f) => !f.tu);
  if (unnamed.length) {
    const guesses = suggestFieldNames(unnamed, s.current.text);
    form.append(
      el('h3', {}, `Form field names (${unnamed.length})`),
      el('p', { class: 'hint' }, 'What a screen reader says for each field. Filled in from the label next to it; check each one.'),
    );
    for (const [i, f] of unnamed.slice(0, 80).entries()) {
      const page = f.widgets.find((w) => w.page !== undefined)?.page;
      const go = el('button', { type: 'button', class: 'link' }, page !== undefined ? `Show page ${page + 1}` : 'Page unknown');
      if (page !== undefined) go.addEventListener('click', () => goToPage(page));
      const input = el('input', { name: `field-${i}`, value: guesses.get(f.name) ?? '', placeholder: 'e.g. Email address', maxLength: 300 });
      input.dataset.field = f.name;
      input.setAttribute('aria-label', `Name for ${KIND_LABEL[f.kind].toLowerCase()} ${f.partial}`);
      form.append(el('div', { class: 'alt-row' }, el('div', { class: 'alt-head' }, el('b', {}, `${KIND_LABEL[f.kind]} “${f.partial}”`), go), input));
    }
  }

  if (s.edits.size)
    form.append(
      el('h3', {}, 'Tag edits'),
      el(
        'p',
        { class: 'hint' },
        `${s.edits.size} element${s.edits.size > 1 ? 's' : ''} retagged or moved in the Screen reader tab. They are applied with the fixes.`,
      ),
    );

  const declare = el('input', { type: 'checkbox', name: 'pdfua' });
  const blocking = a.results.filter((c) => c.status === 'fail' && !c.fix);
  declare.disabled = blocking.length > 0;
  form.append(
    el('h3', {}, 'Conformance'),
    el(
      'label',
      { class: `fix-row${declare.disabled ? ' disabled' : ''}` },
      declare,
      el(
        'span',
        {},
        el('b', {}, 'Declare PDF/UA-1 in the metadata'),
        el(
          'small',
          {},
          declare.disabled
            ? `Not offered: ${blocking.length} failure${blocking.length > 1 ? 's' : ''} can only be fixed at the source (${blocking
                .map((b) => b.title.toLowerCase())
                .slice(0, 3)
                .join('; ')}).`
            : 'Only declare it after you have also reviewed the items that need a person.',
        ),
      ),
    ),
    el('div', { class: 'fix-actions' }, el('button', { type: 'submit', class: 'primary' }, 'Apply fixes and check again')),
    el('p', { class: 'hint' }, 'Fixes change tags and metadata only. Pages look exactly the same.'),
  );
  pane.replaceChildren(form);
}

let ai: Promise<'ready' | 'download' | undefined> | undefined;

/** Adds "Draft with on-device AI" when the browser has a local model that reads images. */
async function offerDraft(head: HTMLElement, ta: HTMLTextAreaElement, node: StructNode) {
  ai ??= aiStatus();
  const status = await ai;
  const s = state!;
  if (!status || !s.current.pdf) return;
  const mcs: McRef[] = [];
  const collect = (n: StructNode) => {
    mcs.push(...n.mcids);
    for (const k of n.kids) collect(k);
  };
  collect(node);
  const [page, box] = [...boxesOf(s, mcs)][0] ?? [];
  if (page === undefined || !box) return;
  const btn = el(
    'button',
    { type: 'button', class: 'link' },
    status === 'ready' ? 'Draft with on-device AI' : 'Draft with on-device AI (the browser downloads its model once)',
  );
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = 'Looking at the image…';
    try {
      const image = await cropRegion(s.current.pdf!, page, box);
      const at = s.items.findIndex((it) => it.node === node);
      const nearby = s.items
        .slice(Math.max(0, at - 2), at + 3)
        .filter((it) => it.node !== node)
        .map((it) => it.text)
        .join(' ');
      const text = await draftAlt(image, { role: node.role === 'Formula' ? 'Formula' : 'Figure', nearby, lang: s.current.audit.lang }, (f) => {
        btn.textContent = `Downloading the model… ${Math.round(f * 100)}%`;
      });
      ta.value = text;
      ta.focus();
      toast('Draft written on this computer. Read it against the image and edit it before applying.');
    } catch (e) {
      toast(`The on-device model could not describe this image: ${e instanceof Error ? e.message : String(e)}`, true);
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  });
  head.append(btn);
}

function field(label: string, input: HTMLElement, hint: string) {
  return el('label', { class: 'field' }, el('span', { class: 'field-label' }, label), input, el('small', {}, hint));
}

const LANGS: Array<[string, string]> = [
  ['en-US', 'English (US)'],
  ['en-GB', 'English (UK)'],
  ['es', 'Spanish'],
  ['fr', 'French'],
  ['de', 'German'],
  ['it', 'Italian'],
  ['pt-BR', 'Portuguese (Brazil)'],
  ['nl', 'Dutch'],
  ['zh-CN', 'Chinese (Simplified)'],
  ['zh-TW', 'Chinese (Traditional)'],
  ['ja', 'Japanese'],
  ['ko', 'Korean'],
  ['hi', 'Hindi'],
  ['ta', 'Tamil'],
  ['ar', 'Arabic'],
  ['ru', 'Russian'],
  ['pl', 'Polish'],
  ['sv', 'Swedish'],
  ['tr', 'Turkish'],
  ['vi', 'Vietnamese'],
];

function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

function langSelect(current?: string) {
  const sel = el('select', { name: 'lang' });
  const guess = current || navigator.language || 'en-US';
  const list = LANGS.some(([c]) => c.toLowerCase() === guess.toLowerCase()) ? LANGS : [[guess, guess] as [string, string], ...LANGS];
  const names = new Intl.DisplayNames(['en'], { type: 'language' });
  for (const [code, name] of list) {
    let label = name;
    if (name === code) {
      try {
        label = names.of(code) ?? code;
      } catch {
        label = code;
      }
    }
    sel.append(el('option', { value: code, selected: code.toLowerCase() === guess.toLowerCase() }, `${label} – ${code}`));
  }
  return sel;
}

async function runFixes(form: HTMLFormElement) {
  const s = state!;
  const data = new FormData(form);
  const fixes = new Set<FixId>(data.getAll('fix') as FixId[]);
  fixes.add('title');
  fixes.add('language');
  fixes.add('display-title');
  fixes.add('xmp');
  if (data.get('pdfua') === 'on') fixes.add('pdfua-id');
  const altIndexes = [...data.keys()].filter((k) => k.startsWith('alt-'));
  if (altIndexes.length) fixes.add('figure-alt');
  const fieldNames = new Map<string, string>();
  for (const input of form.querySelectorAll<HTMLInputElement>('input[data-field]'))
    if (input.value.trim()) fieldNames.set(input.dataset.field!, input.value.trim());
  if (fieldNames.size) fixes.add('field-names');
  show('busy');
  $('busy-msg').textContent = 'Applying fixes…';
  try {
    // Always start from the untouched file, so applying twice never stacks changes. Drawn areas
    // are tagged first; the other edits name elements by object number, which that keeps.
    let start = s.original;
    let areaNote: string | undefined;
    if (s.areas.length) {
      $('busy-msg').textContent = 'Tagging the areas you drew…';
      const r = await tagAreas(s.original, s.areas, openPdf);
      start = r.bytes;
      const parts = [
        r.tagged && `${r.tagged} area${r.tagged > 1 ? 's' : ''} tagged by hand`,
        r.artifacts && `${r.artifacts} piece${r.artifacts > 1 ? 's' : ''} marked as decoration`,
      ].filter(Boolean);
      areaNote = parts.join('; ') || undefined;
      $('busy-msg').textContent = 'Applying fixes…';
    }
    const doc = await PDFDocument.load(start, { updateMetadata: false, throwOnInvalidObject: false });
    const model = buildModel(doc);
    const byKey = new Map(model.all.map((n) => [nodeKey(model, n), n]));
    const alts = new Map<StructNode, string>();
    for (const k of altIndexes) {
      const v = String(data.get(k) ?? '').trim();
      const node = byKey.get(k.slice(4));
      if (v && node) alts.set(node, v);
    }
    const before = s.before ?? s.current;
    const result = await applyFixes(model, {
      fixes,
      title: String(data.get('title') ?? ''),
      lang: String(data.get('lang') ?? ''),
      alts,
      mcText: (s.autoTagged ? s.current : before).text?.get,
      edits: s.edits,
      fieldNames,
      groups: s.groups,
    });
    contrastRun++;
    // Fixes never change how pages look, so the contrast measurement still holds.
    const contrast = before.extras.contrast ?? s.current.extras.contrast;
    const after = await analyze(result.bytes, openPdf, (m) => ($('busy-msg').textContent = m), contrast ? { contrast } : {});
    state = {
      ...s,
      current: after,
      before,
      applied: [...(s.autoTagged ?? []), ...(areaNote ? [areaNote] : []), ...result.applied],
      overlays: new Map(),
      items: [],
    };
    present();
    selectTab('export');
    startContrast();
    toast(`${result.applied.length} change${result.applied.length === 1 ? '' : 's'} applied. Download the fixed PDF below.`);
  } catch (e) {
    show('work');
    toast(`Could not apply the fixes: ${e instanceof Error ? e.message : String(e)}`, true);
  }
}

// ---------- export ----------

function renderExport() {
  const s = state!;
  const a = s.current.audit;
  const base = s.name.replace(/\.pdf$/i, '');
  const pane = $('pane-export');
  const items: HTMLElement[] = [];
  if (s.before) {
    const pdf = el('button', { type: 'button', class: 'primary' }, 'Download the fixed PDF');
    pdf.addEventListener('click', () => download(s.current.bytes, `${base}-accessible.pdf`, 'application/pdf'));
    items.push(card('Fixed PDF', `${s.applied.length} change${s.applied.length === 1 ? '' : 's'}: ${s.applied.join('; ')}.`, pdf));
  }
  const rep = el('button', { type: 'button', class: s.before ? 'ghost' : 'primary' }, 'Download the report');
  rep.addEventListener('click', () =>
    download(
      new TextEncoder().encode(reportHtml(a, { name: s.name, size: s.current.bytes.length }, VERSION, s.applied)),
      `${base}-accessibility-report.html`,
      'text/html',
    ),
  );
  items.push(
    card(
      'Accessibility report',
      'Every check with its result, page numbers and PDF/UA and WCAG references, plus the list of things a person must review. One HTML file you can attach to a ticket or an audit.',
      rep,
    ),
  );
  const acr = el('button', { type: 'button', class: 'ghost' }, 'WCAG 2.1 report');
  const acr22 = el('button', { type: 'button', class: 'ghost' }, 'WCAG 2.2 report');
  for (const [b, v] of [
    [acr, '2.1'],
    [acr22, '2.2'],
  ] as const)
    b.addEventListener('click', () =>
      download(
        new TextEncoder().encode(acrHtml(a, featuresOf(s.current.model), { name: s.name }, VERSION, v)),
        `${base}-conformance-report-wcag${v.replace('.', '')}.html`,
        'text/html',
      ),
    );
  items.push(
    card(
      'Accessibility Conformance Report (draft)',
      'Every WCAG Level A and AA criterion with Supports, Partially Supports, Does Not Support, Not Applicable or Not Evaluated, filled in from the checks. The format procurement offices ask for; finish the rows marked Not Evaluated by hand. WCAG 2.1 is what the ADA Title II rule and EN 301 549 name; 2.2 is the current W3C standard.',
      el('div', { class: 'button-row' }, acr, acr22),
    ),
  );
  const html = el('button', { type: 'button', class: 'ghost' }, 'Download the HTML version');
  html.addEventListener('click', () => {
    const title = a.title || base;
    download(new TextEncoder().encode(toHtml(s.current.model, s.current.text, { title, lang: a.lang })), `${base}.html`, 'text/html');
  });
  items.push(
    card(
      'Accessible HTML version',
      a.tagged
        ? 'The document as a web page built from its tags: real headings, lists and tables that screen readers and phones handle well. Paste it into Canvas, Blackboard or a website.'
        : 'Rebuilt from the page layout, since the PDF has no tags. Check the headings before you share it.',
      html,
    ),
  );
  pane.replaceChildren(...items);
}

function card(title: string, text: string, action: HTMLElement) {
  return el('div', { class: 'card' }, el('h3', {}, title), el('p', {}, text), action);
}

function download(bytes: Uint8Array, name: string, type: string) {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

// ---------- many files ----------

let batch: { files: File[]; rows: Map<File, BatchRow>; fixed: Map<File, Uint8Array>; busy: boolean } | undefined;

async function runBatch(files: File[]) {
  contrastRun++;
  batch = { files, rows: new Map(), fixed: new Map(), busy: true };
  const run = batch;
  backToBatch = false;
  show('batch');
  document.title = `${files.length} PDFs – ClearTag`;
  $('batch-title').textContent = `Checking ${files.length} PDFs…`;
  for (const id of ['batch-csv', 'batch-report', 'batch-fix']) $<HTMLButtonElement>(id).disabled = true;
  $('batch-zip').hidden = true;
  $('batch-ocr').hidden = true;
  renderBatch();
  for (const [i, f] of files.entries()) {
    if (batch !== run) return;
    $('batch-meta').textContent = `${i + 1} of ${files.length}: ${f.name}`;
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      if (!isPdf(bytes)) throw new Error('Not a PDF');
      // The structure checks only: no rendering, so hundreds of files take seconds.
      const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
      const model = buildModel(doc);
      const checked = audit(model, undefined, doc.isEncrypted);
      const scans = pagesToRead({ audit: checked, model, encrypted: doc.isEncrypted });
      run.rows.set(f, batchRow(f.name, f.size, checked, scans?.pages.length));
    } catch (e) {
      run.rows.set(f, errorRow(f.name, f.size, e instanceof Error ? e.message : String(e)));
    }
    renderBatch();
    await new Promise((r) => setTimeout(r, 0));
  }
  if (batch !== run) return;
  const rows = [...run.rows.values()];
  $('batch-title').textContent = `${files.length} PDFs checked`;
  $('batch-meta').textContent =
    `${rows.reduce((n, r) => n + r.pages, 0)} pages. Most work first. Contrast and the screen reader view are in each file's full check.`;
  run.busy = false;
  for (const id of ['batch-csv', 'batch-report']) $<HTMLButtonElement>(id).disabled = false;
  $<HTMLButtonElement>('batch-fix').disabled = !rows.some((r) => !r.error && r.fixable);
  renderBatchOcr(rows);
}

/** Reads one file's scanned pages for Fix all, saying how far it is. */
const readerFor = (language: OcrLanguage, msg: (m: string) => void) => async (a: Analysis, scans: ToRead) => {
  if (!a.pdf) return [];
  return readPages(a.pdf, scans.pages, {
    language,
    taken: scans.taken,
    onPage: (n, total, left) => msg(`read ${n} of ${plural(total, 'scanned page')}${timeLeft(left)}`),
  });
};

/** Offers to read scans with Fix all, when some files have them. It takes seconds a page, so it is asked. */
function renderBatchOcr(rows: BatchRow[]) {
  const pages = rows.reduce((n, r) => n + r.scanned, 0);
  const host = $('batch-ocr');
  host.hidden = !pages;
  if (!pages) return host.replaceChildren();
  host.replaceChildren(
    el('label', { class: 'toggle' }, el('input', { type: 'checkbox', checked: true }), ` Read ${plural(pages, 'scanned page')}`),
    ocrLanguageSelect(),
  );
}

/** Applies every fix that needs no person to every file, and offers them as one ZIP. */
async function fixBatch() {
  const run = batch;
  if (!run || run.busy) return;
  run.busy = true;
  const fixBtn = $<HTMLButtonElement>('batch-fix');
  fixBtn.disabled = true;
  const todo = run.files.filter((f) => {
    const r = run.rows.get(f);
    return r && !r.error && r.fixable && !run.fixed.has(f);
  });
  const lang = navigator.language || 'en-US';
  const language = $('batch-ocr').querySelector('input')?.checked ? (ocrLanguage ?? guessLanguage(lang)) : undefined;
  let failed = 0;
  for (const [i, f] of todo.entries()) {
    if (batch !== run) return;
    const row = run.rows.get(f)!;
    const msg = (m: string) => ($('batch-meta').textContent = `Fixing ${i + 1} of ${todo.length}: ${f.name} – ${m}`);
    try {
      const result = await fixAll(new Uint8Array(await f.arrayBuffer()), f.name, openPdf, { lang, read: language && readerFor(language, msg) }, msg);
      run.fixed.set(f, result.bytes);
      const failing = result.after.results.filter((c) => c.status === 'fail');
      row.after = {
        fail: failing.length,
        failed: failing.map((c) => c.title),
        applied: result.applied,
        autoTagged: result.autoTagged,
        readPages: result.readPages,
      };
    } catch (e) {
      failed++;
      console.warn('[ClearTag] fix', f.name, e);
    }
    renderBatch();
    await new Promise((r) => setTimeout(r, 0));
  }
  if (batch !== run) return;
  run.busy = false;
  const before = [...run.rows.values()].filter((r) => r.after).reduce((n, r) => n + r.fail, 0);
  const after = [...run.rows.values()].reduce((n, r) => n + (r.after?.fail ?? 0), 0);
  $('batch-title').textContent = `${plural(run.fixed.size, 'file')} fixed`;
  $('batch-meta').textContent =
    `${before} → ${after} failed checks.${failed ? ` ${plural(failed, 'file')} could not be fixed.` : ''} What is left needs a person: alt text, reading order review, ${[...run.rows.values()].some((r) => r.after?.readPages) ? 'recognised words, ' : ''}or the source file.`;
  $('batch-ocr').hidden = true;
  $('batch-zip').hidden = run.fixed.size === 0;
  fixBtn.disabled = true;
}

$('batch-fix').addEventListener('click', fixBatch);
$('batch-zip').addEventListener('click', () => {
  if (!batch?.fixed.size) return;
  const rows = [...batch.rows.values()];
  const entries = [...batch.fixed].map(([f, data]) => ({ name: f.name.replace(/\.pdf$/i, '-accessible.pdf'), data }));
  entries.push(
    { name: 'pdf-accessibility-triage.csv', data: new TextEncoder().encode(toCsv(rows)) },
    { name: 'pdf-accessibility-triage.html', data: new TextEncoder().encode(batchHtml(rows, VERSION)) },
  );
  download(zip(entries), 'accessible-pdfs.zip', 'application/zip');
});

function renderBatch() {
  if (!batch) return;
  const rows = sortRows([...batch.rows.values()]);
  const fileOf = new Map([...batch.rows].map(([f, r]) => [r, f]));
  const tbody = $('batch-rows');
  tbody.replaceChildren(
    ...rows.map((r) => {
      const f = fileOf.get(r);
      const fixedBytes = f ? batch?.fixed.get(f) : undefined;
      const open = el('button', { type: 'button', class: 'ghost small' }, fixedBytes ? 'Review' : 'Open');
      open.setAttribute('aria-label', `${fixedBytes ? 'Review the fixed copy of' : 'Open'} ${r.name}`);
      open.disabled = !!r.error;
      open.addEventListener('click', () => {
        if (fixedBytes) load(fixedBytes, r.name.replace(/\.pdf$/i, '-accessible.pdf'));
        else if (f) loadFile(f);
      });
      const failCell = r.after
        ? el('td', { class: 'n' }, el('s', {}, String(r.fail)), ' → ', el('b', {}, String(r.after.fail)))
        : el('td', { class: 'n' }, String(r.fail));
      if (r.after) failCell.setAttribute('aria-label', `${r.fail} before fixes, ${r.after.fail} after`);
      return el(
        'tr',
        {},
        el('th', { scope: 'row', class: 'name' } as never, r.name),
        el('td', {}, el('span', { class: `effort e-${r.effort.toLowerCase().replace(/\s+/g, '-')}` }, r.effort)),
        el('td', { class: 'n' }, String(r.pages)),
        failCell,
        el('td', { class: 'n' }, String(r.fixable)),
        el(
          'td',
          { class: 'problems' },
          r.error ??
            (r.after
              ? r.after.failed.slice(0, 3).join('; ') || 'Nothing left that software can find'
              : r.problems.slice(0, 3).join('; ') || 'None found automatically'),
        ),
        el('td', {}, open),
      );
    }),
  );
  const count = (e: BatchRow['effort']) => rows.filter((r) => r.effort === e).length;
  $('batch-legend').replaceChildren(
    ...(['Rebuild', 'Needs work', 'Quick fixes', 'Ready', 'Unreadable'] as const)
      .filter((e) => count(e))
      .map((e) => el('span', { class: `effort e-${e.toLowerCase().replace(/\s+/g, '-')}` }, `${count(e)} ${e.toLowerCase()}`)),
  );
}

$('batch-csv').addEventListener(
  'click',
  () => batch && download(new TextEncoder().encode(toCsv([...batch.rows.values()])), 'pdf-accessibility-triage.csv', 'text/csv'),
);
$('batch-report').addEventListener(
  'click',
  () => batch && download(new TextEncoder().encode(batchHtml([...batch.rows.values()], VERSION)), 'pdf-accessibility-triage.html', 'text/html'),
);
$('back-to-batch').addEventListener('click', () => {
  contrastRun++;
  stopSpeaking();
  backToBatch = false;
  show('batch');
  document.title = `${batch?.files.length ?? ''} PDFs – ClearTag`;
});

// ---------- tabs ----------

const TABS = ['checks', 'reader', 'fix', 'export'] as const;
type Tab = (typeof TABS)[number];
const thumb = document.querySelector<HTMLElement>('.tab-thumb')!;
const thumbX = new Spring(0, (v) => (thumb.style.transform = `translateX(${v}px)`), SPRINGS.morph);
const thumbW = new Spring(0, (v) => (thumb.style.width = `${v}px`), SPRINGS.morph);

function selectTab(tab: Tab, focus = false) {
  for (const t of TABS) {
    const btn = $(`tab-${t}`);
    const on = t === tab;
    btn.setAttribute('aria-selected', String(on));
    btn.tabIndex = on ? 0 : -1;
    $(`pane-${t}`).hidden = !on;
    if (on) {
      if (focus) btn.focus();
      thumbX.to(btn.offsetLeft);
      thumbW.to(btn.offsetWidth);
    }
  }
}
for (const t of TABS) $(`tab-${t}`).addEventListener('click', () => selectTab(t));
document.querySelector('.tabs')!.addEventListener('keydown', (e) => {
  const k = (e as KeyboardEvent).key;
  const current = TABS.findIndex((t) => $(`tab-${t}`).getAttribute('aria-selected') === 'true');
  if (k === 'ArrowRight' || k === 'ArrowLeft') {
    e.preventDefault();
    selectTab(TABS[(current + (k === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length], true);
  } else if (k === 'Home' || k === 'End') {
    e.preventDefault();
    selectTab(TABS[k === 'Home' ? 0 : TABS.length - 1], true);
  }
});
new ResizeObserver(() => {
  const on = TABS.find((t) => $(`tab-${t}`).getAttribute('aria-selected') === 'true');
  if (on) {
    thumbX.set($(`tab-${on}`).offsetLeft);
    thumbW.set($(`tab-${on}`).offsetWidth);
  }
}).observe(document.querySelector('.tabs')!);

// ---------- misc ----------

let toastTimer = 0;
function toast(message: string, error = false) {
  const t = $('toast');
  t.textContent = message;
  t.classList.toggle('error', error);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), error ? 9000 : 5000);
}

function deadline() {
  const d = new Date('2027-04-26T00:00:00');
  const days = Math.ceil((d.getTime() - Date.now()) / 86_400_000);
  if (days > 0)
    $('deadline').textContent =
      `ADA Title II: US state and local governments serving 50,000+ people, including public universities, must meet WCAG 2.1 AA by April 26, 2027 – ${days} days from now.`;
}
deadline();

// Opened from the toolbar button with a PDF from the current tab.
const handoff = new URLSearchParams(location.hash.slice(1)).get('doc');
if (handoff) {
  history.replaceState(null, '', location.pathname);
  takeFile(handoff)
    .then((f) => (f ? load(f.bytes, f.name) : undefined))
    .catch(() => toast('Could not open the PDF from the tab. Drop it here instead.', true));
}
