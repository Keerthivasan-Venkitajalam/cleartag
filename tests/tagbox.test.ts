import { PDFDocument, rgb } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { autoTag } from '../src/core/autotag';
import { applyFixes } from '../src/core/fixes';
import { announcements } from '../src/core/html';
import { buildModel, nodeKey } from '../src/core/model';
import { findUntagged, piecesIn, tagAreas } from '../src/core/tagbox';
import { sameDrawing } from './draw';
import { check, fixture, openPdf } from './helpers';

const status = (a: Awaited<ReturnType<typeof check>>, id: string) => a.audit.results.find((r) => r.id === id);

/** A tagged PDF with a line of text and a rule drawn on afterwards, outside the tags. */
async function partlyTagged() {
  const tagged = (await autoTag(fixture('untagged.pdf'), openPdf)).bytes;
  const doc = await PDFDocument.load(tagged);
  const page = doc.getPages()[0];
  page.drawText('Footnote added later', { x: 56, y: 100, size: 10 });
  page.drawLine({ start: { x: 56, y: 90 }, end: { x: 300, y: 90 }, thickness: 1, color: rgb(0.5, 0.5, 0.5) });
  return doc.save({ useObjectStreams: false });
}

describe('tagging by hand', () => {
  it('finds the untagged pieces with their positions', async () => {
    const bytes = await partlyTagged();
    const a = await check(bytes);
    expect(status(a, 'untagged-content')?.status).toBe('fail');
    expect(status(a, 'untagged-content')?.fix).toBe('decorations');
    const pieces = await findUntagged(bytes, openPdf);
    const text = pieces[0].filter((p) => p.kind === 'text');
    expect(text.map((p) => p.text)).toEqual(['Footnote added later']);
    expect(pieces[0].filter((p) => p.kind === 'path')).toHaveLength(1);
    expect(piecesIn(pieces[0], { x0: 50, y0: 95, x1: 300, y1: 115 }).map((p) => p.kind)).toEqual(['text']);
  });

  it('tags a drawn area, and marks the rest as decoration, without changing the page', async () => {
    const bytes = await partlyTagged();
    const first = await check(bytes);
    const after = first.model.all.find((n) => n.role === 'P');
    const area = await tagAreas(
      bytes,
      [{ page: 0, rect: { x0: 50, y0: 95, x1: 300, y1: 115 }, role: 'Note', after: after && nodeKey(first.model, after) }],
      openPdf,
    );
    expect(area.tagged).toBe(1);
    const doc = await PDFDocument.load(area.bytes);
    const fixed = await applyFixes(buildModel(doc), { fixes: new Set(['decorations']) });
    expect(fixed.applied.join()).toMatch(/1 untagged line, fill or shading marked as decoration/);
    expect(await sameDrawing(bytes, fixed.bytes)).toBe(true);
    const a = await check(fixed.bytes);
    for (const id of ['untagged-content', 'orphan-content']) expect(status(a, id)?.status, id).toBe('pass');
    const said = announcements(a.model, a.text).map((i) => `${i.label}: ${i.text}`);
    // Placed after the first paragraph, as asked.
    const at = said.indexOf('Note: Footnote added later');
    expect(at).toBeGreaterThan(0);
    expect(said[at - 1]).toMatch(/^Text: /);
  });

  it('turns a tagged element into decoration', async () => {
    const bytes = (await autoTag(fixture('untagged-rich.pdf'), openPdf)).bytes;
    const before = await check(bytes);
    const heading = before.model.all.find((n) => n.role === 'H2')!;
    const doc = await PDFDocument.load(bytes);
    const model = buildModel(doc);
    const fixed = await applyFixes(model, { fixes: new Set(), edits: new Map([[nodeKey(before.model, heading), { artifact: true }]]) });
    expect(fixed.applied).toContain('1 element marked as decoration');
    expect(await sameDrawing(bytes, fixed.bytes)).toBe(true);
    const a = await check(fixed.bytes);
    for (const id of ['untagged-content', 'orphan-content']) expect(status(a, id)?.status, id).toBe('pass');
    expect(a.model.all.filter((n) => n.role === 'H2').length).toBe(before.model.all.filter((n) => n.role === 'H2').length - 1);
  });

  it('groups sibling elements into a list or a table', async () => {
    const bytes = (await autoTag(fixture('untagged-rich.pdf'), openPdf)).bytes;
    const before = await check(bytes);
    const top = before.model.all.filter((n) => n.role === 'P' && n.parent === before.model.all[0]).slice(0, 4);
    expect(top).toHaveLength(4);
    const keys = top.map((n) => nodeKey(before.model, n));
    const asList = await applyFixes(buildModel(await PDFDocument.load(bytes)), { fixes: new Set(), groups: [{ kind: 'list', keys: keys.slice(0, 3) }] });
    expect(asList.applied).toContain('1 list made by hand');
    const a = await check(asList.bytes);
    for (const id of ['orphan-content', 'structure-nesting']) expect(status(a, id)?.status, id).toBe('pass');
    const said = announcements(a.model, a.text).map((i) => i.label);
    const lists = (labels: string[]) => labels.filter((l) => l === 'List, 3 items').length;
    expect(lists(said)).toBe(lists(announcements(before.model, before.text).map((i) => i.label)) + 1);
    const asTable = await applyFixes(buildModel(await PDFDocument.load(bytes)), { fixes: new Set(), groups: [{ kind: 'table', keys, columns: 2 }] });
    expect(asTable.applied).toContain('1 table made by hand');
    const t = await check(asTable.bytes);
    for (const id of ['orphan-content', 'structure-nesting', 'table-headers']) expect(status(t, id)?.status ?? 'pass', id).toBe('pass');
    expect(announcements(t.model, t.text).some((i) => i.label === 'Table, 2 rows, 2 columns')).toBe(true);
    expect(await sameDrawing(bytes, asTable.bytes)).toBe(true);
  });
});
