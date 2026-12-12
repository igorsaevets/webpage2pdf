# webpage2pdf — Privacy Policy

**Last updated:** 2026-12-12
**Extension:** webpage2pdf — desktop PDF with text layer (Chrome MV3)
**Contact:** https://github.com/igorsaevets/webpage2pdf (Issues)

## Single purpose
Save the currently open webpage as a PDF that looks exactly like the desktop version in Chrome, with selectable text and the page URL in the footer.

## What data we access
- **Page content** (DOM, images, styles) of the active tab — only when you click “Save as PDF”. Content is rendered via Chrome DevTools Protocol (`Page.printToPDF`) into a PDF entirely inside your browser.

## What we collect, store, or transmit
- **We do not collect, store, or transmit any personal data to any server.** The extension works fully offline after installation.
- **No analytics, no tracking, no ads, no remote code.**
- All settings (paper size A4/Letter, save mode, subfolder name) are stored locally via `chrome.storage.sync` and never leave your device.
- The generated PDF is saved only where you choose:
  - Default: your Chrome Downloads folder (via `chrome.downloads.download`), or a subfolder inside it if you set one.
  - Optional (advanced): a custom absolute path via an optional Native Messaging host (`com.webpage2pdf.host`, Python, open-source in `native-host/`). In that mode the PDF base64 is sent over `stdin` to the locally installed host, which writes the file and never uploads it.

## Permissions — why each is needed (Minimum Permission)
- `debugger` — attach to the current tab to emulate desktop viewport (1920px) and call `Page.printToPDF` with background graphics and selectable text.
- `activeTab` / `<all_urls>` — access the current page content only upon your click.
- `downloads` — save the resulting PDF.
- `storage` — remember your paper/save preferences.
- `scripting` — detect translated pages (Google Translate / DeepL) to preserve translation; inject helpers for lazy images.
- `contextMenus` - the right-click item "Save page as PDF (desktop)".
- `alarms` - one 30-second timer, used only while the optional AI Agent Bridge switch is on (see below); it is cleared when the switch is turned off.
- `nativeMessaging` — optional; only if you install the separate host to save outside Downloads. Without the host the extension falls back to Downloads and shows a warning.

## Optional AI Agent Bridge (off by default)
The popup has a switch, **off by default**. Only when you turn it on, the extension connects to `ws://127.0.0.1:3035-3042` - a port on **your own computer only** - to the open-source `webpage2pdf-mcp` server that you run yourself for your AI assistant (Claude Code, Cursor, Antigravity, Claude Desktop).
- The connection is protected by a random pairing key generated locally and stored in `chrome.storage.local`; both sides prove they know it with HMAC-SHA256, and the extension never sends the key itself.
- On a request from that local server the extension renders a URL in a background tab, or the active tab, into a PDF and hands the PDF **only to that local process**. Nothing is sent to any remote server, and the extension makes no network requests of its own.
- Turning the switch off disconnects it and removes the reconnect timer.

## Third-party sharing
None. No data is shared with any third party.

## Retention
Settings persist until you uninstall the extension or reset them in Options. PDFs are files on your disk — we do not retain copies.

## Changes
If the single purpose or handling changes, this policy will be updated and the Store listing will reflect it before the next submission.

## Questions
Open an issue at the GitHub repo above.
