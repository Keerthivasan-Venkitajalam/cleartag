import type { Audit, CheckResult } from './checks';
import { pageList } from './checks';

// A self-contained, accessible HTML report: what passed, what failed, what a person still
// has to review. It never claims legal compliance; it says which checks were automated.

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const STATUS: Record<CheckResult['status'], string> = { pass: 'Passed', fail: 'Failed', warn: 'Warning', review: 'Needs review', na: 'Not applicable' };

export function reportHtml(a: Audit, file: { name: string; size: number }, version: string, applied: string[] = []): string {
  const rows = (filter: (c: CheckResult) => boolean) =>
    a.results
      .filter(filter)
      .map(
        (c) => `<tr class="${c.status}">
<th scope="row">${esc(c.title)}</th>
<td>${STATUS[c.status]}</td>
<td>${esc(c.detail)}${c.pages?.length ? ` <span class="pages">(${esc(pageList(c.pages))})</span>` : ''}<br><span class="help">${esc(c.help)}</span></td>
<td>${c.matterhorn ? `Matterhorn ${esc(c.matterhorn)}` : ''}${c.wcag?.length ? `${c.matterhorn ? '<br>' : ''}WCAG ${esc(c.wcag.join(', '))}` : ''}</td>
</tr>`,
      )
      .join('\n');
  const automated = a.results.filter((c) => c.status !== 'review' && c.status !== 'na');
  const date = new Date().toISOString().slice(0, 10);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Accessibility report: ${esc(file.name)}</title>
<style>
body{font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;max-width:68rem;margin:2rem auto;padding:0 1.25rem;color:#1f2328}
h1{font-size:1.7rem;margin:0 0 .3rem}.meta{color:#57606a;margin:0 0 1.5rem}
.cards{display:flex;gap:.75rem;flex-wrap:wrap;margin:1rem 0 1.5rem}.card{border:1px solid #d0d7de;border-radius:10px;padding:.6rem 1rem;min-width:8rem}.card b{display:block;font-size:1.5rem}
table{border-collapse:collapse;width:100%;margin:.5rem 0 2rem}th,td{border-bottom:1px solid #d8dee4;padding:.55rem .6rem;text-align:left;vertical-align:top}thead th{background:#f6f8fa}
tr.fail td:nth-child(2){color:#b42318;font-weight:600}tr.pass td:nth-child(2){color:#1a7f37;font-weight:600}tr.warn td:nth-child(2){color:#9a6700;font-weight:600}tr.review td:nth-child(2){color:#0550ae;font-weight:600}
.help{color:#57606a;font-size:.92em}.pages{color:#57606a}.notice{border-left:4px solid #0969da;background:#f2f7ff;padding:.6rem 1rem;margin:1rem 0}
</style>
</head>
<body>
<main>
<h1>Accessibility report</h1>
<p class="meta">${esc(file.name)} · ${a.pageCount} page${a.pageCount === 1 ? '' : 's'} · ${(file.size / 1024).toFixed(0)} KB · checked ${date} with ClearTag ${esc(version)}, on this computer</p>
<div class="cards" role="list">
<div class="card" role="listitem"><b>${a.summary.fail}</b>failed</div>
<div class="card" role="listitem"><b>${a.summary.warn}</b>warnings</div>
<div class="card" role="listitem"><b>${a.summary.pass}</b>passed</div>
<div class="card" role="listitem"><b>${a.summary.review}</b>need a person</div>
</div>
<p class="notice">${automated.length} checks were made automatically, covering PDF/UA-1 (ISO 14289-1) requirements that software can decide, as listed in the Matterhorn Protocol, and related WCAG 2.1 criteria. Passing them does not by itself make a document accessible or legally compliant: the items under “Needs a person” must be checked by someone, ideally with a screen reader.</p>
${applied.length ? `<h2>Fixes applied</h2><ul>${applied.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
<h2>Automated checks</h2>
<table>
<thead><tr><th scope="col">Check</th><th scope="col">Result</th><th scope="col">Details</th><th scope="col">Reference</th></tr></thead>
<tbody>
${rows((c) => c.status !== 'review' && c.status !== 'na')}
</tbody>
</table>
<h2>Needs a person</h2>
<table>
<thead><tr><th scope="col">Check</th><th scope="col">Result</th><th scope="col">What to look for</th><th scope="col">Reference</th></tr></thead>
<tbody>
${rows((c) => c.status === 'review')}
</tbody>
</table>
</main>
</body>
</html>
`;
}
