import { PDFDict, PDFName, type PDFRef } from 'pdf-lib';
import { type FieldInfo, fieldsOf, KIND_LABEL } from './forms';
import type { McRef, Model, StructNode } from './model';
import { text } from './model';
import type { TextIndex } from './text';

// Two views of the tags, in reading order:
//  - announcements: roughly what a screen reader says, element by element;
//  - an accessible HTML version of the document (WCAG-friendly, no scripts), which is often
//    the fastest way to give someone a readable copy today.

export interface Announcement {
  /** What kind of element, as a screen reader would say it ("Heading level 2", "List, 3 items"). */
  label: string;
  text: string;
  depth: number;
  page?: number;
  /** Marked content this announcement covers, for highlighting on the page. */
  mcs: McRef[];
  /** Set when something is wrong with this element. */
  problem?: string;
  node?: StructNode;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Text of an element's own marked content and descendants, in sequence. */
function textOf(node: StructNode, idx: TextIndex | undefined): { text: string; mcs: McRef[] } {
  if (node.actualText) return { text: node.actualText, mcs: collectMcs(node) };
  const parts: string[] = [];
  const mcs: McRef[] = [];
  const visit = (n: StructNode) => {
    if (n.actualText) {
      parts.push(n.actualText);
      mcs.push(...collectMcs(n));
      return;
    }
    for (const s of n.seq) {
      if (s.kind === 'mc') {
        mcs.push(s.mc);
        if (s.mc.page !== undefined) parts.push(idx?.get(s.mc.page, s.mc.mcid) ?? '');
      } else if (s.kind === 'node') visit(s.node);
    }
  };
  visit(node);
  return { text: parts.join(' ').replace(/\s+/g, ' ').trim(), mcs };
}

function collectMcs(node: StructNode): McRef[] {
  const out: McRef[] = [...node.mcids];
  for (const k of node.kids) out.push(...collectMcs(k));
  return out;
}

const CONTAINERS = new Set([
  'Document',
  'DocumentFragment',
  'Part',
  'Art',
  'Sect',
  'Div',
  'NonStruct',
  'Private',
  'BlockQuote',
  'TOC',
  'Index',
  'Aside',
  'Form',
  'THead',
  'TBody',
  'TFoot',
]);

export function announcements(model: Model, idx?: TextIndex): Announcement[] {
  const out: Announcement[] = [];
  const visit = (n: StructNode, depth: number) => {
    const role = n.role || n.type;
    if (role === 'Artifact') return;
    if (role === 'TOC') {
      const entries = n.kids.filter((k) => k.role === 'TOCI').length;
      out.push({ label: `Table of contents, ${entries} entr${entries === 1 ? 'y' : 'ies'}`, text: '', depth, page: n.page, mcs: [], node: n });
      for (const k of n.kids) visit(k, depth + 1);
      return;
    }
    if (role === 'TOCI' && !n.kids.some((k) => k.role === 'TOCI' || k.role === 'TOC')) {
      const { text: t, mcs } = textOf(n, idx);
      out.push({ label: 'Entry', text: t, depth, page: n.page ?? mcs[0]?.page, mcs, node: n });
      for (const k of n.kids) inner(k, depth + 1);
      return;
    }
    if (CONTAINERS.has(role) || role === 'TR' || role === 'LI' || role === 'TOCI') {
      if (role === 'TR') out.push({ label: 'Row', text: '', depth, page: n.page, mcs: [], node: n });
      if (role === 'BlockQuote') out.push({ label: 'Block quote', text: '', depth, page: n.page, mcs: [], node: n });
      // A form field: its kind and name, as a screen reader says them.
      if (role === 'Form') for (const ref of n.objRefs) out.push(fieldAnnouncement(model, ref, depth, n));
      // Loose marked content directly in a container is still read.
      for (const s of n.seq) {
        if (s.kind === 'node') visit(s.node, depth + (role === 'TR' || role === 'BlockQuote' ? 1 : 0));
        else if (s.kind === 'mc' && s.mc.page !== undefined) {
          const t = idx?.get(s.mc.page, s.mc.mcid) ?? '';
          if (t) out.push({ label: 'Text', text: t, depth, page: s.mc.page, mcs: [s.mc], node: n });
        }
      }
      return;
    }
    const { text: t, mcs } = textOf(n, idx);
    const base = { depth, page: n.page ?? mcs[0]?.page, mcs, node: n };
    if (/^H[1-6]$/.test(role)) out.push({ ...base, label: `Heading level ${role[1]}`, text: t, problem: t ? undefined : 'Empty heading' });
    else if (role === 'H') out.push({ ...base, label: 'Heading', text: t });
    else if (role === 'Figure') {
      const alt = n.alt ?? n.actualText;
      out.push({
        ...base,
        label: 'Graphic',
        text: alt ?? '',
        problem: alt ? undefined : 'No alternative text: a screen reader says only “graphic”, or skips it',
      });
    } else if (role === 'Formula') {
      const alt = n.alt ?? n.actualText;
      out.push({ ...base, label: 'Math', text: alt ?? t, problem: alt ? undefined : 'No alternative text for this formula' });
    } else if (role === 'L') {
      const items = n.kids.filter((k) => k.role === 'LI').length;
      out.push({ ...base, label: `List, ${items} item${items === 1 ? '' : 's'}`, text: '', mcs: [] });
      for (const k of n.kids) visit(k, depth + 1);
    } else if (role === 'Lbl' || role === 'LBody') {
      if (role === 'LBody') out.push({ ...base, label: 'Item', text: t });
    } else if (role === 'Table') {
      const rows = n.kids.flatMap((k) => (k.role === 'TR' ? [k] : k.kids.filter((r) => r.role === 'TR')));
      const cols = Math.max(0, ...rows.map((r) => r.kids.filter((c) => c.role === 'TH' || c.role === 'TD').length));
      out.push({ ...base, label: `Table, ${rows.length} row${rows.length === 1 ? '' : 's'}, ${cols} column${cols === 1 ? '' : 's'}`, text: '', mcs: [] });
      for (const k of n.kids) visit(k, depth + 1);
    } else if (role === 'TH')
      out.push({
        ...base,
        label: `Header${n.scope ? ` (${n.scope.toLowerCase()})` : ''}`,
        text: t,
        problem: n.scope ? undefined : 'Header cell without scope',
      });
    else if (role === 'TD') out.push({ ...base, label: 'Cell', text: t });
    else if (role === 'Link') out.push({ ...base, label: 'Link', text: t || linkUri(model, n) || '' });
    else if (role === 'Form' && n.objRefs.length) for (const ref of n.objRefs) out.push(fieldAnnouncement(model, ref, depth, n));
    else if (role === 'Caption') out.push({ ...base, label: 'Caption', text: t });
    else if (role === 'Note' || role === 'FENote') out.push({ ...base, label: 'Note', text: t });
    else if (t) out.push({ ...base, label: role === 'P' ? 'Text' : role, text: t });
    // Graphics, formulas and links inside text are announced in their own right too.
    if (!['L', 'Table', 'Figure', 'Formula', 'Link'].includes(role)) for (const k of n.kids) inner(k, depth + 1);
  };
  const inner = (n: StructNode, depth: number) => {
    const role = n.role || n.type;
    if (role === 'Figure' || role === 'Formula' || role === 'Link') visit(n, depth);
    else for (const k of n.kids) inner(k, depth);
  };
  for (const r of model.roots) visit(r, 0);
  return out;
}

function linkUri(model: Model, n: StructNode): string | undefined {
  for (const ref of n.objRefs) {
    const a = model.doc.context.lookup(ref);
    if (a instanceof PDFDict) {
      // What a screen reader falls back to: the link's description, then its address.
      const contents = text(a, 'Contents');
      if (contents?.trim()) return contents.trim();
      const action = a.lookupMaybe(PDFName.of('A'), PDFDict);
      const uri = action ? text(action, 'URI') : undefined;
      if (uri) return uri;
    }
  }
  return undefined;
}

const FIELDS = new WeakMap<Model, Map<PDFDict, FieldInfo>>();
function widgetFields(model: Model): Map<PDFDict, FieldInfo> {
  let m = FIELDS.get(model);
  if (!m) {
    m = new Map();
    for (const f of fieldsOf(model)) for (const w of f.widgets) m.set(w.dict, f);
    FIELDS.set(model, m);
  }
  return m;
}

function fieldAnnouncement(model: Model, ref: PDFRef, depth: number, node: StructNode): Announcement {
  const w = model.doc.context.lookup(ref);
  const field = w instanceof PDFDict ? widgetFields(model).get(w) : undefined;
  const page = node.page;
  if (!field) return { label: 'Form field', text: '', depth, page, mcs: [], node };
  return {
    label: KIND_LABEL[field.kind],
    text: field.tu ?? '',
    depth,
    page,
    mcs: [],
    node,
    problem: field.tu ? undefined : `No name: a screen reader says only “${KIND_LABEL[field.kind].toLowerCase()}”`,
  };
}

/** An accessible single-file HTML version of the document. */
export function toHtml(model: Model, idx: TextIndex | undefined, meta: { title: string; lang?: string }): string {
  const body = model.roots.length ? renderTags(model, idx) : renderLayout(idx);
  const note = model.roots.length
    ? ''
    : '<p class="note">This PDF has no tags, so this version was rebuilt from the page layout: check headings and reading order.</p>';
  return `<!doctype html>
<html lang="${esc(meta.lang || 'en')}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(meta.title)}</title>
<style>
body{font:17px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;max-width:46em;margin:2rem auto;padding:0 1.25rem;color:#1f2328;background:#fff}
h1,h2,h3,h4,h5,h6{line-height:1.25;margin:1.6em 0 .5em}
table{border-collapse:collapse;margin:1em 0}th,td{border:1px solid #c9ced6;padding:.35em .6em;text-align:left;vertical-align:top}th{background:#f3f5f8}
.figure{border:1px dashed #9aa3ae;border-radius:8px;padding:.6em .9em;color:#424a53;background:#f7f8fa}
.note{border-left:4px solid #bf8700;padding:.4em .8em;background:#fff8e1}
a{color:#0a5fd0}
@media (prefers-color-scheme:dark){body{background:#17181c;color:#e6e7eb}th{background:#22252b}th,td{border-color:#3a3f47}.figure{background:#1f2227;color:#c4c9d0}a{color:#7ea8ff}.note{background:#2b2513}}
</style>
</head>
<body>
<main>
${note}
${body}
</main>
</body>
</html>
`;
}

function renderTags(model: Model, idx: TextIndex | undefined): string {
  const mcText = (mc: McRef) => (mc.page !== undefined ? (idx?.get(mc.page, mc.mcid) ?? '') : '');
  const inline = (n: StructNode): string => {
    if (n.actualText) return esc(n.actualText);
    return n.seq
      .map((s) => (s.kind === 'mc' ? esc(mcText(s.mc)) : s.kind === 'node' ? asInline(s.node) : ''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
  };
  // Inside a cell, list item or link, paragraphs and spans are just text.
  const asInline = (n: StructNode): string => (['P', 'Span', 'LBody', 'Div', 'NonStruct', 'Quote'].includes(n.role || n.type) ? inline(n) : render(n));
  const langAttr = (n: StructNode) => (n.lang ? ` lang="${esc(n.lang)}"` : '');
  const render = (n: StructNode): string => {
    const role = n.role || n.type;
    const kids = () => n.seq.map((s) => (s.kind === 'node' ? render(s.node) : s.kind === 'mc' ? `<p>${esc(mcText(s.mc))}</p>` : '')).join('\n');
    switch (role) {
      case 'Artifact':
        return '';
      case 'Document':
      case 'DocumentFragment':
      case 'Part':
      case 'Div':
      case 'NonStruct':
      case 'Private':
      case 'Form':
        return kids();
      case 'Art':
      case 'Sect':
        return `<section${langAttr(n)}>\n${kids()}\n</section>`;
      case 'Aside':
        return `<aside${langAttr(n)}>\n${kids()}\n</aside>`;
      case 'BlockQuote':
        return `<blockquote${langAttr(n)}>\n${kids()}\n</blockquote>`;
      case 'H':
        return `<h2${langAttr(n)}>${inline(n)}</h2>`;
      case 'H1':
      case 'H2':
      case 'H3':
      case 'H4':
      case 'H5':
      case 'H6':
        return `<h${role[1]}${langAttr(n)}>${inline(n)}</h${role[1]}>`;
      case 'P':
      case 'Title':
        return `<p${langAttr(n)}>${inline(n)}</p>`;
      case 'Caption':
        return `<p class="caption"${langAttr(n)}><em>${inline(n)}</em></p>`;
      case 'Note':
      case 'FENote':
        return `<p class="note-text"${langAttr(n)}><small>${inline(n)}</small></p>`;
      case 'L':
        return `<ul${langAttr(n)}>\n${n.kids.map(render).join('\n')}\n</ul>`;
      case 'LI': {
        const body = n.kids.filter((k) => k.role !== 'Lbl');
        return `<li${langAttr(n)}>${body.length ? body.map(render).join(' ') : inline(n)}</li>`;
      }
      case 'Lbl':
        return '';
      case 'LBody':
        return inline(n);
      case 'TOC':
        return `<nav aria-label="Contents"><ul>\n${n.kids.map(render).join('\n')}\n</ul></nav>`;
      case 'TOCI':
        return `<li>${inline(n)}</li>`;
      case 'Table':
        return `<table${langAttr(n)}>\n${n.kids.map(render).join('\n')}\n</table>`;
      case 'THead':
        return `<thead>\n${n.kids.map(render).join('\n')}\n</thead>`;
      case 'TBody':
        return `<tbody>\n${n.kids.map(render).join('\n')}\n</tbody>`;
      case 'TFoot':
        return `<tfoot>\n${n.kids.map(render).join('\n')}\n</tfoot>`;
      case 'TR':
        return `<tr>${n.kids.map(render).join('')}</tr>`;
      case 'TH':
        return `<th${n.scope ? ` scope="${n.scope === 'Row' ? 'row' : n.scope === 'Both' ? 'col' : 'col'}"` : ''}>${inline(n)}</th>`;
      case 'TD':
        return `<td>${inline(n)}</td>`;
      case 'Figure': {
        const alt = n.alt ?? n.actualText;
        return `<figure class="figure" role="img" aria-label="${esc(alt ?? 'Image without a description')}">${alt ? `Image: ${esc(alt)}` : 'Image (no description in the PDF)'}</figure>`;
      }
      case 'Formula': {
        const alt = n.alt ?? n.actualText ?? inline(n);
        return `<span role="math" aria-label="${esc(alt)}">${esc(alt)}</span>`;
      }
      case 'Link': {
        const uri = linkUri(model, n);
        const t = inline(n) || esc(uri ?? 'link');
        return uri && /^(https?:|mailto:)/i.test(uri) ? `<a href="${esc(uri)}">${t}</a>` : t;
      }
      case 'Code':
        return `<code>${inline(n)}</code>`;
      case 'Em':
        return `<em>${inline(n)}</em>`;
      case 'Strong':
        return `<strong>${inline(n)}</strong>`;
      case 'Sub':
        return `<sub>${inline(n)}</sub>`;
      default:
        return n.kids.length ? kids() : inline(n);
    }
  };
  return model.roots.map(render).join('\n');
}

/** Rebuilds untagged pages from text layout: big text becomes headings, gaps split paragraphs. */
function renderLayout(idx: TextIndex | undefined): string {
  if (!idx) return '';
  const sizes = idx.pages.flatMap((p) => p.loose.filter((l) => l.str.trim()).map((l) => Math.round(l.size * 2) / 2));
  const body = median(sizes) || 10;
  const out: string[] = [];
  for (const page of idx.pages) {
    // Join items into lines by baseline, then lines into paragraphs by gap.
    const lines: Array<{ y: number; size: number; text: string }> = [];
    let current: { y: number; size: number; text: string } | undefined;
    for (const it of page.loose) {
      if (current && Math.abs(it.y - current.y) < Math.max(2, it.size * 0.4)) {
        current.text += it.str;
        current.size = Math.max(current.size, it.size);
      } else {
        if (current) lines.push(current);
        current = { y: it.y, size: it.size, text: it.str };
      }
      if (it.eol) current.text += ' ';
    }
    if (current) lines.push(current);
    let para: string[] = [];
    let lastY: number | undefined;
    let lastSize = body;
    const flush = () => {
      const t = para.join(' ').replace(/\s+/g, ' ').trim();
      if (t) out.push(`<p>${esc(t)}</p>`);
      para = [];
    };
    for (const l of lines) {
      const t = l.text.trim();
      if (!t) continue;
      if (l.size >= body * 1.25 && t.length < 160) {
        flush();
        out.push(`<h${l.size >= body * 1.7 ? 1 : l.size >= body * 1.4 ? 2 : 3}>${esc(t)}</h${l.size >= body * 1.7 ? 1 : l.size >= body * 1.4 ? 2 : 3}>`);
        lastY = undefined;
        continue;
      }
      if (lastY !== undefined && Math.abs(lastY - l.y) > lastSize * 1.9) flush();
      para.push(t);
      lastY = l.y;
      lastSize = l.size;
    }
    flush();
  }
  return out.join('\n');
}

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const counts = new Map<number, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  // The most common size is the body size.
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}
