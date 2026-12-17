import { OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { openPdf } from './helpers';

// Also leave out font-loading dependencies, which pdf.js records wherever a font is first needed.
const MARKED = new Set<number>([OPS.beginMarkedContent, OPS.beginMarkedContentProps, OPS.endMarkedContent, OPS.dependency]);

/** An operation as text, without what pdf.js decides for itself. */
function describe(fn: number, args: unknown): string {
  return `${fn}:${JSON.stringify(args, (key, v) => {
    // The running count of how often a cached image mask has been used so far.
    if (key === 'count') return undefined;
    if (ArrayBuffer.isView(v)) return (v as Uint8Array).length;
    // Its names for loaded fonts (g_d3_f1) and cached image masks (mask_p6_11).
    if (typeof v === 'string') return v.replace(/d\d+_/g, 'd_').replace(/^mask_p\d+_\d+$/, 'mask');
    return v;
  })}`;
}

/**
 * Whether two PDFs draw the same thing: pdf.js's operator lists, page by page, with marked-content
 * operators left out, must be identical (operators and their arguments).
 */
export async function sameDrawing(a: Uint8Array, b: Uint8Array): Promise<true | string> {
  const [pa, pb] = await Promise.all([openPdf(a.slice()), openPdf(b.slice())]);
  try {
    if (pa.numPages !== pb.numPages) return `page count ${pa.numPages} vs ${pb.numPages}`;
    for (let i = 1; i <= pa.numPages; i++) {
      const [la, lb] = await Promise.all([pa.getPage(i).then((p) => p.getOperatorList()), pb.getPage(i).then((p) => p.getOperatorList())]);
      const strip = (l: { fnArray: number[]; argsArray: unknown[] }) => {
        const out: string[] = [];
        l.fnArray.forEach((fn, k) => {
          if (!MARKED.has(fn)) out.push(describe(fn, l.argsArray[k]));
        });
        return out;
      };
      const xa = strip(la);
      const xb = strip(lb);
      for (let k = 0; k < Math.max(xa.length, xb.length); k++)
        if (xa[k] !== xb[k])
          return `page ${i}, operation ${k} of ${xa.length}/${xb.length}:\n  A ${xa
            .slice(k - 2, k + 4)
            .map((x) => x.slice(0, 150))
            .join('\n  A ')}\n  B ${xb
            .slice(k - 2, k + 4)
            .map((x) => x.slice(0, 150))
            .join('\n  B ')}`;
    }
    return true;
  } finally {
    await Promise.all([pa.destroy(), pb.destroy()]);
  }
}
