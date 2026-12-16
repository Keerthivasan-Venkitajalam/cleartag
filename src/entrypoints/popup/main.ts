import { browser } from 'wxt/browser';
import { putFile } from '../../ui/handoff';

// The toolbar button: reads the PDF open in this tab (activeTab grants access to it for this
// click only) and hands it to the studio tab. Nothing leaves the browser.

const status = document.getElementById('status')!;
const check = document.getElementById('check') as HTMLButtonElement;
const studio = (hash = '') => browser.runtime.getURL(`/studio.html${hash}` as '/studio.html');

document.getElementById('open')!.addEventListener('click', async () => {
  await browser.tabs.create({ url: studio() });
  window.close();
});

const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
const url = tab?.url ?? '';
const looksLikePdf = /^https?:/i.test(url) && (/\.pdf($|[?#])/i.test(url) || (tab?.title ?? '').toLowerCase().endsWith('.pdf'));
if (/^https?:/i.test(url)) {
  check.hidden = false;
  status.textContent = looksLikePdf ? 'A PDF is open in this tab.' : 'If this tab shows a PDF, ClearTag can check it.';
} else if (url.startsWith('file:')) {
  status.textContent = 'For a PDF on your computer, open it in ClearTag (your browser does not let extensions read local files by default).';
} else {
  status.textContent = 'Open a PDF in a tab, or choose one from your computer.';
}

check.addEventListener('click', async () => {
  check.disabled = true;
  status.textContent = 'Reading the PDF…';
  try {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error(`The site answered ${res.status}.`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!new TextDecoder('latin1').decode(bytes.subarray(0, 1024)).includes('%PDF-')) throw new Error('This tab does not show a PDF.');
    const name = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'document.pdf');
    const id = await putFile({ name: name.toLowerCase().endsWith('.pdf') ? name : `${name}.pdf`, url, bytes });
    await browser.tabs.create({ url: studio(`#doc=${id}`) });
    window.close();
  } catch (e) {
    status.textContent = `${e instanceof Error ? e.message : String(e)} Download it and open it in ClearTag instead.`;
    check.disabled = false;
  }
});
