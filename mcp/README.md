# webpage2pdf-mcp

> Give AI agents (Claude Code, Claude Desktop, Antigravity, Cursor, Codex, Gemini CLI) the ability to render any webpage or active Chrome tab into a crisp **1920px desktop PDF** with **selectable, searchable vector text**.

Companion to the [webpage2pdf Chrome extension](https://github.com/igorsaevets/webpage2pdf) (`cegjlapelggifcbenhbbannadlajccbn`). Runs 100% locally on your machine — zero cloud APIs, zero telemetry.

## Features

- **Fixes Chrome's 740px print collapse:** Emulates Full HD desktop (`1920px` default, configurable `1024–3840px`) and applies Blink overflow containment (`contain: size` + pre-transform tracking) so wide hero sections, sidebars, grids, and marquees never collapse or shrink.
- **Two execution modes:**
  1. **Agent Bridge (`ws://127.0.0.1:3035–3042`, HMAC-SHA256):** Pairs with your open Chrome via `WEBPAGE2PDF_BRIDGE_KEY`. Supports both background-tab URL rendering (preserving cookies/logins) and `active_tab: true` in-place capture (preserving SPA state, filters, and Google Translate / DeepL translations). A `url` goes through the same DNS-aware check as the headless fallback before it reaches your browser: a name that resolves to a private or loopback address is refused, and so is a page that redirects to one. To save a page on your own network, open it yourself and use `active_tab: true`.
  2. **Headless Chrome / Edge / Brave Fallback:** Uses your already-installed browser via `puppeteer-core` (~2 MB package, no 300 MB Chromium download) with DNS-aware SSRF guards.
- **Vector text layer:** Powered by Chromium's CDP `Page.printToPDF`, never raster screenshots.

## Quick Start

### MCP Server (`npx` or local repo)

```bash
# Claude Code
claude mcp add webpage2pdf -- npx -y webpage2pdf-mcp

# Antigravity
agy mcp add webpage2pdf npx -y webpage2pdf-mcp

# Codex CLI
codex mcp add webpage2pdf -- npx -y webpage2pdf-mcp

# Gemini CLI
gemini mcp add webpage2pdf npx -y webpage2pdf-mcp
```

Or install the `.mcpb` one-click bundle in **Claude Desktop -> Settings -> Extensions -> Advanced -> Install Extension...** (`npm run pack:mcpb`).

See [`llms-install.md`](./llms-install.md) for machine-readable agent instructions and troubleshooting.

### CLI

```bash
npx webpage2pdf-mcp https://example.com -o ./example.pdf
npx webpage2pdf-mcp https://example.com --paper letter --landscape --width 1440
npx webpage2pdf-mcp https://example.com --filing-copy -o ./exhibits/
npx webpage2pdf-mcp https://example.com --filing-copy --stamp-position bottom -o ./exhibits/
```

### Filing copy

`--filing-copy` (CLI) or `filing_copy: true` (MCP) makes a PDF meant to be filed as an exhibit.
- Every page is stamped with the web address, the capture time (UTC and local) and "page N of M".
  The stamp sits in a band the page cannot draw into.
- The stamp goes above the page by default. `--stamp-position bottom` (CLI), `filing_stamp_position: "bottom"` (MCP)
  or the extension's options page put it right under the page instead. The record states where it is
  (`stamp.position`).
- A strip at the bottom edge stays empty for the exhibit label, wherever the stamp is.
- Page 1 says what the PDF is: a live view, which browser, signed in or not, machine translation detected or not.
- A record, `<name>.record.json`, is saved beside the PDF. It holds how the copy was made and the PDF's SHA-256.
- The file name carries the local capture time to the second, so a second copy never overwrites the first.
- Before the copy is saved, a self-check re-reads it, and the copy is refused if the check fails.

## Pairing AI Agent Bridge

1. Open the **webpage2pdf** Chrome extension popup.
2. Enable **AI Agent Bridge** and click **Copy key**.
3. Pass `WEBPAGE2PDF_BRIDGE_KEY` to your MCP client environment:
   ```json
   {
     "mcpServers": {
       "webpage2pdf": {
         "command": "npx",
         "args": ["-y", "webpage2pdf-mcp"],
         "env": {
           "WEBPAGE2PDF_BRIDGE_KEY": "<paste-43-char-key>"
         }
       }
     }
   }
   ```
4. Fully restart your MCP client. Port `3035–3042` is used automatically (avoiding collisions with `page2ai-mcp` on `3025–3032`).

## Tools

- `webpage_to_pdf`: `{ url?, active_tab?, output_path?, paper?: "a4"|"letter", landscape?, print_background?, display_header_footer?, viewport_width?, timeout_ms?, filing_copy?, filing_stamp_position?: "top"|"bottom" }`
- `webpage2pdf_status`: Inspects Agent Bridge pairing state, port, and detected headless browser executable.

## Environment variables

- `WEBPAGE2PDF_BRIDGE_KEY` - the Agent Bridge pairing key (see above).
- `WEBPAGE2PDF_CHROME_PATH` - the browser the headless fallback starts, when it does not find Chrome, Edge, Brave or
  Chromium on its own.
- `WEBPAGE2PDF_CHROME_NO_SANDBOX=1` - starts headless Chrome without its sandbox. Leave it unset: the sandbox keeps a
  hostile page shut inside Chrome's renderer. Without this variable the sandbox is switched off only on Linux when the
  server runs as root (a Docker container, for example), where Chrome cannot start it. Set it only on a machine where
  Chrome fails to start with a sandbox error, and only if you trust the pages it will render.
