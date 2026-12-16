# Privacy

ClearTag reads the PDFs you give it, in your browser, and nowhere else.

- **No uploads.** Files are read and changed in memory on your computer. ClearTag has no server.
- **No tracking.** No analytics, no telemetry, no accounts, no cookies.
- **No network requests.** The extension and the website load nothing from other hosts: pdf.js, its character maps and fonts ship with the app.
- **Permissions.** The extension asks for `activeTab`, which lets it read the PDF in the current tab only when you click its button, and `storage`, used for one thing: passing that PDF from the button to ClearTag's own tab (in the browser's local database, deleted as soon as it is read). It has no host permissions.
- **Downloads.** Fixed PDFs, reports and HTML versions are created on your computer and saved where you choose.

Questions: open an issue at https://github.com/Keerthivasan-Venkitajalam/cleartag/issues
