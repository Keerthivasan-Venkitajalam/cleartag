import type { PDFDocumentProxy } from 'pdfjs-dist';
import { type ContrastRun, type ContrastSummary, estimate, required } from '../core/contrast';
import type { TextIndex } from '../core/text';

// Renders each page off screen and measures every text run against what is actually behind it.

/** Pages measured at most: long documents are sampled from the start. */
export const MAX_CONTRAST_PAGES = 80;
/** Measured ratios this close under the line are treated as passing (anti-aliasing noise). */
const TOLERANCE = 0.05;

export async function measureContrast(
  pdf: PDFDocumentProxy,
  idx: TextIndex,
  onPage?: (done: number, total: number) => void,
  isCancelled: () => boolean = () => false,
  /** Pages (from 0) whose text was read from a scan: their pixels say too little about the ink to fail it. */
  scans: ReadonlySet<number> = new Set(),
): Promise<ContrastSummary | undefined> {
  const total = Math.min(pdf.numPages, MAX_CONTRAST_PAGES);
  const failing: ContrastRun[] = [];
  let measured = 0;
  let uncertain = 0;
  const faintScans = new Set<number>();
  for (let i = 0; i < total; i++) {
    if (isCancelled()) return undefined;
    const runs = idx.pages[i]?.runs ?? [];
    if (!runs.length) {
      onPage?.(i + 1, total);
      continue;
    }
    const page = await pdf.getPage(i + 1);
    const base = page.getViewport({ scale: 1 });
    // About 2 px per point: glyph stems stay solid, and the canvas stays small enough.
    const scale = Math.min(2, 4096 / Math.max(base.width, base.height));
    const viewport = page.getViewport({ scale });
    const w = Math.ceil(viewport.width);
    const h = Math.ceil(viewport.height);
    const canvas =
      typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
    const ctx = canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D | null;
    if (!ctx) return undefined;
    // White paper underneath, as viewers show it.
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    try {
      await page.render({ canvasContext: ctx, canvas: canvas as HTMLCanvasElement, viewport, background: 'rgb(255,255,255)' } as never).promise;
    } catch {
      page.cleanup();
      onPage?.(i + 1, total);
      continue;
    }
    const img = ctx.getImageData(0, 0, w, h);
    for (const run of runs) {
      const [x0, y0, x1, y1] = viewport.convertToViewportRectangle([run.box.x0, run.box.y0, run.box.x1, run.box.y1]);
      const left = Math.max(0, Math.floor(Math.min(x0, x1)));
      const top = Math.max(0, Math.floor(Math.min(y0, y1)));
      const right = Math.min(w, Math.ceil(Math.max(x0, x1)));
      const bottom = Math.min(h, Math.ceil(Math.max(y0, y1)));
      const bw = right - left;
      const bh = bottom - top;
      if (bw < 3 || bh < 3) continue;
      const px = new Uint8ClampedArray(bw * bh * 4);
      for (let row = 0; row < bh; row++) px.set(img.data.subarray(((top + row) * w + left) * 4, ((top + row) * w + right) * 4), row * bw * 4);
      const e = estimate(px, bw, bh);
      // No ink at all: invisible text (an OCR layer under a scan) or text covered by something else.
      if (!e || e.ratio < 1.05) continue;
      if (e.bgShare < 0.35) {
        uncertain++;
        continue;
      }
      measured++;
      const need = required(run.size);
      if (e.ratio < need - TOLERANCE && scans.has(i)) faintScans.add(i);
      else if (e.ratio < need - TOLERANCE) {
        const boldDependent = need === 4.5 && run.size >= 14 && e.ratio >= 3 - TOLERANCE;
        failing.push({ page: i, text: run.str, size: run.size, ratio: e.ratio, need, fg: e.fg, bg: e.bg, box: run.box, boldDependent });
      }
    }
    page.cleanup();
    onPage?.(i + 1, total);
    // Let the page breathe between renders.
    await new Promise((r) => setTimeout(r, 0));
  }
  return { measured, pages: total, pageCount: pdf.numPages, failing, uncertain, faintScans: [...faintScans] };
}
