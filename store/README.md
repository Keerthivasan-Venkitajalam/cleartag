# Store listing kit

What the Chrome Web Store, Microsoft Edge Add-ons and Firefox Add-ons forms ask for.

## Listing

**Name:** ClearTag – PDF accessibility checker

**Short description** (from the manifest, under 132 characters):

> Check, tag and fix PDF accessibility (PDF/UA, WCAG 2.1) and hear what a screen reader reads. Private: nothing is uploaded.

**Category:** Productivity (Chrome: Tools / Accessibility)

**Description:**

> ClearTag checks whether a PDF is accessible to people who use screen readers, and fixes what can be fixed safely, entirely on your computer.
>
> • Checks against PDF/UA (ISO 14289-1) requirements that software can decide, as listed in the Matterhorn Protocol, and related WCAG 2.1 criteria. Every result names its requirement and the pages it affects.
> • Tags untagged PDFs automatically: headings, paragraphs, lists, tables, contents pages, figures, links and form fields from the layout, with running headers, footers and page numbers marked as artifacts. Pages look exactly the same.
> • Reads scanned pages (OCR) on your computer, in English, Spanish, French, German, Portuguese, Italian, Hindi and Tamil: the text goes invisibly under the print, gets tags, and the words it was unsure of are listed beside their picture for you to check.
> • Shows the reading order a screen reader follows as numbered boxes on the page, and outlines text and images that are not tagged at all.
> • Measures text contrast on the rendered page and shows the exact ratio of every faint line.
> • Retag and reorder elements in a simple tag editor.
> • Checks a whole folder of PDFs at once, sorts them by the work each needs, and fixes them all in one go into a ZIP.
> • Drafts an Accessibility Conformance Report (WCAG 2.1 or 2.2, Level A and AA) for procurement.
> • Lists what a screen reader announces, element by element, and can read it aloud.
> • Fixes the common problems without changing how pages look: title, language (detected from the text), heading levels, heading styles tagged as paragraphs, table header scope, link descriptions, form field names, tab order, alternative text for images and formulas, bookmarks and metadata. Then checks the fixed copy again.
> • Exports an accessible HTML version of the document and a report that keeps automated results apart from what a person must review.
>
> Built for the people who have to make documents accessible: faculty and instructional designers, government staff, publishers and anyone preparing for ADA Title II, Section 504 or the European Accessibility Act.
>
> Private by design: the PDF never leaves your computer. No account, no analytics, no server. Safe for student records, health and legal documents.
>
> Click the toolbar button on a PDF open in a tab, or open ClearTag and drop a file. Open source (MIT).

## Single purpose

> Check PDF documents for accessibility problems and repair the ones that can be repaired, on the user's computer.

## Permission justifications

| Permission | Justification |
|---|---|
| `activeTab` | When the user clicks the toolbar button on a tab showing a PDF, reads that PDF so it can be checked. Only for that tab and that click. |

**Remote code:** none. All code, including pdf.js and the text recogniser (WebAssembly) with their data files, ships in the package.

## Privacy practices

- **Tick:** *Website content* (the PDF the user chooses to check, processed only on the device).
- **Leave unticked:** everything else.
- **Certifications:** tick all three.
- **Privacy policy URL:** `https://github.com/Keerthivasan-Venkitajalam/cleartag/blob/main/PRIVACY.md`

## Images

`docs/store-autotag.jpg`, `docs/store-checks.jpg`, `docs/store-screen-reader.jpg`, `docs/store-contrast.jpg` and `docs/store-batch.jpg` (1280 × 800). Edge needs PNG: `magick in.jpg out.png`.

## Test instructions for reviewers

1. Open any PDF in a tab, for example https://www.irs.gov/pub/irs-pdf/fw9.pdf, and click the ClearTag toolbar button, then **Check this PDF**.
2. ClearTag opens in a new tab with the results. Try the **Screen reader** and **Fix** tabs; **Apply fixes** and **Export** download files.
3. For text recognition, open a scanned PDF in ClearTag (`tests/fixtures/scanned.pdf` in the repository) and choose **Read the text**.
4. No account is needed; nothing is sent anywhere.
