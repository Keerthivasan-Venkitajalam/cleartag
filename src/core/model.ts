import {
  decodePDFRawStream,
  PDFArray,
  type PDFDocument,
  PDFDict,
  PDFHexString,
  PDFName,
  PDFNumber,
  type PDFObject,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
} from 'pdf-lib';
import { type ContentScan, emptyScan, type Matrix, type Resources, scanContent, type XObjectInfo } from './content';

// The parts of a PDF that accessibility depends on, read with pdf-lib: the structure tree
// (tags) with roles resolved through the RoleMap, and per page what the content streams paint.

/** Standard structure types of PDF 1.7 (ISO 32000-1, 14.8.4), which PDF/UA-1 builds on. */
export const STANDARD_TYPES = new Set([
  'Document',
  'Part',
  'Art',
  'Sect',
  'Div',
  'BlockQuote',
  'Caption',
  'TOC',
  'TOCI',
  'Index',
  'NonStruct',
  'Private',
  'H',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'P',
  'L',
  'LI',
  'Lbl',
  'LBody',
  'Table',
  'TR',
  'TH',
  'TD',
  'THead',
  'TBody',
  'TFoot',
  'Span',
  'Quote',
  'Note',
  'Reference',
  'BibEntry',
  'Code',
  'Link',
  'Annot',
  'Ruby',
  'RB',
  'RT',
  'RP',
  'Warichu',
  'WT',
  'WP',
  'Figure',
  'Formula',
  'Form',
]);
/** Added by PDF 2.0; accepted, since PDF/UA-2 and current tools use them. */
export const PDF2_TYPES = new Set(['DocumentFragment', 'Aside', 'Title', 'FENote', 'Sub', 'Em', 'Strong', 'Artifact']);

export interface McRef {
  page: number | undefined;
  mcid: number;
}

export interface StructNode {
  ref?: PDFRef;
  dict: PDFDict;
  /** The type as written (/S). */
  type: string;
  /** The standard type it maps to, or '' when the mapping is missing or circular. */
  role: string;
  alt?: string;
  actualText?: string;
  lang?: string;
  title?: string;
  /** /Scope of a TH, from its attributes. */
  scope?: string;
  /** The cell names its header cells (/Headers attribute), the other way PDF/UA allows. */
  headers?: boolean;
  /** Page of the element (from /Pg, inherited from parents). */
  page?: number;
  mcids: McRef[];
  /** Object references (annotations, form fields) among the kids. */
  objRefs: PDFRef[];
  kids: StructNode[];
  /** Kids in reading order: marked content, child elements and object references, interleaved. */
  seq: SeqItem[];
  parent?: StructNode;
}

export type SeqItem = { kind: 'mc'; mc: McRef } | { kind: 'node'; node: StructNode } | { kind: 'obj'; ref: PDFRef };

export interface PageInfo {
  index: number;
  ref: PDFRef;
  dict: PDFDict;
  scan: ContentScan;
  annots: PDFDict[];
  /** /Tabs entry. */
  tabs?: string;
  width: number;
  height: number;
}

export interface FontInfo {
  name: string;
  subtype: string;
  embedded: boolean;
  toUnicode: boolean;
  pages: number[];
}

export interface Model {
  doc: PDFDocument;
  catalog: PDFDict;
  pages: PageInfo[];
  structRoot?: PDFDict;
  roleMap: Map<string, string>;
  /** Mapping problems: non-standard types without a standard target, and loops. */
  roleProblems: { unmapped: string[]; circular: string[]; remappedStandard: string[] };
  roots: StructNode[];
  /** Every structure element, in document (pre-)order. */
  all: StructNode[];
  fonts: FontInfo[];
}

export function buildModel(doc: PDFDocument): Model {
  const ctx = doc.context;
  const catalog = doc.catalog;
  const pageLeaves = doc.getPages();
  const pageIndex = new Map<string, number>();
  for (const [i, p] of pageLeaves.entries()) pageIndex.set(p.ref.toString(), i);

  const pages: PageInfo[] = pageLeaves.map((p, i) => {
    const dict = p.node;
    const res = dict.Resources();
    const scan = emptyScan();
    // A page's content streams are one stream split in pieces (ISO 32000-1, 7.8.2): marked
    // content may open in one and close in the next, so they are scanned joined.
    const parts = pageContents(dict);
    if (parts.length) scanContent(joinStreams(parts), resourcesOf(doc, res), scan);
    const annots: PDFDict[] = [];
    const arr = dict.Annots();
    if (arr)
      for (let k = 0; k < arr.size(); k++) {
        const a = arr.lookup(k);
        if (a instanceof PDFDict) annots.push(a);
      }
    const tabs = dict.get(PDFName.of('Tabs'));
    const { width, height } = p.getSize();
    return { index: i, ref: p.ref, dict, scan, annots, tabs: tabs instanceof PDFName ? tabs.decodeText() : undefined, width, height };
  });

  const structRoot = catalog.lookupMaybe(PDFName.of('StructTreeRoot'), PDFDict);
  const roleMap = new Map<string, string>();
  const rm = structRoot?.lookupMaybe(PDFName.of('RoleMap'), PDFDict);
  if (rm) for (const [k, v] of rm.entries()) if (v instanceof PDFName) roleMap.set(k.decodeText(), v.decodeText());
  const roleProblems = { unmapped: [] as string[], circular: [] as string[], remappedStandard: [] as string[] };
  for (const [from] of roleMap) if (STANDARD_TYPES.has(from)) roleProblems.remappedStandard.push(from);

  const resolveRole = (type: string): string => {
    const seen = new Set<string>();
    let t = type;
    while (!STANDARD_TYPES.has(t) && !PDF2_TYPES.has(t)) {
      if (seen.has(t)) return '';
      seen.add(t);
      const next = roleMap.get(t);
      if (!next) return '';
      t = next;
    }
    return t;
  };
  for (const [from] of roleMap) {
    if (STANDARD_TYPES.has(from)) continue;
    const seen = new Set<string>();
    let t: string | undefined = from;
    while (t && !STANDARD_TYPES.has(t) && !PDF2_TYPES.has(t)) {
      if (seen.has(t)) {
        roleProblems.circular.push(from);
        break;
      }
      seen.add(t);
      t = roleMap.get(t);
    }
  }

  const all: StructNode[] = [];
  const unmapped = new Set<string>();
  const visited = new Set<PDFDict>();
  const walk = (obj: PDFObject | undefined, parent: StructNode | undefined, page: number | undefined, out: StructNode[]) => {
    if (!obj) return;
    const ref = obj instanceof PDFRef ? obj : undefined;
    const value = ref ? ctx.lookup(ref) : obj;
    if (value instanceof PDFArray) {
      for (let k = 0; k < value.size(); k++) walk(value.get(k), parent, page, out);
      return;
    }
    if (value instanceof PDFNumber) {
      if (parent) {
        const mc = { page, mcid: value.asNumber() };
        parent.mcids.push(mc);
        parent.seq.push({ kind: 'mc', mc });
      }
      return;
    }
    if (!(value instanceof PDFDict) || visited.has(value)) return;
    visited.add(value);
    const typeName = value.get(PDFName.of('Type'));
    const kind = typeName instanceof PDFName ? typeName.decodeText() : undefined;
    const pg = value.get(PDFName.of('Pg'));
    const ownPage = pg instanceof PDFRef ? (pageIndex.get(pg.toString()) ?? page) : page;
    if (kind === 'MCR') {
      const mcid = value.get(PDFName.of('MCID'));
      if (parent && mcid instanceof PDFNumber) {
        const mc = { page: ownPage, mcid: mcid.asNumber() };
        parent.mcids.push(mc);
        parent.seq.push({ kind: 'mc', mc });
      }
      return;
    }
    if (kind === 'OBJR') {
      const o = value.get(PDFName.of('Obj'));
      if (parent && o instanceof PDFRef) {
        parent.objRefs.push(o);
        parent.seq.push({ kind: 'obj', ref: o });
      }
      return;
    }
    const s = value.get(PDFName.of('S'));
    if (!(s instanceof PDFName)) return;
    const type = s.decodeText();
    const role = resolveRole(type);
    if (!role) unmapped.add(type);
    const node: StructNode = {
      ref,
      dict: value,
      type,
      role,
      alt: text(value, 'Alt'),
      actualText: text(value, 'ActualText'),
      lang: text(value, 'Lang'),
      title: text(value, 'T'),
      scope: attrName(doc, value, 'Scope'),
      headers: attrName(doc, value, 'Headers', true) !== undefined,
      page: ownPage,
      mcids: [],
      objRefs: [],
      kids: [],
      seq: [],
      parent,
    };
    out.push(node);
    parent?.seq.push({ kind: 'node', node });
    all.push(node);
    walk(value.get(PDFName.of('K')), node, ownPage, node.kids);
  };
  const roots: StructNode[] = [];
  if (structRoot) walk(structRoot.get(PDFName.of('K')), undefined, undefined, roots);
  roleProblems.unmapped = [...unmapped];

  return { doc, catalog, pages, structRoot, roleMap, roleProblems, roots, all, fonts: collectFonts(doc, pages) };
}

/** A stable key for an element: its object number when it has one (kept when the file is saved again). */
export function nodeKey(model: Model, node: StructNode): string {
  return node.ref ? `r${node.ref.objectNumber}.${node.ref.generationNumber}` : `i${model.all.indexOf(node)}`;
}

/** A text string entry (PDF text string: PDFDocEncoding or UTF-16). */
export function text(dict: PDFDict, key: string): string | undefined {
  const v = dict.lookup(PDFName.of(key));
  if (v instanceof PDFString || v instanceof PDFHexString) return v.decodeText();
  return undefined;
}

/** A table attribute (in /A, a dict or an array of them). With `any`, any value counts. */
function attrName(doc: PDFDocument, dict: PDFDict, key: string, any = false): string | undefined {
  const a = dict.get(PDFName.of('A'));
  const check = (obj: PDFObject | undefined): string | undefined => {
    const v = obj instanceof PDFRef ? doc.context.lookup(obj) : obj;
    if (v instanceof PDFDict) {
      const sc = v.get(PDFName.of(key));
      if (sc instanceof PDFName) return sc.decodeText();
      if (any && sc) return 'yes';
    }
    if (v instanceof PDFArray) {
      for (let k = 0; k < v.size(); k++) {
        const r = check(v.get(k));
        if (r) return r;
      }
    }
    return undefined;
  };
  return check(a);
}

/** Decoded content streams of a page (one /Contents stream or an array of them). */
export function pageContents(page: PDFDict): Uint8Array[] {
  const c = page.lookup(PDFName.of('Contents'));
  const out: Uint8Array[] = [];
  const add = (s: PDFObject | undefined) => {
    const d = decodeStream(s);
    if (d) out.push(d);
  };
  if (c instanceof PDFArray) for (let k = 0; k < c.size(); k++) add(c.lookup(k));
  else add(c);
  return out;
}

export function joinStreams(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length + 1, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
    out[at++] = 0x0a;
  }
  return out;
}

export function decodeStream(s: PDFObject | undefined): Uint8Array | undefined {
  try {
    if (s instanceof PDFRawStream) return decodePDFRawStream(s).decode();
    if (s instanceof PDFStream) return s.getContents();
  } catch {
    // Unsupported filter (e.g. DCT on a content stream, which would be invalid anyway).
  }
  return undefined;
}

export function resourcesOf(doc: PDFDocument, res: PDFDict | undefined, seen = new Set<PDFDict>()): Resources {
  const xobjects = res?.lookupMaybe(PDFName.of('XObject'), PDFDict);
  const props = res?.lookupMaybe(PDFName.of('Properties'), PDFDict);
  const cache = new Map<string, XObjectInfo | undefined>();
  return {
    xobject(name) {
      if (cache.has(name)) return cache.get(name);
      const x = xobjects?.lookup(PDFName.of(name));
      let info: XObjectInfo | undefined;
      if (x instanceof PDFStream) {
        const sub = x.dict.get(PDFName.of('Subtype'));
        const subtype = sub instanceof PDFName ? sub.decodeText() : '';
        if (subtype === 'Image') info = { subtype: 'Image' };
        else if (subtype === 'Form' && !seen.has(x.dict)) {
          const inner = x.dict.lookupMaybe(PDFName.of('Resources'), PDFDict) ?? res;
          seen.add(x.dict);
          const m = x.dict.lookupMaybe(PDFName.of('Matrix'), PDFArray);
          const nums = m ? m.asArray().map((v) => (v instanceof PDFNumber ? v.asNumber() : Number.NaN)) : [];
          const matrix = nums.length === 6 && nums.every(Number.isFinite) ? (nums as Matrix) : undefined;
          info = { subtype: 'Form', content: decodeStream(x), resources: resourcesOf(doc, inner, seen), matrix };
        } else info = { subtype: 'Other' };
      }
      cache.set(name, info);
      return info;
    },
    propertyMcid(name) {
      const p = props?.lookup(PDFName.of(name));
      if (p instanceof PDFDict) {
        const m = p.get(PDFName.of('MCID'));
        if (m instanceof PDFNumber) return m.asNumber();
      }
      return undefined;
    },
  };
}

function collectFonts(doc: PDFDocument, pages: PageInfo[]): FontInfo[] {
  const byDict = new Map<PDFDict, FontInfo>();
  const visit = (res: PDFDict | undefined, page: number, depth: number) => {
    if (!res || depth > 6) return;
    const fonts = res.lookupMaybe(PDFName.of('Font'), PDFDict);
    if (fonts)
      for (const [, f] of fonts.entries()) {
        const font = f instanceof PDFRef ? doc.context.lookup(f) : f;
        if (!(font instanceof PDFDict)) continue;
        let info = byDict.get(font);
        if (!info) {
          info = describeFont(doc, font);
          byDict.set(font, info);
        }
        if (!info.pages.includes(page)) info.pages.push(page);
      }
    const xobjects = res.lookupMaybe(PDFName.of('XObject'), PDFDict);
    if (xobjects)
      for (const [, x] of xobjects.entries()) {
        const s = x instanceof PDFRef ? doc.context.lookup(x) : x;
        if (s instanceof PDFStream) visit(s.dict.lookupMaybe(PDFName.of('Resources'), PDFDict), page, depth + 1);
      }
  };
  for (const p of pages) visit(doc.getPages()[p.index].node.Resources(), p.index, 0);
  return [...byDict.values()];
}

function describeFont(doc: PDFDocument, font: PDFDict): FontInfo {
  const name = (font.get(PDFName.of('BaseFont')) as PDFName | undefined)?.decodeText?.() ?? '(unnamed)';
  const subtype = (font.get(PDFName.of('Subtype')) as PDFName | undefined)?.decodeText?.() ?? '';
  let descriptor = font.lookupMaybe(PDFName.of('FontDescriptor'), PDFDict);
  if (subtype === 'Type0') {
    const descendants = font.lookupMaybe(PDFName.of('DescendantFonts'), PDFArray);
    const d = descendants?.lookup(0);
    if (d instanceof PDFDict) descriptor = d.lookupMaybe(PDFName.of('FontDescriptor'), PDFDict);
  }
  const embedded =
    subtype === 'Type3' ||
    (!!descriptor && (descriptor.has(PDFName.of('FontFile')) || descriptor.has(PDFName.of('FontFile2')) || descriptor.has(PDFName.of('FontFile3'))));
  void doc;
  return { name: name.replace(/^[A-Z]{6}\+/, ''), subtype, embedded, toUnicode: font.has(PDFName.of('ToUnicode')), pages: [] };
}

/** The XMP metadata of the catalog, as text. */
export function xmpOf(model: Model): string | undefined {
  const m = model.catalog.lookup(PDFName.of('Metadata'));
  const data = decodeStream(m);
  return data ? new TextDecoder().decode(data) : undefined;
}

/** Text of an MCID list, provided by the text extractor (pdf.js), joined. */
export type McText = (page: number, mcid: number) => string | undefined;

export function nodeText(node: StructNode, mcText: McText | undefined): string {
  if (node.actualText) return node.actualText;
  const parts: string[] = [];
  const visit = (n: StructNode) => {
    if (n.actualText) {
      parts.push(n.actualText);
      return;
    }
    for (const m of n.mcids) if (m.page !== undefined) parts.push(mcText?.(m.page, m.mcid) ?? '');
    for (const k of n.kids) visit(k);
  };
  visit(node);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}
