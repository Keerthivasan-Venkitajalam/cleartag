import { PDFBool, PDFDict, PDFName, PDFNumber } from 'pdf-lib';
import { type ContrastSummary, hex } from './contrast';
import { fieldsOf, KIND_LABEL } from './forms';
import { type McText, type Model, nodeText, type PageInfo, type StructNode, text, xmpOf } from './model';
import { ocrPages } from './ocr';

// The checks. Each one tests a PDF/UA-1 requirement that software can decide (the Matterhorn
// Protocol 1.1 lists them by checkpoint) or a WCAG 2.1 success criterion, and says plainly
// whether it passed. What only a person can judge (is the alt text right, is the reading order
// sensible) is listed separately as "needs review", never counted as passed.

export type Status = 'pass' | 'fail' | 'warn' | 'review' | 'na';

export type FixId =
  | 'title'
  | 'language'
  | 'display-title'
  | 'mark-tagged'
  | 'xmp'
  | 'headings'
  | 'heading-styles'
  | 'th-scope'
  | 'link-contents'
  | 'tab-order'
  | 'bookmarks'
  | 'figure-alt'
  | 'pdfua-id'
  | 'auto-tag'
  | 'field-names'
  | 'decorations';

export interface CheckResult {
  id: string;
  title: string;
  status: Status;
  /** What was found, in a sentence. */
  detail: string;
  /** Why it matters / what to do. */
  help: string;
  /** Matterhorn Protocol checkpoint (and failure condition when exact), e.g. "06-003". */
  matterhorn?: string;
  wcag?: string[];
  pages?: number[];
  /** Structure elements concerned (for jumping to them). */
  nodes?: StructNode[];
  /** A fix ClearTag can apply. */
  fix?: FixId;
  count?: number;
}

export interface Audit {
  results: CheckResult[];
  summary: { pass: number; fail: number; warn: number; review: number };
  tagged: boolean;
  pageCount: number;
  /** Structure elements by standard role, for the overview. */
  roles: Record<string, number>;
  title?: string;
  lang?: string;
  encrypted: boolean;
}

const BCP47 = /^[a-zA-Z]{2,3}(-[a-zA-Z]{4})?(-([a-zA-Z]{2}|\d{3}))?(-[a-zA-Z\d]{5,8}|-\d[a-zA-Z\d]{3})*$/;
const PLACEHOLDER_ALT =
  /^(image|img|picture|photo|graphic|figure|logo|icon|untitled|alt|alternative text|chart)\s*\d*$|\.(png|jpe?g|gif|bmp|tiff?|svg|webp|emf|wmf)$|^(img|dsc|image|screenshot|scan)[\s_-]?\d+/i;

export interface AuditExtras {
  /** Contrast measured from rendered pages (only in a browser). */
  contrast?: ContrastSummary;
}

export function audit(model: Model, _mcText?: McText, encrypted = false, extras: AuditExtras = {}): Audit {
  const r: CheckResult[] = [];
  const add = (c: CheckResult) => r.push(c);
  const { catalog, all, pages } = model;
  const tagged = !!model.structRoot;
  const pagesWith = (pred: (i: number) => boolean) => pages.filter((p) => pred(p.index)).map((p) => p.index + 1);

  if (encrypted) {
    add({
      id: 'encrypted',
      title: 'Not encrypted against assistive technology',
      status: 'fail',
      detail: 'The PDF is encrypted, so its content and tags cannot be read here.',
      help: 'Save an unencrypted copy (or one that allows content extraction for accessibility) and check that.',
      matterhorn: '26',
    });
    return finish(r, model, undefined, undefined, true);
  }

  // ---- Checkpoint 01: real content tagged ----
  const markInfo = catalog.lookupMaybe(PDFName.of('MarkInfo'), PDFDict);
  const marked = markInfo?.get(PDFName.of('Marked'));
  const isMarked = marked instanceof PDFBool && marked.asBoolean();
  add({
    id: 'structure-tree',
    title: 'Document is tagged',
    status: tagged ? 'pass' : 'fail',
    detail: tagged
      ? `Structure tree with ${all.length} elements.`
      : 'There is no structure tree: screen readers get no headings, lists, tables or reading order.',
    help: tagged
      ? 'Tags give screen readers headings, lists, tables and the reading order.'
      : 'ClearTag can add tags on this computer from the layout: headings from type size and weight, lists, figures, links and form fields, with headers, footers and decorations marked as artifacts. Review the result. Re-exporting from the source with tagging on is still the best fix.',
    matterhorn: '01',
    wcag: ['1.3.1'],
    fix: tagged || encrypted ? undefined : 'auto-tag',
  });
  add({
    id: 'marked',
    title: 'Marked as a tagged PDF',
    status: isMarked ? 'pass' : 'fail',
    detail: isMarked
      ? 'MarkInfo /Marked is true.'
      : tagged
        ? 'The document has tags, but MarkInfo /Marked is not set to true.'
        : 'MarkInfo /Marked is missing.',
    help: 'Readers use this flag to decide whether to trust the tags.',
    matterhorn: '01',
    fix: tagged && !isMarked ? 'mark-tagged' : undefined,
  });
  const suspects = markInfo?.get(PDFName.of('Suspects'));
  if (suspects instanceof PDFBool && suspects.asBoolean())
    add({
      id: 'suspects',
      title: 'Tags are not marked as suspect',
      status: 'fail',
      detail: 'MarkInfo /Suspects is true: the producer was not sure its tags are right.',
      help: 'Review the tags, then clear the flag.',
      matterhorn: '01',
      fix: 'mark-tagged',
    });

  const untaggedPages = pagesWith((i) => pages[i].scan.untagged > 0);
  const untaggedOps = pages.reduce((s, p) => s + p.scan.untagged, 0);
  if (tagged)
    add({
      id: 'untagged-content',
      title: 'All content is tagged or marked as artifact',
      status: untaggedOps ? 'fail' : 'pass',
      detail: untaggedOps
        ? `${untaggedOps} drawing operation${untaggedOps > 1 ? 's are' : ' is'} neither tagged nor marked as artifact, on ${pageList(untaggedPages)}.`
        : 'Every piece of text and graphics is either in the structure tree or marked as decoration.',
      help: 'Untagged text is skipped or read out of order by screen readers. Untagged lines, borders and backgrounds must be marked as artifacts. Re-export from the source with tagging on.',
      matterhorn: '01-005',
      wcag: ['1.3.1'],
      pages: untaggedPages,
      count: untaggedOps,
      // Lines, fills and shading drawn outside the tags can be marked as decoration safely.
      fix:
        untaggedOps > pages.reduce((s, p) => s + p.scan.untaggedText + p.scan.imageBoxes.filter((b) => b.mcid === undefined && !b.artifact).length, 0)
          ? 'decorations'
          : undefined,
    });

  // MCIDs drawn but not in the tree, and referenced but not drawn.
  if (tagged) {
    const inTree = new Map<number, Set<number>>();
    for (const n of all) for (const m of n.mcids) if (m.page !== undefined) (inTree.get(m.page) ?? inTree.set(m.page, new Set()).get(m.page)!).add(m.mcid);
    let orphan = 0;
    const orphanPages: number[] = [];
    for (const p of pages) {
      const tree = inTree.get(p.index) ?? new Set();
      let o = 0;
      for (const id of p.scan.painted) if (!tree.has(id)) o++;
      if (o) orphanPages.push(p.index + 1);
      orphan += o;
    }
    add({
      id: 'orphan-content',
      title: 'Tagged content belongs to the structure tree',
      status: orphan ? 'fail' : 'pass',
      detail: orphan
        ? `${orphan} marked-content sequence${orphan > 1 ? 's are' : ' is'} given an ID but never reached from the structure tree, on ${pageList(orphanPages)}.`
        : 'Every marked-content ID on the pages is referenced by a tag.',
      help: 'Content that no tag points to is invisible to assistive technology.',
      matterhorn: '01',
      wcag: ['1.3.1'],
      pages: orphanPages,
      count: orphan,
    });
  }

  // ---- Checkpoint 02: role mapping ----
  if (tagged) {
    const { unmapped, circular, remappedStandard } = model.roleProblems;
    const bad = [...new Set([...unmapped, ...circular])];
    add({
      id: 'role-map',
      title: 'Custom tags map to standard ones',
      status: bad.length || remappedStandard.length ? 'fail' : 'pass',
      detail: bad.length
        ? `These tags have no standard meaning: ${bad.slice(0, 8).join(', ')}${bad.length > 8 ? '…' : ''}.`
        : remappedStandard.length
          ? `Standard tags are remapped: ${remappedStandard.join(', ')}.`
          : 'Every tag is a standard type or maps to one.',
      help: 'Assistive technology only understands standard types (P, H1, Table, Figure…). Map custom ones in the RoleMap.',
      matterhorn: bad.length ? '02-001' : remappedStandard.length ? '02-004' : '02',
      wcag: ['1.3.1', '4.1.2'],
    });
  }

  // ---- Checkpoint 06/07: metadata, title ----
  const xmp = xmpOf(model);
  const xmpTitle = xmp ? /<dc:title>[\s\S]*?<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/.exec(xmp)?.[1]?.trim() : undefined;
  const info = model.doc.getTitle();
  const title = xmpTitle || info || undefined;
  add({
    id: 'title',
    title: 'Document has a title',
    status: xmpTitle ? 'pass' : 'fail',
    detail: xmpTitle
      ? `“${xmpTitle}”.`
      : info
        ? `The title “${info}” is only in the old Info dictionary, not in the XMP metadata.`
        : 'No title. Readers show the file name instead.',
    help: 'A title tells people which document they are in (WCAG 2.4.2). PDF/UA requires it in the XMP metadata (dc:title).',
    matterhorn: '06-003',
    wcag: ['2.4.2'],
    fix: 'title',
  });
  add({
    id: 'xmp',
    title: 'XMP metadata stream',
    status: xmp ? 'pass' : 'fail',
    detail: xmp ? 'Present.' : 'The document has no XMP metadata.',
    help: 'PDF/UA keeps the title and conformance in XMP metadata.',
    matterhorn: '06-001',
    fix: 'xmp',
  });
  const vp = catalog.lookupMaybe(PDFName.of('ViewerPreferences'), PDFDict);
  const ddt = vp?.get(PDFName.of('DisplayDocTitle'));
  const showsTitle = ddt instanceof PDFBool && ddt.asBoolean();
  add({
    id: 'display-title',
    title: 'Window shows the title, not the file name',
    status: showsTitle ? 'pass' : 'fail',
    detail: showsTitle ? 'DisplayDocTitle is true.' : ddt ? 'DisplayDocTitle is false.' : 'DisplayDocTitle is missing.',
    help: 'Screen readers announce the window title when the document opens.',
    matterhorn: ddt ? '07-002' : '07-001',
    wcag: ['2.4.2'],
    fix: 'display-title',
  });
  const pdfua = xmp ? /pdfuaid:part\s*(=\s*["']?|>)\s*(\d)/.exec(xmp)?.[2] : undefined;
  add({
    id: 'pdfua-id',
    title: 'Declares PDF/UA conformance',
    status: pdfua ? 'pass' : 'warn',
    detail: pdfua ? `Declares PDF/UA-${pdfua}.` : 'The metadata does not declare PDF/UA.',
    help: 'Declare it only when the document really conforms: ClearTag offers this once no automated check fails.',
    matterhorn: '06-002',
    fix: 'pdfua-id',
  });

  // ---- Checkpoint 11: language ----
  const lang = text(catalog, 'Lang');
  add({
    id: 'language',
    title: 'Document language is set',
    status: lang && BCP47.test(lang) ? 'pass' : 'fail',
    detail: lang
      ? BCP47.test(lang)
        ? `Language: ${lang}.`
        : `“${lang}” is not a valid language code.`
      : 'No document language. Screen readers may read it with the wrong pronunciation.',
    help: 'Set the main language (for example en-US). Passages in other languages need their own Lang on their tags.',
    matterhorn: '11',
    wcag: ['3.1.1'],
    fix: 'language',
  });

  if (tagged) {
    // ---- Checkpoint 14: headings ----
    // Word and LibreOffice tag paragraphs with their style name ("Heading 1", "Title") and map
    // those names in the RoleMap. A heading style mapped to P is a heading no one can find.
    const disguised = headingStyleProblems(model);
    if (disguised.length) {
      const nodes = all.filter((n) => disguised.some((d) => d.type === n.type));
      add({
        id: 'heading-styles',
        title: 'Heading styles are tagged as headings',
        status: 'fail',
        detail: `${nodes.length} element${nodes.length > 1 ? 's use' : ' uses'} a heading style (${disguised
          .map((d) => `“${d.type}”`)
          .slice(0, 4)
          .join(', ')}) but ${disguised.length > 1 ? 'are' : 'is'} tagged as ${disguised[0].role || 'nothing standard'}.`,
        help: 'The program that made the PDF mapped the heading style to a paragraph, so screen readers can not find these headings. ClearTag can map each style to its heading level.',
        matterhorn: '14',
        wcag: ['1.3.1', '2.4.6'],
        nodes,
        fix: 'heading-styles',
      });
    }
    const headings = all.filter((n) => /^H[1-6]$/.test(n.role));
    const skips: StructNode[] = [];
    let prev = 0;
    for (const h of headings) {
      const level = Number(h.role[1]);
      if (prev && level > prev + 1) skips.push(h);
      if (!prev && level > 1) skips.push(h);
      prev = level;
    }
    const firstNotH1 = headings.length > 0 && headings[0].role !== 'H1';
    add({
      id: 'headings',
      title: 'Heading levels are not skipped',
      status: headings.length === 0 ? 'warn' : skips.length ? 'fail' : 'pass',
      detail:
        headings.length === 0
          ? 'No headings are tagged. People using screen readers navigate long documents by headings.'
          : skips.length
            ? `${skips.length} heading${skips.length > 1 ? 's skip' : ' skips'} a level${firstNotH1 ? ', and the first heading is not H1' : ''}.`
            : `${headings.length} heading${headings.length > 1 ? 's' : ''}, nested correctly.`,
      help: 'Headings must go H1, H2, H3 without gaps, so their outline makes sense.',
      matterhorn: firstNotH1 ? '14-002' : '14-003',
      wcag: ['1.3.1', '2.4.6'],
      nodes: skips,
      fix: skips.length ? 'headings' : undefined,
    });

    // ---- Checkpoint 13 / 17: figures and formulas ----
    const figures = all.filter((n) => n.role === 'Figure');
    const noAlt = figures.filter((f) => !f.alt && !f.actualText);
    add({
      id: 'figure-alt',
      title: 'Figures have alternative text',
      status: figures.length === 0 ? 'na' : noAlt.length ? 'fail' : 'pass',
      detail:
        figures.length === 0
          ? 'No figures.'
          : noAlt.length
            ? `${noAlt.length} of ${figures.length} figures have no alternative text.`
            : `All ${figures.length} figures have alternative text.`,
      help: 'Describe what each image shows or means. Purely decorative images should be artifacts instead.',
      matterhorn: '13-004',
      wcag: ['1.1.1'],
      nodes: noAlt,
      pages: unique(noAlt.map((f) => (f.page ?? -1) + 1).filter((p) => p > 0)),
      fix: noAlt.length ? 'figure-alt' : undefined,
    });
    const poorAlt = figures.filter((f) => f.alt && PLACEHOLDER_ALT.test(f.alt.trim()));
    if (poorAlt.length)
      add({
        id: 'figure-alt-quality',
        title: 'Alternative text is meaningful',
        status: 'warn',
        detail: `${poorAlt.length} figure${poorAlt.length > 1 ? 's have' : ' has'} placeholder alt text such as “${poorAlt[0].alt}”.`,
        help: 'File names and words like "image" tell a listener nothing.',
        matterhorn: '13',
        wcag: ['1.1.1'],
        nodes: poorAlt,
        fix: 'figure-alt',
      });
    const formulas = all.filter((n) => n.role === 'Formula');
    if (formulas.length) {
      const fNoAlt = formulas.filter((f) => !f.alt && !f.actualText);
      add({
        id: 'formula-alt',
        title: 'Formulas have alternative text',
        status: fNoAlt.length ? 'fail' : 'pass',
        detail: fNoAlt.length
          ? `${fNoAlt.length} of ${formulas.length} formulas have no alternative text.`
          : `All ${formulas.length} formulas have alternative text.`,
        help: 'Give each formula a spoken form, e.g. "x squared plus y squared equals r squared".',
        matterhorn: '17-002',
        wcag: ['1.1.1'],
        nodes: fNoAlt,
        fix: fNoAlt.length ? 'figure-alt' : undefined,
      });
    }

    // ---- Checkpoint 09 / 15 / 16: tables and lists ----
    const misplaced: StructNode[] = [];
    const parentRole = (n: StructNode) => n.parent?.role;
    for (const n of all) {
      const p = parentRole(n);
      if ((n.role === 'TR' && p && !['Table', 'THead', 'TBody', 'TFoot'].includes(p)) || ((n.role === 'TH' || n.role === 'TD') && p && p !== 'TR'))
        misplaced.push(n);
      if (['THead', 'TBody', 'TFoot'].includes(n.role) && p !== 'Table') misplaced.push(n);
      if (n.role === 'LI' && p && p !== 'L') misplaced.push(n);
      if ((n.role === 'Lbl' || n.role === 'LBody') && p && p !== 'LI' && p !== 'BibEntry' && p !== 'TOCI') misplaced.push(n);
    }
    const tables = all.filter((n) => n.role === 'Table');
    const lists = all.filter((n) => n.role === 'L');
    for (const t of tables) for (const k of t.kids) if (!['TR', 'THead', 'TBody', 'TFoot', 'Caption'].includes(k.role)) misplaced.push(k);
    for (const l of lists) for (const k of l.kids) if (!['LI', 'Caption', 'L'].includes(k.role)) misplaced.push(k);
    add({
      id: 'structure-nesting',
      title: 'Tables and lists are built correctly',
      status: tables.length + lists.length === 0 ? 'na' : misplaced.length ? 'fail' : 'pass',
      detail:
        tables.length + lists.length === 0
          ? 'No tables or lists.'
          : misplaced.length
            ? `${misplaced.length} element${misplaced.length > 1 ? 's are' : ' is'} in the wrong place (for example ${misplaced[0].type} inside ${misplaced[0].parent?.type ?? 'nothing'}).`
            : `${tables.length} table${tables.length === 1 ? '' : 's'} and ${lists.length} list${lists.length === 1 ? '' : 's'} have the right parts in the right order.`,
      help: 'Tables need Table > TR > TH/TD; lists need L > LI > Lbl/LBody. Otherwise screen readers can not announce rows, columns or item counts.',
      matterhorn: '09',
      wcag: ['1.3.1'],
      nodes: misplaced,
    });
    if (tables.length) {
      const ths = all.filter((n) => n.role === 'TH');
      // PDF/UA accepts either Scope on header cells or Headers on data cells (15-003).
      const usesHeaders = new Set(tables.filter((t) => descendants(t).some((d) => d.headers)));
      const tableOf = (n: StructNode) => {
        let p = n.parent;
        while (p && p.role !== 'Table') p = p.parent;
        return p;
      };
      const noScope = ths.filter((t) => !t.scope && !usesHeaders.has(tableOf(t)!));
      const headerless = tables.filter((t) => !descendants(t).some((d) => d.role === 'TH'));
      add({
        id: 'table-headers',
        title: 'Tables have header cells',
        status: headerless.length ? 'warn' : 'pass',
        detail: headerless.length ? `${headerless.length} of ${tables.length} tables have no TH cells.` : 'Every table has header cells.',
        help: 'Mark the cells that label rows or columns as TH, so each data cell is read with its header. (Layout-only tables should not be tables.)',
        matterhorn: '15',
        wcag: ['1.3.1'],
        nodes: headerless,
      });
      if (ths.length)
        add({
          id: 'th-scope',
          title: 'Header cells say what they label',
          status: noScope.length ? 'fail' : 'pass',
          detail: noScope.length
            ? `${noScope.length} of ${ths.length} header cells have no Scope (Row or Column).`
            : `All ${ths.length} header cells have a Scope.`,
          help: 'Scope tells a screen reader whether a header belongs to a row or a column.',
          matterhorn: '15-003',
          wcag: ['1.3.1'],
          nodes: noScope,
          fix: noScope.length ? 'th-scope' : undefined,
        });
    }

    // Empty structure elements.
    // Empty table cells are part of the grid, not empty tags.
    const empty = all.filter(
      (n) => n.kids.length === 0 && n.mcids.length === 0 && n.objRefs.length === 0 && !n.alt && !n.actualText && n.role !== 'TD' && n.role !== 'TH',
    );
    if (empty.length)
      add({
        id: 'empty-tags',
        title: 'No empty tags',
        status: 'warn',
        detail: `${empty.length} tag${empty.length > 1 ? 's contain' : ' contains'} nothing (e.g. an empty ${empty[0].type}).`,
        help: 'Empty tags make some screen readers announce blank elements.',
        wcag: ['1.3.1'],
        nodes: empty,
      });
  }

  // ---- Checkpoint 28: annotations ----
  const annotPages = pages.filter((p) => p.annots.some((a) => subtypeOf(a) !== 'Popup'));
  if (annotPages.length) {
    const badTabs = annotPages.filter((p) => p.tabs !== 'S');
    add({
      id: 'tab-order',
      title: 'Tab order follows the structure',
      status: badTabs.length ? 'fail' : 'pass',
      detail: badTabs.length
        ? `${badTabs.length} page${badTabs.length > 1 ? 's' : ''} with links or fields ${badTabs.length > 1 ? 'do' : 'does'} not set tab order to structure order.`
        : 'Pages with links or fields tab in structure order.',
      help: 'Keyboard users move between links and fields in the order of the tags only when /Tabs is /S.',
      matterhorn: '28',
      wcag: ['2.4.3'],
      pages: badTabs.map((p) => p.index + 1),
      fix: badTabs.length ? 'tab-order' : undefined,
    });
    const links = annotPages.flatMap((p) => p.annots.filter((a) => subtypeOf(a) === 'Link').map((a) => ({ a, page: p.index })));
    const others = annotPages.flatMap((p) => p.annots.filter((a) => !['Link', 'Popup', 'Widget'].includes(subtypeOf(a))));
    if (links.length) {
      const untaggedLinks = tagged ? links.filter(({ a }) => !a.has(PDFName.of('StructParent'))) : links;
      if (tagged)
        add({
          id: 'link-tagged',
          title: 'Links are tagged',
          status: untaggedLinks.length ? 'fail' : 'pass',
          detail: untaggedLinks.length
            ? `${untaggedLinks.length} of ${links.length} links are not in the structure tree.`
            : `All ${links.length} links are tagged.`,
          help: 'Untagged links can not be reached or announced as links by screen readers.',
          matterhorn: '28',
          wcag: ['1.3.1', '2.4.4'],
          pages: unique(untaggedLinks.map((l) => l.page + 1)),
        });
      const noDesc = links.filter(({ a }) => !text(a, 'Contents'));
      add({
        id: 'link-contents',
        title: 'Links have a description',
        status: noDesc.length ? 'fail' : 'pass',
        detail: noDesc.length ? `${noDesc.length} of ${links.length} links have no description (/Contents).` : 'Every link has a description.',
        help: 'PDF/UA requires an alternative description on link annotations.',
        matterhorn: '28',
        wcag: ['2.4.4', '4.1.2'],
        pages: unique(noDesc.map((l) => l.page + 1)),
        fix: noDesc.length ? 'link-contents' : undefined,
      });
    }
    if (others.length) {
      const noDesc = others.filter((a) => !text(a, 'Contents'));
      add({
        id: 'annot-contents',
        title: 'Comments and other annotations have a description',
        status: noDesc.length ? 'fail' : 'pass',
        detail: noDesc.length ? `${noDesc.length} of ${others.length} annotations have no /Contents.` : `All ${others.length} annotations have a description.`,
        help: 'Notes, stamps and highlights need a text alternative.',
        matterhorn: '28',
        wcag: ['1.1.1'],
      });
    }
  }

  // ---- Checkpoint 28 / WCAG 4.1.2: form fields ----
  const fields = fieldsOf(model);
  if (fields.length) {
    const unnamed = fields.filter((f) => !f.tu);
    const fieldPages = (list: typeof fields) =>
      unique(list.flatMap((f) => f.widgets.map((w) => w.page).filter((p): p is number => p !== undefined)).map((p) => p + 1));
    add({
      id: 'field-names',
      title: 'Form fields have names',
      status: unnamed.length ? 'fail' : 'pass',
      detail: unnamed.length
        ? `${unnamed.length} of ${fields.length} fields have no name (tooltip): ${unnamed
            .slice(0, 4)
            .map((f) => `${KIND_LABEL[f.kind].toLowerCase()} “${f.partial}”`)
            .join(', ')}${unnamed.length > 4 ? '…' : ''}.`
        : `All ${fields.length} fields have a name a screen reader can say.`,
      help: 'Without a tooltip (/TU), a screen reader announces only “edit text” or “check box”, and people must guess what goes in it.',
      matterhorn: '28',
      wcag: ['4.1.2', '3.3.2', '1.3.1'],
      pages: fieldPages(unnamed),
      fix: unnamed.length ? 'field-names' : undefined,
      count: unnamed.length,
    });
    if (tagged) {
      const loose = fields.filter((f) => f.widgets.some((w) => !w.dict.has(PDFName.of('StructParent'))));
      add({
        id: 'field-tagged',
        title: 'Form fields are tagged',
        status: loose.length ? 'fail' : 'pass',
        detail: loose.length
          ? `${loose.length} of ${fields.length} fields are not in the structure tree.`
          : `All ${fields.length} fields are in the structure tree.`,
        help: 'Fields outside the tags are skipped in reading order, and keyboard users may not reach them in a sensible order.',
        matterhorn: '28',
        wcag: ['1.3.1', '4.1.2'],
        pages: fieldPages(loose),
      });
    }
  }

  // ---- Checkpoint 31 / 10: fonts ----
  const fonts = model.fonts;
  if (fonts.length) {
    const notEmbedded = fonts.filter((f) => !f.embedded);
    add({
      id: 'fonts-embedded',
      title: 'Fonts are embedded',
      status: notEmbedded.length ? 'fail' : 'pass',
      detail: notEmbedded.length
        ? `Not embedded: ${notEmbedded
            .map((f) => f.name)
            .slice(0, 6)
            .join(', ')}.`
        : `All ${fonts.length} fonts are embedded.`,
      help: 'Embedded fonts make the text look and read the same on every computer.',
      matterhorn: '31',
      wcag: ['1.4.5'],
    });
    const noUnicode = fonts.filter((f) => !f.toUnicode && (f.subtype === 'Type0' || f.subtype === 'Type3'));
    add({
      id: 'fonts-unicode',
      title: 'Text can be turned back into characters',
      status: noUnicode.length ? 'fail' : 'pass',
      detail: noUnicode.length
        ? `${noUnicode.length} font${noUnicode.length > 1 ? 's have' : ' has'} no ToUnicode map: ${noUnicode
            .map((f) => f.name)
            .slice(0, 4)
            .join(', ')}.`
        : 'Every composite and Type 3 font maps its glyphs to Unicode.',
      help: 'Without it, screen readers, search and copy produce garbage for that text.',
      matterhorn: '10-001',
      wcag: ['1.3.1'],
    });
  }

  // ---- Checkpoint 08: scanned pages ----
  // A page that is only a picture may be a photo or a poster, and then alternative text is its text.
  const described = new Set(all.filter((n) => n.role === 'Figure' && n.alt?.trim()).flatMap((n) => n.mcids.map((m) => `${m.page}:${m.mcid}`)));
  const pictures = pages.filter((p) => p.scan.images > 0 && p.scan.textOps === 0);
  const isDescribed = (p: PageInfo) =>
    p.scan.imageBoxes.some((b) => !b.artifact) && p.scan.imageBoxes.every((b) => b.artifact || described.has(`${p.index}:${b.mcid}`));
  const scanned = pictures.filter((p) => !isDescribed(p));
  const posters = pictures.filter(isDescribed);
  if (posters.length)
    add({
      id: 'review-picture-pages',
      title: 'Pages that are only a picture say everything in their alternative text',
      status: 'review',
      detail: `On ${pageList(posters.map((p) => p.index + 1))}.`,
      help: 'All the text in the picture must be in its alternative text. If there is much of it, the page needs text recognition (OCR) instead.',
      matterhorn: '08',
      wcag: ['1.4.5', '1.1.1'],
      pages: posters.map((p) => p.index + 1),
    });
  if (scanned.length)
    add({
      id: 'scanned',
      title: 'Pages have real text',
      status: 'fail',
      detail: `${scanned.length} page${scanned.length > 1 ? 's are' : ' is'} images without text (${pageList(scanned.map((p) => p.index + 1))}), probably scanned.`,
      help: tagged
        ? 'Scanned pages need text recognition (OCR). ClearTag reads them in files that have no tags yet; for this one, use your scanner software or Acrobat, then check again.'
        : 'Scanned pages need text recognition (OCR) and then tags. ClearTag does both on this computer (“Read the text”) and then lists the words it was unsure of.',
      matterhorn: '08',
      wcag: ['1.4.5', '1.1.1'],
      pages: scanned.map((p) => p.index + 1),
    });

  // ---- WCAG 2.4.5: navigation in long documents ----
  const outlines = catalog.lookupMaybe(PDFName.of('Outlines'), PDFDict);
  const hasOutline =
    !!outlines &&
    (outlines.has(PDFName.of('First')) ||
      (outlines.get(PDFName.of('Count')) instanceof PDFNumber && (outlines.get(PDFName.of('Count')) as PDFNumber).asNumber() !== 0));
  if (pages.length >= 5) {
    const headingCount = all.filter((n) => /^H[1-6]?$/.test(n.role)).length;
    add({
      id: 'bookmarks',
      title: 'Long documents have bookmarks',
      status: hasOutline ? 'pass' : 'warn',
      detail: hasOutline ? 'The document has bookmarks.' : `${pages.length} pages and no bookmarks.`,
      help: 'Bookmarks let everyone jump through a long document. ClearTag can make them from the headings.',
      wcag: ['2.4.5'],
      fix: !hasOutline && headingCount ? 'bookmarks' : undefined,
    });
  }

  // ---- What only a person can judge ----
  const manual: Array<[string, string, string, string, string[]]> = [
    [
      'review-reading-order',
      'Reading order makes sense',
      'Listen to the reading order (Reading order tab): is it the order a sighted reader would follow?',
      '09',
      ['1.3.2'],
    ],
    ['review-alt', 'Alternative text is accurate', 'Read each alt text with the image beside it: does it give the same information?', '13', ['1.1.1']],
    ['review-color', 'Color is not the only signal', 'Information shown by color (red = overdue) must also be in text or shape.', '04', ['1.4.1']],
    [
      'review-artifacts',
      'Headers, footers and page numbers are artifacts',
      'Running headers and page numbers should not be read on every page.',
      '18',
      ['1.3.1'],
    ],
    ['review-links', 'Link text says where it goes', 'Avoid "click here"; the link text alone should make sense.', '28', ['2.4.4']],
  ];
  // Recognised text is never quite the page: PDF/UA has a person compare the two (Matterhorn 08-001).
  const read = ocrPages(model).map((p) => p + 1);
  if (read.length)
    add({
      id: 'review-ocr',
      title: 'Recognised text matches the scanned pages',
      status: 'review',
      detail: `The text on ${pageList(read)} was read from a picture (OCR).`,
      help: 'Text recognition misreads names, numbers and faint print. Compare the text with the pages, numbers first.',
      matterhorn: '08-001',
      wcag: ['1.4.5'],
      pages: read,
    });
  const cs = extras.contrast;
  if (cs && cs.measured > 0) {
    const hard = cs.failing.filter((f) => !f.boldDependent);
    const soft = cs.failing.filter((f) => f.boldDependent);
    const worst = [...hard].sort((a, b) => a.ratio - b.ratio).slice(0, 3);
    const failPages = unique(hard.map((f) => f.page + 1));
    const partial = cs.pages < cs.pageCount ? ` Measured on the first ${cs.pages} of ${cs.pageCount} pages.` : '';
    add({
      id: 'contrast',
      title: 'Text has enough contrast',
      status: hard.length ? 'fail' : soft.length ? 'warn' : 'pass',
      detail: hard.length
        ? `${hard.length} of ${cs.measured} text runs are below the minimum, on ${pageList(failPages)}. Lowest: ${worst
            .map((w) => `“${clip(w.text, 40)}” ${w.ratio.toFixed(2)}:1 (${hex(w.fg)} on ${hex(w.bg)}, needs ${w.need}:1)`)
            .join('; ')}.${partial}`
        : soft.length
          ? `${soft.length} text run${soft.length > 1 ? 's' : ''} at 14–18 pt reach 3:1 but not 4.5:1: enough only if the text is bold.${partial}`
          : `${cs.faintScans?.length ? 'No text run measured is clearly too faint' : `All ${cs.measured} text runs measured reach 4.5:1 (3:1 for large text)`}.${partial}`,
      help: 'Measured from the rendered page. Text needs 4.5:1 against its background, large text (18 pt, or 14 pt bold) 3:1. Change the color in the source document; text over images may need a solid backing.',
      matterhorn: '04',
      wcag: ['1.4.3'],
      pages: hard.length ? failPages : unique(soft.map((f) => f.page + 1)),
      count: hard.length,
    });
    if (cs.faintScans?.length)
      add({
        id: 'review-contrast-scan',
        title: 'Print on scanned pages is dark enough',
        status: 'review',
        detail: `The print looks faint in places on ${pageList(cs.faintScans.map((p) => p + 1))}.`,
        help: 'Blur and grain make black print measure lighter than it is, so a scan can not be failed from its pixels. Look at the page: if the print is hard to read, scan it again with more contrast.',
        matterhorn: '04',
        wcag: ['1.4.3'],
        pages: cs.faintScans.map((p) => p + 1),
      });
    if (cs.uncertain)
      add({
        id: 'review-contrast-busy',
        title: 'Text over images or gradients has enough contrast',
        status: 'review',
        detail: `${cs.uncertain} text run${cs.uncertain > 1 ? 's sit' : ' sits'} on a busy background that can not be measured reliably.`,
        help: 'Look at text over photos, gradients and patterns: it needs 4.5:1 at its weakest point.',
        matterhorn: '04',
        wcag: ['1.4.3'],
      });
  } else
    manual.splice(2, 0, [
      'review-contrast',
      'Text contrast is enough',
      'Body text needs a 4.5:1 contrast ratio with its background (3:1 for large text).',
      '04',
      ['1.4.3'],
    ]);
  if (tagged || pages.length)
    for (const [id, t, help, mh, wcag] of manual) add({ id, title: t, status: 'review', detail: 'Needs a person to judge.', help, matterhorn: mh, wcag });

  return finish(r, model, title, lang, false);
}

function finish(results: CheckResult[], model: Model, title: string | undefined, lang: string | undefined, encrypted: boolean): Audit {
  const summary = { pass: 0, fail: 0, warn: 0, review: 0 };
  for (const c of results) if (c.status !== 'na') summary[c.status]++;
  const roles: Record<string, number> = {};
  for (const n of model.all) roles[n.role || n.type] = (roles[n.role || n.type] ?? 0) + 1;
  return { results, summary, tagged: !!model.structRoot, pageCount: model.pages.length, roles, title, lang, encrypted };
}

/** Custom structure types named like headings ("Heading 2", "Title", "Überschrift 1") that do not map to one. */
export function headingStyleProblems(model: Model): Array<{ type: string; role: string; level: number }> {
  const out: Array<{ type: string; role: string; level: number }> = [];
  const seen = new Set<string>();
  // A "Title" style is the document title: it only has to be a heading when nothing else is H1
  // (Typst, for one, tags its title Title → P next to real H1s, which is fine).
  const hasH1 = model.all.some((n) => n.role === 'H1');
  for (const n of model.all) {
    if (seen.has(n.type) || /^H[1-6]?$/.test(n.role) || n.role === 'Title') continue;
    seen.add(n.type);
    const level = headingLevelOfStyle(n.type);
    if (!level || (hasH1 && headingLevelOfStyle(n.type) === 1 && !/\d/.test(n.type))) continue;
    out.push({ type: n.type, role: n.role, level });
  }
  return out;
}

export function headingLevelOfStyle(type: string): number | undefined {
  const t = type.trim();
  if (/^(title|titel|titre|t[ií]tulo|titolo|document title)$/i.test(t)) return 1;
  const m = /^(heading|überschrift|ueberschrift|titre|t[ií]tulo|titolo|kop|rubrik|nagłówek|заголовок|标题|見出し|제목)\s*([1-6])$/iu.exec(t);
  return m ? Number(m[2]) : undefined;
}

function subtypeOf(a: PDFDict): string {
  const s = a.get(PDFName.of('Subtype'));
  return s instanceof PDFName ? s.decodeText() : '';
}

function descendants(n: StructNode): StructNode[] {
  const out: StructNode[] = [];
  const visit = (x: StructNode) => {
    for (const k of x.kids) {
      out.push(k);
      visit(k);
    }
  };
  visit(n);
  return out;
}

/** Text cut at a word boundary, with an ellipsis when shortened. */
function clip(t: string, max: number): string {
  const s = t.trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), max / 2)).trim()}…`;
}

function unique(xs: number[]): number[] {
  return [...new Set(xs)].sort((a, b) => a - b);
}

export function pageList(pages: number[]): string {
  if (pages.length === 0) return 'no pages';
  const ranges: string[] = [];
  let start = pages[0];
  let prev = pages[0];
  for (const p of [...pages.slice(1), Number.NaN]) {
    if (p === prev + 1) {
      prev = p;
      continue;
    }
    ranges.push(start === prev ? `${start}` : `${start}–${prev}`);
    start = p;
    prev = p;
  }
  return `${pages.length === 1 ? 'page' : 'pages'} ${ranges.slice(0, 6).join(', ')}${ranges.length > 6 ? '…' : ''}`;
}

/** Heading text, for bookmarks and the outline view. */
export function headingTexts(model: Model, mcText?: McText): Array<{ node: StructNode; level: number; text: string }> {
  return model.all
    .filter((n) => /^H[1-6]$/.test(n.role))
    .map((node) => ({ node, level: Number(node.role[1]), text: nodeText(node, mcText) }))
    .filter((h) => h.text);
}
