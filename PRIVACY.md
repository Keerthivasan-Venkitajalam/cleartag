# Privacy

ClearTag reads the PDFs you give it, in your browser, and nowhere else.

- **No uploads.** Files are read and changed in memory on your computer. ClearTag has no server.
- **No tracking.** No analytics, no telemetry, no accounts, no cookies.
- **No network requests.** The extension and the website load nothing from other hosts: pdf.js with its character maps and fonts, and the text recogniser with its language data, ship with the app. Scanned pages are read on your computer. A language file you add yourself is opened from your disk and not kept.
- **Permissions.** The extension asks for one permission, `activeTab`, which lets it read the PDF in the current tab only when you click its button. The PDF is passed from the button to ClearTag's own tab through the browser's local database (IndexedDB, which needs no permission) and deleted as soon as it is read. It has no host permissions.
- **Downloads.** Fixed PDFs, reports and HTML versions are created on your computer and saved where you choose.

Questions: open an issue at https://github.com/Keerthivasan-Venkitajalam/cleartag/issues
