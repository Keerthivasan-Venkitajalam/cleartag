// Text contrast (WCAG 2.1 SC 1.4.3), measured from the rendered page rather than guessed from
// the PDF's color operators: what matters is what ends up on screen, after transparency,
// blend modes, images behind text and overprint. Rendering happens in the browser; this file is
// the pure part (color math and estimating text and background colors from pixels), so it can
// be tested without one.

export type RGB = [number, number, number];

/** Relative luminance (WCAG 2.x definition, sRGB). */
export function luminance([r, g, b]: RGB): number {
  const ch = (v: number) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}

/** Contrast ratio between two colors, 1 to 21. */
export function contrastRatio(a: RGB, b: RGB): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export interface Estimate {
  fg: RGB;
  bg: RGB;
  ratio: number;
  /** Share of the box covered by the background color: low means a busy background (image, gradient). */
  bgShare: number;
}

/**
 * Text and background colors in a box of RGBA pixels (canvas ImageData layout).
 * The background is the most common color. The text color is taken from the pixels that differ
 * most from it, ignoring the softest anti-aliased edges, so thin strokes are not mistaken for
 * low contrast and a few stray pixels are not mistaken for text.
 */
export function estimate(px: Uint8ClampedArray | Uint8Array, width: number, height: number): Estimate | undefined {
  const n = width * height;
  if (n < 16) return undefined;
  // Background: the most common color, quantised to 4 bits per channel, then averaged exactly.
  const counts = new Map<number, { n: number; r: number; g: number; b: number }>();
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    if (px[o + 3] < 128) continue;
    const key = ((px[o] >> 4) << 8) | ((px[o + 1] >> 4) << 4) | (px[o + 2] >> 4);
    const c = counts.get(key);
    if (c) {
      c.n++;
      c.r += px[o];
      c.g += px[o + 1];
      c.b += px[o + 2];
    } else counts.set(key, { n: 1, r: px[o], g: px[o + 1], b: px[o + 2] });
  }
  let top: { n: number; r: number; g: number; b: number } | undefined;
  for (const c of counts.values()) if (!top || c.n > top.n) top = c;
  if (!top) return undefined;
  const bg: RGB = [top.r / top.n, top.g / top.n, top.b / top.n];
  const lbg = luminance(bg);

  // Ink: pixels clearly different from the background.
  const ink: Array<{ c: number; o: number }> = [];
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    if (px[o + 3] < 128) continue;
    const l = luminance([px[o], px[o + 1], px[o + 2]]);
    const c = (Math.max(l, lbg) + 0.05) / (Math.min(l, lbg) + 0.05);
    if (c > 1.1) ink.push({ c, o });
  }
  // Too little ink to be text (an empty box, or text drawn in the background color).
  if (ink.length < Math.max(4, n * 0.01)) {
    if (ink.length === 0) return { fg: bg, bg, ratio: 1, bgShare: top.n / n };
    return undefined;
  }
  // The glyph cores: the top quarter of ink pixels by contrast (anti-aliasing fades the rest).
  ink.sort((a, b) => b.c - a.c);
  const core = ink.slice(0, Math.max(2, Math.ceil(ink.length * 0.25)));
  let r = 0;
  let g = 0;
  let b = 0;
  for (const { o } of core) {
    r += px[o];
    g += px[o + 1];
    b += px[o + 2];
  }
  const fg: RGB = [r / core.length, g / core.length, b / core.length];
  return { fg, bg, ratio: contrastRatio(fg, bg), bgShare: top.n / n };
}

/** WCAG 1.4.3 thresholds. Large text is 18 pt, or 14 pt bold (we can not always tell bold). */
export function required(sizePt: number, bold = false): number {
  return sizePt >= 18 || (bold && sizePt >= 14) ? 3 : 4.5;
}

export interface ContrastRun {
  page: number;
  text: string;
  size: number;
  ratio: number;
  need: number;
  fg: RGB;
  bg: RGB;
  box: { x0: number; y0: number; x1: number; y1: number };
  /** Between 3:1 and 4.5:1 at 14–18 pt: passes only if the text is bold. */
  boldDependent?: boolean;
}

export interface ContrastSummary {
  measured: number;
  /** Pages measured (all of them, unless the document is very long). */
  pages: number;
  pageCount: number;
  failing: ContrastRun[];
  /** Runs on a busy background where the estimate is unreliable. */
  uncertain: number;
  /** Pages (from 0) with recognised text whose print looks faint. Blur and grain do that to black ink too. */
  faintScans?: number[];
}

export const hex = (c: RGB) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
