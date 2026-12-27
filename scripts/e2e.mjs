// End to end: serves the website build (dist/), opens it in Chromium and goes through the
// whole flow with real PDFs: check, screen-reader view, fix, download, report.
//
//   npm run build:site && npm run e2e
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { chromium } from 'playwright';

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist');
const FIX = join(ROOT, 'tests', 'fixtures');
const OUT = join(ROOT, 'out');
mkdirSync(OUT, { recursive: true });
if (!existsSync(join(DIST, 'index.html'))) throw new Error('Build the website first: npm run build:site');

const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
};
const server = createServer((req, res) => {
  const path = join(DIST, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/\/$/, '/index.html'));
  if (!path.startsWith(DIST) || !existsSync(path) || statSync(path).isDirectory()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' });
  createReadStream(path).pipe(res);
}).listen(0);
const base = `http://127.0.0.1:${server.address().port}/`;

let failures = 0;
const check = (ok, label) => {
  console.log(`${ok ? '✓' : '✗'} ${label}`);
  if (!ok) failures++;
  // In GitHub Actions, a failed check also becomes an annotation on the run.
  if (!ok && process.env.GITHUB_ACTIONS) console.log(`::error title=e2e::${label.replace(/\r?\n/g, ' ')}`);
};

// E2E_CHANNEL=msedge uses an installed Edge where Playwright's Chromium is not downloaded.
const browser = await chromium.launch(process.env.E2E_CHANNEL ? { channel: process.env.E2E_CHANNEL } : {});
const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1360, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('requestfailed', (r) => errors.push(`request failed: ${r.url()}`));
page.on('console', (m) => {
  if (m.type() === 'error' || m.type() === 'warning') console.log(`  console ${m.type()}: ${m.text().slice(0, 200)}`);
});
const external = [];
page.on('request', (r) => {
  if (!r.url().startsWith(base) && !r.url().startsWith('blob:') && !r.url().startsWith('data:')) external.push(r.url());
});

await page.goto(base);
check(await page.isVisible('text=Is your PDF accessible?'), 'start page shows');
check(!(await page.isVisible('#open-another')), '"Check another PDF" is hidden until a file is open');

// ---- a tagged PDF with planted problems ----
await page.setInputFiles('#file', join(FIX, 'writer.pdf'));
await page.waitForSelector('#work:not([hidden])', { timeout: 30_000 });
const summary = await page.textContent('#summary');
check(/4 failed/.test(summary), `summary counts the failures (${summary.replace(/\s+/g, ' ').slice(0, 90)})`);
// The page and its boxes render after the summary.
await page.waitForSelector('.box', { timeout: 15_000 }).catch(() => {});
check((await page.locator('.box').count()) > 10, 'reading-order boxes drawn on the page');
check(await page.isVisible('text=Heading styles are tagged as headings'), 'finds the heading style mapped to P');
await page.screenshot({ path: join(OUT, 'e2e-checks.png') });

await page.click('#tab-reader');
check((await page.textContent('#reader-list')).includes('Heading level 3'), 'screen reader view announces headings');
check((await page.locator('#reader-list .problem').count()) >= 1, 'screen reader view marks problems');
await page.locator('#reader-list .ann').nth(3).click();
await page.waitForSelector('.box.active', { timeout: 10_000 }).catch(() => {});
check((await page.locator('.box.active').count()) === 1, 'selecting an item highlights it on the page');

// Keyboard: arrows move between tabs.
await page.focus('#tab-reader');
await page.keyboard.press('ArrowRight');
check((await page.getAttribute('#tab-fix', 'aria-selected')) === 'true', 'arrow keys move between tabs');

await page.fill('#pane-fix textarea', 'Campus map with the library at the centre');
await page.click('#pane-fix button[type=submit]');
await page.waitForFunction(() => document.querySelector('#summary')?.textContent?.includes('Fixed copy'), null, { timeout: 30_000 });
const after = await page.textContent('#summary');
check(/0 failed/.test(after), `fixed copy has no failed checks (${after.replace(/\s+/g, ' ').slice(0, 90)})`);
await page.screenshot({ path: join(OUT, 'e2e-fixed.png') });

const [pdf] = await Promise.all([page.waitForEvent('download'), page.click('text=Download the fixed PDF')]);
const pdfPath = join(OUT, 'e2e-fixed.pdf');
await pdf.saveAs(pdfPath);
const bytes = readFileSync(pdfPath);
check(bytes.subarray(0, 5).toString() === '%PDF-' && bytes.length > 10_000, `fixed PDF downloads (${bytes.length} bytes)`);
check(bytes.includes('pdfuaid') || bytes.includes('Campus map'), 'fixed PDF carries the new metadata and alt text');

const [report] = await Promise.all([page.waitForEvent('download'), page.click('text=Download the report')]);
const reportPath = join(OUT, 'e2e-report.html');
await report.saveAs(reportPath);
const reportHtml = readFileSync(reportPath, 'utf8');
check(reportHtml.includes('Fixes applied') && reportHtml.includes('Needs a person'), 'report lists fixes and human checks');

// ---- an untagged PDF ----
await page.setInputFiles('#file', join(FIX, 'untagged.pdf'));
await page.waitForFunction(() => document.querySelector('#summary')?.textContent?.includes('not tagged'), null, { timeout: 30_000 });
check((await page.getAttribute('#tab-checks', 'aria-selected')) === 'true', 'a new file opens on the Checks tab');
await page.click('#tab-export');
const [html] = await Promise.all([page.waitForEvent('download'), page.click('text=Download the HTML version')]);
const htmlPath = join(OUT, 'e2e-rebuilt.html');
await html.saveAs(htmlPath);
const rebuilt = readFileSync(htmlPath, 'utf8');
const bodyStart = rebuilt.slice(rebuilt.indexOf('<main>'), rebuilt.indexOf('<main>') + 160).replace(/\s+/g, ' ');
check(rebuilt.includes('<h1>Quarterly Budget Report</h1>'), `untagged PDF rebuilt as HTML with a real heading (${bodyStart})`);

// ---- automatic tagging, then the fixes, on an untagged report ----
await page.setInputFiles('#file', join(FIX, 'untagged-rich.pdf'));
await page.waitForFunction(() => document.querySelector('#summary')?.textContent?.includes('not tagged'), null, { timeout: 30_000 });
await page.click('#summary .cta button');
await page.waitForFunction(() => document.querySelector('#summary')?.textContent?.includes('· tagged'), null, { timeout: 60_000 });
const read = (await page.textContent('#reader-list')).replace(/\s+/g, ' ');
check(
  read.includes('Heading level 1Annual Report') && read.includes('List, 3 items') && read.includes('Text field'),
  'automatic tags give headings, lists and form fields',
);
check(!read.includes('Page 1 of 3'), 'page numbers are artifacts, not read out');
await page.waitForSelector('.box', { timeout: 15_000 }).catch(() => {});
check((await page.locator('.box').count()) >= 8, 'the new reading order is drawn on the page');
await page.screenshot({ path: join(OUT, 'e2e-autotag.png') });
await page.click('#tab-fix');
check((await page.inputValue('#pane-fix input[data-field]')) === 'Your email', 'form field named from the label beside it');
check((await page.textContent('#pane-fix')).includes('Detected from the text: English'), 'language detected from the text');
await page.fill('#pane-fix textarea', 'Bar chart of spending by department');
await page.click('#pane-fix button[type=submit]');
// The summary already says "Fixed copy" after tagging; wait for the fixes' own result.
await page
  .waitForFunction(
    () =>
      document.querySelector('#summary')?.textContent?.includes('changes applied') &&
      !document.querySelector('#busy:not([hidden])') &&
      document.querySelector('#summary')?.textContent?.includes('“Annual Report”'),
    null,
    { timeout: 30_000 },
  )
  .catch(() => {});
const tagged = await page.textContent('#summary');
check(/1 failed/.test(tagged), `only unembedded fonts are left (${tagged.replace(/\s+/g, ' ').slice(0, 100)})`);
const [taggedPdf] = await Promise.all([page.waitForEvent('download'), page.click('text=Download the fixed PDF')]);
const taggedPath = join(OUT, 'e2e-autotagged.pdf');
await taggedPdf.saveAs(taggedPath);
const taggedBytes = readFileSync(taggedPath);
check(taggedBytes.includes('/StructTreeRoot') && taggedBytes.includes('/ParentTree'), `tagged PDF downloads (${taggedBytes.length} bytes)`);

// ---- tag editor and conformance report, on the tagged PDF ----
await page.setInputFiles('#file', join(FIX, 'writer.pdf'));
await page.waitForFunction(() => document.querySelector('#summary')?.textContent?.includes('4 failed'), null, { timeout: 30_000 });
await page.click('#tab-reader');
await page.locator('#reader-list .ann').first().click();
await page.selectOption('#reader-list .editor select', 'H1');
check((await page.textContent('#edit-bar')).includes('1 tag edit waiting'), 'tag editor queues an edit');
await page.click('#edit-bar >> text=Apply and check again');
await page.waitForFunction(() => document.querySelector('#summary')?.textContent?.includes('Fixed copy'), null, { timeout: 30_000 });
await page.click('#tab-reader');
const first = await page.locator('#reader-list .ann').first().textContent();
check(first.startsWith('Heading level 1'), `retagged element is announced as a heading (${first.slice(0, 40)})`);
await page.click('#tab-export');
const [acr] = await Promise.all([page.waitForEvent('download'), page.click('text=WCAG 2.1 report')]);
const acrPath = join(OUT, 'e2e-acr.html');
await acr.saveAs(acrPath);
const acrHtml = readFileSync(acrPath, 'utf8');
check(
  acrHtml.includes('Accessibility Conformance Report') && (acrHtml.match(/<th scope="row">/g) ?? []).length === 50,
  'conformance report covers the 50 WCAG 2.1 A and AA criteria',
);

// ---- contrast, measured from the rendered page ----
await page.setInputFiles('#file', join(FIX, 'contrast.pdf'));
await page.waitForSelector('.box.low-contrast', { timeout: 30_000 }).catch(() => {});
check((await page.locator('.box.low-contrast:not(.soft)').count()) === 1, 'the faint line is outlined as low contrast');
check((await page.locator('.box.low-contrast.soft').count()) === 1, 'the 16 pt grey line is marked as enough only if bold');
const contrast = await page.locator('.check', { hasText: 'Text has enough contrast' }).textContent();
check(
  /2\.[23]\d:1/.test(contrast) && contrast.includes('#aaaaaa'),
  `contrast check reports the measured ratio (${contrast.replace(/\s+/g, ' ').slice(0, 120)})`,
);
await page.screenshot({ path: join(OUT, 'e2e-contrast.png') });

// ---- many files ----
await page.setInputFiles(
  '#file',
  ['writer.pdf', 'untagged.pdf', 'contrast.pdf', 'typst-ua.pdf'].map((f) => join(FIX, f)),
);
await page.waitForFunction(() => document.querySelector('#batch-title')?.textContent === '4 PDFs checked', null, { timeout: 60_000 });
check((await page.locator('#batch-rows tr').count()) === 4, 'batch view lists every file');
check((await page.locator('#batch-rows tr').first().textContent()).includes('Needs work'), 'files that need the most work come first');
const [csv] = await Promise.all([page.waitForEvent('download'), page.click('#batch-csv')]);
const csvPath = join(OUT, 'e2e-triage.csv');
await csv.saveAs(csvPath);
check(readFileSync(csvPath, 'utf8').split('\n').length >= 5, 'triage CSV downloads');
await page.screenshot({ path: join(OUT, 'e2e-batch.png') });
await page.locator('#batch-rows button', { hasText: 'Open' }).last().click();
await page.waitForSelector('#work:not([hidden])', { timeout: 30_000 });
await page.click('#back-to-batch');
check(await page.isVisible('#batch'), 'a file opened from the list leads back to the list');
await page.click('#batch-fix');
await page.waitForSelector('#batch-zip:not([hidden])', { timeout: 120_000 });
const fixedMeta = await page.textContent('#batch-meta');
check(/→/.test(await page.textContent('#batch-rows')), `fix all shows before and after (${fixedMeta.slice(0, 80)})`);
const [zipFile] = await Promise.all([page.waitForEvent('download'), page.click('#batch-zip')]);
const zipPath = join(OUT, 'e2e-fixed.zip');
await zipFile.saveAs(zipPath);
const zipBytes = readFileSync(zipPath);
check(
  zipBytes.subarray(0, 2).toString() === 'PK' && zipBytes.includes('untagged-accessible.pdf') && zipBytes.includes('pdf-accessibility-triage.csv'),
  `fixed files download as one ZIP (${zipBytes.length} bytes)`,
);

// ---- a scanned PDF: read on this computer, tagged, and its doubtful words checked ----
await page.setInputFiles('#file', join(FIX, 'scanned.pdf'));
await page.waitForFunction(() => document.querySelector('#summary .read-scans'), null, { timeout: 30_000 });
check((await page.textContent('#summary')).includes('These pages are scans'), 'a scanned file is offered text recognition');
check((await page.locator('#summary .ocr-lang option').count()) === 9, 'eight languages to read, and one of your own');
await page.click('#summary .read-scans');
await page.waitForSelector('#busy-stop:not([hidden])', { timeout: 10_000 });
await page.click('#busy-stop');
await page.waitForSelector('#work:not([hidden])', { timeout: 30_000 });
check(await page.isVisible('#summary .read-scans'), 'reading can be stopped, and started again');
const began = Date.now();
await page.click('#summary .read-scans');
await page.waitForFunction(() => document.querySelector('#summary')?.textContent?.includes('· tagged'), null, { timeout: 120_000 });
console.log(`  three pages read and tagged in ${((Date.now() - began) / 1000).toFixed(1)} s`);
check((await page.getAttribute('#tab-fix', 'aria-selected')) === 'true', 'then it opens the words to check');
const crops = page.locator('.ocr-word canvas');
await page.waitForFunction(() => [...document.querySelectorAll('.ocr-word canvas')].some((c) => c.width !== 300), null, { timeout: 20_000 });
check((await crops.count()) > 0, `unsure words stand beside their picture (${(await page.textContent('#ocr-heading')).trim()})`);
await page.screenshot({ path: join(OUT, 'e2e-ocr.png') });
await page.fill('#pane-fix input[type=search]', 'Quarterly');
check((await page.locator('.ocr-word').count()) === 1, 'any word can be found');
await page.fill('.ocr-word input', 'Yearly');
await page.click('.ocr-save');
await page.waitForFunction(() => document.querySelector('#toast')?.textContent?.includes('1 word corrected'), null, { timeout: 30_000 });
await page.click('#tab-reader');
const heard = (await page.textContent('#reader-list')).replace(/\s+/g, ' ');
check(heard.includes('Heading level 1Annual Report') && heard.includes('Yearly Budget Report'), 'scans get headings, and the corrected word is read out');
await page.waitForTimeout(1500);
await page.screenshot({ path: join(OUT, 'e2e-ocr-reader.png') });
await page.click('#tab-export');
const [readPdf] = await Promise.all([page.waitForEvent('download'), page.click('text=Download the fixed PDF')]);
const readPath = join(OUT, 'e2e-scanned.pdf');
await readPdf.saveAs(readPath);
const readBytes = readFileSync(readPath);
check(readBytes.includes('/StructTreeRoot') && readBytes.includes('ClearTagBlank'), `searchable, tagged PDF downloads (${readBytes.length} bytes)`);

// ---- scans in Fix all ----
await page.setInputFiles(
  '#file',
  ['scanned.pdf', 'untagged.pdf'].map((f) => join(FIX, f)),
);
await page.waitForFunction(() => document.querySelector('#batch-title')?.textContent === '2 PDFs checked', null, { timeout: 60_000 });
check((await page.textContent('#batch-ocr')).includes('Read 3 scanned pages'), 'Fix all offers to read the scans');
await page.click('#batch-fix');
await page.waitForSelector('#batch-zip:not([hidden])', { timeout: 120_000 });
check(
  (await page.textContent('#batch-title')) === '2 files fixed',
  `scans are read and fixed with the rest (${(await page.textContent('#batch-meta')).slice(0, 80)})`,
);

check(errors.length === 0, `no page errors (${errors.slice(0, 3).join('; ') || 'none'})`);
check(external.length === 0, `nothing loaded from other hosts (${external.slice(0, 3).join(', ') || 'none'})`);

await browser.close();
server.close();
if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
