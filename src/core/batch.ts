import type { Audit } from './checks';

// Checking many PDFs at once (a course's files, a department's forms) and sorting them by how
// much work each needs, so remediation time goes where it matters.

export interface BatchRow {
  name: string;
  size: number;
  pages: number;
  tagged: boolean;
  passed: number;
  automated: number;
  fail: number;
  warn: number;
  review: number;
  /** Titles of the failed checks, most important first. */
  problems: string[];
  /** Failed checks ClearTag can fix here. */
  fixable: number;
  /** Scanned pages ClearTag can read, in a file without tags. */
  scanned: number;
  /** Set when the file could not be read. */
  error?: string;
  /** Rough effort: what is left once ClearTag's fixes are applied. */
  effort: 'Ready' | 'Quick fixes' | 'Needs work' | 'Rebuild' | 'Unreadable';
  /** After "Fix all": what is still failing, and what was changed. */
  after?: { fail: number; failed: string[]; applied: string[]; autoTagged: boolean; readPages: number };
}

/** Failed checks that mean going back to the source document. */
const HEAVY = new Set(['structure-tree', 'untagged-content', 'scanned', 'encrypted', 'fonts-unicode', 'contrast']);

/** `scanned`: how many pages text recognition would read (`pagesToRead`). */
export function batchRow(name: string, size: number, a: Audit, scanned = 0): BatchRow {
  const automated = a.results.filter((c) => c.status === 'pass' || c.status === 'fail' || c.status === 'warn');
  const failed = a.results.filter((c) => c.status === 'fail');
  const fixable = failed.filter((c) => c.fix).length;
  const heavy = failed.filter((c) => HEAVY.has(c.id));
  const effort: BatchRow['effort'] =
    // Untagged files, scans included, can be read and tagged here, then reviewed: work, not a rebuild.
    failed.some((c) => (c.id === 'scanned' && a.tagged) || c.id === 'encrypted')
      ? 'Rebuild'
      : heavy.length || failed.length - fixable > 0
        ? 'Needs work'
        : failed.length
          ? 'Quick fixes'
          : 'Ready';
  return {
    name,
    size,
    pages: a.pageCount,
    tagged: a.tagged,
    passed: automated.filter((c) => c.status === 'pass').length,
    automated: automated.length,
    fail: a.summary.fail,
    warn: a.summary.warn,
    review: a.summary.review,
    problems: [...heavy, ...failed.filter((c) => !HEAVY.has(c.id))].map((c) => c.title),
    fixable,
    scanned,
    effort,
  };
}

export function errorRow(name: string, size: number, error: string): BatchRow {
  return {
    name,
    size,
    pages: 0,
    tagged: false,
    passed: 0,
    automated: 0,
    fail: 0,
    warn: 0,
    review: 0,
    problems: [],
    fixable: 0,
    scanned: 0,
    error,
    effort: 'Unreadable',
  };
}

const ORDER: BatchRow['effort'][] = ['Unreadable', 'Rebuild', 'Needs work', 'Quick fixes', 'Ready'];

/** Most work first; within a group, most failures and then most pages first. */
export function sortRows(rows: BatchRow[]): BatchRow[] {
  return [...rows].sort((a, b) => ORDER.indexOf(a.effort) - ORDER.indexOf(b.effort) || b.fail - a.fail || b.pages - a.pages || a.name.localeCompare(b.name));
}

const csvCell = (v: string | number | boolean) => {
  const s = String(v);
  // Quote, and defuse spreadsheet formulas (=, +, -, @ at the start of a cell).
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) || safe !== s ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function toCsv(rows: BatchRow[]): string {
  const head = [
    'File',
    'Effort',
    'Pages',
    'Tagged',
    'Scanned pages',
    'Checks passed',
    'Checks',
    'Failed',
    'Fixable here',
    'Warnings',
    'Needs a person',
    'Failed checks',
    'Failed after fixes',
    'Still failing',
    'Changes made',
    'Error',
  ];
  const lines = sortRows(rows).map((r) =>
    [
      r.name,
      r.effort,
      r.pages,
      r.tagged ? 'yes' : 'no',
      r.scanned,
      r.passed,
      r.automated,
      r.fail,
      r.fixable,
      r.warn,
      r.review,
      r.problems.join('; '),
      r.after ? r.after.fail : '',
      r.after ? r.after.failed.join('; ') : '',
      r.after ? r.after.applied.join('; ') : '',
      r.error ?? '',
    ]
      .map(csvCell)
      .join(','),
  );
  // A byte order mark so Excel reads it as UTF-8.
  return `﻿${[head.join(','), ...lines].join('\r\n')}\r\n`;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export function batchHtml(rows: BatchRow[], version: string): string {
  const sorted = sortRows(rows);
  const count = (e: BatchRow['effort']) => rows.filter((r) => r.effort === e).length;
  const date = new Date().toISOString().slice(0, 10);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PDF accessibility triage: ${rows.length} files</title>
<style>
body{font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;max-width:80rem;margin:2rem auto;padding:0 1.25rem;color:#1f2328}
table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #d8dee4;padding:.45rem .55rem;text-align:left;vertical-align:top}thead th{background:#f6f8fa}td.n{text-align:right;font-variant-numeric:tabular-nums}
.meta{color:#57606a}
</style>
</head>
<body>
<main>
<h1>PDF accessibility triage</h1>
<p class="meta">${rows.length} files · ${date} · ClearTag ${esc(version)} · checked on this computer</p>
<p>${count('Rebuild')} need rebuilding from the source (encrypted, or scans inside a tagged file), ${count('Needs work')} need work, ${count('Quick fixes')} need only fixes ClearTag can make, ${count('Ready')} passed every automated check${count('Unreadable') ? `, ${count('Unreadable')} could not be read` : ''}. Every file still needs the manual review items.</p>
<table>
<thead><tr><th scope="col">File</th><th scope="col">Effort</th><th scope="col">Pages</th><th scope="col">Tagged</th><th scope="col">Failed</th><th scope="col">Fixable here</th><th scope="col">Failed checks</th>${rows.some((r) => r.after) ? '<th scope="col">After fixes</th>' : ''}</tr></thead>
<tbody>
${sorted
  .map(
    (r) =>
      `<tr><th scope="row">${esc(r.name)}</th><td>${r.effort}</td><td class="n">${r.pages}</td><td>${r.tagged ? 'yes' : 'no'}</td><td class="n">${r.fail}</td><td class="n">${r.fixable}</td><td>${esc(r.error ?? r.problems.join('; '))}</td>${rows.some((x) => x.after) ? `<td>${r.after ? `${r.after.fail} failed${r.after.failed.length ? `: ${esc(r.after.failed.join('; '))}` : ''}` : ''}</td>` : ''}</tr>`,
  )
  .join('\n')}
</tbody>
</table>
</main>
</body>
</html>
`;
}
