import { PDFArray, PDFBool, PDFDict, PDFHexString, PDFName, PDFNumber, type PDFObject, PDFRef, PDFString } from 'pdf-lib';
import { type FixId, headingStyleProblems } from './checks';
import { fieldsOf, setFieldNames } from './forms';
import { artifactDecorations, elementsToArtifacts } from './tagbox';
import { type McText, type Model, nodeKey, nodeText, type StructNode, text, xmpOf } from './model';

// Repairs that change only structure and metadata objects, never the drawn content, so the
// pages look exactly as before. Everything a fix can not do safely (tagging untagged content,
// OCR, reading-order surgery) is left to the report.

export interface FixInput {
  fixes: Set<FixId>;
  title?: string;
  lang?: string;
  /** Alternative text typed for figures and formulas, by element. */
  alts?: Map<StructNode, string>;
  /** Text of marked content, for bookmarks and link descriptions. */
  mcText?: McText;
  /** Edits made by hand in the tag editor, by element key (see nodeKey). */
  edits?: Map<string, TagEdit>;
  /** Names (tooltips) for form fields, by fully qualified field name. */
  fieldNames?: Map<string, string>;
  /** Elements grouped by hand into a list or a table (by element key, in reading order). */
  groups?: TagGroup[];
}

/** Sibling elements made into a list (one item each) or a table (filled row by row). */
export interface TagGroup {
  keys: string[];
  kind: 'list' | 'table';
  /** For a table: cells per row. The first row becomes column headers. */
  columns?: number;
}

export interface TagEdit {
  /** New standard structure type. */
  role?: string;
  /** Decoration, not content: its marked content becomes an artifact and it leaves the tree. */
  artifact?: boolean;
  /** Places to move among its siblings: negative is earlier in the reading order. */
  move?: number;
}

/** Structure types the tag editor offers. */
export const EDITABLE_ROLES = ['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'Caption', 'Note', 'BlockQuote', 'Quote', 'Code', 'Figure', 'Formula', 'Span', 'Div'];

export interface FixResult {
  bytes: Uint8Array;
  applied: string[];
}

export async function applyFixes(model: Model, input: FixInput): Promise<FixResult> {
  const { doc, catalog } = model;
  const ctx = doc.context;
  const applied: string[] = [];
  const f = input.fixes;

  const title = input.title?.trim();
  if ((f.has('title') || f.has('xmp') || f.has('pdfua-id')) && title) {
    doc.setTitle(title, { showInWindowTitleBar: true });
    applied.push(`Title set to “${title}”`);
  }
  if (f.has('display-title') || (f.has('title') && title)) {
    const vp = catalog.lookupMaybe(PDFName.of('ViewerPreferences'), PDFDict) ?? ctx.obj({});
    vp.set(PDFName.of('DisplayDocTitle'), PDFBool.True);
    catalog.set(PDFName.of('ViewerPreferences'), vp);
    if (!applied.some((a) => a.startsWith('Title'))) applied.push('Window title shows the document title');
  }
  const lang = input.lang?.trim();
  if (f.has('language') && lang) {
    catalog.set(PDFName.of('Lang'), PDFString.of(lang));
    applied.push(`Language set to ${lang}`);
  }
  if (f.has('mark-tagged') && model.structRoot) {
    const mi = catalog.lookupMaybe(PDFName.of('MarkInfo'), PDFDict) ?? ctx.obj({});
    mi.set(PDFName.of('Marked'), PDFBool.True);
    if (mi.has(PDFName.of('Suspects'))) mi.set(PDFName.of('Suspects'), PDFBool.False);
    catalog.set(PDFName.of('MarkInfo'), mi);
    applied.push('Marked as a tagged PDF');
  }

  if (input.edits?.size) {
    const { retagged, moved } = applyEdits(model, input.edits);
    if (retagged) applied.push(`${retagged} element${retagged > 1 ? 's' : ''} retagged by hand`);
    if (moved) applied.push(`${moved} element${moved > 1 ? 's' : ''} moved in the reading order`);
    const byKey = new Map(model.all.map((n) => [nodeKey(model, n), n]));
    const decor = [...input.edits].filter(([, e]) => e.artifact).flatMap(([k]) => byKey.get(k) ?? []);
    const n = decor.length ? elementsToArtifacts(model, decor) : 0;
    if (n) applied.push(`${n} element${n > 1 ? 's' : ''} marked as decoration`);
  }
  if (input.groups?.length) {
    const { lists, tables } = applyGroups(model, input.groups);
    if (lists) applied.push(`${lists} list${lists > 1 ? 's' : ''} made by hand`);
    if (tables) applied.push(`${tables} table${tables > 1 ? 's' : ''} made by hand`);
  }
  if (f.has('decorations')) {
    const n = artifactDecorations(doc);
    if (n) applied.push(`${n} untagged line${n > 1 ? 's, fills or shadings' : ', fill or shading'} marked as decoration`);
  }
  if (f.has('heading-styles')) {
    const n = remapHeadingStyles(model);
    if (n) applied.push(`${n} heading style${n > 1 ? 's' : ''} mapped to headings`);
  }
  if (f.has('headings')) {
    const n = normalizeHeadings(model);
    if (n) applied.push(`${n} heading level${n > 1 ? 's' : ''} corrected`);
  }
  if (f.has('th-scope')) {
    const n = addThScopes(model);
    if (n) applied.push(`Scope added to ${n} header cell${n > 1 ? 's' : ''}`);
  }
  if (f.has('figure-alt') && input.alts) {
    let n = 0;
    for (const [node, alt] of input.alts) {
      const a = alt.trim();
      if (!a) continue;
      node.dict.set(PDFName.of('Alt'), PDFHexString.fromText(a));
      n++;
    }
    if (n) applied.push(`Alternative text added to ${n} element${n > 1 ? 's' : ''}`);
  }
  if (f.has('field-names') && input.fieldNames?.size) {
    const n = setFieldNames(fieldsOf(model), input.fieldNames);
    if (n) applied.push(`Name given to ${n} form field${n > 1 ? 's' : ''}`);
  }
  if (f.has('link-contents')) {
    const n = describeLinks(model);
    if (n) applied.push(`Description added to ${n} link${n > 1 ? 's' : ''}`);
  }
  if (f.has('tab-order')) {
    let n = 0;
    for (const p of model.pages)
      if (p.annots.length && p.tabs !== 'S') {
        p.dict.set(PDFName.of('Tabs'), PDFName.of('S'));
        n++;
      }
    if (n) applied.push(`Tab order set on ${n} page${n > 1 ? 's' : ''}`);
  }
  if (f.has('bookmarks')) {
    const n = addBookmarks(model, input.mcText);
    if (n) applied.push(`${n} bookmark${n > 1 ? 's' : ''} made from the headings`);
  }
  if (f.has('xmp') || f.has('title') || f.has('pdfua-id')) {
    writeXmp(model, title ?? doc.getTitle(), lang ?? text(catalog, 'Lang'), f.has('pdfua-id'));
    applied.push(f.has('pdfua-id') ? 'Metadata declares PDF/UA-1' : 'XMP metadata updated');
  }

  doc.setModificationDate(new Date());
  const bytes = await doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false });
  return { bytes, applied };
}

/** Retags and reorders elements as edited in the tag editor. */
export function applyEdits(model: Model, edits: Map<string, TagEdit>): { retagged: number; moved: number } {
  let retagged = 0;
  let moved = 0;
  const byKey = new Map(model.all.map((n) => [nodeKey(model, n), n]));
  for (const [key, edit] of edits) {
    const node = byKey.get(key);
    if (!node) continue;
    if (edit.role && EDITABLE_ROLES.includes(edit.role) && edit.role !== node.role) {
      node.dict.set(PDFName.of('S'), PDFName.of(edit.role));
      node.type = edit.role;
      node.role = edit.role;
      retagged++;
    }
    const steps = Math.trunc(edit.move ?? 0);
    if (steps && moveNode(model, node, steps)) moved++;
  }
  return { retagged, moved };
}

/**
 * Groups sibling elements into a list or a table. Each element keeps its content (and its place
 * in the parent tree) and becomes the list item's body or a cell; the group takes the place of the
 * first one in the reading order. Elements that are not siblings, or have no object of their own,
 * are left as they are.
 */
export function applyGroups(model: Model, groups: TagGroup[]): { lists: number; tables: number } {
  const ctx = model.doc.context;
  const byKey = new Map(model.all.map((n) => [nodeKey(model, n), n]));
  let lists = 0;
  let tables = 0;
  for (const g of groups) {
    const nodes = g.keys.map((k) => byKey.get(k)).filter((n): n is StructNode => !!n?.ref);
    if (nodes.length < 2 || nodes.some((n) => n.parent !== nodes[0].parent)) continue;
    const owner = nodes[0].parent?.dict ?? model.structRoot;
    const ownerRef = nodes[0].parent?.ref ?? (model.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef | undefined);
    if (!owner) continue;
    const k = owner.get(PDFName.of('K'));
    const arr = k instanceof PDFRef ? ctx.lookup(k) : k;
    if (!(arr instanceof PDFArray)) continue;
    const items = arr.asArray();
    const index = (n: StructNode) => items.findIndex((o) => o instanceof PDFRef && o.toString() === n.ref!.toString());
    const ordered = nodes.filter((n) => index(n) >= 0).sort((a, b) => index(a) - index(b));
    if (ordered.length < 2) continue;
    const first = index(ordered[0]);
    const groupRef = ctx.nextRef();
    const groupKids = ctx.obj([]) as PDFArray;
    const group = ctx.obj({ Type: 'StructElem', S: g.kind === 'list' ? 'L' : 'Table', K: groupKids }) as PDFDict;
    if (ownerRef) group.set(PDFName.of('P'), ownerRef);
    const page = ordered[0].dict.get(PDFName.of('Pg'));
    if (page) group.set(PDFName.of('Pg'), page);
    ctx.assign(groupRef, group);
    const adopt = (n: StructNode, type: string, parent: PDFRef, attrs?: Record<string, PDFObject>) => {
      n.dict.set(PDFName.of('S'), PDFName.of(type));
      n.dict.set(PDFName.of('P'), parent);
      if (attrs) n.dict.set(PDFName.of('A'), ctx.obj(attrs));
      n.type = type;
      n.role = type;
    };
    if (g.kind === 'list') {
      for (const n of ordered) {
        const liRef = ctx.nextRef();
        ctx.assign(liRef, ctx.obj({ Type: 'StructElem', S: 'LI', P: groupRef, K: [n.ref!] }));
        groupKids.push(liRef);
        adopt(n, 'LBody', liRef);
      }
      lists++;
    } else {
      const cols = Math.max(1, Math.min(ordered.length, Math.trunc(g.columns ?? 2)));
      for (let r = 0; r * cols < ordered.length; r++) {
        const trRef = ctx.nextRef();
        const trKids = ctx.obj([]) as PDFArray;
        ctx.assign(trRef, ctx.obj({ Type: 'StructElem', S: 'TR', P: groupRef, K: trKids }));
        groupKids.push(trRef);
        for (const n of ordered.slice(r * cols, r * cols + cols)) {
          trKids.push(n.ref!);
          if (r === 0) adopt(n, 'TH', trRef, { O: PDFName.of('Table'), Scope: PDFName.of('Column') });
          else adopt(n, 'TD', trRef);
        }
      }
      tables++;
    }
    // The group takes the first element's place; the others leave the parent.
    const keep = items.filter((o) => !ordered.some((n) => o instanceof PDFRef && o.toString() === n.ref!.toString()));
    keep.splice(Math.min(first, keep.length), 0, groupRef);
    const next = ctx.obj(keep);
    if (k instanceof PDFRef) ctx.assign(k, next);
    else owner.set(PDFName.of('K'), next);
  }
  return { lists, tables };
}

/** Moves an element `steps` places among its parent's kids (/K), which is its reading order. */
function moveNode(model: Model, node: StructNode, steps: number): boolean {
  const ctx = model.doc.context;
  const owner = node.parent?.dict ?? model.structRoot;
  if (!owner) return false;
  const k = owner.get(PDFName.of('K'));
  const arr = k instanceof PDFRef ? ctx.lookup(k) : k;
  if (!(arr instanceof PDFArray)) return false;
  const items = arr.asArray();
  const at = items.findIndex((o) => (node.ref ? o instanceof PDFRef && o.toString() === node.ref.toString() : o === node.dict));
  if (at < 0) return false;
  const to = Math.max(0, Math.min(items.length - 1, at + steps));
  if (to === at) return false;
  const [item] = items.splice(at, 1);
  items.splice(to, 0, item);
  const next = ctx.obj(items);
  if (k instanceof PDFRef) ctx.assign(k, next);
  else owner.set(PDFName.of('K'), next);
  return true;
}

/** Maps heading-named styles ("Heading 1" → H1) in the RoleMap, for every element that uses them. */
export function remapHeadingStyles(model: Model): number {
  const problems = headingStyleProblems(model);
  if (!problems.length || !model.structRoot) return 0;
  const ctx = model.doc.context;
  const rm = model.structRoot.lookupMaybe(PDFName.of('RoleMap'), PDFDict) ?? ctx.obj({});
  for (const p of problems) {
    rm.set(PDFName.of(p.type), PDFName.of(`H${p.level}`));
    model.roleMap.set(p.type, `H${p.level}`);
    for (const n of model.all) if (n.type === p.type) n.role = `H${p.level}`;
  }
  model.structRoot.set(PDFName.of('RoleMap'), rm);
  return problems.length;
}

/** Renumbers headings so levels never skip: H1 H3 H3 H2 → H1 H2 H2 H2… keeping relative nesting. */
export function normalizeHeadings(model: Model): number {
  const headings = model.all.filter((n) => /^H[1-6]$/.test(n.role));
  let changed = 0;
  // The open sections, by original level: a heading's new level is its nesting depth.
  const open: number[] = [];
  for (const h of headings) {
    const old = Number(h.role[1]);
    while (open.length && open[open.length - 1] >= old) open.pop();
    const level = Math.min(6, open.length + 1);
    open.push(old);
    if (level !== old) {
      // A styled element ("Heading 3") keeps its style name when its mapping is right for every use;
      // otherwise it gets the standard type directly.
      h.dict.set(PDFName.of('S'), PDFName.of(`H${level}`));
      h.role = `H${level}`;
      h.type = `H${level}`;
      changed++;
    }
  }
  return changed;
}

/** Header cells in a table's first row get Scope Column; other header cells that start a row get Scope Row. */
export function addThScopes(model: Model): number {
  let n = 0;
  for (const th of model.all.filter((x) => x.role === 'TH' && !x.scope)) {
    const tr = th.parent;
    const table = ancestor(th, 'Table');
    const rows = table ? rowsOf(table) : [];
    const firstRow = rows[0] === tr || tr?.parent?.role === 'THead';
    const firstCell = tr?.kids.find((k) => k.role === 'TH' || k.role === 'TD') === th;
    const scope = firstRow || !firstCell ? 'Column' : 'Row';
    setAttribute(model, th, 'Table', 'Scope', PDFName.of(scope));
    th.scope = scope;
    n++;
  }
  return n;
}

function ancestor(n: StructNode, role: string): StructNode | undefined {
  let p = n.parent;
  while (p && p.role !== role) p = p.parent;
  return p;
}

function rowsOf(table: StructNode): StructNode[] {
  const rows: StructNode[] = [];
  for (const k of table.kids) {
    if (k.role === 'TR') rows.push(k);
    else if (['THead', 'TBody', 'TFoot'].includes(k.role)) rows.push(...k.kids.filter((r) => r.role === 'TR'));
  }
  return rows;
}

/** Adds an attribute to a structure element's /A, in an attribute object with the given owner. */
function setAttribute(model: Model, node: StructNode, owner: string, key: string, value: PDFObject) {
  const ctx = model.doc.context;
  const a = node.dict.get(PDFName.of('A'));
  const lookup = (o: PDFObject | undefined) => (o instanceof PDFRef ? ctx.lookup(o) : o);
  const owned = (o: PDFObject | undefined) => {
    const d = lookup(o);
    return d instanceof PDFDict && (d.get(PDFName.of('O')) as PDFName | undefined)?.decodeText?.() === owner ? d : undefined;
  };
  const found = owned(a) ?? (lookup(a) instanceof PDFArray ? (lookup(a) as PDFArray).asArray().map(owned).find(Boolean) : undefined);
  if (found) {
    found.set(PDFName.of(key), value);
    return;
  }
  const attr = ctx.obj({ O: PDFName.of(owner) });
  attr.set(PDFName.of(key), value);
  const existing = lookup(a);
  if (existing instanceof PDFArray) existing.push(attr);
  else if (existing instanceof PDFDict) node.dict.set(PDFName.of('A'), ctx.obj([a!, attr]));
  else node.dict.set(PDFName.of('A'), attr);
}

function describeLinks(model: Model): number {
  let n = 0;
  const pageNumberOf = new Map(model.pages.map((p) => [p.ref.toString(), p.index + 1]));
  for (const p of model.pages)
    for (const a of p.annots) {
      if ((a.get(PDFName.of('Subtype')) as PDFName | undefined)?.decodeText?.() !== 'Link' || text(a, 'Contents')) continue;
      const action = a.lookupMaybe(PDFName.of('A'), PDFDict);
      const uri = action ? text(action, 'URI') : undefined;
      let desc: string | undefined;
      if (uri) {
        desc = uri.startsWith('mailto:') ? `Email ${uri.slice(7)}` : `Link to ${prettyUrl(uri)}`;
      } else {
        const dest = a.lookup(PDFName.of('Dest')) ?? action?.lookup(PDFName.of('D'));
        const target = dest instanceof PDFArray ? dest.get(0) : undefined;
        const page = target instanceof PDFRef ? pageNumberOf.get(target.toString()) : undefined;
        desc = page ? `Go to page ${page}` : 'Link within the document';
      }
      a.set(PDFName.of('Contents'), PDFHexString.fromText(desc));
      n++;
    }
  return n;
}

function prettyUrl(uri: string): string {
  try {
    const u = new URL(uri);
    const path = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '');
    return `${u.hostname.replace(/^www\./, '')}${path}`.slice(0, 120);
  } catch {
    return uri.slice(0, 120);
  }
}

/** A bookmark tree from the headings (H1 > H2 > H3…), each pointing at the heading's page. */
export function addBookmarks(model: Model, mcText?: McText): number {
  const ctx = model.doc.context;
  const headings = model.all
    .filter((n) => /^H[1-6]$/.test(n.role))
    .map((node) => ({ node, level: Number(node.role[1]), title: nodeText(node, mcText) || node.title || node.alt || '' }))
    .filter((h) => h.title);
  if (!headings.length) return 0;
  type Item = { dict: PDFDict; ref: PDFRef; kids: Item[]; level: number };
  const root: Item = { dict: ctx.obj({ Type: PDFName.of('Outlines') }), ref: ctx.nextRef(), kids: [], level: 0 };
  ctx.assign(root.ref, root.dict);
  const stack: Item[] = [root];
  for (const h of headings) {
    while (stack.length > 1 && stack[stack.length - 1].level >= h.level) stack.pop();
    const parent = stack[stack.length - 1];
    const pageIndex = h.node.page ?? firstPage(h.node) ?? 0;
    const pageRef = model.pages[Math.min(pageIndex, model.pages.length - 1)].ref;
    const dict = ctx.obj({
      Title: PDFHexString.fromText(h.title.slice(0, 200)),
      Parent: parent.ref,
      Dest: [pageRef, 'XYZ', null, null, null],
    });
    const item: Item = { dict, ref: ctx.register(dict), kids: [], level: h.level };
    parent.kids.push(item);
    stack.push(item);
  }
  const link = (item: Item) => {
    const k = item.kids;
    if (!k.length) return 0;
    item.dict.set(PDFName.of('First'), k[0].ref);
    item.dict.set(PDFName.of('Last'), k[k.length - 1].ref);
    let total = k.length;
    k.forEach((c, i) => {
      if (i > 0) c.dict.set(PDFName.of('Prev'), k[i - 1].ref);
      if (i < k.length - 1) c.dict.set(PDFName.of('Next'), k[i + 1].ref);
      total += link(c);
    });
    // Open top level; nested levels open too (positive count) so the outline shows its shape.
    item.dict.set(PDFName.of('Count'), PDFNumber.of(total));
    return total;
  };
  link(root);
  model.catalog.set(PDFName.of('Outlines'), root.ref);
  model.catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'));
  return headings.length;
}

function firstPage(n: StructNode): number | undefined {
  for (const m of n.mcids) if (m.page !== undefined) return m.page;
  for (const k of n.kids) {
    const p = firstPage(k);
    if (p !== undefined) return p;
  }
  return undefined;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/**
 * Writes the XMP metadata: dc:title, dc:language and, when asked, the PDF/UA-1 identifier.
 * Existing metadata is kept; our properties replace any earlier values of the same names.
 */
export function writeXmp(model: Model, title: string | undefined, lang: string | undefined, pdfua: boolean) {
  const ctx = model.doc.context;
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const props = [
    title ? `<dc:title><rdf:Alt><rdf:li xml:lang="x-default">${esc(title)}</rdf:li></rdf:Alt></dc:title>` : '',
    lang ? `<dc:language><rdf:Bag><rdf:li>${esc(lang)}</rdf:li></rdf:Bag></dc:language>` : '',
    `<xmp:MetadataDate>${now}</xmp:MetadataDate>`,
    pdfua ? '<pdfuaid:part>1</pdfuaid:part>' : '',
  ].join('');
  const description = `<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/">${props}</rdf:Description>`;
  let xml = xmpOf(model);
  if (xml && /<\/rdf:RDF>/.test(xml)) {
    xml = xml
      .replace(/<dc:title>[\s\S]*?<\/dc:title>/g, title ? '' : '$&')
      .replace(/<dc:language>[\s\S]*?<\/dc:language>/g, lang ? '' : '$&')
      .replace(/<xmp:MetadataDate>[\s\S]*?<\/xmp:MetadataDate>/g, '')
      .replace(/\s+xmp:MetadataDate="[^"]*"/g, '')
      .replace(/<pdfuaid:part>[\s\S]*?<\/pdfuaid:part>/g, '')
      .replace(/\s+pdfuaid:part="[^"]*"/g, '')
      .replace(/<\/rdf:RDF>/, `${description}</rdf:RDF>`);
  } else {
    xml = `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${description}</rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
  }
  const stream = ctx.stream(new TextEncoder().encode(xml), { Type: 'Metadata', Subtype: 'XML' });
  model.catalog.set(PDFName.of('Metadata'), ctx.register(stream));
}
