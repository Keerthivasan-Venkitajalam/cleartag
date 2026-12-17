import { PDFArray, PDFDict, PDFName } from 'pdf-lib';
import type { Audit, CheckResult } from './checks';
import type { Model } from './model';

// A draft Accessibility Conformance Report for one document: every WCAG 2.1 Level A and AA
// success criterion with a conformance level in the terms procurement offices use (Supports,
// Partially Supports, Does Not Support, Not Applicable, Not Evaluated), filled in from the checks
// and plainly marked where a person has to decide. It is a starting point, never a certificate.

export type Conformance = 'Supports' | 'Partially Supports' | 'Does Not Support' | 'Not Applicable' | 'Not Evaluated';

export interface Criterion {
  sc: string;
  name: string;
  level: 'A' | 'AA';
  conformance: Conformance;
  remarks: string;
}

const CRITERIA: Array<[string, string, 'A' | 'AA']> = [
  ['1.1.1', 'Non-text Content', 'A'],
  ['1.2.1', 'Audio-only and Video-only (Prerecorded)', 'A'],
  ['1.2.2', 'Captions (Prerecorded)', 'A'],
  ['1.2.3', 'Audio Description or Media Alternative (Prerecorded)', 'A'],
  ['1.2.4', 'Captions (Live)', 'AA'],
  ['1.2.5', 'Audio Description (Prerecorded)', 'AA'],
  ['1.3.1', 'Info and Relationships', 'A'],
  ['1.3.2', 'Meaningful Sequence', 'A'],
  ['1.3.3', 'Sensory Characteristics', 'A'],
  ['1.3.4', 'Orientation', 'AA'],
  ['1.3.5', 'Identify Input Purpose', 'AA'],
  ['1.4.1', 'Use of Color', 'A'],
  ['1.4.2', 'Audio Control', 'A'],
  ['1.4.3', 'Contrast (Minimum)', 'AA'],
  ['1.4.4', 'Resize Text', 'AA'],
  ['1.4.5', 'Images of Text', 'AA'],
  ['1.4.10', 'Reflow', 'AA'],
  ['1.4.11', 'Non-text Contrast', 'AA'],
  ['1.4.12', 'Text Spacing', 'AA'],
  ['1.4.13', 'Content on Hover or Focus', 'AA'],
  ['2.1.1', 'Keyboard', 'A'],
  ['2.1.2', 'No Keyboard Trap', 'A'],
  ['2.1.4', 'Character Key Shortcuts', 'A'],
  ['2.2.1', 'Timing Adjustable', 'A'],
  ['2.2.2', 'Pause, Stop, Hide', 'A'],
  ['2.3.1', 'Three Flashes or Below Threshold', 'A'],
  ['2.4.1', 'Bypass Blocks', 'A'],
  ['2.4.2', 'Page Titled', 'A'],
  ['2.4.3', 'Focus Order', 'A'],
  ['2.4.4', 'Link Purpose (In Context)', 'A'],
  ['2.4.5', 'Multiple Ways', 'AA'],
  ['2.4.6', 'Headings and Labels', 'AA'],
  ['2.4.7', 'Focus Visible', 'AA'],
  ['2.5.1', 'Pointer Gestures', 'A'],
  ['2.5.2', 'Pointer Cancellation', 'A'],
  ['2.5.3', 'Label in Name', 'A'],
  ['2.5.4', 'Motion Actuation', 'A'],
  ['3.1.1', 'Language of Page', 'A'],
  ['3.1.2', 'Language of Parts', 'AA'],
  ['3.2.1', 'On Focus', 'A'],
  ['3.2.2', 'On Input', 'A'],
  ['3.2.3', 'Consistent Navigation', 'AA'],
  ['3.2.4', 'Consistent Identification', 'AA'],
  ['3.3.1', 'Error Identification', 'A'],
  ['3.3.2', 'Labels or Instructions', 'A'],
  ['3.3.3', 'Error Suggestion', 'AA'],
  ['3.3.4', 'Error Prevention (Legal, Financial, Data)', 'AA'],
  ['4.1.1', 'Parsing', 'A'],
  ['4.1.2', 'Name, Role, Value', 'A'],
  ['4.1.3', 'Status Messages', 'AA'],
];

/** Added by WCAG 2.2 (October 2023), which also made 4.1.1 Parsing obsolete. */
const CRITERIA_22: Array<[string, string, 'A' | 'AA']> = [
  ['2.4.11', 'Focus Not Obscured (Minimum)', 'AA'],
  ['2.5.7', 'Dragging Movements', 'AA'],
  ['2.5.8', 'Target Size (Minimum)', 'AA'],
  ['3.2.6', 'Consistent Help', 'A'],
  ['3.3.7', 'Redundant Entry', 'A'],
  ['3.3.8', 'Accessible Authentication (Minimum)', 'AA'],
];

export type WcagVersion = '2.1' | '2.2';

const order = (sc: string) =>
  sc
    .split('.')
    .map((n) => n.padStart(3, '0'))
    .join('.');

function criteriaFor(v: WcagVersion) {
  if (v === '2.1') return CRITERIA;
  return [...CRITERIA.filter(([sc]) => sc !== '4.1.1'), ...CRITERIA_22].sort((a, b) => order(a[0]).localeCompare(order(b[0])));
}

/** What the document contains that decides whether some criteria apply at all. */
export interface Features {
  media: boolean;
  forms: boolean;
  javascript: boolean;
  links: boolean;
  images: boolean;
}

export function featuresOf(model: Model): Features {
  const subtypes = new Set<string>();
  for (const p of model.pages)
    for (const a of p.annots) {
      const s = a.get(PDFName.of('Subtype'));
      if (s instanceof PDFName) subtypes.add(s.decodeText());
    }
  const acro = model.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  const fields = acro?.lookupMaybe(PDFName.of('Fields'), PDFArray);
  const names = model.catalog.lookupMaybe(PDFName.of('Names'), PDFDict);
  return {
    media: ['RichMedia', 'Movie', 'Sound', 'Screen', '3D'].some((s) => subtypes.has(s)),
    forms: (fields?.size() ?? 0) > 0 || subtypes.has('Widget'),
    javascript: !!names?.get(PDFName.of('JavaScript')) || model.catalog.has(PDFName.of('OpenAction')),
    links: subtypes.has('Link'),
    images: model.pages.some((p) => p.scan.images > 0),
  };
}

/** Failures that mean nothing under the criterion can be relied on. */
const BLOCKING = new Set(['structure-tree', 'encrypted', 'scanned', 'language', 'title']);

export function conformance(a: Audit, f: Features, version: WcagVersion = '2.1'): Criterion[] {
  const by = new Map<string, CheckResult[]>();
  for (const c of a.results) for (const sc of c.wcag ?? []) (by.get(sc) ?? by.set(sc, []).get(sc)!).push(c);
  const na = (why: string) => ({ conformance: 'Not Applicable' as Conformance, remarks: why });
  return criteriaFor(version).map(([sc, name, level]) => {
    const base = { sc, name, level };
    // WCAG 2.2's new criteria, for a document.
    if (sc === '2.5.7') return { ...base, ...na('Nothing in a PDF document is operated by dragging.') };
    if (sc === '3.3.8') return { ...base, ...na('The document has no sign-in or other authentication step.') };
    if (sc === '3.2.6') return { ...base, ...na('Applies to help offered across a set of web pages; a single document has none.') };
    if (sc === '3.3.7')
      return f.forms
        ? { ...base, conformance: 'Not Evaluated', remarks: 'The document has form fields: check that nothing asks for the same information twice.' }
        : { ...base, ...na('The document has no form fields.') };
    if (sc === '2.4.11' || sc === '2.5.8')
      return f.forms || f.links
        ? {
            ...base,
            conformance: 'Not Evaluated',
            remarks:
              sc === '2.5.8'
                ? 'Links and fields: check that each target is at least 24 by 24 CSS pixels at 100% zoom, or spaced so it is.'
                : 'Focus is drawn by the PDF viewer; check that nothing in the document covers a focused link or field.',
          }
        : { ...base, ...na('The document has no links or form fields to focus or press.') };
    if (sc.startsWith('1.2.') || sc === '1.4.2' || sc === '2.2.2' || sc === '2.3.1') {
      if (!f.media) return { ...base, ...na('The document contains no audio, video or animation.') };
      return { ...base, conformance: 'Not Evaluated', remarks: 'The document contains media: check captions, descriptions and controls by hand.' };
    }
    if (['1.3.5', '3.2.2', '3.3.1', '3.3.2', '3.3.3', '3.3.4'].includes(sc) && !f.forms) return { ...base, ...na('The document has no form fields.') };
    if (sc === '2.2.1' && !f.javascript && !f.forms) return { ...base, ...na('Nothing in the document has a time limit.') };
    if (['2.1.4', '2.5.1', '2.5.2', '2.5.4', '1.4.13', '4.1.3'].includes(sc) && !f.javascript && !f.forms)
      return { ...base, ...na('Static document: the PDF viewer provides keyboard, pointer and focus behaviour.') };
    if (sc === '4.1.1') return { ...base, ...na('Applies to markup languages; W3C 2023 errata treat it as always satisfied.') };
    if (sc === '1.4.4' || sc === '1.3.4')
      return { ...base, conformance: 'Supports', remarks: 'PDF viewers zoom and rotate the document; nothing in the file prevents it.' };
    const checks = by.get(sc) ?? [];
    const failed = checks.filter((c) => c.status === 'fail');
    const warned = checks.filter((c) => c.status === 'warn');
    const review = checks.filter((c) => c.status === 'review');
    const passed = checks.filter((c) => c.status === 'pass');
    const list = (cs: CheckResult[]) => cs.map((c) => `${c.title}: ${c.detail}`).join(' ');
    if (failed.length) {
      // Some failures sink the whole criterion, whatever else passed (no tags at all, a scan).
      const total = failed.some((c) => BLOCKING.has(c.id)) || !(passed.length || warned.length);
      return { ...base, conformance: total ? 'Does Not Support' : 'Partially Supports', remarks: list(failed) };
    }
    if (warned.length) return { ...base, conformance: 'Partially Supports', remarks: list(warned) };
    if (review.length)
      return {
        ...base,
        conformance: 'Not Evaluated',
        remarks: `${passed.length ? `Automated checks passed (${passed.map((c) => c.title.toLowerCase()).join('; ')}). ` : ''}A person must confirm: ${review.map((c) => c.help).join(' ')}`,
      };
    if (passed.length) return { ...base, conformance: 'Supports', remarks: `Automated checks passed: ${passed.map((c) => c.title.toLowerCase()).join('; ')}.` };
    return { ...base, conformance: 'Not Evaluated', remarks: 'Not checked automatically: needs a person.' };
  });
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export function acrHtml(a: Audit, f: Features, file: { name: string }, version: string, wcag: WcagVersion = '2.1'): string {
  const rows = conformance(a, f, wcag);
  const spec = wcag === '2.2' ? 'WCAG22' : 'WCAG21';
  const tally = (c: Conformance) => rows.filter((r) => r.conformance === c).length;
  const table = (level: 'A' | 'AA') => `<h2>Table: WCAG ${wcag} Level ${level}</h2>
<table>
<thead><tr><th scope="col">Criteria</th><th scope="col">Conformance Level</th><th scope="col">Remarks and Explanations</th></tr></thead>
<tbody>
${rows
  .filter((r) => r.level === level)
  .map(
    (r) =>
      `<tr><th scope="row"><a href="https://www.w3.org/TR/${spec}/#${slug(r.name)}">${r.sc} ${esc(r.name)}</a> (Level ${r.level})</th><td class="c-${slug(r.conformance)}">${r.conformance}</td><td>${esc(r.remarks)}</td></tr>`,
  )
  .join('\n')}
</tbody>
</table>`;
  const date = new Date().toISOString().slice(0, 10);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Accessibility Conformance Report (draft): ${esc(file.name)}</title>
<style>
body{font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;max-width:72rem;margin:2rem auto;padding:0 1.25rem;color:#1f2328}
h1{font-size:1.7rem;margin:0 0 .3rem}.meta{color:#57606a}dl{display:grid;grid-template-columns:max-content 1fr;gap:.3rem 1rem}dt{font-weight:600}
table{border-collapse:collapse;width:100%;margin:.5rem 0 2rem}th,td{border:1px solid #d0d7de;padding:.5rem .6rem;text-align:left;vertical-align:top}thead th{background:#f6f8fa}
.c-supports{color:#1a7f37;font-weight:600}.c-does-not-support{color:#b42318;font-weight:600}.c-partially-supports{color:#9a6700;font-weight:600}.c-not-evaluated{color:#0550ae;font-weight:600}.c-not-applicable{color:#57606a}
.notice{border-left:4px solid #9a6700;background:#fff8e5;padding:.6rem 1rem;margin:1rem 0}
</style>
</head>
<body>
<main>
<h1>Accessibility Conformance Report (draft)</h1>
<p class="meta">WCAG ${wcag} Level A and AA · for one document${wcag === '2.1' ? ' · the standard named by the ADA Title II rule and EN 301 549' : ''}</p>
<dl>
<dt>Document</dt><dd>${esc(file.name)}${a.title ? ` (“${esc(a.title)}”)` : ''}, ${a.pageCount} page${a.pageCount === 1 ? '' : 's'}</dd>
<dt>Report date</dt><dd>${date}</dd>
<dt>Evaluation methods</dt><dd>Automated checks by ClearTag ${esc(version)} (PDF/UA-1 Matterhorn Protocol checkpoints and related WCAG criteria; contrast measured from the rendered pages where shown). Criteria marked “Not Evaluated” need a person, ideally with a screen reader.</dd>
<dt>Summary</dt><dd>${tally('Supports')} supports · ${tally('Partially Supports')} partially supports · ${tally('Does Not Support')} does not support · ${tally('Not Evaluated')} not evaluated · ${tally('Not Applicable')} not applicable</dd>
</dl>
<p class="notice">This is a draft made by software. Fill in the “Not Evaluated” rows and check every remark before you publish it or send it to a buyer. Software checks can show a document fails; they can not show on their own that it conforms.</p>
${table('A')}
${table('AA')}
<p class="meta">Conformance terms as used in Accessibility Conformance Reports: Supports, Partially Supports, Does Not Support, Not Applicable, Not Evaluated.</p>
</main>
</body>
</html>
`;
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
