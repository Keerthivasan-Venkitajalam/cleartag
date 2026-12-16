import { PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { analyze } from '../src/core/analyze';
import type { FixId } from '../src/core/checks';
import { NO_RESOURCES, type Resources, scanContent } from '../src/core/content';
import { applyFixes } from '../src/core/fixes';
import { announcements, toHtml } from '../src/core/html';
import { buildModel, type StructNode } from '../src/core/model';
import { reportHtml } from '../src/core/report';
import { check, fixture, openPdf } from './helpers';

const enc = (s: string) => new TextEncoder().encode(s);
const status = (a: Awaited<ReturnType<typeof check>>, id: string) => a.audit.results.find((r) => r.id === id)?.status;

describe('content streams', () => {
  it('separates tagged content, artifacts and untagged drawing', () => {
    const s = scanContent(
      enc(`/P <</MCID 0>> BDC BT /F1 12 Tf (Hello) Tj ET EMC
/Artifact BMC 0 0 m 100 0 l S EMC
BT (stray) Tj ET
0 0 10 10 re f`),
    );
    expect([...s.mcids]).toEqual([0]);
    expect(s.tagged).toBe(1);
    expect(s.artifacts).toBe(1);
    expect(s.untagged).toBe(2);
    expect(s.untaggedText).toBe(1);
  });

  it('reads MCIDs from named property lists and follows form XObjects', () => {
    const form: Resources = { xobject: () => undefined, propertyMcid: () => undefined };
    const res: Resources = {
      xobject: (n) => (n === 'Fm1' ? { subtype: 'Form', content: enc('BT (in form) Tj ET'), resources: form } : n === 'Im1' ? { subtype: 'Image' } : undefined),
      propertyMcid: (n) => (n === 'MC0' ? 7 : undefined),
    };
    const s = scanContent(enc('/Span /MC0 BDC /Fm1 Do EMC /Im1 Do'), res);
    expect([...s.mcids]).toEqual([7]);
    expect(s.tagged).toBe(1); // the form's text, drawn inside tagged content
    expect(s.untagged).toBe(1); // the image outside
    expect(s.images).toBe(1);
  });

  it('skips inline image data and strings with operator-like bytes', () => {
    const s = scanContent(enc('BT (a \\) EMC BDC) Tj ET BI /W 2 /H 1 /BPC 8 /CS /G ID \x00EMC\xff EI Q'), NO_RESOURCES);
    expect(s.textOps).toBe(1);
    expect(s.images).toBe(1);
    expect(s.untagged).toBe(2);
  });
});

describe('real-world structure', () => {
  it('reads marked content that spans content streams, and ignores empty sequences', async () => {
    // Like the IRS W-9: the page content is split across streams mid-sequence, and some
    // sequences are empty (BDC EMC) and referenced by no tag.
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([300, 200]);
    page.drawText('', { font, size: 1 }); // registers the font as /F1-ish resource
    const fontName = page.node.Resources()!.lookup(PDFName.of('Font'), PDFDict).keys()[0].decodeText();
    const s1 = doc.context.stream(`/P <</MCID 0>> BDC BT /${fontName} 12 Tf 20 100 Td (Split across streams) Tj`);
    const s2 = doc.context.stream('ET EMC /Span <</MCID 1>> BDC EMC');
    page.node.set(PDFName.of('Contents'), doc.context.obj([doc.context.register(s1), doc.context.register(s2)]));
    const p = doc.context.obj({ Type: 'StructElem', S: 'P', Pg: page.ref, K: 0 });
    const pRef = doc.context.register(p);
    const root = doc.context.obj({ Type: 'StructTreeRoot', K: [pRef] });
    p.set(PDFName.of('P'), doc.context.register(root));
    doc.catalog.set(PDFName.of('StructTreeRoot'), p.get(PDFName.of('P'))!);
    doc.catalog.set(PDFName.of('MarkInfo'), doc.context.obj({ Marked: true }));
    const a = await check(await doc.save({ useObjectStreams: false }));
    expect(status(a, 'untagged-content')).toBe('pass');
    expect(status(a, 'orphan-content')).toBe('pass');
    expect(a.text?.get(0, 0)).toBe('Split across streams');
  });
});

describe('checks', () => {
  it('finds what is missing in an untagged PDF', async () => {
    const a = await check('untagged.pdf');
    expect(a.audit.tagged).toBe(false);
    for (const id of ['structure-tree', 'title', 'language', 'display-title', 'link-contents', 'tab-order', 'fonts-embedded'])
      expect(status(a, id), id).toBe('fail');
    expect(a.audit.results.some((r) => r.id === 'untagged-content')).toBe(false);
  });

  it('finds the planted problems in a LibreOffice export', async () => {
    const a = await check('writer.pdf');
    expect(status(a, 'headings')).toBe('fail');
    expect(status(a, 'heading-styles')).toBe('fail'); // LibreOffice maps its "Heading 1" style to P
    expect(status(a, 'figure-alt')).toBe('fail');
    expect(status(a, 'link-contents')).toBe('fail');
    expect(status(a, 'untagged-content')).toBe('pass');
    expect(status(a, 'structure-nesting')).toBe('pass');
    expect(a.audit.title).toBe('Course Syllabus: Statistics 101');
  });

  it('passes a PDF/UA-tagged Typst document on structure', async () => {
    const a = await check('typst-ua.pdf');
    for (const id of ['untagged-content', 'orphan-content', 'role-map', 'headings', 'figure-alt', 'formula-alt', 'structure-nesting', 'link-tagged'])
      expect(status(a, id), id).toBe('pass');
    // Its figures carry file names as alt text, which the quality check catches.
    expect(status(a, 'figure-alt-quality')).toBe('warn');
  });

  it('always lists what a person must review, never as passed', async () => {
    const a = await check('writer.pdf');
    const review = a.audit.results.filter((r) => r.status === 'review');
    expect(review.map((r) => r.id)).toContain('review-reading-order');
    expect(review.length).toBeGreaterThanOrEqual(5);
  });
});

async function fix(name: string, fixes: FixId[], extra: { alts?: (all: StructNode[]) => Map<StructNode, string>; title?: string; lang?: string } = {}) {
  const before = await check(name);
  const doc = await PDFDocument.load(fixture(name), { updateMetadata: false });
  const model = buildModel(doc);
  const result = await applyFixes(model, {
    fixes: new Set(fixes),
    title: extra.title ?? before.audit.title ?? 'A title',
    lang: extra.lang ?? 'en-US',
    alts: extra.alts?.(model.all),
    mcText: before.text?.get,
  });
  const after = await analyze(result.bytes, openPdf);
  return { before, after, result };
}

describe('fixes', () => {
  it('repairs metadata, links and tab order of an untagged PDF without changing its pages', async () => {
    const { before, after, result } = await fix('untagged.pdf', ['title', 'language', 'display-title', 'xmp', 'link-contents', 'tab-order'], {
      title: 'Quarterly Budget Report',
    });
    for (const id of ['title', 'language', 'display-title', 'xmp', 'link-contents', 'tab-order']) expect(status(after, id), id).toBe('pass');
    expect(status(after, 'structure-tree')).toBe('fail'); // honest: tags can not be invented here
    expect(after.audit.title).toBe('Quarterly Budget Report');
    expect(result.applied.length).toBeGreaterThanOrEqual(4);
    // Same pages, same text.
    expect(after.model.pages.length).toBe(before.model.pages.length);
    expect(after.text?.pages[0].loose.map((l) => l.str).join('')).toBe(before.text?.pages[0].loose.map((l) => l.str).join(''));
    const link = after.model.pages[0].annots[0];
    expect(link.toString()).toContain('Link');
  });

  it('fixes headings, alt text and links of a tagged PDF, and then may declare PDF/UA', async () => {
    const { after } = await fix('writer.pdf', ['heading-styles', 'headings', 'link-contents', 'figure-alt', 'xmp', 'title', 'language', 'pdfua-id'], {
      alts: (all) => new Map(all.filter((n) => n.role === 'Figure').map((n) => [n, 'Campus map with the library at the centre'])),
    });
    for (const id of ['headings', 'figure-alt', 'link-contents', 'pdfua-id', 'title', 'language']) expect(status(after, id), id).toBe('pass');
    expect(after.audit.results.some((r) => r.id === 'heading-styles')).toBe(false);
    expect(after.audit.summary.fail).toBe(0);
    const headings = after.model.all.filter((n) => /^H\d$/.test(n.role)).map((n) => n.role);
    expect(headings).toEqual(['H1', 'H2', 'H2']);
    // Marked content still maps to the same text.
    const h1 = after.model.all.find((n) => n.role === 'H1')!;
    expect(after.text?.get(h1.mcids[0].page!, h1.mcids[0].mcid)).toBe('Statistics 101 Syllabus');
  });

  it('adds Scope to header cells and bookmarks from headings', async () => {
    const { after } = await fix('typst-ua.pdf', ['th-scope', 'display-title', 'bookmarks', 'title']);
    expect(status(after, 'display-title')).toBe('pass');
    expect(after.model.all.filter((n) => n.role === 'TH').every((n) => n.scope)).toBe(true);
    const outlines = after.model.catalog.lookup((await import('pdf-lib')).PDFName.of('Outlines'));
    expect(outlines?.toString()).toContain('/First');
  });
});

describe('screen reader view and HTML', () => {
  it('announces headings, tables, lists and graphics in reading order', async () => {
    const a = await check('writer.pdf');
    const items = announcements(a.model, a.text);
    const labels = items.map((i) => i.label);
    // The title is tagged "Heading 1" but mapped to P: a screen reader reads it as plain text.
    expect(labels[0]).toBe('Text');
    expect(items[0].text).toBe('Statistics 101 Syllabus');
    expect(items.find((i) => i.text === 'Grading')?.label).toBe('Heading level 3');
    expect(labels).toContain('Table, 4 rows, 2 columns');
    expect(labels).toContain('List, 3 items');
    const graphic = items.find((i) => i.label === 'Graphic');
    expect(graphic?.problem).toBeTruthy();
    expect(items.find((i) => i.label === 'Link')?.text).toContain('course page');
  });

  it('exports semantic HTML from tags, and rebuilds untagged pages from layout', async () => {
    const tagged = await check('writer.pdf');
    const html = toHtml(tagged.model, tagged.text, { title: 'Syllabus', lang: 'en' });
    expect(html).toMatch(/<h3>Grading<\/h3>/);
    expect(html).toMatch(/<th[^>]*>Component<\/th>/);
    expect(html).toMatch(/<li>Describing data<\/li>/);
    expect(html).toContain('href="https://example.edu/stats101"');
    const untagged = await check('untagged.pdf');
    const rebuilt = toHtml(untagged.model, untagged.text, { title: 'Budget' });
    expect(rebuilt).toMatch(/<h1>Quarterly Budget Report<\/h1>/);
    expect(rebuilt).toContain('Spending rose by four percent');
    expect(rebuilt).toContain('rebuilt from the page layout');
  });

  it('writes a report that separates automated checks from human review', async () => {
    const a = await check('writer.pdf');
    const html = reportHtml(a.audit, { name: 'writer.pdf', size: 51448 }, '0.1.0');
    expect(html).toContain('Needs a person');
    expect(html).toContain('Matterhorn 14-002');
    expect(html).toContain('does not by itself make a document accessible');
  });
});
