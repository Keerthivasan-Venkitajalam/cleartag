import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNull, PDFNumber, type PDFObject, PDFRef } from 'pdf-lib';
import { fontLookup, findTargets, insertAt, type OpenPdf, readUnits, type Target } from './autotag';
import { tokenize } from './content';
import { buildModel, joinStreams, type Model, nodeKey, pageContents, resourcesOf, type StructNode } from './model';
import type { Box } from './text';

// Hand tagging for documents that are already tagged: draw a box on the page around content that
// is not tagged and say what it is (a paragraph, a heading, a figure, or decoration), turn a
// tagged element into decoration, and mark leftover lines and fills as artifacts. Like automatic
// tagging, it only wraps drawing operations in marked content, so pages look exactly the same.

/** A piece of untagged content: one drawing operation, with where it is and what it says. */
export interface Piece {
  target: number;
  kind: Target['kind'];
  box?: Box;
  text?: string;
}

export interface Area {
  page: number;
  /** In PDF user space. */
  rect: Box;
  /** A standard structure type (P, H1–H6, Figure, Caption, Note…) or 'Artifact'. */
  role: string;
  /** Put the new element after this one in the reading order (nodeKey); otherwise at the end. */
  after?: string;
}

/** Temporary MCIDs for measuring, well clear of the document's own. */
const OFFSET = 1_000_000;

const load = (bytes: Uint8Array) => PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: false });

function pageTargets(doc: PDFDocument, index: number) {
  const page = doc.getPages()[index];
  const parts = pageContents(page.node);
  const data = parts.length ? joinStreams(parts) : new Uint8Array();
  const res = page.node.Resources();
  return { page, parts, data, targets: findTargets(data, resourcesOf(doc, res), fontLookup(res), true) };
}

/** Every untagged drawing operation in a tagged PDF, page by page, with its position and text. */
export async function findUntagged(bytes: Uint8Array, open: OpenPdf): Promise<Piece[][]> {
  const doc = await load(bytes);
  const all = doc.getPages().map((_, i) => pageTargets(doc, i));
  // Number every piece of text so pdf.js can say where it is.
  for (const { page, parts, data, targets } of all) {
    if (!parts.length) continue;
    const inserts = targets.flatMap((t, k) =>
      t.kind === 'text' || (t.kind === 'form' && t.formText)
        ? [
            { at: t.start, text: `\n/Span <</MCID ${OFFSET + k}>> BDC\n` },
            { at: t.end, text: '\nEMC\n' },
          ]
        : [],
    );
    if (inserts.length) page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.flateStream(insertAt(data, inserts))));
  }
  const pdf = await open(await doc.save({ useObjectStreams: false }));
  try {
    const out: Piece[][] = [];
    for (const [i, { targets }] of all.entries()) {
      const { units } = await readUnits(pdf, i, targets, OFFSET);
      const byTarget = new Map(units.map((u) => [u.target, u]));
      out.push(
        targets.map((t, k) => {
          const u = byTarget.get(k);
          return { target: k, kind: t.kind, box: u?.box ?? t.box, text: u?.text.trim() };
        }),
      );
    }
    return out;
  } finally {
    await pdf.destroy();
  }
}

const inside = (b: Box, r: Box) => {
  const cx = (b.x0 + b.x1) / 2;
  const cy = (b.y0 + b.y1) / 2;
  return cx >= r.x0 && cx <= r.x1 && cy >= r.y0 && cy <= r.y1;
};

/** The pieces a drawn area takes in: those whose middle is inside it. */
export function piecesIn(pieces: Piece[], rect: Box): Piece[] {
  return pieces.filter((p) => p.box && inside(p.box, rect) && p.kind !== 'strip');
}

// ---------- the parent tree ----------

/** The array of a page's MCID owners in the parent tree, made when the page has none. */
function pageOwners(model: Model, pageIndex: number): PDFArray {
  const ctx = model.doc.context;
  const root = model.structRoot!;
  let tree = root.lookupMaybe(PDFName.of('ParentTree'), PDFDict);
  if (!tree) {
    tree = ctx.obj({ Nums: [] }) as PDFDict;
    root.set(PDFName.of('ParentTree'), ctx.register(tree));
  }
  const page = model.pages[pageIndex].dict;
  const existing = page.get(PDFName.of('StructParents'));
  const find = (node: PDFDict, key: number, depth = 0): PDFArray | undefined => {
    const nums = node.lookupMaybe(PDFName.of('Nums'), PDFArray);
    if (nums)
      for (let k = 0; k + 1 < nums.size(); k += 2) {
        const n = nums.get(k);
        if (n instanceof PDFNumber && n.asNumber() === key) {
          const v = nums.lookup(k + 1);
          if (v instanceof PDFArray) return v;
          const fresh = ctx.obj([]) as PDFArray;
          nums.set(k + 1, fresh);
          return fresh;
        }
      }
    const kids = node.lookupMaybe(PDFName.of('Kids'), PDFArray);
    if (kids && depth < 10)
      for (let k = 0; k < kids.size(); k++) {
        const kid = kids.lookup(k);
        if (kid instanceof PDFDict) {
          const r = find(kid, key, depth + 1);
          if (r) return r;
        }
      }
    return undefined;
  };
  if (existing instanceof PDFNumber) {
    const found = find(tree, existing.asNumber());
    if (found) return found;
  }
  // A new entry: the next free key, added to the tree's own list (or its last leaf).
  const next = root.get(PDFName.of('ParentTreeNextKey'));
  const key = next instanceof PDFNumber ? next.asNumber() : 100_000 + pageIndex;
  root.set(PDFName.of('ParentTreeNextKey'), PDFNumber.of(key + 1));
  page.set(PDFName.of('StructParents'), PDFNumber.of(key));
  const leafOf = (node: PDFDict, depth = 0): PDFDict => {
    if (node.has(PDFName.of('Nums')) || depth > 10) return node;
    const kids = node.lookupMaybe(PDFName.of('Kids'), PDFArray);
    const last = kids?.lookup(kids.size() - 1);
    return last instanceof PDFDict ? leafOf(last, depth + 1) : node;
  };
  const leaf = leafOf(tree);
  let nums = leaf.lookupMaybe(PDFName.of('Nums'), PDFArray);
  if (!nums) {
    nums = ctx.obj([]) as PDFArray;
    leaf.set(PDFName.of('Nums'), nums);
  }
  const arr = ctx.obj([]) as PDFArray;
  nums.push(PDFNumber.of(key));
  nums.push(arr);
  const limits = leaf.lookupMaybe(PDFName.of('Limits'), PDFArray);
  if (limits && limits.size() === 2) limits.set(1, PDFNumber.of(Math.max(key, (limits.get(1) as PDFNumber).asNumber())));
  return arr;
}

function setOwner(owners: PDFArray, mcid: number, owner: PDFObject) {
  while (owners.size() <= mcid) owners.push(PDFNull);
  owners.set(mcid, owner);
}

/** The element that holds the page's top-level content: Document (or Part), else the root itself. */
function container(model: Model): { dict: PDFDict; ref?: PDFRef } {
  const top = model.roots.length === 1 && ['Document', 'Part', 'Art', 'Sect', 'DocumentFragment'].includes(model.roots[0].role) ? model.roots[0] : undefined;
  return top ? { dict: top.dict, ref: top.ref } : { dict: model.structRoot!, ref: model.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef };
}

function kidsOf(ctx: PDFDocument['context'], dict: PDFDict): PDFArray {
  const k = dict.get(PDFName.of('K'));
  const v = k instanceof PDFRef ? ctx.lookup(k) : k;
  if (v instanceof PDFArray) return v;
  const arr = ctx.obj(k ? [k] : []) as PDFArray;
  dict.set(PDFName.of('K'), arr);
  return arr;
}

// ---------- tagging drawn areas ----------

export interface AreaResult {
  bytes: Uint8Array;
  /** Elements added. */
  tagged: number;
  /** Pieces marked as decoration. */
  artifacts: number;
}

/** Tags what each drawn area takes in, in a tagged PDF. Areas that take in nothing are skipped. */
export async function tagAreas(bytes: Uint8Array, areas: Area[], open: OpenPdf): Promise<AreaResult> {
  const pieces = await findUntagged(bytes, open);
  const doc = await load(bytes);
  const model = buildModel(doc);
  if (!model.structRoot) throw new Error('This PDF has no tags yet: add them automatically first.');
  const ctx = doc.context;
  let tagged = 0;
  let artifacts = 0;
  const byKey = new Map(model.all.map((n) => [nodeKey(model, n), n]));
  for (const pageIndex of [...new Set(areas.map((a) => a.page))]) {
    const { page, data, targets } = pageTargets(doc, pageIndex);
    const used = new Set<number>();
    const inserts: Array<{ at: number; text: string }> = [];
    let mcid = Math.max(-1, ...model.pages[pageIndex].scan.mcids) + 1;
    let owners: PDFArray | undefined;
    for (const area of areas.filter((a) => a.page === pageIndex)) {
      // Text roles take text; figures and decoration take whatever is drawn there.
      const textOnly = area.role !== 'Artifact' && area.role !== 'Figure';
      const chosen = piecesIn(pieces[pageIndex] ?? [], area.rect).filter((p) => !used.has(p.target) && (!textOnly || p.kind === 'text' || p.kind === 'form'));
      if (!chosen.length) continue;
      for (const p of chosen) used.add(p.target);
      if (area.role === 'Artifact') {
        for (const p of chosen) inserts.push({ at: targets[p.target].start, text: '\n/Artifact BMC\n' }, { at: targets[p.target].end, text: '\nEMC\n' });
        artifacts += chosen.length;
        continue;
      }
      owners ??= pageOwners(model, pageIndex);
      const after = area.after ? byKey.get(area.after) : undefined;
      const parent = after?.parent ? { dict: after.parent.dict, ref: after.parent.ref } : container(model);
      const ref = ctx.nextRef();
      const kids = ctx.obj([]) as PDFArray;
      const dict = ctx.obj({ Type: 'StructElem', S: area.role, Pg: page.ref, K: kids }) as PDFDict;
      if (parent.ref) dict.set(PDFName.of('P'), parent.ref);
      if (area.role === 'Figure') {
        const boxes = chosen.map((p) => p.box!).filter(Boolean);
        const b = boxes.reduce((a, c) => ({ x0: Math.min(a.x0, c.x0), y0: Math.min(a.y0, c.y0), x1: Math.max(a.x1, c.x1), y1: Math.max(a.y1, c.y1) }));
        dict.set(PDFName.of('A'), ctx.obj({ O: 'Layout', BBox: [b.x0, b.y0, b.x1, b.y1].map((v) => Math.round(v * 100) / 100) }));
      }
      ctx.assign(ref, dict);
      for (const p of chosen) {
        const t = targets[p.target];
        inserts.push({ at: t.start, text: `\n/${area.role} <</MCID ${mcid}>> BDC\n` }, { at: t.end, text: '\nEMC\n' });
        kids.push(PDFNumber.of(mcid));
        setOwner(owners, mcid, ref);
        mcid++;
      }
      // Into the reading order: after the chosen element, or at the end.
      const siblings = kidsOf(ctx, parent.dict);
      const at = after?.ref ? siblings.asArray().findIndex((k) => k instanceof PDFRef && k.toString() === after.ref!.toString()) : -1;
      if (at >= 0) siblings.insert(at + 1, ref);
      else siblings.push(ref);
      tagged++;
    }
    if (inserts.length) page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(insertAt(data, inserts))));
  }
  return { bytes: await doc.save({ useObjectStreams: false }), tagged, artifacts };
}

// ---------- decorations ----------

/** Marks every untagged line, fill and shading in a tagged PDF as an artifact. Text and images are left for a person. */
export function artifactDecorations(doc: PDFDocument): number {
  let n = 0;
  for (const [i, page] of doc.getPages().entries()) {
    const { data, targets } = pageTargets(doc, i);
    const paths = targets.filter((t) => t.kind === 'path');
    if (!paths.length) continue;
    const inserts = paths.flatMap((t) => [
      { at: t.start, text: '\n/Artifact BMC\n' },
      { at: t.end, text: '\nEMC\n' },
    ]);
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.flateStream(insertAt(data, inserts))));
    n += paths.length;
  }
  return n;
}

/**
 * Turns tagged elements into decoration: the marked content they own becomes an artifact, and
 * the elements leave the structure tree (and the parent tree).
 */
export function elementsToArtifacts(model: Model, nodes: StructNode[]): number {
  const ctx = model.doc.context;
  const byPage = new Map<number, Set<number>>();
  const collect = (n: StructNode) => {
    for (const m of n.mcids) if (m.page !== undefined) (byPage.get(m.page) ?? byPage.set(m.page, new Set()).get(m.page)!).add(m.mcid);
    for (const k of n.kids) collect(k);
  };
  for (const n of nodes) collect(n);
  for (const [pageIndex, mcids] of byPage) {
    const page = model.doc.getPages()[pageIndex];
    const parts = pageContents(page.node);
    if (!parts.length) continue;
    const data = joinStreams(parts);
    const res = resourcesOf(model.doc, page.node.Resources());
    const inserts: Array<{ at: number; to: number; text: string }> = [];
    const operands: Array<{ kind: string; value?: unknown; start: number }> = [];
    for (const t of tokenize(data)) {
      if (t.kind !== 'op') {
        operands.push(t as never);
        continue;
      }
      if (t.value === 'BDC') {
        let id: number | undefined;
        for (let k = 0; k + 1 < operands.length; k++)
          if (operands[k].kind === 'name' && operands[k].value === 'MCID' && operands[k + 1].kind === 'num') id = operands[k + 1].value as number;
        const names = operands.filter((o) => o.kind === 'name');
        if (id === undefined && names.length >= 2) id = res.propertyMcid(String(names[1].value));
        if (id !== undefined && mcids.has(id)) inserts.push({ at: operands[0]?.start ?? t.start, to: t.end, text: '\n/Artifact BMC\n' });
      }
      operands.length = 0;
    }
    if (inserts.length) page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(insertAt(data, inserts))));
    // The parent tree no longer points at them.
    const sp = page.node.get(PDFName.of('StructParents'));
    if (sp instanceof PDFNumber && model.structRoot) {
      const owners = pageOwners(model, pageIndex);
      for (const id of mcids) if (id < owners.size()) owners.set(id, PDFNull);
    }
  }
  // Out of the tree.
  let removed = 0;
  for (const n of nodes) {
    const parentDict = n.parent?.dict ?? model.structRoot;
    if (!parentDict || !n.ref) continue;
    const kids = kidsOf(ctx, parentDict);
    const at = kids.asArray().findIndex((k) => k instanceof PDFRef && k.toString() === n.ref!.toString());
    if (at >= 0) {
      kids.remove(at);
      removed++;
    }
  }
  return removed;
}
