import { PDFDocument } from 'pdf-lib';
import { type Analysis, analyze } from '../../core/analyze';
import { type CheckResult, type FixId, headingTexts } from '../../core/checks';
import { applyFixes } from '../../core/fixes';
import { type Announcement, announcements, toHtml } from '../../core/html';
import { buildModel, type StructNode } from '../../core/model';
import { reportHtml } from '../../core/report';
import type { Box } from '../../core/text';
import { takeFile } from '../../ui/handoff';
import { openPdf } from '../../ui/pdfjs';
import { installSpringEasings, Spring, SPRINGS } from '../../ui/spring';
import { type OverlayBox, PageView } from '../../ui/viewer';

installSpringEasings();

const VERSION = '0.1.0';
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
  original: Uint8Array;
  current: Analysis;
  /** Present after fixes: the analysis of the untouched file, for before/after. */
  before?: Analysis;
  applied: string[];
  page: number;
  items: Announcement[];
  selected?: number;
  overlays: Map<number, { boxes: OverlayBox[]; untagged: Box[] }>;
}

let state: State | undefined;
const view = new PageView($('viewer'));
view.onSelect = (ref) => selectAnnouncement(ref, true);

// ---------- loading ----------

const fileInput = $<HTMLInputElement>('file');
fileInput.addEventListener('change', () => {
  const f = fileInput.files?.[0];
  if (f) loadFile(f);
  fileInput.value = '';
});
const drop = $('drop');
for (const t of ['dragenter', 'dragover'])
  drop.addEventListener(t, (e) => {
    e.preventDefault();
    drop.classList.add('over');
  });
for (const t of ['dragleave', 'drop']) drop.addEventListener(t, () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  const f = [...((e as DragEvent).dataTransfer?.files ?? [])].find((x) => x.type === 'application/pdf' || x.name.toLowerCase().endsWith('.pdf'));
  if (f) loadFile(f);
  else toast('That is not a PDF.');
});
// Drop anywhere once a document is open.
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => {
  if ((e.target as HTMLElement).closest('#drop')) return;
  e.preventDefault();
  const f = [...((e as DragEvent).dataTransfer?.files ?? [])].find((x) => x.name.toLowerCase().endsWith('.pdf'));
  if (f) loadFile(f);
});
$('open-another').addEventListener('click', () => fileInput.click());

async function loadFile(f: File) {
  await load(new Uint8Array(await f.arrayBuffer()), f.name);
}

async function load(bytes: Uint8Array, name: string) {
  show('busy');
  try {
    if (!isPdf(bytes)) throw new Error('This file does not start like a PDF.');
    const analysis = await analyze(bytes, openPdf, (m) => ($('busy-msg').textContent = m));
    state = { name, original: bytes, current: analysis, applied: [], page: 0, items: [], overlays: new Map() };
    document.title = `${name} – ClearTag`;
    present();
    selectTab('checks');
  } catch (e) {
    show('start');
    toast(e instanceof Error ? e.message : String(e), true);
  }
}

const isPdf = (b: Uint8Array) => {
  const head = new TextDecoder('latin1').decode(b.subarray(0, 1024));
  return head.includes('%PDF-');
};

function show(which: 'start' | 'busy' | 'work') {
  $('start').hidden = which !== 'start';
  $('busy').hidden = which !== 'busy';
  $('work').hidden = which !== 'work';
  $('open-another').hidden = which !== 'work';
}

// ---------- presenting ----------

function present() {
  if (!state) return;
  const a = state.current;
  state.items = announcements(a.model, a.text);
  state.overlays = buildOverlays(state);
  state.selected = undefined;
  state.page = Math.min(state.page, a.model.pages.length - 1);
  show('work');
  renderSummary();
  renderChecks();
  renderReader();
  renderFix();
  renderExport();
  renderPage();
}

function buildOverlays(s: State) {
  const out = new Map<number, { boxes: OverlayBox[]; untagged: Box[] }>();
  const idx = s.current.text;
  const get = (p: number) => out.get(p) ?? out.set(p, { boxes: [], untagged: [] }).get(p)!;
  let order = 0;
  s.items.forEach((item, ref) => {
    if (!item.mcs.length) return;
    const byPage = new Map<number, Box>();
    for (const mc of item.mcs) {
      if (mc.page === undefined) continue;
      const box = idx?.pages[mc.page]?.byMcid.get(mc.mcid)?.box;
      if (!box) continue;
      const prev = byPage.get(mc.page);
      byPage.set(mc.page, prev ? union(prev, box) : box);
    }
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
  return out;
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
    ),
  );
  // The ring fills with a spring.
  const fill = new Spring(0, (v) => ring.style.setProperty('--p', String(v)), SPRINGS.smooth);
  requestAnimationFrame(() => fill.to(ratio));
}

const chip = (kind: string, label: string) => el('span', { class: `chip ${kind}` }, label);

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
  controls.append(play, stop, el('span', { class: 'hint' }, `${s.items.length} items in reading order. Select one to see it on the page.`));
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
    li.addEventListener('click', () => selectAnnouncement(i, false));
    list.append(li);
  });
  list.setAttribute('aria-label', 'Reading order');
  pane.replaceChildren(controls, list);
}

function selectAnnouncement(i: number, fromPage: boolean) {
  const s = state;
  if (!s) return;
  s.selected = i;
  const item = s.items[i];
  for (const li of document.querySelectorAll('#reader-list .ann')) li.classList.toggle('active', (li as HTMLElement).dataset.i === String(i));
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
  if (!s?.current.pdf) {
    $('viewer').textContent = 'This PDF can not be displayed.';
    return;
  }
  const n = s.current.model.pages.length;
  $('page-label').textContent = `Page ${s.page + 1} of ${n}`;
  $<HTMLButtonElement>('prev').disabled = s.page === 0;
  $<HTMLButtonElement>('next').disabled = s.page >= n - 1;
  const layers = s.overlays.get(s.page) ?? { boxes: [], untagged: [] };
  view.show(s.current.pdf, s.page, layers, {
    order: $<HTMLInputElement>('show-order').checked,
    untagged: $<HTMLInputElement>('show-untagged').checked,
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

  // Title and language are always offered: they are the most common failures.
  const suggested = a.title || headingTexts(s.current.model, s.current.text?.get)[0]?.text || s.name.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ');
  form.append(
    el('h3', {}, 'Document'),
    field(
      'Title',
      el('input', { name: 'title', value: suggested, required: true, maxLength: 300 }),
      'What the document is, as it should appear in the window title.',
    ),
    field('Language', langSelect(a.lang), 'The main language of the text.'),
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
    for (const { n, i } of targets.slice(0, 60)) {
      const page = n.page ?? n.mcids[0]?.page;
      const go = el('button', { type: 'button', class: 'link' }, page !== undefined ? `Show page ${page + 1}` : 'Page unknown');
      if (page !== undefined) go.addEventListener('click', () => goToPage(page));
      const ta = el('textarea', {
        name: `alt-${i}`,
        rows: 2,
        placeholder:
          n.role === 'Formula' ? 'e.g. x squared plus y squared equals r squared' : 'e.g. Bar chart: enrollment rose from 2,100 to 2,600 between 2022 and 2025',
      });
      form.append(el('div', { class: 'alt-row' }, el('div', { class: 'alt-head' }, el('b', {}, n.role === 'Formula' ? 'Formula' : 'Figure'), go), ta));
    }
  }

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
    el(
      'p',
      { class: 'hint' },
      'Fixes change tags and metadata only. Pages look exactly the same. Untagged content and scanned pages must be fixed where the PDF was made.',
    ),
  );
  pane.replaceChildren(form);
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
  show('busy');
  $('busy-msg').textContent = 'Applying fixes…';
  try {
    // Always start from the untouched file, so applying twice never stacks changes.
    const doc = await PDFDocument.load(s.original, { updateMetadata: false, throwOnInvalidObject: false });
    const model = buildModel(doc);
    const alts = new Map<StructNode, string>();
    for (const k of altIndexes) {
      const v = String(data.get(k) ?? '').trim();
      const node = model.all[Number(k.slice(4))];
      if (v && node) alts.set(node, v);
    }
    const before = s.before ?? s.current;
    const result = await applyFixes(model, {
      fixes,
      title: String(data.get('title') ?? ''),
      lang: String(data.get('lang') ?? ''),
      alts,
      mcText: before.text?.get,
    });
    const after = await analyze(result.bytes, openPdf, (m) => ($('busy-msg').textContent = m));
    state = { ...s, current: after, before, applied: result.applied, overlays: new Map(), items: [] };
    present();
    selectTab('export');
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
