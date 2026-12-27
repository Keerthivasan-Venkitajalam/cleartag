import { PDFArray, PDFBool, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, type PDFObject, PDFRef, PDFStream, PDFString } from 'pdf-lib';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  emptyScan,
  IDENTITY,
  type Matrix,
  multiply,
  type Resources,
  scanContent,
  tokenize,
  type Token,
  unitBox,
  CONSTRUCT,
  PAINT_PATH,
  intersect,
} from './content';
import { decodeStream, joinStreams, pageContents, resourcesOf } from './model';
import { betterOrder } from './order';
import { type Box, runBox } from './text';

// Tags an untagged PDF on this computer. Every drawing operation in the page content is wrapped,
// without changing a single byte of what it draws, in a marked-content sequence: text gets an
// MCID and a tag in a new structure tree, everything else (lines, fills, backgrounds, running
// headers, footers and page numbers) is marked as an artifact. Headings come from type size and
// weight, lists from their bullets and numbers, figures from the images, and links and form fields
// are attached to the tree with their annotations.
//
// It runs in two passes. The first wraps each piece of text in a numbered sequence and lets
// pdf.js (which decodes every font encoding properly) say what each one reads and where it sits.
// The second decides the structure from that and writes the final tags into the untouched file.

export type OpenPdf = (bytes: Uint8Array) => Promise<PDFDocumentProxy>;

export interface AutoTagSummary {
  pages: number;
  headings: number;
  paragraphs: number;
  lists: number;
  listItems: number;
  figures: number;
  tables: number;
  /** Contents pages (TOC). */
  contents: number;
  /** Pages whose reading order was taken from the layout, not the drawing order. */
  reordered: number;
  links: number;
  fields: number;
  artifacts: number;
  /** Running headers, footers and page numbers recognised as such. */
  pagination: number;
}

export interface AutoTagResult {
  bytes: Uint8Array;
  summary: AutoTagSummary;
  /** One line per kind of change, for the list of applied fixes. */
  applied: string[];
}

// ---------- finding what to wrap ----------

// 'strip': an old MCID with no tree to belong to (left from a tagged original), to be made plain.
type TargetKind = 'text' | 'image' | 'form' | 'path' | 'strip';

/** One drawing operation (or path object) that gets a marked-content sequence. */
export interface Target {
  kind: TargetKind;
  /** Byte range in the decoded content stream, operands included. */
  start: number;
  end: number;
  bold?: boolean;
  /** Where an image (or a form's images) lands, in user space. */
  box?: Box;
  /** A form XObject that shows text. */
  formText?: boolean;
}

export type FontLookup = (resourceName: string) => { bold: boolean } | undefined;

const SHOW = new Set(['Tj', 'TJ', "'", '"']);

/**
 * The operations of a content stream that need tagging, in drawing order. Anything already
 * inside an artifact or an MCID sequence is left alone.
 */
export function findTargets(data: Uint8Array, res: Resources, fonts: FontLookup = () => undefined, keepMcids = false): Target[] {
  const out: Target[] = [];
  let ctm: Matrix = IDENTITY;
  let font = '';
  // The rectangle drawing is clipped to, when it is one: a picture shows only what lies inside.
  let clip: Box | undefined;
  const saved: Array<{ ctm: Matrix; font: string; clip?: Box }> = [];
  const mc: Array<'plain' | 'skip'> = [];
  const operands: Token[] = [];
  let pathStart = -1;
  let rects: Box[] = [];
  let onlyRects = true;
  let clipping = false;
  const endPath = () => {
    if (clipping && onlyRects && rects.length === 1) clip = clip ? intersect(clip, rects[0]) : rects[0];
    pathStart = -1;
    rects = [];
    onlyRects = true;
    clipping = false;
  };
  const visible = (b: Box) => (clip ? intersect(b, clip) : b);
  const blocked = () => mc.includes('skip');
  for (const t of tokenize(data)) {
    if (t.kind !== 'op') {
      operands.push(t);
      continue;
    }
    const op = t.value;
    const s = operands.length ? operands[0].start : t.start;
    if (op === 'q') saved.push({ ctm, font, clip });
    else if (op === 'Q') {
      const st = saved.pop();
      if (st) ({ ctm, font, clip } = st);
    } else if (op === 'cm') {
      const m = operands.filter((o) => o.kind === 'num').map((o) => (o as { value: number }).value);
      if (m.length === 6) ctm = multiply(m as Matrix, ctm);
    } else if (op === 'Tf') {
      const name = operands.find((o) => o.kind === 'name') as { value: string } | undefined;
      if (name) font = name.value;
    } else if (op === 'BMC') {
      const tag = operands.find((o) => o.kind === 'name') as { value: string } | undefined;
      mc.push(tag?.value === 'Artifact' ? 'skip' : 'plain');
    } else if (op === 'BDC') {
      const tag = operands.find((o) => o.kind === 'name') as { value: string } | undefined;
      const names = operands.filter((o) => o.kind === 'name') as Array<{ value: string }>;
      const hasMcid =
        operands.some((o, k) => o.kind === 'name' && o.value === 'MCID' && operands[k + 1]?.kind === 'num') ||
        (names.length >= 2 && operands.at(-1)?.kind === 'name' && res.propertyMcid(names[1].value) !== undefined);
      if (tag?.value === 'Artifact') mc.push('skip');
      else {
        // The document has no structure tree, so an MCID here belongs to nothing: make the sequence
        // plain, and tag what it contains like everything else.
        // In a tagged document (keepMcids) that content is tagged already: leave it alone.
        if (hasMcid && keepMcids) mc.push('skip');
        else {
          if (hasMcid && !blocked()) out.push({ kind: 'strip', start: s, end: t.end });
          mc.push('plain');
        }
      }
    } else if (op === 'EMC') mc.pop();
    else if (SHOW.has(op)) {
      if (!blocked()) out.push({ kind: 'text', start: s, end: t.end, bold: fonts(font)?.bold });
    } else if (CONSTRUCT.has(op)) {
      if (pathStart < 0) pathStart = s;
      const [x, y, w, h] = operands.map((o) => (o.kind === 'num' ? o.value : Number.NaN));
      if (op === 're' && Number.isFinite(x + y + w + h)) rects.push(unitBox(multiply([w, 0, 0, h, x, y], ctm)));
      else onlyRects = false;
    } else if (op === 'W' || op === 'W*') clipping = true;
    else if (op === 'n') endPath();
    else if (PAINT_PATH.has(op)) {
      if (!blocked()) out.push({ kind: 'path', start: pathStart >= 0 ? pathStart : s, end: t.end });
      endPath();
    } else if (op === 'sh') {
      if (!blocked()) out.push({ kind: 'path', start: s, end: t.end });
    } else if (op === 'BI') {
      if (!blocked()) out.push({ kind: 'image', start: t.start, end: t.end, box: visible(unitBox(ctm)) });
    } else if (op === 'Do') {
      const name = [...operands].reverse().find((o) => o.kind === 'name') as { value: string } | undefined;
      const x = name ? res.xobject(name.value) : undefined;
      if (x && !blocked()) {
        if (x.subtype === 'Image') out.push({ kind: 'image', start: s, end: t.end, box: visible(unitBox(ctm)) });
        else if (x.subtype === 'Form' && x.content) {
          const inner = scanContent(x.content, x.resources, emptyScan(), 'none', 1, multiply(x.matrix ?? IDENTITY, ctm));
          const boxes = inner.imageBoxes;
          const box = boxes.length ? visible(boxes.reduce<Box>((a, b) => union(a, b), boxes[0])) : undefined;
          out.push({ kind: 'form', start: s, end: t.end, formText: inner.textOps > 0, box });
        } else out.push({ kind: 'path', start: s, end: t.end });
      }
    }
    operands.length = 0;
  }
  return out;
}

/**
 * Inserts text at byte offsets, or replaces [at, to) with it. At the same offset, a sequence that
 * closes (EMC) goes before one that opens, since one operation can end exactly where the next begins.
 */
export function insertAt(data: Uint8Array, inserts: Array<{ at: number; text: string; to?: number }>): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  let from = 0;
  let size = 0;
  const closes = (t: string) => (t.trimStart().startsWith('EMC') ? 0 : 1);
  const sorted = inserts.map((x, k) => ({ ...x, k })).sort((a, b) => a.at - b.at || closes(a.text) - closes(b.text) || a.k - b.k);
  for (const ins of sorted) {
    const chunk = data.subarray(from, Math.max(from, ins.at));
    const add = enc.encode(ins.text);
    parts.push(chunk, add);
    size += chunk.length + add.length;
    from = Math.max(from, ins.to ?? ins.at);
  }
  parts.push(data.subarray(from));
  size += data.length - from;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------- reading the first pass ----------

export interface Unit {
  target: number;
  text: string;
  box: Box;
  size: number;
  bold: boolean;
  /** Set at an angle (a side stamp, a rotated table header): never a heading, never joined to level text. */
  rotated: boolean;
}

interface PassOneItem {
  str?: string;
  type?: string;
  id?: string;
  transform?: number[];
  width?: number;
  hasEOL?: boolean;
}

/**
 * Text and position of the targets numbered in a first pass (target k carries MCID offset + k),
 * read with pdf.js.
 */
export async function readUnits(pdf: PDFDocumentProxy, pageIndex: number, targets: Target[], offset = 0) {
  const page = await pdf.getPage(pageIndex + 1);
  const view = page.view;
  const content = await page.getTextContent({ includeMarkedContent: true } as never);
  const found = new Map<number, { text: string; box?: Box; size: number; rotated: boolean }>();
  const level = levelling(content.items as PassOneItem[], view);
  const stack: Array<number | undefined> = [];
  for (const raw of content.items as PassOneItem[]) {
    if (raw.type === 'beginMarkedContentProps' || raw.type === 'beginMarkedContent') {
      const m = raw.id ? /_mc(\d+)$/.exec(raw.id) : null;
      stack.push(m ? Number(m[1]) : undefined);
      continue;
    }
    if (raw.type === 'endMarkedContent') {
      stack.pop();
      continue;
    }
    if (raw.str === undefined || !raw.transform) continue;
    const id = [...stack].reverse().find((v) => v !== undefined);
    if (id === undefined) continue;
    const m = level ? multiply(raw.transform as Matrix, level) : raw.transform;
    const [a, b, c, d] = m;
    const size = Math.hypot(c, d) || Math.hypot(a, b);
    const info = found.get(id) ?? { text: '', size: 0, rotated: false };
    info.text += raw.str + (raw.hasEOL ? ' ' : '');
    if (raw.str.trim()) {
      const rotated = Math.abs(b) > Math.abs(a) * 0.2 || a <= 0;
      if (rotated) info.rotated = true;
      const box = runBox(m, raw.width ?? 0, size);
      info.box = info.box ? union(info.box, box) : box;
      info.size = Math.max(info.size, size);
    }
    found.set(id, info);
  }
  page.cleanup();
  const units: Unit[] = [];
  for (const [k, t] of targets.entries()) {
    if (t.kind !== 'text' && !(t.kind === 'form' && t.formText)) continue;
    const f = found.get(offset + k);
    if (!f?.box || !f.text.trim()) continue;
    units.push({ target: k, text: f.text.replace(/\s+/g, ' '), box: f.box, size: f.size, bold: !!t.bold, rotated: f.rotated });
  }
  return { units, view: { x0: view[0], y0: view[1], x1: view[2], y1: view[3] } };
}

/**
 * A page that went through the scanner at a slight angle has all its lines at that angle, and level
 * boxes around them run into each other. Turned back about the middle of the page, they read as printed.
 */
function levelling(items: PassOneItem[], view: number[]): Matrix | undefined {
  const angles: Array<[number, number]> = [];
  let all = 0;
  for (const { str, transform } of items) {
    const n = str?.trim().length ?? 0;
    if (!n || !transform) continue;
    all += n;
    const angle = Math.atan2(transform[1], transform[0]);
    if (Math.abs(angle) < 0.2) angles.push([angle, n]);
  }
  angles.sort((a, b) => a[0] - b[0]);
  let half = all / 2;
  const tilt =
    angles.find(([, n]) => {
      half -= n;
      return half <= 0;
    })?.[0] ?? 0;
  if (Math.abs(tilt) < 0.001) return undefined;
  const alike = angles.reduce((n, [a, k]) => n + (Math.abs(a - tilt) < 0.012 ? k : 0), 0);
  if (alike < all * 0.7) return undefined;
  const cos = Math.cos(tilt);
  const sin = Math.sin(tilt);
  const cx = (view[0] + view[2]) / 2;
  const cy = (view[1] + view[3]) / 2;
  return [cos, -sin, sin, cos, cx - cx * cos - cy * sin, cy + cx * sin - cy * cos];
}

// ---------- deciding the structure ----------

interface Line {
  units: Unit[];
  box: Box;
  size: number;
  rotated: boolean;
}

export interface Block {
  page: number;
  lines: Line[];
  units: Unit[];
  box: Box;
  size: number;
  text: string;
  bold: boolean;
  rotated: boolean;
  list: boolean;
  /** A numbered line in capitals ("IV. METHODOLOGY"), the way many journals set section titles. */
  caps: boolean;
  role: 'P' | 'H1' | 'H2' | 'H3' | 'H4' | 'H5' | 'H6' | 'LI' | 'Table' | 'TOCI';
  /** A list item whose first piece is its marker (bullet or number drawn apart from the text). */
  labelFirst?: boolean;
  artifact?: 'Header' | 'Footer';
  /** For a table: rows of cells, each cell the pieces of text in it (empty cells included). */
  rows?: Unit[][][];
  /** For a table: column spans per cell (see Grid). */
  spans?: number[][];
  headerColumn?: boolean;
}

// ---------- tables ----------

interface Cell {
  units: Unit[];
  x0: number;
  x1: number;
}

/** A line split where the gaps are wider than between words: the cells of a table row. */
function cellsOf(line: Line): Cell[] {
  const cells: Cell[] = [];
  for (const u of line.units) {
    const c = cells.at(-1);
    if (c && u.box.x0 - c.x1 <= Math.max(u.size, line.size) * 0.9) {
      c.units.push(u);
      c.x1 = Math.max(c.x1, u.box.x1);
    } else cells.push({ units: [u], x0: u.box.x0, x1: u.box.x1 });
  }
  return cells;
}

/** Column bands: the x ranges of the cells, merged where they overlap. */
function bandsOf(rows: Cell[][]): Array<[number, number]> {
  const spans = rows.flat().map((c) => [c.x0, c.x1] as [number, number]);
  spans.sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [a, b] of spans) {
    const last = out.at(-1);
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/**
 * Tables found from alignment: at least three consecutive rows of two or more cells, whose cells
 * fall into the same two or more columns. Lines with one cell between rows continue the cells
 * above (text wrapped inside a cell). Returns the line ranges and the grid of each.
 */
export interface Grid {
  from: number;
  to: number;
  rows: Unit[][][];
  /** Per row and column: how many columns the cell there spans (0: covered by the cell to its left). */
  spans: number[][];
  /** The first column holds row headers (bold, or words beside numbers). */
  headerColumn: boolean;
  /** What the grid really is: a table, a contents page (dot leaders and page numbers), or a list with its markers in a column. */
  kind: 'table' | 'toc' | 'list';
}

const LEADERS = /(?:\.\s?){4,}|…{2,}|(?:·\s?){4,}/;
const MARKER_CELL = /^\s*(?:[•◦▪▫‣⁃●○■□►▸➢✓✔–—−*-]|\(?(?:\d{1,3}|[a-zA-Z]|[ivxIVX]{1,5})[.)]?)\s*$/;

export function findTables(lines: Line[]): Grid[] {
  const out: Grid[] = [];
  const cells = lines.map((l) => (l.rotated ? [] : cellsOf(l)));
  let i = 0;
  while (i < lines.length) {
    if (cells[i].length < 2) {
      i++;
      continue;
    }
    // Grow a run of rows (and wrapped single-cell lines) that sit close below each other.
    let j = i + 1;
    while (j < lines.length && cells[j].length >= 1 && !lines[j].rotated) {
      const prev = lines[j - 1];
      const cur = lines[j];
      const gap = prev.box.y0 - cur.box.y1;
      if (gap > 1.3 * prev.size || cur.box.y1 > prev.box.y1 + 0.2 * prev.size) break;
      if (Math.abs(cur.size - prev.size) > 0.35 * prev.size) break;
      j++;
    }
    while (j > i && cells[j - 1].length < 2) j--;
    const multi = [];
    for (let k = i; k < j; k++) if (cells[k].length >= 2) multi.push(cells[k]);
    // Columns come from the rows with the most cells; a cell over several of them (a heading over
    // two columns) spans them.
    const most = Math.max(0, ...multi.map((r) => r.length));
    const full = multi.filter((r) => r.length === most);
    const bands = bandsOf(full.length >= 2 ? full : multi);
    const covers = (c: Cell) => {
      const hit = bands.flatMap(([a, b], k) => (c.x0 < b + 1 && c.x1 > a - 1 ? [k] : []));
      if (hit.length) return hit;
      const mid = (c.x0 + c.x1) / 2;
      let near = 0;
      for (const [k, [a, b]] of bands.entries()) if (Math.abs((a + b) / 2 - mid) < Math.abs((bands[near][0] + bands[near][1]) / 2 - mid)) near = k;
      return [near];
    };
    const distinct = multi.filter((row) => {
      const all = row.flatMap(covers);
      return new Set(all).size === all.length;
    }).length;
    if (multi.length >= 3 && bands.length >= 2 && bands.length <= 12 && distinct >= multi.length * 0.8) {
      const rows: Unit[][][] = [];
      const spans: number[][] = [];
      for (let k = i; k < j; k++) {
        const row = cells[k];
        if (row.length >= 2 || !rows.length) {
          const grid: Unit[][] = bands.map(() => []);
          const span = bands.map(() => 1);
          for (const c of row) {
            const hit = covers(c);
            grid[hit[0]].push(...c.units);
            if (hit.length > 1 && span[hit[0]] === 1) {
              span[hit[0]] = hit.at(-1)! - hit[0] + 1;
              for (let h = hit[0] + 1; h <= hit.at(-1)!; h++) span[h] = 0;
            }
          }
          rows.push(grid);
          spans.push(span);
        } else for (const c of row) rows.at(-1)![covers(c)[0]].push(...c.units);
      }
      // Row headers: the first column is bold where the rest is not, or words beside numbers.
      const text = (us: Unit[]) =>
        us
          .map((u) => u.text)
          .join(' ')
          .trim();
      const NUMBER = /^[\s$€£¥₹%+\-−–(),.:/\d]*\d[\s$€£¥₹%+\-−–(),.:/\d]*$/;
      const body = rows.slice(1);
      const firsts = body.map((r) => r[0]).filter((c) => c.length);
      const rest = body.flatMap((r) => r.slice(1)).filter((c) => c.length);
      const boldFirst = firsts.length >= 2 && firsts.every((c) => c.every((u) => u.bold)) && rest.some((c) => c.some((u) => !u.bold));
      const wordsBesideNumbers =
        firsts.length >= 2 &&
        firsts.every((c) => !NUMBER.test(text(c))) &&
        rest.length > 0 &&
        rest.filter((c) => NUMBER.test(text(c))).length >= rest.length * 0.6;
      const headerColumn = firsts.length >= body.length * 0.7 && (boldFirst || wordsBesideNumbers);
      const rowText = (row: Unit[][]) => row.map((c) => c.map((u) => u.text).join(' ')).join(' ');
      const leaders = rows.filter((r) => LEADERS.test(rowText(r))).length;
      const markers = rows.filter((r) => MARKER_CELL.test(r[0].map((u) => u.text).join(''))).length;
      const kind = leaders >= rows.length * 0.6 ? 'toc' : markers === rows.length && rows[0][0].length ? 'list' : 'table';
      out.push({ from: i, to: j, rows, spans, headerColumn, kind });
      i = j;
    } else i++;
  }
  return out;
}

/** A list marker at the start of a line: a bullet glyph, or a number or letter with . or ). */
export const LIST_MARKER = /^\s*(?:[•◦▪▫‣⁃●○■□►▸➢✓✔–—−]\s*|[-*]\s+|\(?(?:\d{1,3}|[a-z]|[ivx]{1,5})[.)]\s+|\(?(?:[A-Z]|[IVX]{1,5})\)\s+)/;
const MARKER_ONLY = /^\s*(?:[•◦▪▫‣⁃●○■□►▸➢✓✔–—−\-*]|\(?(?:\d{1,3}|[a-zA-Z]|[ivxIVX]{1,5})[.)])\s*$/;
const CAPS_HEADING = /^(?:[IVXLC]{1,6}|[A-Z]|\d{1,2}(?:\.\d{1,2})*)\.?\s+[\p{Lu}\d][\p{Lu}\d\s\-–—:&,/()']{2,}$/u;
const NUMBERED_TITLE = /^\(?(?:\d{1,2}(?:\.\d{1,2})*|[IVX]{1,5}|[A-Z])[.)]?\s+[\p{Lu}\d]/u;
const PAGE_NUMBER = /^\s*(?:page|p\.|seite|página|pagina)?\s*[-–]?\s*\d{1,4}\s*[-–]?\s*(?:(?:of|\/|de|von|sur)\s*\d{1,4})?\s*$/i;

const union = (a: Box, b: Box): Box => ({ x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) });
const height = (b: Box) => b.y1 - b.y0;
const width = (b: Box) => b.x1 - b.x0;
/** Words set far apart are the cells of a row, such as a table's header, and not a title. A number may stand off from its title. */
const inCells = (l: Line) => l.units.some((u, k) => k > 0 && /\p{L}/u.test(l.units[k - 1].text) && u.box.x0 - l.units[k - 1].box.x1 > 1.2 * l.size);
const boldLine = (l: Line) => {
  const words = l.units.filter((u) => /\p{L}/u.test(u.text));
  return words.length > 0 && words.every((u) => u.bold);
};

function joinText(units: Unit[]): string {
  let s = '';
  let prev: Unit | undefined;
  for (const u of units) {
    if (prev) {
      const gap = u.box.x0 - prev.box.x1;
      const newLine = Math.abs(u.box.y0 - prev.box.y0) > prev.size * 0.5;
      if ((newLine || gap > prev.size * 0.15) && !s.endsWith(' ') && !u.text.startsWith(' ')) s += ' ';
    }
    s += u.text;
    prev = u;
  }
  return s.replace(/\s+/g, ' ').trim();
}

/** Groups a page's text, in drawing order, into lines and then blocks (paragraphs, headings, list items). */
export function groupBlocks(page: number, units: Unit[]): Block[] {
  const lines: Line[] = [];
  for (const u of units) {
    const last = lines.at(-1);
    if (last) {
      const overlap = Math.min(last.box.y1, u.box.y1) - Math.max(last.box.y0, u.box.y0);
      const sameLine = last.rotated === u.rotated && !u.rotated && overlap >= 0.5 * Math.min(height(last.box), height(u.box)) && u.box.x0 >= last.box.x0 - 1;
      if (sameLine) {
        last.units.push(u);
        last.box = union(last.box, u.box);
        if (u.text.trim().length > 1) last.size = Math.max(last.size, u.size);
        continue;
      }
    }
    lines.push({ units: [u], box: u.box, size: u.size, rotated: u.rotated });
  }
  const blocks: Array<Block & { gap?: number }> = [];
  const tables = new Map(findTables(lines).map((t) => [t.from, t]));
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const table = tables.get(li);
    // A contents page or a list laid out in columns: one entry per row.
    if (table && table.kind !== 'table') {
      for (const row of table.rows) {
        const units = row.flat();
        blocks.push({
          page,
          lines: [{ units, box: units.map((u) => u.box).reduce(union), size: Math.max(...units.map((u) => u.size)), rotated: false }],
          units,
          box: units.map((u) => u.box).reduce(union),
          size: Math.max(...units.map((u) => u.size)),
          text: '',
          bold: false,
          rotated: false,
          caps: false,
          list: table.kind === 'list',
          role: table.kind === 'toc' ? 'TOCI' : 'LI',
          labelFirst: table.kind === 'list' && row[0].length === 1,
        });
      }
      li = table.to - 1;
      continue;
    }
    if (table) {
      const tl = lines.slice(table.from, table.to);
      const units = table.rows.flat(2);
      blocks.push({
        page,
        lines: tl,
        units: tl.flatMap((l) => l.units),
        box: tl.map((l) => l.box).reduce(union),
        size: Math.max(...units.map((u) => u.size)),
        text: '',
        bold: false,
        rotated: false,
        caps: false,
        list: false,
        role: 'Table',
        rows: table.rows,
        spans: table.spans,
        headerColumn: table.headerColumn,
      });
      li = table.to - 1;
      continue;
    }
    const text = joinText(line.units);
    const caps = !line.rotated && text.length <= 80 && CAPS_HEADING.test(text);
    const marker = !line.rotated && !caps && (LIST_MARKER.test(text) || MARKER_ONLY.test(line.units[0].text));
    const b = blocks.at(-1);
    // Rows of a grid (table, contents, list in columns) never take in the lines after them.
    if (b && b.role !== 'Table' && b.role !== 'TOCI' && b.labelFirst === undefined && !marker && !caps && !b.caps && !line.rotated && !b.rotated) {
      const last = b.lines.at(-1)!;
      const gap = last.box.y0 - line.box.y1;
      const similar = Math.abs(line.size - b.size) <= 0.12 * b.size;
      const below = line.box.y1 <= last.box.y1 + 0.2 * b.size;
      const overlapsX = line.box.x0 < b.box.x1 && line.box.x1 > b.box.x0;
      const limit = b.gap !== undefined ? b.gap + 0.25 * b.size : 0.75 * b.size;
      // A short bold line over plain text is its title, however close they are set.
      const title = b.lines.length === 1 && boldLine(last) && !inCells(last) && !boldLine(line) && width(last.box) < 0.75 * width(line.box);
      if (!title && similar && below && overlapsX && gap <= limit && gap > -0.5 * b.size) {
        b.lines.push(line);
        b.units.push(...line.units);
        b.box = union(b.box, line.box);
        b.gap ??= gap;
        continue;
      }
    }
    blocks.push({
      page,
      lines: [line],
      units: [...line.units],
      box: line.box,
      size: line.size,
      text: '',
      bold: false,
      rotated: line.rotated,
      caps,
      list: marker,
      role: marker ? 'LI' : 'P',
    });
  }
  for (const b of blocks) {
    b.text = joinText(b.units);
    const letters = b.units.filter((u) => /\p{L}/u.test(u.text));
    b.bold = letters.length > 0 && letters.every((u) => u.bold);
  }
  return blocks;
}

/** Headings from size and weight, and running headers and footers, across the whole document. */
export function classify(pages: Array<{ blocks: Block[]; view: Box }>): void {
  // Body size: the size most characters are set in.
  const weight = new Map<number, number>();
  for (const p of pages) for (const b of p.blocks) for (const u of b.units) weight.set(round(u.size), (weight.get(round(u.size)) ?? 0) + u.text.length);
  const body = [...weight].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 11;

  // Running headers and footers: in the top or bottom band, the same text (numbers aside) on many pages.
  const n = pages.length;
  const key = (t: string) => t.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().toLowerCase();
  const seen = new Map<string, Set<number>>();
  const band = (b: Block, view: Box) => {
    const h = view.y1 - view.y0;
    if (b.lines.length > 2) return undefined;
    if (b.box.y0 >= view.y1 - h * 0.085) return 'Header' as const;
    if (b.box.y1 <= view.y0 + h * 0.085) return 'Footer' as const;
    return undefined;
  };
  for (const [i, p] of pages.entries())
    for (const b of p.blocks) if (band(b, p.view)) (seen.get(key(b.text)) ?? seen.set(key(b.text), new Set()).get(key(b.text))!).add(i);
  const need = Math.max(2, Math.ceil(n * 0.4));
  for (const p of pages)
    for (const b of p.blocks) {
      const where = band(b, p.view);
      if (!where) continue;
      if (PAGE_NUMBER.test(b.text) || (n >= 2 && (seen.get(key(b.text))?.size ?? 0) >= need)) b.artifact = where;
    }

  const content = pages.flatMap((p) => p.blocks).filter((b) => !b.artifact);
  const letters = (b: Block) => /\p{L}/u.test(b.text);
  // Headings are short, level, and do not read like a finished sentence.
  const headingLike = (b: Block) => !b.rotated && letters(b) && b.lines.length <= 3 && b.text.length <= 200 && !(b.text.length > 80 && /[.!?]$/.test(b.text));
  const big = content.filter((b) => (b.role === 'P' || b.role === 'LI') && b.size >= body * 1.15 && headingLike(b));
  const sizes = [...new Set(big.map((b) => round(b.size)))].sort((a, b) => b - a).slice(0, 6);
  for (const b of big) {
    const level = Math.min(6, sizes.indexOf(round(b.size)) + 1);
    if (level > 0) b.role = `H${level}` as Block['role'];
  }
  // Bold lines at body size, on their own, read as the lowest heading level, unless bold is the body style.
  // Numbered titles in capitals count too, whatever the weight.
  const plain = content.filter((b) => !b.role.startsWith('H'));
  const boldShare = plain.filter((b) => b.bold).length / Math.max(1, plain.length);
  {
    const level = Math.min(6, sizes.length + 1);
    for (const [k, b] of content.entries()) {
      const emphasis = b.caps || (b.bold && boldShare < 0.3);
      // "1. Introduction" in bold over a paragraph is a title, not a list of one.
      const numbered = b.role === 'LI' && b.bold && NUMBERED_TITLE.test(b.text) && content[k + 1]?.role === 'P' && content[k - 1]?.role !== 'LI';
      if ((b.role !== 'P' && !numbered) || !emphasis || b.lines.length !== 1 || !headingLike(b)) continue;
      if (b.size < body * 0.9 || b.text.length > 90 || /[.,;:]$/.test(b.text) || inCells(b.lines[0])) continue;
      // A heading introduces something.
      const next = content[k + 1];
      if (!next || next.page !== b.page) continue;
      b.role = `H${level}` as Block['role'];
    }
  }
  closeLevels(content, 0);
}

/** No skipped levels: a heading is at most one level below the one before it, and the first is H1. Returns the last level. */
function closeLevels(blocks: Block[], before: number): number {
  let prev = before;
  for (const b of blocks) {
    if (!b.role.startsWith('H')) continue;
    prev = Math.min(Number(b.role.slice(1)), prev + 1);
    b.role = `H${prev}` as Block['role'];
  }
  return prev;
}

const round = (size: number) => Math.round(size * 2) / 2;

// ---------- the whole thing ----------

interface PagePlan {
  targets: Target[];
  data: Uint8Array;
  blocks: Block[];
  view: Box;
}

/**
 * Old MCIDs inside form XObjects (left from a tagged original whose tree is gone) would sit inside
 * the new tags and point nowhere: their openers become plain sequences, as on the pages.
 */
function stripFormMcids(doc: PDFDocument): number {
  const ctx = doc.context;
  const done = new Set<string>();
  let n = 0;
  const visit = (res: PDFDict | undefined, depth: number) => {
    const xobjects = res?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    if (!xobjects || depth > 8) return;
    for (const [, v] of xobjects.entries()) {
      if (!(v instanceof PDFRef) || done.has(v.toString())) continue;
      done.add(v.toString());
      const stream = ctx.lookup(v);
      if (!(stream instanceof PDFStream) || stream.dict.get(PDFName.of('Subtype'))?.toString() !== '/Form') continue;
      const inner = stream.dict.lookupMaybe(PDFName.of('Resources'), PDFDict) ?? res;
      const data = decodeStream(stream);
      if (data) {
        const strips = findTargets(data, resourcesOf(doc, inner)).filter((t) => t.kind === 'strip');
        if (strips.length) {
          const fresh = ctx.flateStream(insertAt(data, strips.map(STRIP)));
          for (const [key, value] of stream.dict.entries()) if (!['Length', 'Filter', 'DecodeParms'].includes(key.decodeText())) fresh.dict.set(key, value);
          ctx.assign(v, fresh);
          n++;
        }
      }
      visit(inner, depth + 1);
    }
  };
  for (const page of doc.getPages()) visit(page.node.Resources(), 0);
  return n;
}

/** An old MCID sequence opener, replaced by a plain one (its EMC stays). */
export const STRIP = (t: Target) => ({ at: t.start, to: t.end, text: '\n/Span BMC\n' });

/** Tags an untagged PDF. Throws if it is already tagged or can not be read. */
export async function autoTag(bytes: Uint8Array, open: OpenPdf, onProgress?: (message: string, fraction: number) => void): Promise<AutoTagResult> {
  const load = () => PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: false });
  const first = await load();
  stripFormMcids(first);
  if (first.isEncrypted) throw new Error('Encrypted PDFs can not be tagged here.');
  if (first.catalog.has(PDFName.of('StructTreeRoot'))) throw new Error('This PDF already has tags.');

  // Pass one: number every piece of text.
  onProgress?.('Finding the text…', 0.05);
  const plans: PagePlan[] = [];
  for (const page of first.getPages()) {
    const parts = pageContents(page.node);
    const data = parts.length ? joinStreams(parts) : new Uint8Array();
    const res = page.node.Resources();
    const targets = findTargets(data, resourcesOf(first, res), fontLookup(res));
    const inserts: Array<{ at: number; text: string }> = [];
    for (const [k, t] of targets.entries())
      if (t.kind === 'strip') inserts.push(STRIP(t));
      else if (t.kind === 'text' || (t.kind === 'form' && t.formText))
        inserts.push({ at: t.start, text: `\n/Span <</MCID ${k}>> BDC\n` }, { at: t.end, text: '\nEMC\n' });
    if (parts.length) page.node.set(PDFName.of('Contents'), first.context.register(first.context.flateStream(insertAt(data, inserts))));
    plans.push({ targets, data, blocks: [], view: { x0: 0, y0: 0, x1: page.getWidth(), y1: page.getHeight() } });
  }
  first.catalog.set(PDFName.of('MarkInfo'), first.context.obj({ Marked: true }));
  const pdf = await open(await first.save({ useObjectStreams: false }));
  try {
    for (const [i, plan] of plans.entries()) {
      onProgress?.(`Reading page ${i + 1} of ${plans.length}…`, 0.1 + 0.6 * (i / plans.length));
      const { units, view } = await readUnits(pdf, i, plan.targets);
      plan.view = view;
      plan.blocks = groupBlocks(i, units);
    }
  } finally {
    await pdf.destroy();
  }
  onProgress?.('Deciding headings, lists and figures…', 0.75);
  classify(plans);

  // Pass two: write the tags into a fresh copy of the original.
  const doc = await load();
  stripFormMcids(doc);
  const ctx = doc.context;
  const pageNodes = doc.getPages();
  const summary: AutoTagSummary = {
    pages: plans.length,
    headings: 0,
    paragraphs: 0,
    lists: 0,
    listItems: 0,
    figures: 0,
    tables: 0,
    contents: 0,
    reordered: 0,
    links: 0,
    fields: 0,
    artifacts: 0,
    pagination: 0,
  };
  const rootRef = ctx.nextRef();
  const docRef = ctx.nextRef();
  const docKids: PDFRef[] = [];
  const parentTree: Array<[number, PDFObject]> = [];
  let nextKey = plans.length;
  const oldContents = new Set<string>();
  let heading = 0;

  const elem = (type: string, parent: PDFRef, page: PDFRef | undefined, extra: Record<string, PDFObject> = {}) => {
    const ref = ctx.nextRef();
    const dict = ctx.obj({ Type: 'StructElem', S: type, P: parent }) as PDFDict;
    if (page) dict.set(PDFName.of('Pg'), page);
    for (const [k, v] of Object.entries(extra)) dict.set(PDFName.of(k), v);
    dict.set(PDFName.of('K'), ctx.obj([]));
    ctx.assign(ref, dict);
    return { ref, dict, kids: dict.get(PDFName.of('K')) as PDFArray };
  };

  for (const [i, plan] of plans.entries()) {
    onProgress?.(`Tagging page ${i + 1} of ${plans.length}…`, 0.8 + 0.18 * (i / plans.length));
    const page = pageNodes[i];
    const pageRef = page.ref;
    const contentsObj = page.node.get(PDFName.of('Contents'));
    if (contentsObj instanceof PDFRef) oldContents.add(contentsObj.toString());
    const arr = page.node.lookup(PDFName.of('Contents'));
    if (arr instanceof PDFArray) for (const r of arr.asArray()) if (r instanceof PDFRef) oldContents.add(r.toString());

    const pageMcids: PDFRef[] = [];
    const inserts: Array<{ at: number; text: string }> = [];
    const wrap = (t: Target, tag: string, owner: PDFRef) => {
      const mcid = pageMcids.length;
      pageMcids.push(owner);
      inserts.push({ at: t.start, text: `\n/${tag} <</MCID ${mcid}>> BDC\n` }, { at: t.end, text: '\nEMC\n' });
      return mcid;
    };
    const artifact = (t: Target, kind?: 'Header' | 'Footer') => {
      summary.artifacts++;
      inserts.push(
        { at: t.start, text: kind ? `\n/Artifact <</Type /Pagination /Subtype /${kind}>> BDC\n` : '\n/Artifact BMC\n' },
        { at: t.end, text: '\nEMC\n' },
      );
    };

    // Annotations: links take the text under them; fields and others get their own element.
    const annots = annotsOf(doc, page.node);
    const links = annots.filter((a) => a.subtype === 'Link');
    // A piece of text mostly under a link belongs to it. A link over part of a piece (a citation
    // inside a line) follows that piece, with the words under it as its description.
    const linkOf = new Map<number, AnnotInfo>();
    const after = new Map<number, AnnotInfo[]>();
    const contentUnits = plan.blocks.filter((b) => !b.artifact).flatMap((b) => b.units);
    for (const l of links) {
      if (!l.rect) continue;
      let best: { u: Unit; area: number } | undefined;
      let covers = false;
      for (const u of contentUnits) {
        const ox = Math.min(u.box.x1, l.rect.x1 + 1) - Math.max(u.box.x0, l.rect.x0 - 1);
        const oy = Math.min(u.box.y1, l.rect.y1 + 1) - Math.max(u.box.y0, l.rect.y0 - 1);
        if (ox <= 0 || oy <= 0) continue;
        const w = u.box.x1 - u.box.x0 || 1;
        if (ox / w >= 0.6 && !linkOf.has(u.target)) {
          linkOf.set(u.target, l);
          covers = true;
        } else if (!best || ox * oy > best.area) best = { u, area: ox * oy };
      }
      if (!covers && best) {
        (after.get(best.u.target) ?? after.set(best.u.target, []).get(best.u.target)!).push(l);
        const u = best.u;
        const w = u.box.x1 - u.box.x0 || 1;
        const from = snapToWord(u.text, charAt(u.text, (l.rect.x0 - u.box.x0) / w));
        const to = snapToWord(u.text, charAt(u.text, (l.rect.x1 - u.box.x0) / w));
        l.text = u.text.slice(from, Math.max(from, to)).replace(/^[\s([]+|[\s,.;)\]]+$/g, '');
      }
    }

    const attach = (a: AnnotInfo, e: { ref: PDFRef; kids: PDFArray }) => {
      const key = nextKey++;
      a.attached = true;
      a.dict.set(PDFName.of('StructParent'), PDFNumber.of(key));
      e.kids.push(ctx.obj({ Type: 'OBJR', Obj: a.ref, Pg: pageRef }));
      parentTree.push([key, e.ref]);
    };
    const writeUnits = (units: Unit[], host: { ref: PDFRef; kids: PDFArray }, tag: string) => {
      let open: { link: AnnotInfo; el: ReturnType<typeof elem> } | undefined;
      for (const u of units) {
        const l = linkOf.get(u.target);
        if (l && open?.link !== l) {
          const el = elem('Link', host.ref, pageRef);
          host.kids.push(el.ref);
          open = { link: l, el };
          attach(l, el);
        }
        if (l && open) {
          l.text = `${l.text ?? ''} ${u.text}`;
          open.el.kids.push(PDFNumber.of(wrap(plan.targets[u.target], 'Link', open.el.ref)));
        } else {
          open = undefined;
          host.kids.push(PDFNumber.of(wrap(plan.targets[u.target], tag, host.ref)));
        }
        for (const a of after.get(u.target) ?? []) {
          const el = elem('Link', host.ref, pageRef);
          host.kids.push(el.ref);
          attach(a, el);
        }
      }
    };

    // Elements of the page in drawing order: blocks by their first piece, figures where they are drawn.
    type Item = { at: number; top: number; box: Box; block?: Block; figure?: Target };
    const items: Item[] = [];
    const used = new Set<number>();
    for (const b of plan.blocks) {
      for (const u of b.units) used.add(u.target);
      if (b.artifact) {
        summary.pagination++;
        for (const u of b.units) artifact(plan.targets[u.target], b.artifact);
        continue;
      }
      items.push({ at: b.units[0].target, top: b.box.y1, box: b.box, block: b });
    }
    const pageArea = (plan.view.x1 - plan.view.x0) * (plan.view.y1 - plan.view.y0);
    const hasText = plan.blocks.length > 0;
    for (const [k, t] of plan.targets.entries()) {
      if (used.has(k)) continue;
      if (t.kind === 'strip') inserts.push(STRIP(t));
      else if ((t.kind === 'image' || t.kind === 'form') && t.box && isFigure(t.box, plan.view, pageArea, hasText))
        items.push({ at: k, top: t.box.y1, box: t.box, figure: t });
      else artifact(t);
    }
    items.sort((a, b) => a.at - b.at);
    // Pages whose frames are drawn out of reading order are read by their layout. Only
    // substantial items decide and move; small pieces (parts of a formula, a stray mark) stay
    // with the item drawn before them.
    {
      const substantial = (it: Item) => !!it.figure || (!!it.block && (it.block.role === 'Table' || /^H\d$/.test(it.block.role) || it.block.text.length >= 15));
      const groups: Item[][] = [];
      for (const it of items) {
        if (substantial(it) || !groups.length) groups.push([it]);
        else groups.at(-1)!.push(it);
      }
      const lead = (g: Item[]) => g.find(substantial) ?? g[0];
      const texts = groups.filter((g) => lead(g).block && substantial(lead(g))).length;
      // Rotated pages are left alone: their layout is not read upright in user space.
      const upright = page.getRotation().angle % 360 === 0;
      const better = texts >= 3 && upright ? betterOrder(groups.map((g) => lead(g).box)) : undefined;
      if (better) {
        items.splice(0, items.length, ...better.flatMap((k) => groups[k]));
        summary.reordered++;
      }
    }
    // Once more in the order they are read in, which may not be the order they were drawn in.
    heading = closeLevels(
      items.flatMap((it) => it.block ?? []),
      heading,
    );

    // The list or contents being filled, while consecutive items keep coming.
    let list: { ref: PDFRef; kids: PDFArray; type: 'L' | 'TOC' } | undefined;
    const placed: Array<{ ref: PDFRef; top: number }> = [];
    for (const item of items) {
      if (item.figure) {
        list = undefined;
        const b = item.figure.box!;
        const fig = elem('Figure', docRef, pageRef, {
          A: ctx.obj({ O: 'Layout', BBox: [b.x0, b.y0, b.x1, b.y1].map((v) => Math.round(v * 100) / 100) }),
        });
        fig.kids.push(PDFNumber.of(wrap(item.figure, 'Figure', fig.ref)));
        docKids.push(fig.ref);
        placed.push({ ref: fig.ref, top: item.top });
        summary.figures++;
        continue;
      }
      const b = item.block!;
      if (b.role === 'Table' && b.rows) {
        list = undefined;
        // The first row is read as column headers, the usual layout, and the first column as row
        // headers when it looks like them; the tag editor can change either.
        const t = elem('Table', docRef, pageRef);
        docKids.push(t.ref);
        placed.push({ ref: t.ref, top: item.top });
        summary.tables++;
        for (const [r, row] of b.rows.entries()) {
          const tr = elem('TR', t.ref, pageRef);
          t.kids.push(tr.ref);
          let last: { ref: PDFRef; kids: PDFArray; type: string } | undefined;
          for (const [k, cell] of row.entries()) {
            const span = b.spans?.[r]?.[k] ?? 1;
            if (span === 0) {
              // Under a cell that spans this column: any text here belongs to that cell.
              if (cell.length && last) writeUnits(cell, last, last.type);
              continue;
            }
            const scope = r === 0 ? 'Column' : k === 0 && b.headerColumn ? 'Row' : undefined;
            const type = scope ? 'TH' : 'TD';
            const attrs: Record<string, PDFObject> = { O: PDFName.of('Table') };
            if (scope) attrs.Scope = PDFName.of(scope);
            if (span > 1) attrs.ColSpan = PDFNumber.of(span);
            const c = elem(type, tr.ref, pageRef, scope || span > 1 ? { A: ctx.obj(attrs) } : {});
            tr.kids.push(c.ref);
            writeUnits(cell, c, type);
            last = { ...c, type };
          }
        }
        continue;
      }
      if (b.role === 'TOCI') {
        if (list?.type !== 'TOC') {
          const l = elem('TOC', docRef, undefined);
          docKids.push(l.ref);
          placed.push({ ref: l.ref, top: item.top });
          list = { ...l, type: 'TOC' };
          summary.contents++;
        }
        const entry = elem('TOCI', list.ref, pageRef);
        list.kids.push(entry.ref);
        writeUnits(b.units, entry, 'TOCI');
        continue;
      }
      if (b.role === 'LI') {
        if (list?.type !== 'L') {
          const l = elem('L', docRef, undefined);
          docKids.push(l.ref);
          placed.push({ ref: l.ref, top: item.top });
          list = { ...l, type: 'L' };
          summary.lists++;
        }
        const li = elem('LI', list.ref, undefined);
        list.kids.push(li.ref);
        summary.listItems++;
        let units = b.units;
        if (units.length > 1 && (b.labelFirst || MARKER_ONLY.test(units[0].text))) {
          const lbl = elem('Lbl', li.ref, pageRef);
          li.kids.push(lbl.ref);
          lbl.kids.push(PDFNumber.of(wrap(plan.targets[units[0].target], 'Lbl', lbl.ref)));
          units = units.slice(1);
        }
        const body = elem('LBody', li.ref, pageRef);
        li.kids.push(body.ref);
        writeUnits(units, body, 'LBody');
        continue;
      }
      list = undefined;
      const e = elem(b.role, docRef, pageRef);
      docKids.push(e.ref);
      placed.push({ ref: e.ref, top: item.top });
      if (b.role === 'P') summary.paragraphs++;
      else summary.headings++;
      writeUnits(b.units, e, b.role);
    }

    // Annotations not reached through text: links without visible text, fields, notes.
    for (const a of annots) {
      if (a.subtype === 'Popup' || a.attached) continue;
      const type = a.subtype === 'Link' ? 'Link' : a.subtype === 'Widget' ? 'Form' : 'Annot';
      const e = elem(type, docRef, pageRef);
      attach(a, e);
      const top = a.rect?.y1 ?? 0;
      // Place it after the last element that starts above it.
      let at = docKids.length;
      const firstOfPage = docKids.length - placed.length;
      for (let k = placed.length - 1; k >= 0; k--)
        if (placed[k].top >= top) {
          at = firstOfPage + k + 1;
          break;
        } else if (k === 0) at = firstOfPage;
      docKids.splice(at, 0, e.ref);
      placed.splice(at - firstOfPage, 0, { ref: e.ref, top });
    }
    for (const a of annots) {
      if (a.subtype === 'Link') {
        summary.links++;
        if (!a.hasContents) {
          const d = a.text?.replace(/\s+/g, ' ').trim() || a.uri || a.dest || 'Link';
          if (d) a.dict.set(PDFName.of('Contents'), PDFHexString.fromText(d.slice(0, 300)));
        }
      }
      if (a.subtype === 'Widget') summary.fields++;
    }
    if (annots.some((a) => a.subtype !== 'Popup')) page.node.set(PDFName.of('Tabs'), PDFName.of('S'));

    const data = insertAt(plan.data, inserts);
    if (plan.data.length || inserts.length) page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(data)));
    if (pageMcids.length) {
      page.node.set(PDFName.of('StructParents'), PDFNumber.of(i));
      parentTree.push([i, ctx.obj(pageMcids)]);
    }
  }

  // The old content streams are no longer used by any page.
  for (const r of oldContents) {
    const [num, gen] = r.split(' ').map(Number);
    ctx.delete(PDFRef.of(num, gen));
  }

  parentTree.sort((a, b) => a[0] - b[0]);
  const nums = ctx.obj([]) as PDFArray;
  for (const [k, v] of parentTree) {
    nums.push(PDFNumber.of(k));
    nums.push(v);
  }
  ctx.assign(docRef, ctx.obj({ Type: 'StructElem', S: 'Document', P: rootRef, K: docKids }));
  ctx.assign(
    rootRef,
    ctx.obj({
      Type: 'StructTreeRoot',
      K: docRef,
      ParentTree: ctx.register(ctx.obj({ Nums: nums })),
      ParentTreeNextKey: nextKey,
    }),
  );
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
  const mi = doc.catalog.lookupMaybe(PDFName.of('MarkInfo'), PDFDict) ?? ctx.obj({});
  mi.set(PDFName.of('Marked'), PDFBool.True);
  doc.catalog.set(PDFName.of('MarkInfo'), mi);
  onProgress?.('Saving…', 0.99);
  const out = await doc.save({ useObjectStreams: false });

  const s = summary;
  const applied = [
    `Tags added automatically: ${[
      s.headings && plural(s.headings, 'heading'),
      s.paragraphs && plural(s.paragraphs, 'paragraph'),
      s.lists && `${plural(s.lists, 'list')} (${plural(s.listItems, 'item')})`,
      s.tables && plural(s.tables, 'table'),
      s.contents && plural(s.contents, 'table of contents', 'tables of contents'),
      s.figures && plural(s.figures, 'figure'),
      s.links && plural(s.links, 'link'),
      s.fields && plural(s.fields, 'form field'),
    ]
      .filter(Boolean)
      .join(', ')}`,
    `${plural(s.artifacts, 'decoration')} marked as artifacts${s.pagination ? `, including ${plural(s.pagination, 'running header, footer or page number', 'running headers, footers or page numbers')}` : ''}`,
    ...(s.reordered ? [`Reading order taken from the layout on ${plural(s.reordered, 'page')}, where the drawing order mixed up the columns`] : []),
  ];
  return { bytes: out, summary, applied };
}

/** Rough relative glyph widths, to find which character sits at a fraction of a run's width. */
const glyphWidth = (c: string) => (/[ijlI.,;:'!|]/.test(c) ? 0.28 : /[ftr ()[\]-]/.test(c) ? 0.36 : /[mwMW]/.test(c) ? 0.85 : /[A-Z0-9]/.test(c) ? 0.64 : 0.55);

function charAt(text: string, fraction: number): number {
  const total = [...text].reduce((n, c) => n + glyphWidth(c), 0);
  let acc = 0;
  for (let i = 0; i < text.length; i++) {
    const w = glyphWidth(text[i]);
    if (acc + w / 2 >= fraction * total) return i;
    acc += w;
  }
  return text.length;
}

/** The word boundary nearest to a (fractional) character position. */
function snapToWord(text: string, at: number): number {
  const i = Math.max(0, Math.min(text.length, Math.round(at)));
  const boundary = (k: number) => k <= 0 || k >= text.length || text[k - 1] === ' ' || text[k] === ' ';
  for (let d = 0; d < text.length; d++) {
    if (boundary(i - d)) return Math.max(0, i - d);
    if (boundary(i + d)) return Math.min(text.length, i + d);
  }
  return i;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function isFigure(b: Box, view: Box, pageArea: number, pageHasText: boolean): boolean {
  const w = b.x1 - b.x0;
  const h = b.y1 - b.y0;
  if (w < 6 || h < 6 || w * h < 100) return false;
  // Off the page.
  if (b.x1 <= view.x0 || b.x0 >= view.x1 || b.y1 <= view.y0 || b.y0 >= view.y1) return false;
  // A picture behind the whole page (a background, or the scan under recognised text).
  const ix = Math.min(b.x1, view.x1) - Math.max(b.x0, view.x0);
  const iy = Math.min(b.y1, view.y1) - Math.max(b.y0, view.y0);
  if (pageHasText && (ix * iy) / pageArea > 0.85) return false;
  return true;
}

interface AnnotInfo {
  ref: PDFRef;
  dict: PDFDict;
  subtype: string;
  rect?: Box;
  hasContents: boolean;
  uri?: string;
  /** Where an internal link goes, in words. */
  dest?: string;
  /** Text under a link. */
  text?: string;
  attached?: boolean;
}

function annotsOf(doc: PDFDocument, page: PDFDict): AnnotInfo[] {
  const arr = page.lookup(PDFName.of('Annots'));
  if (!(arr instanceof PDFArray)) return [];
  const out: AnnotInfo[] = [];
  for (let k = 0; k < arr.size(); k++) {
    let raw = arr.get(k);
    if (raw instanceof PDFDict) {
      // An annotation written inline needs its own object to be pointed at from the tree.
      const ref = doc.context.register(raw);
      arr.set(k, ref);
      raw = ref;
    }
    if (!(raw instanceof PDFRef)) continue;
    const dict = doc.context.lookup(raw);
    if (!(dict instanceof PDFDict)) continue;
    const sub = dict.get(PDFName.of('Subtype'));
    const subtype = sub instanceof PDFName ? sub.decodeText() : '';
    const r = dict.lookupMaybe(PDFName.of('Rect'), PDFArray);
    const nums = r?.asArray().map((v) => (v instanceof PDFNumber ? v.asNumber() : Number.NaN));
    const rect =
      nums && nums.length === 4 && nums.every(Number.isFinite)
        ? { x0: Math.min(nums[0], nums[2]), y0: Math.min(nums[1], nums[3]), x1: Math.max(nums[0], nums[2]), y1: Math.max(nums[1], nums[3]) }
        : undefined;
    const contents = dict.lookup(PDFName.of('Contents'));
    const hasContents = (contents instanceof PDFString || contents instanceof PDFHexString) && !!contents.decodeText().trim();
    const action = dict.lookupMaybe(PDFName.of('A'), PDFDict);
    const uri = action?.lookup(PDFName.of('URI'));
    const dest = describeDest(doc, dict.lookup(PDFName.of('Dest')) ?? action?.lookup(PDFName.of('D')));
    out.push({
      ref: raw,
      dict,
      subtype,
      rect,
      hasContents,
      uri: uri instanceof PDFString || uri instanceof PDFHexString ? uri.decodeText() : undefined,
      dest,
    });
  }
  return out;
}

/** An internal link target in words: "Section 3", "Reference vaswani2017", "Page 4". */
export function describeDest(doc: PDFDocument, d: PDFObject | undefined): string | undefined {
  if (d instanceof PDFArray) {
    const p = d.get(0);
    const index = p instanceof PDFRef ? doc.getPages().findIndex((pg) => pg.ref === p || pg.ref.toString() === p.toString()) : -1;
    return index >= 0 ? `Go to page ${index + 1}` : undefined;
  }
  const name = d instanceof PDFName ? d.decodeText() : d instanceof PDFString || d instanceof PDFHexString ? d.decodeText() : undefined;
  if (!name) return undefined;
  const m = /^(section|subsection|subsubsection|chapter|figure|table|equation|page|appendix|item|Hfootnote|footnote|cite|algorithm|theorem|lemma)\.(.+)$/i.exec(
    name,
  );
  if (!m) return `Go to ${name}`;
  const kind = m[1]
    .toLowerCase()
    .replace(/^sub+/, '')
    .replace(/^hfootnote$/, 'footnote');
  const label = kind === 'cite' ? 'Reference' : kind[0].toUpperCase() + kind.slice(1);
  return `${label} ${m[2]}`;
}

/** Which of a page's fonts are bold, by resource name. */
export function fontLookup(res: PDFDict | undefined): FontLookup {
  const fonts = res?.lookupMaybe(PDFName.of('Font'), PDFDict);
  const cache = new Map<string, { bold: boolean } | undefined>();
  return (name) => {
    if (cache.has(name)) return cache.get(name);
    const f = fonts?.lookup(PDFName.of(name));
    let info: { bold: boolean } | undefined;
    if (f instanceof PDFDict) {
      const base = f.get(PDFName.of('BaseFont'));
      const baseName = base instanceof PDFName ? base.decodeText() : '';
      let desc = f.lookupMaybe(PDFName.of('FontDescriptor'), PDFDict);
      const desc0 = f.lookupMaybe(PDFName.of('DescendantFonts'), PDFArray)?.lookup(0);
      if (!desc && desc0 instanceof PDFDict) desc = desc0.lookupMaybe(PDFName.of('FontDescriptor'), PDFDict);
      const weight = desc?.get(PDFName.of('FontWeight'));
      const flags = desc?.get(PDFName.of('Flags'));
      info = {
        bold:
          /bold|black|heavy|semibold|demibold|extrabold|demi\b|-medi\b|-bd\b|,bd\b|\bbd\b/i.test(baseName) ||
          (weight instanceof PDFNumber && weight.asNumber() >= 600) ||
          (flags instanceof PDFNumber && (flags.asNumber() & (1 << 18)) !== 0),
      };
    }
    cache.set(name, info);
    return info;
  };
}

/** Whether a PDF can be tagged automatically (untagged, readable, with real text). */
export function canAutoTag(doc: PDFDocument): boolean {
  return !doc.isEncrypted && !doc.catalog.has(PDFName.of('StructTreeRoot'));
}
