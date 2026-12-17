import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { McText } from './model';

// Text per marked-content sequence, and where it sits on the page, read with pdf.js
// (which decodes fonts and encodings properly). Keys are page index and MCID.

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface McInfo {
  text: string;
  box?: Box;
}

export interface PageText {
  /** Text and bounding box (PDF user space) by MCID. */
  byMcid: Map<number, McInfo>;
  /** Text outside any MCID, as lines with font size, for rebuilding untagged pages. */
  loose: Array<{ str: string; x: number; y: number; size: number; eol: boolean }>;
  /** Every visible text run with its box and size, tagged or not (for measuring contrast). */
  runs: TextRun[];
  width: number;
  height: number;
}

export interface TextRun {
  str: string;
  box: Box;
  /** Font size in points (user space units). */
  size: number;
  mcid?: number;
}

export interface TextIndex {
  pages: PageText[];
  get: McText;
}

interface Item {
  str?: string;
  type?: string;
  id?: string;
  transform?: number[];
  width?: number;
  height?: number;
  hasEOL?: boolean;
}

export async function indexText(pdf: PDFDocumentProxy, onPage?: (done: number, total: number) => void): Promise<TextIndex> {
  const pages: PageText[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const view = page.view;
    const content = await page.getTextContent({ includeMarkedContent: true } as never);
    const byMcid = new Map<number, McInfo>();
    const loose: PageText['loose'] = [];
    const runs: TextRun[] = [];
    const stack: Array<number | undefined> = [];
    for (const raw of content.items as Item[]) {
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
      let mcid: number | undefined;
      for (let k = stack.length - 1; k >= 0; k--)
        if (stack[k] !== undefined) {
          mcid = stack[k];
          break;
        }
      const [a, b, c, d, e, f] = raw.transform;
      const size = Math.hypot(c, d) || Math.hypot(a, b);
      if (raw.str.trim() && (raw.width ?? 0) > 0)
        runs.push({ str: raw.str, box: { x0: e, y0: f - size * 0.22, x1: e + (raw.width ?? 0), y1: f + size * 0.9 }, size, mcid });
      if (mcid === undefined) {
        if (raw.str.trim() || raw.hasEOL) loose.push({ str: raw.str, x: e, y: f, size, eol: !!raw.hasEOL });
        continue;
      }
      const info = byMcid.get(mcid) ?? { text: '' };
      info.text += raw.str + (raw.hasEOL ? ' ' : '');
      if (raw.str.trim()) {
        const box = { x0: e, y0: f - size * 0.22, x1: e + (raw.width ?? 0), y1: f + size * 0.9 };
        info.box = info.box
          ? { x0: Math.min(info.box.x0, box.x0), y0: Math.min(info.box.y0, box.y0), x1: Math.max(info.box.x1, box.x1), y1: Math.max(info.box.y1, box.y1) }
          : box;
      }
      byMcid.set(mcid, info);
    }
    for (const v of byMcid.values()) v.text = v.text.replace(/\s+/g, ' ').trim();
    pages.push({ byMcid, loose, runs, width: view[2] - view[0], height: view[3] - view[1] });
    page.cleanup();
    onPage?.(i, pdf.numPages);
  }
  return { pages, get: (page, mcid) => pages[page]?.byMcid.get(mcid)?.text };
}
