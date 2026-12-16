import { writeFileSync } from 'node:fs';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { BRIDGE_PROTOCOL, BridgeError } from '../bridge/protocol.js';
import type { BridgeServer } from '../bridge/server.js';
import { BRIDGE_KEY_ENV } from '../bridge/keys.js';
import { findLocalChromeExecutable, renderUrlHeadless } from '../engine/headless.js';
import type { FilingRecord } from '../engine/filing-copy.js';
import { resolveSafePdfOutputPath, validatePublicWebUrl } from '../security/ssrf.js';
import { verifyBridgeFilingCopy, writeFilingCopy } from './filing-output.js';

export const webpageToPdfInputSchema = z
  .object({
    url: z.string().url().optional(),
    active_tab: z.boolean().optional().default(false),
    output_path: z.string().max(500).optional(),
    paper: z.enum(['a4', 'letter']).optional().default('a4'),
    landscape: z.boolean().optional().default(false),
    print_background: z.boolean().optional().default(true),
    display_header_footer: z.boolean().optional().default(true),
    viewport_width: z.number().int().min(1024).max(3840).optional().default(1920),
    timeout_ms: z.number().int().min(5000).max(120000).optional().default(30000),
    filing_copy: z.boolean().optional().default(false),
    filing_stamp_position: z.enum(['top', 'bottom']).optional(),
  })
  .refine((data) => data.active_tab === true || data.url !== undefined, {
    message: 'Provide `url` (e.g. "https://example.com") or set `active_tab: true`.',
  })
  .refine((data) => data.filing_stamp_position === undefined || data.filing_copy === true, {
    message: '`filing_stamp_position` places the stamp of a filing copy: set `filing_copy: true` as well.',
  });

export type WebpageToPdfInput = z.infer<typeof webpageToPdfInputSchema>;

export const webpageToPdfToolDefinition = {
  name: 'webpage_to_pdf',
  description:
    'Render a webpage or the user’s currently active browser tab into a crisp desktop-layout PDF (1920px Full HD viewport by default, avoiding mobile layout collapse) with a genuine selectable/searchable vector text layer. ' +
    'Saves the PDF file to `output_path` (or a unique file in the system temp folder) and returns file path, size, and page count. ' +
    'When Agent Bridge is enabled and paired in the webpage2pdf Chrome extension, `url` renders inside the user’s real browser (preserving cookies and logins) and `active_tab: true` captures the currently open tab in-place (preserving SPA state and live translations). ' +
    'Without Agent Bridge, `url` falls back cleanly to local headless Chrome/Edge/Brave. ' +
    'With `filing_copy: true` it makes a filing copy for use as an exhibit: every page is stamped with the web address, the capture time and "page N of M" in a band the page cannot reach (at the top by default, or under the page with `filing_stamp_position: "bottom"`), a strip at the bottom edge is left empty for the exhibit label, page 1 says what the PDF is, and a `.record.json` with the PDF\'s SHA-256 is saved beside it.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      url: {
        type: 'string' as const,
        format: 'uri',
        description:
          'Public HTTP/HTTPS URL to render as a desktop PDF. Omit if `active_tab` is true.',
      },
      active_tab: {
        type: 'boolean' as const,
        default: false,
        description:
          'Capture the user’s currently focused browser tab in-place without reloading (preserves SPA state, logins, and live translations). Requires the webpage2pdf extension Agent Bridge to be connected.',
      },
      output_path: {
        type: 'string' as const,
        maxLength: 500,
        description:
          'Destination `.pdf` file path or existing directory. Defaults to a temp file under `<tmpdir>/webpage2pdf/`.',
      },
      paper: {
        type: 'string' as const,
        enum: ['a4', 'letter'],
        default: 'a4',
        description: 'Physical page format: "a4" (210x297 mm) or "letter" (8.5x11 in). Default: "a4".',
      },
      landscape: {
        type: 'boolean' as const,
        default: false,
        description: 'Use landscape orientation (ideal for wide dashboards, Jira boards, or tables). Default: false.',
      },
      print_background: {
        type: 'boolean' as const,
        default: true,
        description: 'Print CSS backgrounds, gradients, dark themes, and hero banners. Default: true.',
      },
      display_header_footer: {
        type: 'boolean' as const,
        default: true,
        description: 'Include a clean source URL footer at the bottom of each page. Default: true.',
      },
      viewport_width: {
        type: 'integer' as const,
        minimum: 1024,
        maximum: 3840,
        default: 1920,
        description:
          'Virtual desktop viewport width in CSS pixels before scaling onto the PDF page (1920 = Full HD; try 1440 for ~33% larger text on narrow-column sites). Default: 1920.',
      },
      timeout_ms: {
        type: 'integer' as const,
        minimum: 5000,
        maximum: 120000,
        default: 30000,
        description: 'Navigation and image-load timeout in milliseconds (5000-120000). Default: 30000.',
      },
      filing_copy: {
        type: 'boolean' as const,
        default: false,
        description:
          'Make a filing copy for use as an exhibit: the web address, the capture time (UTC and local) and "page N of M" are stamped on every page where the page cannot forge or cover them (see `filing_stamp_position`), a strip at the bottom edge stays empty for the exhibit label, page 1 states what the PDF is (live view, browser, signed-in session or not, machine translation detected or not), and a `<name>.record.json` with the PDF\'s SHA-256 is written beside the PDF. `display_header_footer` is ignored. Default: false.',
      },
      filing_stamp_position: {
        type: 'string' as const,
        enum: ['top', 'bottom'],
        default: 'top',
        description:
          'Where a filing copy\'s stamp goes: "top" (the top of every page, the default) or "bottom" (right under the page\'s content). Either way the strip at the bottom edge stays empty for the exhibit label. Only with `filing_copy: true`.',
      },
    },
    additionalProperties: false,
  },
  annotations: {
    title: 'Render Webpage to Desktop PDF',
    readOnlyHint: false,
    openWorldHint: true,
    idempotentHint: false,
    destructiveHint: false,
  },
};

export const webpage2pdfStatusToolDefinition = {
  name: 'webpage2pdf_status',
  description:
    'Check webpage2pdf MCP server readiness: Agent Bridge connection state, active port (3035-3042), pairing key status, recent handshake issues, and detected local Chrome/Edge binary for headless fallback.',
  inputSchema: {
    type: 'object' as const,
    properties: {},
    additionalProperties: false,
  },
  annotations: {
    title: 'Check webpage2pdf Agent Bridge & Browser Status',
    readOnlyHint: true,
    openWorldHint: false,
    idempotentHint: true,
    destructiveHint: false,
  },
};

export interface ToolContext {
  serverVersion: string;
  bridge: BridgeServer | null;
  bridgeDisabledReason?: string;
}

function errorResult(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

export function handleWebpage2pdfStatus(ctx: ToolContext): CallToolResult {
  const chromePath = findLocalChromeExecutable();
  const lines: string[] = [
    `server_version: ${ctx.serverVersion}`,
    `bridge_protocol: ${BRIDGE_PROTOCOL}`,
  ];

  if (ctx.bridge) {
    lines.push(
      `bridge_listening: ws://127.0.0.1:${ctx.bridge.port}`,
      `bridge_key_configured: ${ctx.bridge.hasKey() ? `yes (${ctx.bridge.keyIds().join(', ')})` : `no (set ${BRIDGE_KEY_ENV})`}`,
      `extension_connected: ${ctx.bridge.isConnected() ? 'yes' : 'no'}`,
    );
    const note = ctx.bridge.refusalNote();
    if (note) lines.push(`bridge_note: ${note}`);
  } else {
    lines.push(
      `bridge_listening: no (${ctx.bridgeDisabledReason || 'unavailable'})`,
      `extension_connected: no`,
    );
  }

  lines.push(`headless_chrome: ${chromePath ?? 'not found (set WEBPAGE2PDF_CHROME_PATH)'}`);

  return {
    content: [{ type: 'text', text: lines.join('\n') }],
  };
}

export async function handleWebpageToPdf(rawArgs: unknown, ctx: ToolContext): Promise<CallToolResult> {
  const parsed = webpageToPdfInputSchema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
    return errorResult(`Invalid arguments: ${issue}`);
  }

  const args = parsed.data;
  const stampPosition = args.filing_stamp_position ?? 'top';
  const renderOpts = {
    paper: args.paper,
    landscape: args.landscape,
    viewportWidth: args.viewport_width,
    printBackground: args.print_background,
    displayHeaderFooter: args.display_header_footer,
    timeoutMs: args.timeout_ms,
    ...(args.filing_copy ? { filingCopy: true, filingStampPosition: stampPosition } : {}),
  };
  const filingLines = (recordPath: string, record: FilingRecord): string[] => [
    `filing_copy: yes`,
    `stamp_position: ${record.stamp.position ?? 'top'}`,
    `record_path: ${recordPath}`,
    `sha256: ${record.pdf.sha256}`,
    `captured: ${record.stamp.readLine}`,
  ];

  // Validate output_path early (extension-free safety check even when active_tab=true)
  let previewPath: string;
  try {
    previewPath = resolveSafePdfOutputPath(args.output_path, args.url ?? 'active-tab');
  } catch (e) {
    return errorResult(e instanceof Error ? e.message : String(e));
  }

  if (args.active_tab) {
    if (!ctx.bridge || !ctx.bridge.isConnected()) {
      const refusal = ctx.bridge?.refusalNote();
      const extra = refusal
        ? `\nDetails: ${refusal}`
        : !ctx.bridge
          ? `\nAgent Bridge is unavailable (${ctx.bridgeDisabledReason || 'not listening'}).`
          : !ctx.bridge.hasKey()
            ? `\nSet ${BRIDGE_KEY_ENV} from the webpage2pdf popup -> Agent Bridge -> Copy key and restart the MCP client.`
            : `\nEnable Agent Bridge in the webpage2pdf Chrome extension popup and ensure Chrome is running.`;
      return errorResult(
        `Cannot capture active_tab: the webpage2pdf Chrome extension is not connected to Agent Bridge.${extra}`,
      );
    }

    try {
      const res = await ctx.bridge.renderPdf({
        target: { mode: 'active_tab' },
        options: renderOpts,
      });
      if (args.filing_copy) {
        const v = await verifyBridgeFilingCopy(res.pdfBase64, res.filing, res.url, stampPosition);
        if (!v.ok) return errorResult(`Filing copy of the active tab refused: ${v.reason}`);
        const out = writeFilingCopy(args.output_path, v.bytes, v.record);
        return {
          content: [
            {
              type: 'text',
              text: [
                `Saved filing copy of the active browser tab (${v.bytes.length} bytes, ${v.record.pdf.pages} pages).`,
                `file_path: ${out.pdfPath}`,
                `url: ${res.url}`,
                `title: ${res.title}`,
                `paper: ${res.paper} | landscape: ${res.landscape} | viewport_width: ${res.viewportWidth}`,
                `via: ${res.source}`,
                ...filingLines(out.recordPath, out.record),
              ].join('\n'),
            },
          ],
        };
      }
      const finalPath = args.output_path ? previewPath : resolveSafePdfOutputPath(undefined, res.url || 'active-tab');
      writeFileSync(finalPath, Buffer.from(res.pdfBase64, 'base64'));
      return {
        content: [
          {
            type: 'text',
            text:
              `Saved PDF from active browser tab (${res.sizeBytes} bytes, ${res.pageCount > 0 ? res.pageCount + ' pages' : 'page count unknown'}).\n` +
              `file_path: ${finalPath}\n` +
              `url: ${res.url}\n` +
              `title: ${res.title}\n` +
              `paper: ${res.paper} | landscape: ${res.landscape} | viewport_width: ${res.viewportWidth}\n` +
              `via: ${res.source}`,
          },
        ],
      };
    } catch (e) {
      return errorResult(`Active-tab PDF capture failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const targetUrl = args.url!;
  let bridgeNote: string | null = ctx.bridge?.refusalNote() ?? null;

  // A-12: the address check of the headless path - name, IP literal and what the name resolves to - made before the
  // address reaches the user's logged-in browser over the Agent Bridge. The extension itself sees only the name.
  try {
    await validatePublicWebUrl(targetUrl, { resolveDns: true });
  } catch (e) {
    return errorResult(`Not rendered: ${e instanceof Error ? e.message : String(e)}`);
  }

  if (ctx.bridge?.isConnected()) {
    try {
      const res = await ctx.bridge.renderPdf({
        target: { mode: 'url', url: targetUrl },
        options: renderOpts,
      });
      // A-12: a redirect can take the tab to a name that resolves to a private address; the extension checked only
      // the name it landed on. Such a PDF is dropped here, before it is written or reaches the agent.
      try {
        await validatePublicWebUrl(res.url, { resolveDns: true });
      } catch (e) {
        return errorResult(
          `Agent Bridge: the page ended up on a refused address, so its PDF was not saved: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      if (args.filing_copy && !res.filing) {
        // An extension from before filing copies printed a classic PDF: make the filing copy headless instead.
        throw new Error('the connected extension does not make filing copies yet');
      }
      if (args.filing_copy) {
        const v = await verifyBridgeFilingCopy(res.pdfBase64, res.filing, res.url, stampPosition);
        if (!v.ok) return errorResult(`Filing copy via Agent Bridge refused: ${v.reason}`);
        const out = writeFilingCopy(args.output_path, v.bytes, v.record);
        return {
          content: [
            {
              type: 'text',
              text: [
                `Saved filing copy via Agent Bridge (${v.bytes.length} bytes, ${v.record.pdf.pages} pages).`,
                `file_path: ${out.pdfPath}`,
                `url: ${res.url}`,
                `title: ${res.title}`,
                `paper: ${res.paper} | landscape: ${res.landscape} | viewport_width: ${res.viewportWidth}`,
                `via: ${res.source}`,
                ...filingLines(out.recordPath, out.record),
              ].join('\n'),
            },
          ],
        };
      }
      writeFileSync(previewPath, Buffer.from(res.pdfBase64, 'base64'));
      return {
        content: [
          {
            type: 'text',
            text:
              `Saved desktop PDF via Agent Bridge (${res.sizeBytes} bytes, ${res.pageCount > 0 ? res.pageCount + ' pages' : 'page count unknown'}).\n` +
              `file_path: ${previewPath}\n` +
              `url: ${res.url}\n` +
              `title: ${res.title}\n` +
              `paper: ${res.paper} | landscape: ${res.landscape} | viewport_width: ${res.viewportWidth}\n` +
              `via: ${res.source}`,
          },
        ],
      };
    } catch (e) {
      if (e instanceof BridgeError && (e.code === 'TIMEOUT' || e.code === 'RESTRICTED_URL')) {
        return errorResult(`Agent Bridge refused or timed out: ${e.message}`);
      }
      bridgeNote = `Agent Bridge attempt failed (${e instanceof Error ? e.message : String(e)}); fell back to headless Chrome.`;
    }
  }

  try {
    const res = await renderUrlHeadless(targetUrl, {
      ...renderOpts,
      producer: { name: 'webpage2pdf-mcp', version: ctx.serverVersion },
    });
    if (args.filing_copy) {
      if (!res.filing) throw new Error('Filing copy: the headless render returned no record');
      const out = writeFilingCopy(args.output_path, Buffer.from(res.pdfBase64, 'base64'), res.filing);
      const lines = [
        `Saved filing copy via headless Chrome (${res.sizeBytes} bytes, ${res.pageCount} pages).`,
        `file_path: ${out.pdfPath}`,
        `url: ${res.url}`,
        `title: ${res.title}`,
        `paper: ${res.paper} | landscape: ${res.landscape} | viewport_width: ${res.viewportWidth}`,
        `via: headless-chrome`,
        ...filingLines(out.recordPath, out.record),
      ];
      if (bridgeNote) lines.push(`bridge_note: ${bridgeNote}`);
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }
    writeFileSync(previewPath, Buffer.from(res.pdfBase64, 'base64'));
    const lines = [
      `Saved desktop PDF via headless Chrome (${res.sizeBytes} bytes, ${res.pageCount > 0 ? res.pageCount + ' pages' : 'page count unknown'}).`,
      `file_path: ${previewPath}`,
      `url: ${res.url}`,
      `title: ${res.title}`,
      `paper: ${res.paper} | landscape: ${res.landscape} | viewport_width: ${res.viewportWidth}`,
      `via: headless-chrome`,
    ];
    if (bridgeNote) lines.push(`bridge_note: ${bridgeNote}`);
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
    };
  } catch (e) {
    const baseMsg = e instanceof Error ? e.message : String(e);
    return errorResult(bridgeNote ? `${baseMsg}\n(${bridgeNote})` : baseMsg);
  }
}
