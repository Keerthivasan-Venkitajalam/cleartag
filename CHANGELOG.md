# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.8.1] - 2026-12-28

### Fixed
- The suggested document language is the one most of the text is written in: a long quotation or an appendix in another script no longer decides it. Japanese is counted in kana and kanji together, so documents full of Latin names are recognised more often.

## [0.8.0] - 2026-12-28

### Added
- **Text recognition for scanned pages (OCR), on the device**: "Read the text" writes the recognised text invisibly under the print and tags the result. English, Spanish, French, German, Portuguese, Italian, Hindi and Tamil are included; other Tesseract language files can be opened from disk. Nothing is downloaded or uploaded.
- Tilted, shadowed and grainy scans are evened out for reading, and pages scanned sideways or upside down are turned upright. Pictures on a scanned page become figures.
- **Words to check**: the words the recogniser was unsure of, each beside its picture, and a search for any other word. Corrections change the text in place and keep the tags. Pages that could hardly be read are named.
- Fix all can read the scans in a folder too, and the triage CSV has a "Scanned pages" column.
- New review items: recognised text compared with the page (Matterhorn 08-001), pages that are only a picture with alternative text, and faint print on scans.

### Changed
- Untagged scans count as "Needs work" in the batch view, not "Rebuild".
- Automatic tagging finds more titles: numbered bold ones right above their paragraph ("1. Introduction" was often taken for a list item), and bold ones a little larger than the text. The bold header row of a table is no longer taken for one.
- Text on a slightly tilted page stays in its paragraph.
- The box of a clipped image is the part that shows.
- The extension grows from 4 MB to 20 MB (a 16 MB download), most of it language data.

### Fixed
- Automatic tagging could skip a heading level on pages whose reading order was taken from the layout.

## [0.7.1] - 2026-12-21

### Changed
- The extension no longer asks for the `storage` permission, which it did not need: the PDF is passed to ClearTag's page through IndexedDB.

## [0.7.0] - 2026-12-19

### Added
- **Group items by hand**: in the screen-reader view, Shift-click several items at the same level (or use "Pick for a group" in the editor) and make them a list, one item each, or a table filled row by row with the number of columns you choose and its first row as column headers. Each item keeps its content; the group takes the first item's place in the reading order.

## [0.6.0] - 2026-12-18

### Added
- **Tag an area**: in a tagged PDF, drag a box on the page around untagged text or images and choose what it is (paragraph, heading, figure, caption, note or decoration). The new element goes into the reading order after the element above it, and the page draws exactly as before.
- **Mark as decoration** in the tag editor: an element's content becomes an artifact and the element leaves the structure tree.
- A fix that marks untagged lines, fills and shading in a tagged PDF as decoration, also applied by batch Fix all. Untagged text and images are left for a person.

## [0.5.0] - 2026-12-18

### Added
- Reading order from the layout in automatic tagging, for pages whose text frames are drawn out of order: columns are read top to bottom, then left to right, with full-width titles and footnotes in place. The drawing order is kept when it already reads sensibly, by columns or by rows (a step beside its description), and on rotated pages. Small pieces such as parts of a formula stay with the text drawn before them.
- Table cells that span columns get `ColSpan`, and the first column becomes row headers (scope Row) when it is bold or labels beside numbers.

### Fixed
- Old tag marks inside reused drawings (form XObjects), left from a tagged original whose tags were lost, were left pointing nowhere after automatic tagging. They are cleared, as on the pages.
- Text under a cell that spans columns could be left untagged.

## [0.4.0] - 2026-12-18

### Added
- Tables in automatic tagging: text aligned in two or more columns over three or more rows becomes a table, with a header row (column scope) and wrapped cell text kept in its cell.
- Tables of contents (dot leaders and page numbers) become `TOC` and `TOCI`, announced as "Table of contents" with one entry per line.
- Lists drawn with the number or bullet in its own column are tagged as lists with the marker as `Lbl`, not as tables.
- WCAG 2.2 conformance report next to the WCAG 2.1 one: the six new criteria, and 4.1.1 left out as WCAG 2.2 does.

### Changed
- Empty table cells are no longer reported as empty tags.

## [0.3.0] - 2026-12-17

### Added
- Automatic tagging of untagged PDFs, on the computer: headings (from size, weight, and numbered titles in capitals), paragraphs, bullet and numbered lists, figures with bounding boxes, links with the words under them, form fields and other annotations, and running headers, footers, page numbers and decorations as artifacts. Pages draw exactly as before; tests compare pdf.js's operator lists. Available from the summary and the Fix tab, with "start over" to undo.
- Fix all in batch mode: tags untagged files and applies every fix that needs no person to every file, shows failed checks before and after, and downloads the fixed files as one ZIP with the triage CSV and report.
- Form field checks (every field has a name; fields are tagged) and a fix that names fields from the label printed beside them.
- The document language is detected from the text (scripts, then common words for Latin-script languages) and offered in the Fix tab.
- Internal links get descriptions from their destination ("Section 3", "Reference vaswani2017").
- The screen-reader view announces form fields by kind and name, and links without text by their description.
- Keyboard shortcut Alt+Shift+K to check the PDF in the current tab.

### Changed
- Batch effort: untagged files with real text are "Needs work" (ClearTag can tag them), not "Rebuild"; "Rebuild" is for scanned and encrypted files.

### Fixed
- Text inside artifacts was outlined on the page as untagged.
- Text set at an angle got a wrong box on the page.
- Alternative text typed after moving elements in the tag editor could go to the wrong figure.

## [0.2.0] - 2026-12-17

### Added
- Text contrast measured from the rendered page (WCAG 1.4.3): every text run's ratio against what is actually behind it, with anti-aliasing ignored, invisible OCR text skipped and busy backgrounds set aside for review. Faint text is outlined on the page with its colors; 14–18 pt text that passes only if bold is marked separately.
- Images in the reading-order overlay: the content-stream scanner now follows the transformation matrix, so figures get their own boxes, and untagged images are outlined.
- Tag editor in the screen-reader view: retag an element (P, H1–H6, Caption, Note, quotes, Code, Figure, Formula, Span, Div) or move it in the reading order. Edits are applied with the fixes, always to the original file.
- Batch triage: drop many PDFs to sort them by effort, open any of them, and download a CSV (safe against spreadsheet formulas) or an HTML triage report.
- Accessibility Conformance Report (draft) export: all 50 WCAG 2.1 A and AA criteria with a conformance level and remarks.
- Alt-text drafts from the browser's on-device model (Chrome's Prompt API with image input), offered only where the browser has it.

### Fixed
- Resizing the window before opening a file broke the page view.
- A document title tagged `Title` (as Typst does) was reported as a heading style that should be a heading, even when the document has its own H1.

## [0.1.0] - 2026-12-17

### Added
- Checks against PDF/UA-1 requirements software can decide (Matterhorn Protocol checkpoints 01, 02, 06, 07, 08, 09, 10, 11, 13, 14, 15, 17, 28, 31) and related WCAG 2.1 criteria, each with its references, affected pages and elements, and a separate list of what a person must review.
- A content-stream scanner that follows marked content across a page's split streams, into form XObjects and through named property lists, and ignores empty sequences.
- Reading order drawn on the page as numbered boxes, untagged text outlined in red, and a screen-reader view that can read aloud.
- Fixes that change only structure and metadata: title, language, window title, XMP, heading styles mapped to paragraphs, skipped heading levels, table header scope, link descriptions, tab order, alternative text, bookmarks from headings, and the PDF/UA identifier when nothing unfixable remains. The fixed copy is checked again.
- Exports: the fixed PDF, an accessible HTML version (from the tags, or rebuilt from the layout), and an HTML report.
- Browser extension (Chrome, Edge, Firefox) with only `activeTab` and `storage`, and the same app as a website.

[0.7.1]: ../../compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/Keerthivasan-Venkitajalam/cleartag/releases/tag/v0.7.0
[0.6.0]: https://github.com/Keerthivasan-Venkitajalam/cleartag/releases/tag/v0.6.0
[0.5.0]: https://github.com/Keerthivasan-Venkitajalam/cleartag/releases/tag/v0.5.0
[0.4.0]: https://github.com/Keerthivasan-Venkitajalam/cleartag/releases/tag/v0.4.0
[0.3.0]: https://github.com/Keerthivasan-Venkitajalam/cleartag/releases/tag/v0.3.0
[0.2.0]: https://github.com/Keerthivasan-Venkitajalam/cleartag/releases/tag/v0.2.0
[0.1.0]: https://github.com/Keerthivasan-Venkitajalam/cleartag/releases/tag/v0.1.0
