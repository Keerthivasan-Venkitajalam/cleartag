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

check(errors.length === 0, `no page errors (${errors.slice(0, 3).join('; ') || 'none'})`);
check(external.length === 0, `nothing loaded from other hosts (${external.slice(0, 3).join(', ') || 'none'})`);

await browser.close();
server.close();
if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
