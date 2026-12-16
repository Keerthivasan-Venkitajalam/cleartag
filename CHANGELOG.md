# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-17

### Added
- Checks against PDF/UA-1 requirements software can decide (Matterhorn Protocol checkpoints 01, 02, 06, 07, 08, 09, 10, 11, 13, 14, 15, 17, 28, 31) and related WCAG 2.1 criteria, each with its references, affected pages and elements, and a separate list of what a person must review.
- A content-stream scanner that follows marked content across a page's split streams, into form XObjects and through named property lists, and ignores empty sequences.
- Reading order drawn on the page as numbered boxes, untagged text outlined in red, and a screen-reader view that can read aloud.
- Fixes that change only structure and metadata: title, language, window title, XMP, heading styles mapped to paragraphs, skipped heading levels, table header scope, link descriptions, tab order, alternative text, bookmarks from headings, and the PDF/UA identifier when nothing unfixable remains. The fixed copy is checked again.
- Exports: the fixed PDF, an accessible HTML version (from the tags, or rebuilt from the layout), and an HTML report.
- Browser extension (Chrome, Edge, Firefox) with only `activeTab` and `storage`, and the same app as a website.

[0.1.0]: https://github.com/Keerthivasan-Venkitajalam/cleartag/releases/tag/v0.1.0
