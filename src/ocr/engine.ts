// Reads the text on a picture of a page with Tesseract (Apache-2.0), compiled to WebAssembly and
// shipped with the app. This drives the engine's core directly: the usual wrapper around it
// fetches its parts from a CDN by default, and ClearTag never loads anything from elsewhere.
//
// Everything here works on plain grey pixels, so it runs the same in a worker and in the tests.

/** One byte per pixel, 0 is black. */
export interface Grey {
  data: Uint8Array;
  width: number;
  height: number;
}

export interface OcrWord {
  text: string;
  /** How sure the engine is, 0 to 100. */
  confidence: number;
  /** In pixels of the picture that was given, along the line: left, right, and the baseline at both ends. */
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

export interface OcrLine {
  words: OcrWord[];
  /** Height of the type in pixels, from the deepest descender to the tallest ascender. */
  height: number;
  /** How thick its strokes are, as a share of the height: bold type stands out by it. */
  stroke: number;
  /** Block and paragraph it belongs to, counted down the page. */
  block: number;
  paragraph: number;
}

export interface OcrPage {
  lines: OcrLine[];
  /** Areas that look like pictures (left, top, right, bottom), and where they come among the blocks. */
  pictures: Array<{ box: [number, number, number, number]; block: number }>;
  /** How far the page was turned to read it: quarter turns clockwise, and the skew in radians. */
  turns: number;
  skew: number;
  /** Mean confidence of the words, weighted by their length. */
  confidence: number;
}

interface TessApi {
  Init(path: null, langs: string, mode: number): number;
  SetVariable(name: string, value: string): void;
  SetImageFile(exif: number, angle: number): number;
  FindLines(): void;
  GetGradient(): number;
  Recognize(monitor: null): number;
  GetJSONText(): string;
  Clear(): void;
  End(): void;
}

export interface TessModule {
  TessBaseAPI: new () => TessApi;
  FS: { writeFile(path: string, data: Uint8Array): void; unlink(path: string): void };
}

/** Shape of the core's JSON, as far as it is used. */
interface JsonBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
interface JsonResult {
  blocks: Array<{
    /** Tesseract's PolyBlockType. */
    blocktype: number;
    bbox: JsonBox;
    paragraphs?: Array<{
      lines?: Array<{
        baseline: JsonBox & { has_baseline?: boolean };
        rowAttributes?: { rowHeight?: number };
        bbox: JsonBox;
        words?: Array<{ text: string; confidence: number; bbox: JsonBox }>;
      }>;
    }>;
  }>;
}

const LSTM_ONLY = 1;
/** One of Tesseract's kinds of block. */
const VERTICAL_TEXT = 7;
/** Compares each pixel with its surroundings, so shadows and grey paper do not swallow the text. */
const SAUVOLA = '2';
/** A skew below this (about a quarter of a degree) does not hurt, and turning costs sharpness. */
const LEVEL = 0.0044;
/** Below this mean confidence the page may be sideways or upside down. */
const DOUBT = 60;

export class OcrEngine {
  private api: TessApi;

  constructor(
    private module: TessModule,
    languages: Array<{ code: string; data: Uint8Array }>,
    params: Record<string, string> = {},
  ) {
    for (const l of languages) module.FS.writeFile(`./${l.code}.traineddata`, l.data);
    this.api = new module.TessBaseAPI();
    if (this.api.Init(null, languages.map((l) => l.code).join('+'), LSTM_ONLY) === -1) throw new Error('The text recogniser could not start.');
    for (const [k, v] of Object.entries({
      tessedit_pageseg_mode: '3',
      user_defined_dpi: '300',
      thresholding_method: SAUVOLA,
      thresholding_kfactor: '0.25',
      ...params,
    }))
      this.api.SetVariable(k, v);
  }

  /** The text of a page, with every position in the pixels of the picture given. */
  read(given: Grey): OcrPage {
    const image = smoothGrain(evenLight(given));
    let best = this.readTurned(image, 0);
    const plausible = (p: OcrPage) => p.confidence * Math.min(1, p.lines.reduce((n, l) => n + l.words.length, 0) / 8);
    if (plausible(best) < DOUBT)
      for (const turns of [2, 1, 3]) {
        const other = this.readTurned(image, turns);
        // Handwriting reads badly every way up. A page is only turned when that makes it readable.
        if (plausible(other) >= DOUBT && plausible(other) > plausible(best) + 10) best = other;
        if (plausible(best) >= DOUBT + 15) break;
      }
    return best;
  }

  private readTurned(image: Grey, turns: number): OcrPage {
    const upright = quarterTurn(image, turns);
    this.show(upright);
    this.api.FindLines();
    // The engine measures slope with y going up; in pixels it goes down.
    const gradient = -this.api.GetGradient();
    const skew = Number.isFinite(gradient) && Math.abs(gradient) >= LEVEL && Math.abs(gradient) < 0.35 ? gradient : 0;
    const level = skew ? rotate(upright, skew) : upright;
    if (skew) this.show(level);
    this.api.Recognize(null);
    const found = JSON.parse(this.api.GetJSONText()) as JsonResult;
    this.api.Clear();
    this.readMissed(found, level);
    // Back from the straightened picture to the one that was given.
    const back = (x: number, y: number) => unturn(...unrotate(x, y, skew, upright), upright, turns);
    const page = collect(found, back, level);
    this.readSideways(found, level, back, page);
    return { ...page, turns, skew };
  }

  /**
   * The engine passes over marks that stand alone, such as a "7" in its own table cell, and says
   * nothing. Ink the size of a letter that no word covers is read by itself and put in its line.
   */
  private readMissed(found: JsonResult, level: Grey) {
    const lines = (found.blocks ?? []).filter((b) => !isSideways(b)).flatMap((b) => (b.paragraphs ?? []).flatMap((p) => p.lines ?? []));
    const heights = lines.map(rowHeight).sort((a, b) => a - b);
    if (!heights.length) return;
    const usual = heights[heights.length >> 1];
    const words = (found.blocks ?? []).flatMap((b) =>
      isSideways(b) ? [b.bbox] : (b.paragraphs ?? []).flatMap((p) => (p.lines ?? []).flatMap((l) => (l.words ?? []).map((w) => w.bbox))),
    );
    const marks = marksIn(level, [...words, ...picturesIn(level, words)], usual);
    // That many is a drawing, handwriting or a dirty page.
    if (!marks.length || marks.length > MARKS_AT_MOST) return;
    // As a line of its own with little paper around it: 38 of 40 lone digits right, against 28 as a word with more.
    this.api.SetVariable('tessedit_pageseg_mode', '7');
    for (const m of marks) {
      const pad = Math.round(usual * 0.17);
      const [x0, y0] = [Math.max(0, m.x0 - pad), Math.max(0, m.y0 - pad)];
      this.show(crop(level, x0, y0, Math.min(level.width, m.x1 + pad), Math.min(level.height, m.y1 + pad)));
      this.api.Recognize(null);
      const w = (JSON.parse(this.api.GetJSONText()) as JsonResult).blocks
        ?.flatMap((b) => (b.paragraphs ?? []).flatMap((p) => (p.lines ?? []).flatMap((l) => l.words ?? [])))
        .find((x) => /[\p{L}\p{N}]/u.test(x.text));
      this.api.Clear();
      if (!w) continue;
      // One letter has no word around it to confirm it, so a person sees each of these.
      const word = { text: w.text, confidence: Math.min(w.confidence, 75), bbox: m };
      const line = lines.find((l) => {
        const h = rowHeight(l);
        const { baseline: b } = l;
        const slope = b.x1 > b.x0 ? (b.y1 - b.y0) / (b.x1 - b.x0) : 0;
        return Math.abs(m.y1 - (b.y0 + slope * (m.x1 - b.x0))) < h * 0.22 && m.y1 - m.y0 < h * 1.1;
      });
      if (line) line.words = [...(line.words ?? []), word].sort((a, b) => a.bbox.x0 - b.bbox.x0);
      else {
        const alone = { bbox: m, baseline: { x0: m.x0, y0: m.y1, x1: m.x1, y1: m.y1 }, rowAttributes: { rowHeight: usual }, words: [word] };
        found.blocks!.push({ blocktype: 1, bbox: m, paragraphs: [{ lines: [alone] }] } as JsonResult['blocks'][number]);
      }
    }
    this.api.SetVariable('tessedit_pageseg_mode', '3');
  }

  /** Notes printed up or down the margin: each is cut out, turned both ways, and kept the way that reads. */
  private readSideways(found: JsonResult, level: Grey, back: Back, page: Found) {
    const regions = (found.blocks ?? []).flatMap((b, block) => (isSideways(b) ? [{ box: b.bbox, block }] : [])).slice(0, 8);
    if (!regions.length) return;
    this.api.SetVariable('tessedit_pageseg_mode', '6');
    for (const { box, block } of regions) {
      const x0 = Math.max(0, box.x0 - 12);
      const y0 = Math.max(0, box.y0 - 12);
      const cut = crop(level, x0, y0, Math.min(level.width, box.x1 + 12), Math.min(level.height, box.y1 + 12));
      let best: Found | undefined;
      for (const turns of [1, 3]) {
        const upright = quarterTurn(cut, turns);
        this.show(upright);
        this.api.Recognize(null);
        const note = collect(
          JSON.parse(this.api.GetJSONText()) as JsonResult,
          (x, y) => {
            const [cx, cy] = unturn(x, y, upright, turns);
            return back(cx + x0, cy + y0);
          },
          upright,
        );
        this.api.Clear();
        if (note.confidence > (best?.confidence ?? DOUBT)) best = note;
      }
      const after = page.lines.reduce((n, l) => Math.max(n, l.paragraph), 0);
      if (best) page.lines.push(...best.lines.map((l) => ({ ...l, block, paragraph: after + l.paragraph })));
    }
    page.lines.sort((a, b) => a.block - b.block);
    this.api.SetVariable('tessedit_pageseg_mode', '3');
  }

  private show(g: Grey) {
    const head = new TextEncoder().encode(`P5\n${g.width} ${g.height}\n255\n`);
    const file = new Uint8Array(head.length + g.data.length);
    file.set(head);
    file.set(g.data, head.length);
    this.module.FS.writeFile('/input', file);
    if (this.api.SetImageFile(1, 0) === 1) throw new Error('The page picture could not be read.');
    this.module.FS.unlink('/input');
  }

  close() {
    this.api.End();
  }
}

type Back = (x: number, y: number) => [number, number];
type Found = Omit<OcrPage, 'turns' | 'skew'>;

const MARKS_AT_MOST = 40;
const rowHeight = (l: { rowAttributes?: { rowHeight?: number }; bbox: JsonBox }) => l.rowAttributes?.rowHeight || l.bbox.y1 - l.bbox.y0;

/** Letters and digits standing where nothing was read: patches of ink of about their size, joined when close together. */
export function marksIn(image: Grey, covered: JsonBox[], usual: number): JsonBox[] {
  const { width: w, height: h, data } = image;
  const ink = new Uint8Array(w * h);
  for (let i = 0; i < ink.length; i++) ink[i] = data[i] < 150 ? 1 : 0;
  for (const b of covered)
    for (let y = Math.max(0, b.y0 - 4); y < Math.min(h, b.y1 + 4); y++) ink.fill(0, y * w + Math.max(0, b.x0 - 4), y * w + Math.min(w, b.x1 + 4));
  const out: JsonBox[] = [];
  const stack: number[] = [];
  for (let start = 0; start < ink.length; start++) {
    if (!ink[start]) continue;
    ink[start] = 0;
    stack.push(start);
    const b = { x0: w, y0: h, x1: 0, y1: 0 };
    let n = 0;
    while (stack.length) {
      const k = stack.pop()!;
      const x = k % w;
      const y = (k - x) / w;
      n++;
      if (x < b.x0) b.x0 = x;
      if (x >= b.x1) b.x1 = x + 1;
      if (y < b.y0) b.y0 = y;
      if (y >= b.y1) b.y1 = y + 1;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const [nx, ny] = [x + dx, y + dy];
          if (nx >= 0 && ny >= 0 && nx < w && ny < h && ink[ny * w + nx]) {
            ink[ny * w + nx] = 0;
            stack.push(ny * w + nx);
          }
        }
    }
    const [bw, bh] = [b.x1 - b.x0, b.y1 - b.y0];
    // As tall as a digit or a small letter, no wider than an M, and drawn with a stroke: not a speck, a rule or a box.
    if (bh < usual * 0.4 || bh > usual * 1.1 || bw < usual * 0.1 || bw > usual * 1.2 || n < bw * bh * 0.12) continue;
    // At the very edge it is the shadow of the paper.
    if (b.x0 < w * 0.02 || b.x1 > w * 0.98 || b.y0 < h * 0.015 || b.y1 > h * 0.985) continue;
    const beside = out.find((o) => o.y0 < b.y1 && b.y0 < o.y1 && b.x0 - o.x1 < usual * 0.35 && o.x0 - b.x1 < usual * 0.35);
    if (beside)
      Object.assign(beside, { x0: Math.min(beside.x0, b.x0), y0: Math.min(beside.y0, b.y0), x1: Math.max(beside.x1, b.x1), y1: Math.max(beside.y1, b.y1) });
    else out.push(b);
  }
  return out;
}

/** Text the engine took for upright, though its lines run up or down the page. */
function isSideways(b: JsonResult['blocks'][number]): boolean {
  if (b.blocktype === VERTICAL_TEXT) return true;
  const lines = (b.paragraphs ?? []).flatMap((p) => p.lines ?? []);
  const text = lines.flatMap((l) => l.words ?? []).reduce((n, w) => n + w.text.length, 0);
  return text >= 4 && lines.every((l) => l.bbox.y1 - l.bbox.y0 > 2.5 * (l.bbox.x1 - l.bbox.x0));
}

/** Lines and words from the engine's result, without the noise it makes of stains and rules. */
export function collect(found: JsonResult, back: Back, image: Grey): Found {
  const lines: OcrLine[] = [];
  const textBoxes: JsonBox[] = [];
  const blockBoxes: Array<JsonBox | undefined> = (found.blocks ?? []).map((b) => (isSideways(b) ? undefined : b.bbox));
  let paragraph = 0;
  let weight = 0;
  let sum = 0;
  for (const [block, b] of (found.blocks ?? []).entries()) {
    if (isSideways(b)) {
      textBoxes.push(b.bbox);
      continue;
    }
    for (const p of b.paragraphs ?? []) {
      paragraph++;
      for (const l of p.lines ?? []) {
        const { baseline: base, bbox } = l;
        const slope = base.x1 > base.x0 ? (base.y1 - base.y0) / (base.x1 - base.x0) : 0;
        const at = (x: number) => (Number.isFinite(base.y0) && (base.y0 || base.y1) ? base.y0 + slope * (x - base.x0) : bbox.y1);
        const height = rowHeight(l);
        const clear = (l.words ?? []).some((w) => w.confidence >= 75 && /[\p{L}\p{N}]{2}/u.test(w.text));
        const words = (l.words ?? [])
          .map((w, k) => (k === 0 && l.words!.length > 1 && isBullet(w.bbox, at(w.bbox.x0), height, image) ? { ...w, text: '•', confidence: 95 } : w))
          .map((w) => (clear ? withoutRules(w, at((w.bbox.x0 + w.bbox.x1) / 2), height, image) : w))
          .filter((w) => isWord(w.text, w.confidence, clear));
        if (!words.length) continue;
        textBoxes.push(...words.map((w) => w.bbox));
        lines.push({
          block,
          paragraph,
          height,
          stroke:
            strokeWidth(
              image,
              words.map((w) => w.bbox),
              height,
            ) / height,
          words: words.map((w) => {
            const [x0, y0] = back(w.bbox.x0, at(w.bbox.x0));
            const [x1, y1] = back(w.bbox.x1, at(w.bbox.x1));
            const n = [...w.text].length;
            weight += n;
            sum += n * w.confidence;
            return { text: plainText(w.text), confidence: w.confidence, x0, x1, y0, y1 };
          }),
        });
      }
    }
  }
  unglueBullets(lines);
  const pictures = picturesIn(image, textBoxes).map((p) => {
    const [ax, ay] = back(p.x0, p.y0);
    const [bx, by] = back(p.x1, p.y1);
    // It comes before the first text below it in the same column, or after everything above.
    const below = blockBoxes.findIndex((b) => b && b.y0 >= (p.y0 + p.y1) / 2 && b.x0 < p.x1 && b.x1 > p.x0);
    const above = blockBoxes.findLastIndex((b) => b && b.y1 <= (p.y0 + p.y1) / 2);
    return {
      box: [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)] as [number, number, number, number],
      block: below >= 0 ? below - 0.5 : above + 0.5,
    };
  });
  // Labels in a drawing are kept where they read clearly; lines and marks taken for letters are not.
  for (const l of lines)
    l.words = l.words.filter(
      (w) => w.confidence >= 75 || !pictures.some(({ box: b }) => w.x0 + w.x1 > 2 * b[0] && w.x0 + w.x1 < 2 * b[2] && w.y0 > b[1] && w.y0 < b[3]),
    );
  return { lines: lines.filter((l) => l.words.length), pictures, confidence: weight ? sum / weight : 0 };
}

/** Where the ink of an upright stroke begins and ends, followed up and down from inside its letter. */
function strokeAt(b: JsonBox, baseline: number, height: number, image: Grey): { y0: number; y1: number } | undefined {
  const inked = (y: number) => {
    if (y < 0 || y >= image.height) return false;
    for (let x = b.x0; x < b.x1; x++) if (image.data[y * image.width + x] < 170) return true;
    return false;
  };
  const start = Math.round(baseline - height * 0.35);
  if (!inked(start)) return undefined;
  let y0 = start;
  let y1 = start;
  const far = height * 1.5;
  // A row lost to grain does not end the stroke.
  while (start - y0 < far && (inked(y0 - 1) || inked(y0 - 2))) y0--;
  while (y1 - start < far && (inked(y1 + 1) || inked(y1 + 2))) y1++;
  return { y0, y1: y1 + 1 };
}

/** A filled dot at the height of small letters, which the engine reads as whatever comes closest. */
function isBullet(b: JsonBox, baseline: number, height: number, image: Grey): boolean {
  const w = b.x1 - b.x0;
  const h = b.y1 - b.y0;
  const rise = (baseline - (b.y0 + b.y1) / 2) / height;
  if (w > height * 0.45 || h > height * 0.45 || h < height * 0.12 || w < height * 0.12 || w / h > 1.6 || h / w > 1.6 || rise < 0.16 || rise > 0.5) return false;
  let dark = 0;
  for (let y = b.y0; y < b.y1; y++) for (let x = b.x0; x < b.x1; x++) if (image.data[y * image.width + x] < 140) dark++;
  return dark > w * h * 0.5;
}

/**
 * The pictures on a page: patches of ink that are not words, drawings and photos alike. The
 * engine skips them without a word. Rules, frames and tables are told apart by their shape and by
 * how much text they hold.
 */
export function picturesIn(image: Grey, words: JsonBox[]): JsonBox[] {
  const { width: w, height: h, data } = image;
  const T = 16;
  const tw = Math.ceil(w / T);
  const th = Math.ceil(h / T);
  const ink = new Uint8Array(tw * th);
  for (let ty = 0; ty < th; ty++)
    for (let tx = 0; tx < tw; tx++) {
      let n = 0;
      const x1 = Math.min(w, (tx + 1) * T);
      const y1 = Math.min(h, (ty + 1) * T);
      for (let y = ty * T; y < y1; y += 2) for (let x = tx * T; x < x1; x += 2) if (data[y * w + x] < 170) n++;
      if (n >= 3) ink[ty * tw + tx] = 1;
    }
  for (const b of words)
    for (let ty = Math.floor((b.y0 - 6) / T); ty <= Math.floor((b.y1 + 6) / T); ty++)
      for (let tx = Math.floor((b.x0 - 6) / T); tx <= Math.floor((b.x1 + 6) / T); tx++) if (tx >= 0 && ty >= 0 && tx < tw && ty < th) ink[ty * tw + tx] = 0;
  // Patches, joined across gaps of a tile.
  const patches: Array<JsonBox & { tiles: number }> = [];
  const stack: number[] = [];
  for (let start = 0; start < ink.length; start++) {
    if (ink[start] !== 1) continue;
    const p = { x0: tw, y0: th, x1: 0, y1: 0, tiles: 0 };
    ink[start] = 2;
    stack.push(start);
    while (stack.length) {
      const k = stack.pop()!;
      const x = k % tw;
      const y = (k - x) / tw;
      p.tiles++;
      p.x0 = Math.min(p.x0, x);
      p.y0 = Math.min(p.y0, y);
      p.x1 = Math.max(p.x1, x + 1);
      p.y1 = Math.max(p.y1, y + 1);
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= tw || ny >= th || ink[ny * tw + nx] !== 1) continue;
          ink[ny * tw + nx] = 2;
          stack.push(ny * tw + nx);
        }
    }
    patches.push(p);
  }
  const area = (b: JsonBox) => (b.x1 - b.x0) * (b.y1 - b.y0);
  const middleIn = (b: JsonBox, box: JsonBox) => b.x0 + b.x1 > 2 * box.x0 && b.x0 + b.x1 < 2 * box.x1 && b.y0 + b.y1 > 2 * box.y0 && b.y0 + b.y1 < 2 * box.y1;
  const wordy = (box: JsonBox) => {
    const inside = words.filter((b) => middleIn(b, box));
    // A table, or a frame around the page (the dark edge a scanner leaves is one too).
    return inside.reduce((n, b) => n + area(b), 0) > area(box) * 0.12 || (area(box) > w * h * 0.7 && inside.length > 12);
  };
  const out: JsonBox[] = [];
  for (const p of patches) {
    const box = { x0: p.x0 * T, y0: p.y0 * T, x1: Math.min(w, p.x1 * T), y1: Math.min(h, p.y1 * T) };
    const speck = box.x1 - box.x0 < w * 0.02 || box.y1 - box.y0 < w * 0.02;
    if (!speck && p.tiles >= (p.x1 - p.x0) * (p.y1 - p.y0) * 0.08 && !wordy(box)) out.push(box);
  }
  // Parts of one drawing (the bars of a chart) lie close together with no text between them.
  const near = w * 0.035;
  for (let i = 0; i < out.length; i++)
    for (let j = i + 1; j < out.length; j++) {
      const a = out[i];
      const b = out[j];
      if (a.x0 > b.x1 + near || b.x0 > a.x1 + near || a.y0 > b.y1 + near || b.y0 > a.y1 + near) continue;
      const both = { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
      if (wordy(both)) continue;
      out[i] = both;
      out.splice(j, 1);
      i = -1;
      break;
    }
  return out.filter((b) => b.x1 - b.x0 >= w * 0.05 && b.y1 - b.y0 >= w * 0.04 && area(b) >= w * h * 0.01);
}

/**
 * A stroke read as "|" that is no taller than a digit and stands on the line is nearly always a
 * one, so it is kept as a doubtful one. A bracket that nothing closes is the rule of a table cell.
 */
function withoutRules<W extends { text: string; confidence: number; bbox: JsonBox }>(w: W, baseline: number, height: number, image: Grey): W {
  if (/^[|¦]$/.test(w.text)) {
    // The engine gives such a mark the box of the whole row, so its ends are looked up in the picture.
    const stroke = strokeAt(w.bbox, baseline, height, image);
    return stroke && Math.abs(stroke.y1 - baseline) < height * 0.15 && stroke.y1 - stroke.y0 > height * 0.4 && stroke.y1 - stroke.y0 < height * 0.95
      ? { ...w, text: '1', confidence: 40 }
      : w;
  }
  const text = w.text.replace(/^([«»•·°¢*]?)[[|](?=[\p{L}\p{N}][^\]]*$)/u, '$1');
  return text === w.text ? w : { ...w, text };
}

/**
 * Specks and lines come out as lone marks the engine itself does not believe in. In a line that
 * reads clearly, a word it does not believe in is still a word: a person can check it, and only
 * knows to if it is there.
 */
function isWord(text: string, confidence: number, clear: boolean): boolean {
  if (!text.trim() || /^[|¦\s]+$/.test(text)) return false;
  if (clear && /[\p{L}\p{N}]{2}/u.test(text)) return true;
  if (/[\p{L}\p{N}]/u.test(text)) return confidence >= ([...text].length > 1 ? 15 : 30);
  return confidence >= 60;
}

const LIGATURES: Record<string, string> = { ﬀ: 'ff', ﬁ: 'fi', ﬂ: 'fl', ﬃ: 'ffi', ﬄ: 'ffl' };
const plainText = (t: string) =>
  t
    .trim()
    .normalize('NFC')
    .replace(/[ﬀﬁﬂﬃﬄ]/g, (c) => LIGATURES[c])
    // "1." and "1:" with a plain stroke for a one.
    .replace(/^\|(?=[.:)])/, '1');

/** A bullet read as part of the word after it. An asterisk alone may be a footnote, so it takes two lines of them. */
const GLUED = /^[«»•·°¢*](?=[\p{L}\d])/u;

function unglueBullets(lines: OcrLine[]): void {
  const counts = new Map<number, number>();
  for (const l of lines) if (GLUED.test(l.words[0].text)) counts.set(l.block, (counts.get(l.block) ?? 0) + 1);
  for (const l of lines) {
    const w = l.words[0];
    if ((counts.get(l.block) ?? 0) < 2 || !GLUED.test(w.text)) continue;
    const share = 1 / [...w.text].length;
    const x = w.x0 + (w.x1 - w.x0) * share;
    const y = w.y0 + (w.y1 - w.y0) * share;
    l.words.splice(0, 1, { ...w, text: '•', x1: x, y1: y }, { ...w, text: w.text.slice(1), x0: x, y0: y });
  }
}

/** Mean thickness of the upright strokes in some words: the dark runs along each row of pixels. */
export function strokeWidth(image: Grey, boxes: JsonBox[], height: number): number {
  const { data, width } = image;
  let runs = 0;
  let ink = 0;
  for (const b of boxes) {
    const x0 = Math.max(0, b.x0);
    const x1 = Math.min(width, b.x1);
    const y0 = Math.max(0, b.y0);
    const y1 = Math.min(image.height, b.y1);
    let dark = 255;
    let light = 0;
    for (let y = y0; y < y1; y++)
      for (let k = y * width + x0; k < y * width + x1; k++) {
        if (data[k] < dark) dark = data[k];
        if (data[k] > light) light = data[k];
      }
    if (light - dark < 40) continue;
    // Pixels at the edge of a stroke count by how dark they are, which measures finer than whole pixels.
    const share = (v: number) => (light - v) / (light - dark);
    for (let y = y0; y < y1; y++) {
      let run = 0;
      let peak = 0;
      for (let x = x0; x <= x1; x++) {
        const s = x < x1 ? share(data[y * width + x]) : 0;
        if (s > 0.2) {
          run += s;
          if (s > peak) peak = s;
        } else if (run) {
          // Bars and serifs run along the row: only what is as narrow as an upright stroke counts.
          if (peak > 0.6 && run < height * 0.35) {
            ink += run;
            runs++;
          }
          run = 0;
          peak = 0;
        }
      }
    }
  }
  return runs ? ink / runs : 0;
}

// ---------- lighting ----------

const TILE = 24;

/**
 * Evens out shadows, yellowed paper and uneven light: every pixel is measured against the paper
 * around it. Dark areas that are part of the page (photos, bars) stay dark.
 */
export function evenLight(g: Grey): Grey {
  const { width: w, height: h, data } = g;
  const tw = Math.max(1, Math.ceil(w / TILE));
  const th = Math.max(1, Math.ceil(h / TILE));
  // The paper in each tile: the level that one pixel in eight is lighter than.
  let paper = new Float32Array(tw * th);
  const counts = new Uint32Array(256);
  for (let ty = 0; ty < th; ty++)
    for (let tx = 0; tx < tw; tx++) {
      counts.fill(0);
      let n = 0;
      for (let y = ty * TILE; y < Math.min(h, (ty + 1) * TILE); y += 2)
        for (let x = tx * TILE; x < Math.min(w, (tx + 1) * TILE); x += 2) {
          counts[data[y * w + x]]++;
          n++;
        }
      let left = n / 8;
      let v = 255;
      for (; v > 0; v--) {
        left -= counts[v];
        if (left <= 0) break;
      }
      paper[ty * tw + tx] = v;
    }
  const sorted = [...paper].sort((a, b) => a - b);
  const usual = sorted[Math.floor(sorted.length * 0.6)];
  if (usual < 40) return g;
  // Tiles full of ink borrow from their neighbours, then everything is smoothed.
  const around = (src: Float32Array, pick: (values: number[]) => number) => {
    const out = new Float32Array(src.length);
    for (let y = 0; y < th; y++)
      for (let x = 0; x < tw; x++) {
        const near: number[] = [];
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) near.push(src[Math.min(th - 1, Math.max(0, y + dy)) * tw + Math.min(tw - 1, Math.max(0, x + dx))]);
        out[y * tw + x] = pick(near);
      }
    return out;
  };
  const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
  paper = around(
    around(
      around(paper, (v) => Math.max(...v)),
      mean,
    ),
    mean,
  );
  const floor = usual * 0.6;
  const out = new Uint8Array(data.length);
  const column = Float32Array.from({ length: w }, (_, x) => Math.min(tw - 1.001, Math.max(0, x / TILE - 0.5)));
  for (let y = 0, k = 0; y < h; y++) {
    const v = Math.min(th - 1.001, Math.max(0, y / TILE - 0.5));
    const iy = v | 0;
    const fy = v - iy;
    const row = iy * tw;
    const below = Math.min(th - 1, iy + 1) * tw;
    for (let x = 0; x < w; x++, k++) {
      const u = column[x];
      const ix = u | 0;
      const fx = u - ix;
      const right = Math.min(tw - 1, ix + 1);
      const p = (paper[row + ix] * (1 - fx) + paper[row + right] * fx) * (1 - fy) + (paper[below + ix] * (1 - fx) + paper[below + right] * fx) * fy;
      const level = (data[k] * 245) / (p > floor ? p : floor);
      out[k] = level > 255 ? 255 : level;
    }
  }
  return { data: out, width: w, height: h };
}

/** How uneven the paper itself is: the usual step between neighbouring pixels where nothing is printed. */
export function grainOf(g: Grey): number {
  const { data, width: w, height: h } = g;
  const steps = new Uint32Array(256);
  let n = 0;
  for (let y = 4; y < h - 4; y += 5)
    for (let x = 4; x < w - 4; x += 5) {
      const k = y * w + x;
      if (data[k] < 200 || data[k + 2] < 200 || data[k + 2 * w] < 200) continue;
      steps[Math.abs(2 * data[k] - data[k + 2] - data[k + 2 * w]) >> 1]++;
      n++;
    }
  let half = n / 2;
  for (let v = 0; v < 256; v++) {
    half -= steps[v];
    if (half <= 0) return v;
  }
  return 0;
}

/** Measured on test scans: clean ones are at 0 or 1, and more than this much blur loses thin strokes. */
const GRAINY = 2;
const SOFT = 0.8;

/** Softens the grain of a poor scan. A clean one is left as sharp as it is. */
export function smoothGrain(g: Grey): Grey {
  if (grainOf(g) < GRAINY) return g;
  const { data, width: w, height: h } = g;
  const reach = Math.ceil(SOFT * 2.5);
  const kernel = Array.from({ length: 2 * reach + 1 }, (_, i) => Math.exp(-((i - reach) ** 2) / (2 * SOFT * SOFT)));
  const sum = kernel.reduce((a, b) => a + b, 0);
  const rows = new Float32Array(data.length);
  const out = new Uint8Array(data.length);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let v = 0;
      for (let i = -reach; i <= reach; i++) v += kernel[i + reach] * data[y * w + (x + i < 0 ? 0 : x + i >= w ? w - 1 : x + i)];
      rows[y * w + x] = v / sum;
    }
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let v = 0;
      for (let i = -reach; i <= reach; i++) v += kernel[i + reach] * rows[(y + i < 0 ? 0 : y + i >= h ? h - 1 : y + i) * w + x];
      out[y * w + x] = v / sum;
    }
  return { data: out, width: w, height: h };
}

// ---------- turning ----------

function crop(g: Grey, x0: number, y0: number, x1: number, y1: number): Grey {
  const width = x1 - x0;
  const height = y1 - y0;
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) data.set(g.data.subarray((y0 + y) * g.width + x0, (y0 + y) * g.width + x1), y * width);
  return { data, width, height };
}

/** The picture after `turns` quarter turns clockwise. */
export function quarterTurn(g: Grey, turns: number): Grey {
  const t = ((turns % 4) + 4) % 4;
  if (!t) return g;
  const { width: w, height: h, data } = g;
  const out = new Uint8Array(data.length);
  if (t === 2) {
    for (let i = 0, j = data.length - 1; j >= 0; i++, j--) out[i] = data[j];
    return { data: out, width: w, height: h };
  }
  // The new picture is h wide and w high.
  for (let y = 0; y < w; y++) for (let x = 0; x < h; x++) out[y * h + x] = t === 1 ? data[(h - 1 - x) * w + y] : data[x * w + (w - 1 - y)];
  return { data: out, width: h, height: w };
}

/** Where a point of the turned picture is in the original. `turned` is the size after turning. */
export function unturn(x: number, y: number, turned: { width: number; height: number }, turns: number): [number, number] {
  const t = ((turns % 4) + 4) % 4;
  if (t === 1) return [y, turned.width - x];
  if (t === 2) return [turned.width - x, turned.height - y];
  if (t === 3) return [turned.height - y, x];
  return [x, y];
}

/**
 * Levels lines that climb or fall by `angle`: turns the picture about its middle, the same size.
 * What comes in at the corners continues the paper: white there would be an edge to the engine.
 */
export function rotate(g: Grey, angle: number): Grey {
  const { width: w, height: h, data } = g;
  const out = new Uint8Array(data.length);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const cx = w / 2;
  const cy = h / 2;
  for (let y = 0; y < h; y++) {
    let sx = cos * -cx - sin * (y - cy) + cx;
    let sy = sin * -cx + cos * (y - cy) + cy;
    for (let x = 0, k = y * w; x < w; x++, k++, sx += cos, sy += sin) {
      const px = sx < 0 ? 0 : sx > w - 1.001 ? w - 1.001 : sx;
      const py = sy < 0 ? 0 : sy > h - 1.001 ? h - 1.001 : sy;
      const ix = px | 0;
      const iy = py | 0;
      const fx = px - ix;
      const fy = py - iy;
      const i = iy * w + ix;
      out[k] = (data[i] * (1 - fx) + data[i + 1] * fx) * (1 - fy) + (data[i + w] * (1 - fx) + data[i + w + 1] * fx) * fy;
    }
  }
  return { data: out, width: w, height: h };
}

/** Where a point of the levelled picture is in the one before it was turned. */
export function unrotate(x: number, y: number, angle: number, size: { width: number; height: number }): [number, number] {
  if (!angle) return [x, y];
  const cx = size.width / 2;
  const cy = size.height / 2;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return [cos * (x - cx) - sin * (y - cy) + cx, sin * (x - cx) + cos * (y - cy) + cy];
}
