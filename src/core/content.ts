// A small reader for PDF content streams (ISO 32000-1, 7.8): just enough to tell, for every
// painting operation, whether it sits inside tagged content (a marked-content sequence with an
// MCID) or an artifact, and which MCIDs a page uses. That is what PDF/UA's first and most
// failed requirement is about: all real content tagged, everything else marked as artifact.

export type Token = (
  | { kind: 'num'; value: number }
  | { kind: 'name'; value: string }
  | { kind: 'str' }
  | { kind: 'op'; value: string }
  | { kind: 'arrayStart' }
  | { kind: 'arrayEnd' }
  | { kind: 'dictStart' }
  | { kind: 'dictEnd' }
  | { kind: 'bool' }
  | { kind: 'null' }
) & {
  /** Byte offsets of the token in the stream: [start, end). */
  start: number;
  end: number;
};

type Bare = Token extends infer T ? (T extends Token ? Omit<T, 'start' | 'end'> : never) : never;

const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

/** Tokens of a content stream. Inline image data (BI … ID … EI) is one 'op' token "BI" spanning it all. */
export function* tokenize(data: Uint8Array): Generator<Token> {
  let i = 0;
  const n = data.length;
  const at = (t: Bare, start: number) => ({ ...t, start, end: i }) as Token;
  while (i < n) {
    const c = data[i];
    const s0 = i;
    if (WS.has(c)) {
      i++;
      continue;
    }
    if (c === 0x25) {
      // % comment to end of line
      while (i < n && data[i] !== 0x0a && data[i] !== 0x0d) i++;
      continue;
    }
    if (c === 0x2f) {
      // /Name
      let j = i + 1;
      while (j < n && !WS.has(data[j]) && !DELIM.has(data[j])) j++;
      const value = decodeName(data, i + 1, j);
      i = j;
      yield at({ kind: 'name', value }, s0);
      continue;
    }
    if (c === 0x28) {
      // (literal string) with nesting and escapes
      let depth = 1;
      i++;
      while (i < n && depth > 0) {
        const d = data[i];
        if (d === 0x5c) i += 2;
        else {
          if (d === 0x28) depth++;
          else if (d === 0x29) depth--;
          i++;
        }
      }
      i = Math.min(i, n);
      yield at({ kind: 'str' }, s0);
      continue;
    }
    if (c === 0x3c) {
      if (data[i + 1] === 0x3c) {
        i += 2;
        yield at({ kind: 'dictStart' }, s0);
        continue;
      }
      // <hex string>
      while (i < n && data[i] !== 0x3e) i++;
      i = Math.min(i + 1, n);
      yield at({ kind: 'str' }, s0);
      continue;
    }
    if (c === 0x3e) {
      i += data[i + 1] === 0x3e ? 2 : 1;
      yield at({ kind: 'dictEnd' }, s0);
      continue;
    }
    if (c === 0x5b) {
      i++;
      yield at({ kind: 'arrayStart' }, s0);
      continue;
    }
    if (c === 0x5d) {
      i++;
      yield at({ kind: 'arrayEnd' }, s0);
      continue;
    }
    if (c === 0x7b || c === 0x7d) {
      i++;
      continue;
    }
    // number or operator/keyword
    let j = i;
    while (j < n && !WS.has(data[j]) && !DELIM.has(data[j])) j++;
    if (j === i) {
      i++;
      continue;
    }
    const word = latin1(data, i, j);
    i = j;
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) {
      yield at({ kind: 'num', value: Number(word) }, s0);
    } else if (word === 'true' || word === 'false') {
      yield at({ kind: 'bool' }, s0);
    } else if (word === 'null') {
      yield at({ kind: 'null' }, s0);
    } else if (word === 'BI') {
      // Inline image: skip the dictionary and the binary data up to a whitespace-delimited EI.
      i = findInlineImageData(data, i);
      yield at({ kind: 'op', value: 'BI' }, s0);
    } else {
      yield at({ kind: 'op', value: word }, s0);
    }
  }
}

function findInlineImageData(data: Uint8Array, from: number): number {
  const n = data.length;
  let i = from;
  // find "ID" keyword
  while (i < n - 1) {
    if (data[i] === 0x49 && data[i + 1] === 0x44 && (i === 0 || WS.has(data[i - 1])) && (i + 2 >= n || WS.has(data[i + 2]))) {
      i += 3;
      break;
    }
    i++;
  }
  // find whitespace EI whitespace
  while (i < n - 1) {
    if (WS.has(data[i]) && data[i + 1] === 0x45 && data[i + 2] === 0x49 && (i + 3 >= n || WS.has(data[i + 3]))) return i + 3;
    i++;
  }
  return n;
}

function latin1(data: Uint8Array, from: number, to: number): string {
  let s = '';
  for (let k = from; k < to; k++) s += String.fromCharCode(data[k]);
  return s;
}

function decodeName(data: Uint8Array, from: number, to: number): string {
  return latin1(data, from, to).replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)));
}

/** Operators that put marks on the page. */
const PAINT = new Set(['Tj', 'TJ', "'", '"', 'S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'sh', 'BI']);

export interface ContentScan {
  /** Painting operations outside any tagged sequence or artifact. */
  untagged: number;
  /** Of which text-showing operations. */
  untaggedText: number;
  /** Painting operations inside artifacts. */
  artifacts: number;
  /** Painting operations inside tagged content. */
  tagged: number;
  /** Text-showing operations anywhere. */
  textOps: number;
  /** Images drawn (XObject images and inline images). */
  images: number;
  /** MCIDs used on this page (or in this form). */
  mcids: Set<number>;
  /** MCIDs whose sequence actually draws something (empty BDC…EMC pairs are harmless). */
  painted: Set<number>;
  /** Where each image is drawn (user space), and the tagged sequence it belongs to. */
  imageBoxes: ImageBox[];
}

/** An image's bounding box on the page, in PDF user space. */
export interface ImageBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  mcid?: number;
  artifact: boolean;
}

/** A PDF transformation matrix [a b c d e f]. */
export type Matrix = [number, number, number, number, number, number];
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** m1 × m2: apply m1 first, then m2 (PDF's row-vector convention). */
export function multiply(m1: Matrix, m2: Matrix): Matrix {
  const [a, b, c, d, e, f] = m1;
  const [A, B, C, D, E, F] = m2;
  return [a * A + b * C, a * B + b * D, c * A + d * C, c * B + d * D, e * A + f * C + E, e * B + f * D + F];
}

/** The unit square under a matrix: where an image lands. */
export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Operators that build a path, and those that paint one. */
export const CONSTRUCT = new Set(['m', 'l', 'c', 'v', 'y', 're', 'h']);
export const PAINT_PATH = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*']);

export const intersect = (a: Rect, b: Rect): Rect => ({
  x0: Math.max(a.x0, b.x0),
  y0: Math.max(a.y0, b.y0),
  x1: Math.min(a.x1, b.x1),
  y1: Math.min(a.y1, b.y1),
});

export function unitBox(m: Matrix): Rect {
  const pts = [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
  ].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

export interface XObjectInfo {
  subtype: 'Image' | 'Form' | 'Other';
  /** Decoded content of a form XObject. */
  content?: Uint8Array;
  /** This form's own resources. */
  resources?: Resources;
  /** The form's /Matrix. */
  matrix?: Matrix;
}

/** Resource lookups for a content stream. */
export interface Resources {
  xobject(name: string): XObjectInfo | undefined;
  /** The MCID of a named property list (`/Span /MC0 BDC`), if it has one. */
  propertyMcid(name: string): number | undefined;
}

export const NO_RESOURCES: Resources = { xobject: () => undefined, propertyMcid: () => undefined };

export function emptyScan(): ContentScan {
  return { untagged: 0, untaggedText: 0, artifacts: 0, tagged: 0, textOps: 0, images: 0, mcids: new Set(), painted: new Set(), imageBoxes: [] };
}

/**
 * Scans a content stream. `resolve` looks up XObjects by resource name, so form XObjects are
 * followed (their content counts as painted where the form is drawn) and images are counted.
 */
export function scanContent(
  data: Uint8Array,
  res: Resources = NO_RESOURCES,
  scan: ContentScan = emptyScan(),
  inherited: 'none' | 'tagged' | 'artifact' = 'none',
  depth = 0,
  ctm0: Matrix = IDENTITY,
  inheritedMcid?: number,
  clip0?: Rect,
): ContentScan {
  // The current transformation matrix, saved and restored with q / Q.
  let ctm = ctm0;
  // The rectangle drawing is clipped to, when it is one: a picture shows only what lies inside.
  let clip = clip0;
  const saved: Array<{ ctm: Matrix; clip?: Rect }> = [];
  let rects: Rect[] = [];
  let onlyRects = true;
  let clipping = false;
  const endPath = () => {
    if (clipping && onlyRects && rects.length === 1) clip = clip ? intersect(clip, rects[0]) : rects[0];
    rects = [];
    onlyRects = true;
    clipping = false;
  };
  const mcidNow = () => {
    for (let k = ids.length - 1; k >= 0; k--) if (ids[k] !== undefined) return ids[k];
    return inheritedMcid;
  };
  const image = () => {
    const s = state();
    scan.imageBoxes.push({
      ...(clip ? intersect(unitBox(ctm), clip) : unitBox(ctm)),
      mcid: s === 'tagged' ? mcidNow() : undefined,
      artifact: s === 'artifact',
    });
  };
  // Each entry: what the sequence makes its content.
  const stack: Array<'none' | 'tagged' | 'artifact'> = [];
  const ids: Array<number | undefined> = [];
  const operands: Token[] = [];
  const state = () => {
    for (let k = stack.length - 1; k >= 0; k--) if (stack[k] !== 'none') return stack[k];
    return inherited;
  };
  const count = (text: boolean) => {
    const s = state();
    if (s === 'tagged') {
      scan.tagged++;
      for (let k = ids.length - 1; k >= 0; k--)
        if (ids[k] !== undefined) {
          scan.painted.add(ids[k]!);
          break;
        }
    } else if (s === 'artifact') scan.artifacts++;
    else {
      scan.untagged++;
      if (text) scan.untaggedText++;
    }
  };

  for (const t of tokenize(data)) {
    if (t.kind !== 'op') {
      operands.push(t);
      continue;
    }
    const op = t.value;
    if (op === 'q') saved.push({ ctm, clip });
    else if (op === 'Q') {
      const st = saved.pop();
      if (st) ({ ctm, clip } = st);
    } else if (op === 'cm') {
      const m = operands.filter((o) => o.kind === 'num').map((o) => (o as { value: number }).value);
      if (m.length === 6) ctm = multiply(m as Matrix, ctm);
    } else if (op === 'BMC') {
      const tag = lastName(operands);
      stack.push(tag === 'Artifact' ? 'artifact' : 'none');
      ids.push(undefined);
    } else if (op === 'BDC') {
      const tag = firstName(operands);
      const props = secondName(operands);
      const mcid = mcidOf(operands) ?? (props ? res.propertyMcid(props) : undefined);
      if (tag === 'Artifact') stack.push('artifact');
      else if (mcid !== undefined) {
        scan.mcids.add(mcid);
        stack.push('tagged');
      } else stack.push('none');
      ids.push(tag === 'Artifact' ? undefined : mcid);
    } else if (op === 'EMC') {
      stack.pop();
      ids.pop();
    } else if (PAINT.has(op)) {
      const text = op === 'Tj' || op === 'TJ' || op === "'" || op === '"';
      if (text) scan.textOps++;
      if (op === 'BI') {
        scan.images++;
        image();
      }
      count(text);
    } else if (op === 'Do') {
      const name = lastName(operands);
      const x = name ? res.xobject(name) : undefined;
      if (x?.subtype === 'Image') {
        scan.images++;
        image();
        count(false);
      } else if (x?.subtype === 'Form' && x.content && depth < 8) {
        scanContent(x.content, x.resources ?? NO_RESOURCES, scan, state(), depth + 1, multiply(x.matrix ?? IDENTITY, ctm), mcidNow(), clip);
      } else if (x) count(false);
    } else if (CONSTRUCT.has(op)) {
      const [x, y, w, h] = operands.map((o) => (o.kind === 'num' ? o.value : Number.NaN));
      if (op === 're' && Number.isFinite(x + y + w + h)) rects.push(unitBox(multiply([w, 0, 0, h, x, y], ctm)));
      else onlyRects = false;
    } else if (op === 'W' || op === 'W*') clipping = true;
    if (op === 'n' || PAINT_PATH.has(op)) endPath();
    operands.length = 0;
  }
  return scan;
}

function lastName(ops: Token[]): string | undefined {
  for (let k = ops.length - 1; k >= 0; k--) {
    const t = ops[k];
    if (t.kind === 'name') return t.value;
  }
  return undefined;
}

function secondName(ops: Token[]): string | undefined {
  let seen = 0;
  for (const t of ops) if (t.kind === 'name' && ++seen === 2) return t.value;
  return undefined;
}

function firstName(ops: Token[]): string | undefined {
  for (const t of ops) if (t.kind === 'name') return t.value;
  return undefined;
}

/** The MCID in an inline property list: `/Tag << /MCID 3 >> BDC`. (A named property list can't carry one we can see.) */
function mcidOf(ops: Token[]): number | undefined {
  for (let k = 0; k < ops.length - 1; k++) {
    const t = ops[k];
    const next = ops[k + 1];
    if (t.kind === 'name' && t.value === 'MCID' && next.kind === 'num') return next.value;
  }
  return undefined;
}
