# llms-install.md — AI-Agent Setup Guide for webpage2pdf-mcp

You are an AI agent installing **webpage2pdf-mcp** for your user. Everything needed is below: local-only execution, zero cloud servers, zero telemetry.

## Overview

- **stdio MCP server**: `npx -y webpage2pdf-mcp` (or local repo build: `node "<repo>/mcp/dist/index.js"`)
- **CLI**: `npx -y webpage2pdf <url> -o page.pdf`
- **Requires**: Node.js `>= 20.18.1` and either the **webpage2pdf** Chrome extension (Agent Bridge) OR a locally installed Chrome / Edge / Brave / Chromium browser (headless fallback via `puppeteer-core`, no 300 MB Chromium download).
- **Tools exposed**:
  - `webpage_to_pdf`: renders a public `url` or the user's `active_tab: true` into a genuine vector desktop PDF (`1920px` default) with selectable text.
  - `webpage2pdf_status`: checks Agent Bridge connection (`ws://127.0.0.1:3035-3042`) and local Chrome availability.

## Install Commands per Client

| Client | Command / Config |
|---|---|
| Claude Code (npm) | `claude mcp add webpage2pdf -- npx -y webpage2pdf-mcp` |
| Claude Code (local build) | `claude mcp add webpage2pdf -- node "D:/Gemini Projects/Webpage2pdf/mcp/dist/index.js"` |
| Claude Code Plugin | `/plugin marketplace add igorsaevets/webpage2pdf` then `/plugin install webpage2pdf` |
| Antigravity (`agy`) | `agy mcp add webpage2pdf npx -y webpage2pdf-mcp` (or `node "<repo>/mcp/dist/index.js"`) |
| Codex CLI | `codex mcp add webpage2pdf -- npx -y webpage2pdf-mcp` |
| Gemini CLI | `gemini mcp add webpage2pdf npx -y webpage2pdf-mcp` |
| VS Code (Copilot) | `code --add-mcp '{"name":"webpage2pdf","command":"npx","args":["-y","webpage2pdf-mcp"]}'` |
| Cursor | Add JSON below to `~/.cursor/mcp.json` or `.cursor/mcp.json` |
| Claude Desktop | Open **Settings -> Extensions -> Advanced -> Install Extension...** and select `webpage2pdf-mcp-<version>.mcpb` |

Generic `mcpServers` JSON:

```json
{
  "mcpServers": {
    "webpage2pdf": {
      "command": "npx",
      "args": ["-y", "webpage2pdf-mcp"]
    }
  }
}
```

## Pairing the Browser Agent Bridge (Optional — for `active_tab` & Signed-In Pages)

Without pairing, `webpage_to_pdf(url=...)` automatically uses local headless Chrome/Edge. To also capture **logged-in tabs**, **translated pages**, and **`active_tab: true`**:

1. Open the **webpage2pdf** Chrome extension popup -> turn on **AI Agent Bridge**.
2. Click **Copy key** (`WEBPAGE2PDF_BRIDGE_KEY`).
3. Set `WEBPAGE2PDF_BRIDGE_KEY=<key>` in your MCP server config (or Claude Desktop's `.mcpb` *Agent Bridge key* field) and restart the MCP client.

## Verify Install

Call:
1. `webpage2pdf_status()` — check `headless_chrome` and/or `extension_connected: yes`.
2. `webpage_to_pdf(url="https://example.com/")` — verify a valid `.pdf` file path and byte size return cleanly.
