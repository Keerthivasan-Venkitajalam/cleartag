import { defineConfig } from 'wxt';

// The Chrome Web Store rejects descriptions over 132 characters.
const DESCRIPTION = 'Check, tag and fix PDF accessibility (PDF/UA, WCAG 2.1) and hear what a screen reader reads. Private: nothing is uploaded.';
if (DESCRIPTION.length > 132) throw new Error(`Description is ${DESCRIPTION.length} characters; the store allows 132.`);

// https://wxt.dev/api/config.html
export default defineConfig({
  srcDir: 'src',
  // Explicit imports: the same studio code also builds as a plain website.
  imports: false,
  zip: { excludeSources: ['out/**', 'dist/**', 'coverage/**'] },
  manifest: ({ browser, manifestVersion }) => {
    // pdf.js decodes some image formats with WebAssembly.
    const csp = "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'";
    return {
      name: 'ClearTag – PDF accessibility checker',
      short_name: 'ClearTag',
      description: DESCRIPTION,
      // activeTab: read the PDF open in the current tab, only when the user clicks the button.
      permissions: ['activeTab', 'storage'],
      content_security_policy: manifestVersion === 3 ? { extension_pages: csp } : (csp as never),
      action: { default_title: 'Check this PDF' },
      // Opening ClearTag from the keyboard, for people who do not use a mouse.
      commands: { _execute_action: { suggested_key: { default: 'Alt+Shift+K' }, description: 'Check the PDF in this tab' } },
      icons: { 16: 'icon/16.png', 32: 'icon/32.png', 48: 'icon/48.png', 128: 'icon/128.png' },
      ...(browser === 'firefox'
        ? {
            browser_specific_settings: {
              gecko: { id: 'cleartag@cleartag.dev', strict_min_version: '140.0', data_collection_permissions: { required: ['none'] } },
            },
          }
        : {}),
    };
  },
});
