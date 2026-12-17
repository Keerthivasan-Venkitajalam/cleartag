# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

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

[0.2.0]: https://github.com/Keerthivasan-Venkitajalam/cleartag/releases/tag/v0.2.0
[0.1.0]: https://github.com/Keerthivasan-Venkitajalam/cleartag/releases/tag/v0.1.0
