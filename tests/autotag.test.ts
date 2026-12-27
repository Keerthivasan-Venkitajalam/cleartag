import { PDFDocument, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { fixAll, titleFromName } from '../src/core/autofix';
import { analyze } from '../src/core/analyze';
import { autoTag, describeDest, findTables, insertAt } from '../src/core/autotag';
import { fieldsOf, prettyName, suggestFieldNames } from '../src/core/forms';
import { announcements } from '../src/core/html';
import { allText, detectLanguage } from '../src/core/lang';
import { buildModel } from '../src/core/model';
import { disorder, layoutOrder } from '../src/core/order';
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

describe('titles in bold', () => {
  /** A page of text at given places; `b` lines are bold. */
  const page = async (lines: Array<[x: number, y: number, size: number, text: string, b?: 'b']>) => {
    const doc = await PDFDocument.create();
    const [plain, bold] = [await doc.embedFont(StandardFonts.Helvetica), await doc.embedFont(StandardFonts.HelveticaBold)];
    const p = doc.addPage([612, 792]);
    for (const [x, y, size, text, b] of lines) p.drawText(text, { x, y, size, font: b ? bold : plain });
    const { bytes, summary } = await autoTag(await doc.save(), openPdf);
    const a = await analyze(bytes, openPdf);
    return { a, summary, said: announcements(a.model, a.text).map((i) => `${i.label}: ${i.text}`) };
  };
  const text = 'Plain text that runs on for a while and fills the line it is set in, as text does.';

  it('are headings when set a little larger than the text, close above it', async () => {
    const { said } = await page([
      [60, 700, 20, 'A Guide to Visits'],
      [60, 660, 10, text],
      [60, 647, 10, text],
      [60, 620, 11.3, 'After the visit', 'b'],
      [60, 607, 10, text],
      [60, 594, 10, text],
      [60, 560, 10, '1. Introduction', 'b'],
      [60, 547, 10, text],
      [60, 534, 10, text],
      // Paragraphs enough for bold to stand out on the page.
      ...[500, 460, 420, 380].flatMap(
        (y): Array<[number, number, number, string]> => [
          [60, y, 10, text],
          [60, y - 13, 10, text],
        ],
      ),
    ]);
    expect(said).toContain('Heading level 2: After the visit');
    expect(said).toContain('Heading level 2: 1. Introduction');
  });

  it('are not the header row of a table', async () => {
    const { said } = await page([
      [60, 700, 20, 'A Guide to Visits'],
      [60, 660, 10, text],
      [60, 647, 10, text],
      [60, 610, 10, 'Owner', 'b'],
      [140, 610, 10, 'Task', 'b'],
      [220, 610, 10, 'Status', 'b'],
      [60, 597, 10, text],
      [60, 584, 10, text],
      [60, 540, 10, text],
      [60, 500, 10, text],
      [60, 460, 10, text],
    ]);
    expect(said.filter((t) => t.startsWith('Heading'))).toEqual(['Heading level 1: A Guide to Visits']);
  });

  it('skip no level in the order the page is read in, whatever order it was drawn in', async () => {
    const half = 'Text in a column of its own, about this wide.';
    const column = (x: number, y: number): Array<[number, number, number, string]> => [0, 13, 26].map((d) => [x, y - d, 10, half]);
    const { a, summary } = await page([
      [60, 740, 24, 'A Title over Both Columns of the Page'],
      // The right column is drawn first, with the larger heading.
      [330, 690, 17, 'A larger section'],
      ...column(330, 665),
      [330, 600, 13, 'A smaller one'],
      ...column(330, 580),
      [60, 690, 13, 'A small section'],
      ...column(60, 665),
      ...column(60, 600),
    ]);
    expect(summary.reordered).toBe(1);
    expect(status(a, 'headings')).toBe('pass');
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
  type Cells = Array<Array<[string, number, number?]>>;
  const linesOf = (rows: Cells) =>
    rows.map((row, r) => {
      const units = row.map(([t, x, w], c) => unit(r * 10 + c, t, x, 700 - r * 16, w));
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
    // A heading over two columns spans them; words beside numbers make the first column row headers.
    const spannedRows: Cells = [
      [
        ['Fund', 56],
        ['Spending (millions)', 220, 180],
      ],
      [
        ['2025', 220],
        ['2026', 340],
      ],
      [
        ['Parks', 56],
        ['12.5', 220],
        ['14.1', 340],
      ],
      [
        ['Roads', 56],
        ['30.2', 220],
        ['28.9', 340],
      ],
      [
        ['Schools', 56],
        ['41.0', 220],
        ['44.3', 340],
      ],
    ];
    const spanned = findTables(linesOf(spannedRows));
    expect(spanned.map((t) => [t.kind, t.rows.length, t.headerColumn])).toEqual([['table', 5, true]]);
    expect(spanned[0].spans[0]).toEqual([1, 2, 0]);
    expect(spanned[0].spans[2]).toEqual([1, 1, 1]);
    // Ordinary text with wide word gaps is not a table.
    expect(findTables(linesOf([[['A single line of text', 56]], [['and another one', 56]], [['and a third', 56]]]))).toEqual([]);
  });
});

describe('reading order from the layout', () => {
  it('reads a page whose columns are drawn out of order by its layout', async () => {
    const bytes = fixture('columns.pdf');
    const out = await autoTag(bytes, openPdf);
    expect(await sameDrawing(bytes, out.bytes)).toBe(true);
    expect(out.summary.reordered).toBe(1);
    const a = await check(out.bytes);
    const said = announcements(a.model, a.text).map((i) => i.text.split(':')[0]);
    expect(said).toEqual(['Newsletter', 'Left one', 'Left two', 'Left three', 'Right one', 'Right two', 'Right three']);
  });

  it('keeps a drawing order that is already right', async () => {
    const out = await autoTag(fixture('untagged-rich.pdf'), openPdf);
    expect(out.summary.reordered).toBe(0);
  });

  it('orders boxes column by column, with full-width parts in place', () => {
    const b = (x0: number, y1: number, x1: number, h = 30) => ({ x0, y0: y1 - h, x1, y1 });
    // Title, two columns of two blocks each, a full-width footnote; given in a mixed-up order.
    const boxes = [b(300, 600, 540), b(50, 700, 540), b(50, 600, 280), b(50, 100, 540), b(300, 500, 540), b(50, 500, 280)];
    expect(layoutOrder(boxes)).toEqual([1, 2, 5, 0, 4, 3]);
    expect(disorder([0, 1, 2, 3])).toBe(0);
    expect(disorder([3, 2, 1, 0])).toBe(1);
  });
});
