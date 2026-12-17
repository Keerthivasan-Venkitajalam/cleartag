import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { acrHtml, conformance, featuresOf } from '../src/core/acr';
import { batchRow, errorRow, sortRows, toCsv } from '../src/core/batch';
import { audit } from '../src/core/checks';
import { NO_RESOURCES, type Resources, scanContent } from '../src/core/content';
import { type ContrastSummary, contrastRatio, estimate, type RGB, required } from '../src/core/contrast';
import { applyEdits, applyFixes } from '../src/core/fixes';
import { buildModel, nodeKey } from '../src/core/model';
import { check } from './helpers';

const enc = (s: string) => new TextEncoder().encode(s);
const status = (a: Awaited<ReturnType<typeof check>>, id: string) => a.audit.results.find((r) => r.id === id)?.status;

/** A box of pixels: background, with a block of "glyph" pixels and an anti-aliased fringe. */
function glyphs(fg: RGB, bg: RGB, w = 60, h = 20): Uint8ClampedArray {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      // Vertical stems 2 px wide every 6 px, with a half-tone pixel on each side.
      const k = x % 6;
      const t = y > 3 && y < h - 4 ? (k === 2 || k === 3 ? 1 : k === 1 || k === 4 ? 0.5 : 0) : 0;
      for (let c = 0; c < 3; c++) px[o + c] = Math.round(bg[c] + (fg[c] - bg[c]) * t);
      px[o + 3] = 255;
    }
  return px;
}

describe('contrast', () => {
  it('computes WCAG contrast ratios', () => {
    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);
    expect(contrastRatio([0x77, 0x77, 0x77], [255, 255, 255])).toBeCloseTo(4.48, 2);
    expect(contrastRatio([0x59, 0x59, 0x59], [255, 255, 255])).toBeCloseTo(7.0, 1);
    expect(required(11)).toBe(4.5);
    expect(required(18)).toBe(3);
    expect(required(14, true)).toBe(3);
  });

  it('finds text and background colours in rendered pixels, ignoring anti-aliasing', () => {
    const black = estimate(glyphs([0, 0, 0], [255, 255, 255]), 60, 20)!;
    expect(black.ratio).toBeGreaterThan(20);
    expect(black.bgShare).toBeGreaterThan(0.5);
    const faint = estimate(glyphs([0xaa, 0xaa, 0xaa], [255, 255, 255]), 60, 20)!;
    expect(faint.ratio).toBeCloseTo(2.32, 1);
    const inverse = estimate(glyphs([255, 255, 255], [0x1f, 0x2a, 0x44]), 60, 20)!;
    expect(inverse.ratio).toBeGreaterThan(13);
    expect(inverse.bg.map(Math.round)).toEqual([0x1f, 0x2a, 0x44]);
  });

  it('reports measured contrast as a check, and keeps it a review item when not measured', async () => {
    const a = await check('contrast.pdf');
    expect(status(a, 'review-contrast')).toBe('review');
    expect(status(a, 'contrast')).toBeUndefined();
    const measured: ContrastSummary = {
      measured: 4,
      pages: 1,
      pageCount: 1,
      uncertain: 0,
      failing: [
        {
          page: 0,
          text: 'Late work loses ten percent',
          size: 11,
          ratio: 2.32,
          need: 4.5,
          fg: [170, 170, 170],
          bg: [255, 255, 255],
          box: { x0: 0, y0: 0, x1: 1, y1: 1 },
        },
        {
          page: 0,
          text: 'Office hours',
          size: 16,
          ratio: 3.45,
          need: 4.5,
          fg: [138, 138, 138],
          bg: [255, 255, 255],
          box: { x0: 0, y0: 0, x1: 1, y1: 1 },
          boldDependent: true,
        },
      ],
    };
    const r = audit(a.model, a.text?.get, false, { contrast: measured });
    const c = r.results.find((x) => x.id === 'contrast')!;
    expect(c.status).toBe('fail');
    expect(c.count).toBe(1);
    expect(c.detail).toContain('2.32:1');
    expect(c.detail).toContain('#aaaaaa on #ffffff');
    expect(r.results.some((x) => x.id === 'review-contrast')).toBe(false);
    const soft = audit(a.model, a.text?.get, false, { contrast: { ...measured, failing: measured.failing.slice(1) } });
    expect(soft.results.find((x) => x.id === 'contrast')?.status).toBe('warn');
  });
});

describe('image positions', () => {
  const res = (forms: Record<string, Uint8Array> = {}): Resources => ({
    xobject: (n) =>
      n.startsWith('Im') ? { subtype: 'Image' } : forms[n] ? { subtype: 'Form', content: forms[n], resources: res(), matrix: [2, 0, 0, 2, 0, 0] } : undefined,
    propertyMcid: () => undefined,
  });

  it('places images with the transformation matrix and keeps their MCID', () => {
    const s = scanContent(enc('q 100 0 0 50 10 20 cm /Im1 Do Q /Figure <</MCID 4>> BDC q 1 0 0 1 300 400 cm 30 0 0 40 0 0 cm /Im2 Do Q EMC'), res());
    expect(s.imageBoxes).toEqual([
      { x0: 10, y0: 20, x1: 110, y1: 70, mcid: undefined, artifact: false },
      { x0: 300, y0: 400, x1: 330, y1: 440, mcid: 4, artifact: false },
    ]);
  });

  it('applies a form XObject matrix and passes the enclosing MCID into the form', () => {
    const s = scanContent(
      enc('/Figure <</MCID 7>> BDC q 1 0 0 1 50 50 cm /Fm1 Do Q EMC /Artifact BMC /Im9 Do EMC'),
      res({ Fm1: enc('10 0 0 10 0 0 cm /Im3 Do') }),
    );
    expect(s.imageBoxes[0]).toEqual({ x0: 50, y0: 50, x1: 70, y1: 70, mcid: 7, artifact: false });
    expect(s.imageBoxes[1].artifact).toBe(true);
    expect(NO_RESOURCES.xobject('x')).toBeUndefined();
  });

  it('finds the figure in a real tagged PDF', async () => {
    const a = await check('writer.pdf');
    const boxes = a.model.pages.flatMap((p) => p.scan.imageBoxes);
    expect(boxes.length).toBeGreaterThan(0);
    const fig = a.model.all.find((n) => n.role === 'Figure')!;
    const mcids = new Set(fig.mcids.map((m) => m.mcid));
    expect(boxes.some((b) => b.mcid !== undefined && mcids.has(b.mcid) && b.x1 - b.x0 > 10)).toBe(true);
  });
});

describe('tag editor', () => {
  it('retags and reorders elements, keyed so the edit survives saving', async () => {
    const a = await check('writer.pdf');
    const p = a.model.all.find((n) => n.role === 'P' && n.parent && n.parent.kids.indexOf(n) > 0)!;
    const key = nodeKey(a.model, p);
    const parent = p.parent!;
    const before = parent.kids.indexOf(p);
    const doc = await PDFDocument.load(a.bytes, { updateMetadata: false });
    const model = buildModel(doc);
    const result = await applyFixes(model, { fixes: new Set(), edits: new Map([[key, { role: 'H2', move: -1 }]]) });
    expect(result.applied.join(' ')).toContain('retagged by hand');
    expect(result.applied.join(' ')).toContain('moved in the reading order');
    const again = buildModel(await PDFDocument.load(result.bytes, { updateMetadata: false }));
    const node = again.all.find((n) => nodeKey(again, n) === key)!;
    expect(node.role).toBe('H2');
    expect(node.parent!.kids.indexOf(node)).toBe(before - 1);
  });

  it('ignores roles it does not offer and unknown elements', async () => {
    const a = await check('writer.pdf');
    const n = a.model.all.find((x) => x.role === 'P')!;
    expect(applyEdits(a.model, new Map([[nodeKey(a.model, n), { role: 'Script' }]]))).toEqual({ retagged: 0, moved: 0 });
    expect(applyEdits(a.model, new Map([['r999999.0', { role: 'H1' }]]))).toEqual({ retagged: 0, moved: 0 });
  });
});

describe('conformance report', () => {
  it('maps checks onto the 50 WCAG 2.1 A and AA criteria', async () => {
    const a = await check('writer.pdf');
    const f = featuresOf(a.model);
    expect(f).toMatchObject({ media: false, forms: false, links: true, images: true });
    const rows = conformance(a.audit, f);
    expect(rows).toHaveLength(50);
    expect(rows.filter((r) => r.level === 'A')).toHaveLength(30);
    const by = (sc: string) => rows.find((r) => r.sc === sc)!;
    expect(by('1.1.1').conformance).toMatch(/Not Support|Partially/);
    expect(by('1.2.2').conformance).toBe('Not Applicable');
    expect(by('3.3.2').conformance).toBe('Not Applicable');
    expect(by('3.1.1').conformance).toBe('Supports');
    expect(by('1.4.3').conformance).toBe('Not Evaluated');
    const html = acrHtml(a.audit, f, { name: 'writer.pdf' }, '0.2.0');
    expect(html).toContain('Accessibility Conformance Report (draft)');
    expect(html).toContain('<th scope="row"><a href="https://www.w3.org/TR/WCAG21/#contrast-minimum">1.4.3 Contrast (Minimum)</a>');
  });

  it('marks an untagged document as not supporting info and relationships', async () => {
    const a = await check('untagged.pdf');
    const rows = conformance(a.audit, featuresOf(a.model));
    expect(rows.find((r) => r.sc === '1.3.1')?.conformance).toBe('Does Not Support');
  });
});

describe('heading styles', () => {
  it('does not ask for the document title to be a heading when the document has H1s', async () => {
    const a = await check('typst-ua.pdf');
    expect(status(a, 'heading-styles')).not.toBe('fail');
    expect(status(await check('writer.pdf'), 'heading-styles')).toBe('fail');
  });
});

describe('batch triage', () => {
  it('sorts files by the work they need and exports a safe CSV', async () => {
    const untagged = await check('untagged.pdf');
    const writer = await check('writer.pdf');
    const typst = await check('typst-ua.pdf');
    const rows = [
      batchRow('typst.pdf', 1, typst.audit),
      batchRow('=HYPERLINK("x").pdf', 1, writer.audit),
      batchRow('scan.pdf', 1, untagged.audit),
      errorRow('broken.pdf', 3, 'Not a PDF'),
    ];
    // Untagged but with real text: ClearTag can tag it, then a person reviews.
    expect(rows[2].effort).toBe('Needs work');
    expect(['Quick fixes', 'Needs work']).toContain(rows[1].effort);
    expect(sortRows(rows).map((r) => r.name)[0]).toBe('broken.pdf');
    const csv = toCsv(rows);
    expect(csv.startsWith('﻿File,Effort')).toBe(true);
    expect(csv).toContain(`"'=HYPERLINK(""x"").pdf"`);
    expect(csv).not.toMatch(/\n=HYPERLINK/);
  });
});

describe('WCAG 2.2 conformance report', () => {
  it('drops 4.1.1 and adds the six new criteria', async () => {
    const a = await check('writer.pdf');
    const rows = conformance(a.audit, featuresOf(a.model), '2.2');
    expect(rows).toHaveLength(55);
    expect(rows.some((r) => r.sc === '4.1.1')).toBe(false);
    expect(rows.find((r) => r.sc === '2.5.7')?.conformance).toBe('Not Applicable');
    // Ordered by number: 2.4.11 after 2.4.7, before 2.5.1.
    const scs = rows.map((r) => r.sc);
    expect(scs.indexOf('2.4.11')).toBe(scs.indexOf('2.4.7') + 1);
    expect(acrHtml(a.audit, featuresOf(a.model), { name: 'w.pdf' }, '0.4.0', '2.2')).toContain('https://www.w3.org/TR/WCAG22/#');
  });
});
