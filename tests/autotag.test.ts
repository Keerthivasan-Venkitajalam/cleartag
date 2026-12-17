import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { fixAll, titleFromName } from '../src/core/autofix';
import { autoTag, describeDest, findTables, insertAt } from '../src/core/autotag';
import { fieldsOf, prettyName, suggestFieldNames } from '../src/core/forms';
import { announcements } from '../src/core/html';
import { allText, detectLanguage } from '../src/core/lang';
import { buildModel } from '../src/core/model';
import { crc32, zip } from '../src/core/zip';
import { sameDrawing } from './draw';
import { check, fixture, openPdf } from './helpers';

const status = (a: Awaited<ReturnType<typeof check>>, id: string) => a.audit.results.find((r) => r.id === id)?.status;
const enc = (s: string) => new TextEncoder().encode(s);

describe('automatic tagging', () => {
  it('tags an untagged PDF without changing how it looks', async () => {
    const before = await check('untagged.pdf');
    expect(status(before, 'structure-tree')).toBe('fail');
    expect(before.audit.results.find((r) => r.id === 'structure-tree')?.fix).toBe('auto-tag');
    const out = await autoTag(fixture('untagged.pdf'), openPdf);
    expect(await sameDrawing(fixture('untagged.pdf'), out.bytes)).toBe(true);
    const after = await check(out.bytes);
    for (const id of ['structure-tree', 'marked', 'untagged-content', 'orphan-content', 'link-tagged', 'tab-order', 'headings', 'link-contents'])
      expect(status(after, id), id).toBe('pass');
    const roles = after.model.all.map((n) => n.role);
    expect(roles.filter((r) => r === 'H1')).toHaveLength(2);
    expect(roles).toContain('Link');
    // The drawn box is decoration.
    expect(out.summary.artifacts).toBeGreaterThanOrEqual(2);
  });

  it('finds headings, lists, figures, inline links, fields, and running headers and footers', async () => {
    const bytes = fixture('untagged-rich.pdf');
    const out = await autoTag(bytes, openPdf);
    expect(await sameDrawing(bytes, out.bytes)).toBe(true);
    const after = await check(out.bytes);
    for (const id of ['untagged-content', 'orphan-content', 'link-tagged', 'tab-order', 'headings', 'field-tagged', 'structure-nesting'])
      expect(status(after, id), id).toBe('pass');
    const items = announcements(after.model, after.text);
    const said = items.map((i) => `${i.label}: ${i.text}`);
    expect(said).toContain('Heading level 1: Annual Report');
    expect(said).toContain('Heading level 2: 1. Summary');
    expect(said).toContain('Heading level 3: Highlights');
    expect(said).toContain('Heading level 3: 2.1 Parks');
    expect(said.filter((s) => s.startsWith('List, 3 items'))).toHaveLength(2);
    expect(said).toContain('Item: 2. A panel scored each idea for cost and reach.');
    expect(said).toContain('Graphic: ');
    expect(said).toContain('Link: budget.example.org');
    expect(said).toContain('Text field: ');
    // The table: a header row and three rows of three cells.
    expect(said).toContain('Table, 4 rows, 3 columns: ');
    expect(said).toContain('Header (column): Work done');
    expect(said).toContain('Cell: $45,000');
    expect(said).toContain('Text: All work finished before the summer.');
    expect(out.summary.tables).toBe(1);
    // Running header and "Page n of 3" are artifacts, on all three pages.
    expect(out.summary.pagination).toBe(6);
    expect(said.some((s) => s.includes('Annual Report 2026') || s.includes('Page 1 of 3'))).toBe(false);
    const fig = after.model.all.find((n) => n.role === 'Figure');
    expect(fig?.dict.toString()).toContain('/BBox');
  });

  it('refuses tagged files', async () => {
    await expect(autoTag(fixture('writer.pdf'), openPdf)).rejects.toThrow(/already has tags/);
  });

  it('inserts at offsets, closing before opening at the same place', () => {
    const out = insertAt(enc('(a)Tj(b)Tj'), [
      { at: 5, text: ' B ' },
      { at: 5, text: ' EMC ' },
      { at: 0, text: 'A ' },
      { at: 1, to: 2, text: 'x' },
    ]);
    expect(new TextDecoder().decode(out)).toBe('A (x)Tj EMC  B (b)Tj');
  });

  it('describes internal links', async () => {
    const doc = await PDFDocument.create();
    const { PDFName, PDFString } = await import('pdf-lib');
    expect(describeDest(doc, PDFString.of('section.3'))).toBe('Section 3');
    expect(describeDest(doc, PDFName.of('cite.vaswani2017'))).toBe('Reference vaswani2017');
    expect(describeDest(doc, PDFString.of('Hfootnote.2'))).toBe('Footnote 2');
  });
});

describe('form fields', () => {
  it('finds unnamed fields and names them from the label beside them', async () => {
    const a = await check('untagged-rich.pdf');
    expect(status(a, 'field-names')).toBe('fail');
    const fields = fieldsOf(a.model);
    expect(fields.map((f) => [f.name, f.kind])).toEqual([['email_address', 'text']]);
    expect(suggestFieldNames(fields, a.text).get('email_address')).toBe('Your email');
    expect(prettyName('Text1')).toBeUndefined();
    expect(prettyName('form1[0].firstName[0]')).toBe('First name');
    expect(prettyName('date_of_birth')).toBe('Date of birth');
  });
});

describe('language', () => {
  it('detects the language of the text', () => {
    expect(detectLanguage('The council voted on the final list of projects, and the city completed forty of them this year in the east side.')).toBe('en');
    expect(
      detectLanguage('El ayuntamiento aprobó la lista final de proyectos y la ciudad completó cuarenta de ellos este año en el lado este de la ciudad.'),
    ).toBe('es');
    expect(
      detectLanguage(
        'Der Rat hat die endgültige Liste der Projekte beschlossen, und die Stadt hat in diesem Jahr vierzig davon abgeschlossen, auch für die Schulen.',
      ),
    ).toBe('de');
    expect(detectLanguage('இந்த ஆண்டு நகரம் நாற்பது திட்டங்களை முடித்தது, மேலும் பூங்காக்களுக்கான செலவு அதிகரித்தது.')).toBe('ta');
    expect(detectLanguage('今年、市は四十のプロジェクトを完了しました。公園への支出が増えました。')).toBe('ja');
    expect(detectLanguage('short')).toBeUndefined();
  });

  it('reads all the text of a document', async () => {
    const a = await check('untagged-rich.pdf');
    expect(detectLanguage(allText(a.text))).toBe('en');
  });
});

describe('fix everything', () => {
  it('tags, titles and names an untagged file in one go', async () => {
    const r = await fixAll(fixture('untagged-rich.pdf'), 'annual-report.pdf', openPdf, { lang: 'en-US' });
    expect(r.autoTagged).toBe(true);
    expect(r.before.summary.fail).toBeGreaterThan(r.after.summary.fail);
    const failing = r.after.results.filter((c) => c.status === 'fail').map((c) => c.id);
    // What is left needs a person (alt text) or the source file (fonts).
    expect(failing.sort()).toEqual(['figure-alt', 'fonts-embedded']);
    expect(r.after.title).toBe('Annual Report');
    expect(r.after.lang).toBe('en');
    const doc = await PDFDocument.load(r.bytes);
    expect(fieldsOf(buildModel(doc))[0].tu).toBe('Your email');
  });

  it('makes titles from file names', () => {
    expect(titleFromName('budget_report-2026.pdf')).toBe('Budget report 2026');
  });
});

describe('zip', () => {
  it('writes a stored archive with unique names', () => {
    expect(crc32(enc('hello'))).toBe(0x3610a686);
    const z = zip([
      { name: 'a.pdf', data: enc('one') },
      { name: 'a.pdf', data: enc('two') },
    ]);
    const s = new TextDecoder('latin1').decode(z);
    expect(s.startsWith('PK\u0003\u0004')).toBe(true);
    expect(s).toContain('a (2).pdf');
    expect(s.indexOf('PK\u0005\u0006')).toBe(z.length - 22);
  });
});

describe('grids', () => {
  const unit = (target: number, text: string, x: number, y: number, w = text.length * 5.5) => ({
    target,
    text,
    box: { x0: x, y0: y - 2.4, x1: x + w, y1: y + 9.9 },
    size: 11,
    bold: false,
    rotated: false,
  });
  const linesOf = (rows: Array<Array<[string, number]>>) =>
    rows.map((row, r) => {
      const units = row.map(([t, x], c) => unit(r * 10 + c, t, x, 700 - r * 16));
      return {
        units,
        box: units
          .map((u) => u.box)
          .reduce((a, b) => ({ x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) })),
        size: 11,
        rotated: false,
      };
    });

  it('finds a table, a contents page and a list laid out in columns', () => {
    const table = findTables(
      linesOf([
        [
          ['Name', 56],
          ['Role', 200],
          ['Since', 340],
        ],
        [
          ['Ana', 56],
          ['Chair', 200],
          ['2021', 340],
        ],
        [
          ['Ben', 56],
          ['Treasurer', 200],
          ['2023', 340],
        ],
      ]),
    );
    expect(table.map((t) => [t.kind, t.rows.length, t.rows[0].length])).toEqual([['table', 3, 3]]);
    const toc = findTables(
      linesOf([
        [
          ['1.1 Background . . . . . . . . . .', 56],
          ['1', 500],
        ],
        [
          ['1.2 Problem . . . . . . . . . . . .', 56],
          ['3', 500],
        ],
        [
          ['1.3 Approach . . . . . . . . . . . .', 56],
          ['4', 500],
        ],
      ]),
    );
    expect(toc.map((t) => t.kind)).toEqual(['toc']);
    const list = findTables(
      linesOf([
        [
          ['1', 56],
          ['Lock the characters first.', 90],
        ],
        [
          ['2', 56],
          ['Then the locations.', 90],
        ],
        [
          ['3', 56],
          ['Then the props.', 90],
        ],
      ]),
    );
    expect(list.map((t) => t.kind)).toEqual(['list']);
    // Ordinary text with wide word gaps is not a table.
    expect(findTables(linesOf([[['A single line of text', 56]], [['and another one', 56]], [['and a third', 56]]]))).toEqual([]);
  });
});
