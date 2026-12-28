<div align="center">

<img src="docs/cover.jpg" alt="ClearTag — check, tag and fix PDF accessibility in your browser" width="720">

# ClearTag

**Check, tag and fix PDF accessibility on your own computer.**
PDF/UA and WCAG checks, automatic tagging of untagged PDFs, text recognition for scans, a screen-reader view of the reading order, and safe fixes, for one file or a whole folder, in a browser extension and a website. Nothing is uploaded.

[![version](https://img.shields.io/badge/version-0.8.1-blue?style=for-the-badge)](CHANGELOG.md)
[![license](https://img.shields.io/badge/license-MIT-green?style=for-the-badge)](LICENSE)
[![PDF/UA](https://img.shields.io/badge/PDF%2FUA--1-ISO%2014289--1-3d4ff0?style=for-the-badge)](https://pdfa.org/resource/the-matterhorn-protocol/)
[![CI](https://img.shields.io/github/actions/workflow/status/Keerthivasan-Venkitajalam/cleartag/ci.yml?branch=main&style=for-the-badge&label=CI)](https://github.com/Keerthivasan-Venkitajalam/cleartag/actions/workflows/ci.yml)
[![Ask DeepWiki](https://img.shields.io/badge/Ask-DeepWiki-1F6FEB?style=for-the-badge&logo=data:image/svg%2bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0id2hpdGUiPjxwYXRoIGQ9Ik00IDRoMTF2MmgtMTF6TTQgOWgxNnYyaC0xNnpNNCAxNGgxNnYyaC0xNnpNNCAxOWgxMXYyaC0xMXoiLz48L3N2Zz4=&logoColor=white)](https://deepwiki.com/Keerthivasan-Venkitajalam/cleartag)

**[Open ClearTag in your browser](https://keerthivasan-venkitajalam.github.io/cleartag/)** · [Install](#install) · [What it checks](#what-it-checks) · [Privacy](PRIVACY.md)

</div>

<img alt="ClearTag showing a course syllabus PDF: numbered reading-order boxes over the page, and the failed checks on the right" src="docs/checks.jpg" width="900">

## Why

Public universities, schools and US state and local governments must make their web documents meet WCAG 2.1 AA under the ADA Title II rule: by **April 26, 2027** for entities serving 50,000 people or more, a year later for smaller ones ([DOJ, Federal Register, April 20, 2026](https://www.federalregister.gov/documents/2026/04/20/2026-07663/extension-of-compliance-dates-for-nondiscrimination-on-the-basis-of-disability-accessibility-of-web)). The European Accessibility Act has applied since June 2025. Most of those documents are PDFs, and most PDFs fail.

The tools that check them are Windows-only desktop programs, expensive plug-ins, or web services you upload files to, which is a problem for student records, health information and legal files. ClearTag runs entirely in the browser: on a Mac, a Chromebook, Linux or Windows, with nothing to install beyond an extension, or nothing at all on the website.

## What it does

- **Checks** the PDF against PDF/UA-1 (ISO 14289-1) requirements that software can decide, as catalogued by the [Matterhorn Protocol](https://pdfa.org/resource/the-matterhorn-protocol/), and related WCAG 2.1 success criteria. Every result names its checkpoint and criterion and links to it.
- **Tags untagged PDFs automatically,** on the computer. Every drawing operation is wrapped in a marked-content sequence without changing a byte of what it draws, so pages look exactly the same (checked operation by operation against the original):
  - headings from type size and weight, and from numbered titles in capitals ("IV. METHODOLOGY"), with no skipped levels;
  - paragraphs from line spacing and alignment;
  - bullet and numbered lists, with the marker as `Lbl` when it is drawn separately;
  - tables, from text aligned in columns: rows, cells, a header row with column scope, a header column when the first column is bold or labels beside numbers, cells that span columns (`ColSpan`), and text wrapped inside a cell kept in its cell;
  - tables of contents (dot leaders and page numbers) as `TOC` entries, and lists whose numbers sit in their own column as lists, not tables;
  - figures with their bounding box;
  - links with the words under them (a citation inside a line gets just its own words), and internal links described by where they go ("Section 3");
  - form fields and other annotations attached to the tree, and tab order set to follow it;
  - reading order from the layout on pages whose text frames are drawn out of order (columns read top to bottom, then left to right), while a drawing order that already reads sensibly, by columns or by rows, is kept;
  - running headers, footers and page numbers (the same text on many pages, in the top or bottom band) marked as pagination artifacts, and lines, fills and backgrounds as artifacts.

  Then the result opens for review in the screen-reader view and the tag editor. On 80 real untagged PDFs (papers, theses, slides, forms, a 352-page textbook), every file came out with all content tagged or marked as an artifact, every tag reachable, and identical drawing; the textbook took 8 seconds.
- **Reads scanned pages** (OCR), on the computer. A scan is a picture, so a screen reader finds nothing in it. ClearTag reads the pages, writes the text invisibly under the print, word on word, and then tags it like any other PDF, so the scan can be searched, copied and read aloud and looks the same as before:
  - English, Spanish, French, German, Portuguese, Italian, Hindi and Tamil are built in, and any other [Tesseract language file](https://github.com/tesseract-ocr/tessdata_fast) can be opened from disk;
  - shadows, grain and tilt are evened out for reading; pages that went through sideways or upside down are turned upright;
  - charts and photos on the page become figures with their own box, ready for alternative text;
  - the words it was unsure of are listed next to their picture to confirm or correct, and any other word can be found and corrected. Corrections go into the file in place, with the tags kept;
  - pages that could hardly be read (handwriting, very faint print) are named.

  On 40 simulated scans (10 English pages, among them journal papers with tables and charts, a report and a syllabus, each at four qualities) it found this share of the words:

  | Scan | Words found | Words right |
  |---|---|---|
  | Clean, 300 dpi | 98.0% | 97.3% |
  | Office, 200 dpi | 98.1% | 97.6% |
  | Poor, 150 dpi | 96.6% | 97.0% |
  | Fax, 100 dpi | 95.8% | 95.9% |

  Words it was more than 90% sure of were right 99% of the time; those under 80% were right about two times in three, which is why a person is shown them. A page takes a few seconds.
- **Shows the reading order** a screen reader will follow, as numbered boxes on the page (text and images), and outlines text and images that are not tagged at all.
- **Measures text contrast** from the rendered page, not from the PDF's color operators, so transparency, images behind text and blend modes count. Each text run gets its ratio against WCAG 1.4.3 (4.5:1, or 3:1 for large text). Faint text is outlined on the page with its colors, and text that passes only if it is bold is marked separately.
- **Screen-reader view.** Lists what a screen reader announces, element by element ("Heading level 2", "Table, 4 rows, 2 columns", "Graphic" with no description), and can read it aloud.
- **Tag editor.** Select any paragraph, heading or figure in the screen-reader view to retag it (P → H2, a caption, a quote), move it earlier or later in the reading order, or mark it as decoration (an artifact screen readers skip). Shift-click several items (or use "Pick for a group") to make them a list, or a table with as many columns as you say, its first row read as headers.
- **Tag an area.** In a tagged PDF, drag a box on the page around text or images that were left untagged and say what it is: a paragraph, a heading, a figure, a caption, a note, or decoration. It goes into the reading order after the element above it. Leftover untagged lines, fills and shading can be marked as decoration in one fix.
- **Fixes in place** what can be fixed without touching the drawn page:
  - title and language (the language is detected from the text when the document does not say);
  - showing the title in the window;
  - XMP metadata;
  - heading styles that the authoring program mapped to plain paragraphs (a common LibreOffice and Word problem);
  - skipped heading levels;
  - table header scope;
  - link descriptions and tab order;
  - form field names (tooltips), filled in from the label printed beside each field;
  - alternative text for figures and formulas, with a draft from the browser's on-device model where one is available (Chrome's built-in Prompt API; the image never leaves the computer, and the draft is only ever put in the box for a person to edit);
  - bookmarks made from the headings;
  - the PDF/UA identifier, offered only when nothing that can't be fixed here remains.

  Then it checks the fixed copy again and shows before and after.
- **Exports** an accessible single-file HTML version of the document, built from its tags (or rebuilt from the layout when it has none), and an HTML report that keeps automated results apart from what a person must still review.
- **Accessibility Conformance Report (draft),** for WCAG 2.1 (what the ADA Title II rule and EN 301 549 name) or WCAG 2.2. All 50 (or 55) Level A and AA criteria, each marked Supports, Partially Supports, Does Not Support, Not Applicable or Not Evaluated from the checks: the table procurement offices ask for, with the rows that need a person left plainly open.
- **Batch triage and Fix all.** Drop a folder's worth of PDFs to sort them by effort (rebuild, needs work, quick fixes, ready), then download a CSV or an HTML triage report. Hundreds of files take seconds, because only the structure is read. **Fix all** then tags the untagged ones and applies every fix that needs no person (title, language, field names, bookmarks, heading levels, tab order, link descriptions, metadata) to every file, shows failed checks before and after, and downloads the fixed files as one ZIP with the triage report. It never writes alt text or declares PDF/UA conformance: those need a person.
- **Keyboard shortcut:** Alt+Shift+K checks the PDF in the current tab.

<img alt="An untagged annual report after automatic tagging: numbered boxes for the title, headings, a paragraph, a three-item list and a chart, with the screen reader tab announcing them" src="docs/autotag.jpg" width="900">

<img alt="A tilted, shadowed scan of a library notice after text recognition: numbered boxes over its title, list and timetable, and the screen reader tab reading them out" src="docs/scan.jpg" width="900">

<img alt="The screen reader tab listing announcements in reading order, with the first item highlighted on the page" src="docs/screen-reader.jpg" width="900">

<img alt="Contrast measured on a course handbook: a faint grey line outlined in orange with its ratio of 2.30 to 1, and a 16 point grey heading marked as enough only if bold" src="docs/contrast.jpg" width="900">

<img alt="Six PDFs after Fix all: failed checks went from 40 to 7, each row showing before and after, with a button to download the fixed files as a ZIP" src="docs/batch.jpg" width="900">

### An example

The IRS's own Form W-9 (March 2024) declares PDF/UA-1. ClearTag finds two real problems in it:
- **A skipped heading level:** "Specific Instructions" is an H2, followed directly by H4s.
- **The window shows the file name, not the title:** `DisplayDocTitle` is false.

## What it checks

| Area | Checks | Matterhorn | WCAG |
|---|---|---|---|
| Tagging | Tagged; marked as tagged; no suspect tags; every drawing tagged or marked as artifact; tagged content reached from the tree | 01 | 1.3.1 |
| Role mapping | Custom tags map to standard ones; no circular or standard remapping; heading styles tagged as headings | 02, 14 | 1.3.1, 4.1.2 |
| Metadata | XMP present, title in `dc:title`, window shows title, PDF/UA identifier | 06, 07 | 2.4.2 |
| Language | Document language present and valid | 11 | 3.1.1 |
| Headings | Levels not skipped, first heading H1 | 14 | 1.3.1, 2.4.6 |
| Graphics and math | Figures and formulas have alt text; placeholder alt text ("image1.png") | 13, 17 | 1.1.1 |
| Tables and lists | Correct nesting; header cells present; header Scope or cell Headers | 09, 15 | 1.3.1 |
| Annotations | Tab order follows structure; links tagged and described; other annotations described | 28 | 2.4.3, 2.4.4 |
| Forms | Every field has a name (tooltip); fields are in the structure tree | 28 | 4.1.2, 3.3.2 |
| Fonts | Embedded; ToUnicode for composite and Type 3 fonts | 31, 10 | 1.3.1 |
| Scans | Image-only pages that need OCR; recognised text listed for a person to compare | 08 | 1.4.5 |
| Navigation | Bookmarks in long documents | | 2.4.5 |
| Contrast | Every text run measured on the rendered page (first 80 pages) | 04 | 1.4.3 |
| Needs a person | Reading order, alt text accuracy, color, text on busy backgrounds, header/footer artifacts, link text | 04, 09, 13, 18, 28 | various |

Passing every automated check does not make a document accessible or legally compliant. The Matterhorn Protocol lists 47 failure conditions only a person can judge, and ClearTag keeps those as an explicit "needs a person" list, never counted as passed.

**Not yet:** tables with cells merged down several rows or several header rows (automatic tagging reads the first row as headers), two columns drawn line by line straight across the page, handwriting, scanned pages inside a PDF that already has tags, contrast of non-text graphics (1.4.11), and comparison against veraPDF across a public corpus. See the [roadmap](#roadmap). The on-device alt-text drafts depend on the browser: they need Chrome's built-in model with image input, and the button only appears where the browser offers it (it did not on the machines this release was tested on).

## Install

- **Website:** [keerthivasan-venkitajalam.github.io/cleartag](https://keerthivasan-venkitajalam.github.io/cleartag/). Drop a PDF, nothing is uploaded.
- **Extension (Chrome, Edge, Brave, Opera):** download `cleartag-…-chrome.zip` from the [latest release](https://github.com/Keerthivasan-Venkitajalam/cleartag/releases/latest), unpack it, open `chrome://extensions`, turn on Developer mode and choose *Load unpacked*. Then click ClearTag's toolbar button on any open PDF.
- **Firefox (140+):** `cleartag-…-firefox.zip` from the same release, loaded in `about:debugging`.

The extension asks for `activeTab` (to read the PDF in the current tab when you click the button, and only then). It has no host permissions and makes no network requests.

## How it works

```
PDF bytes ──► pdf-lib ──► structure tree, RoleMap, MarkInfo, XMP, annotations, fonts
          │              └► content-stream scanner: every drawing op inside an MCID, an artifact, or neither,
          │                 and where each image lands (transformation matrix, through form XObjects)
          └► pdf.js  ──► text and position of every marked-content sequence and text run, page rendering
                          │        └► off-screen render ──► contrast per text run
                 checks ◄─┴─► screen-reader view, reading-order overlay, HTML export, conformance report
                   │
                 fixes (structure and metadata objects only) ──► pdf-lib save ──► checked again
```

- `src/core/content.ts`: a small PDF content-stream tokenizer. It follows marked content across a page's split streams, into form XObjects and through named property lists.
- `src/core/model.ts`: builds the structure tree. It resolves roles through the RoleMap and keeps kids in reading order.
- `src/core/checks.ts`, `fixes.ts`, `html.ts` and `report.ts`: the checks, fixes (including the tag editor's), screen-reader view and HTML export, and the report.
- `src/core/contrast.ts` and `src/ui/contrast.ts`: WCAG contrast math and colour estimation from pixels (anti-aliased edges ignored), and the off-screen rendering.
- `src/core/autotag.ts`: automatic tagging, in two passes. The first numbers every piece of text and lets pdf.js say what each reads and where it sits; the second decides headings, lists, figures, links and artifacts and writes the tags into the untouched file at byte offsets.
- `src/ocr`: text recognition in web workers, with [Tesseract](https://github.com/tesseract-ocr/tesseract) compiled to WebAssembly. Around the engine it evens out light and grain, levels and turns the page, finds the pictures, and goes back for single characters the engine passes over.
- `src/core/ocr.ts`: writes the text layer. It uses an embedded font of blank glyphs whose widths make each word exactly as wide as its print, marks each line so a correction can replace it later, and draws pictures on the page as figures of their own.
- `src/core/autofix.ts`, `forms.ts`, `lang.ts` and `zip.ts`: everything at once for batch work, form field names, language detection, and the ZIP of fixed files.
- `src/core/acr.ts` and `batch.ts`: the conformance report and batch triage.
- `src/entrypoints/studio`: the app. It is the same code in the extension and on the website.

## Develop

```bash
npm ci --legacy-peer-deps
npm test               # engine tests against tagged, untagged and PDF/UA fixtures
npm run build          # extension → .output/chrome-mv3   (build:firefox for Firefox)
npm run build:site     # website → dist/
npm run e2e            # the website end to end in Chromium (after build:site)
npm run fixtures       # rebuild test PDFs (LibreOffice for the tagged one)
```

## Roadmap

Done in 0.8.0: text recognition for scanned pages, on the device.
Done in 0.7.0: grouping items into lists and tables by hand.
Done in 0.6.0: tagging an area by hand, marking elements and leftover lines as decoration.
Done in 0.5.0: reading order from the layout; table cells that span columns and header columns; old tags inside reused drawings cleared.
Done in 0.4.0: tables, contents pages and column lists in automatic tagging; WCAG 2.2 conformance reports.
Done in 0.3.0: automatic tagging of untagged PDFs, Fix all for a folder with a ZIP download, form field names, language detection.
Done in 0.2.0: contrast from the rendered page, a tag editor (retag and reorder), batch triage, the conformance report, and on-device alt-text drafts.

1. Scanned pages inside tagged PDFs, and small tables with two columns.
2. Contrast of non-text graphics (WCAG 1.4.11): chart lines, icons, form borders.
3. Batch from a Canvas or Moodle course export.
4. Tables, part three: cells merged down rows, several header rows.
5. Agreement with veraPDF measured on public PDF/UA test corpora, published per release.

## License

MIT. ClearTag uses [pdf-lib](https://github.com/Hopding/pdf-lib) (MIT), [pdf.js](https://github.com/mozilla/pdf.js) (Apache-2.0), and [Tesseract](https://github.com/tesseract-ocr/tesseract) with its language data (Apache-2.0) through [tesseract.js-core](https://github.com/naptha/tesseract.js-core) (Apache-2.0).
