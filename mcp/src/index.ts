#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { Server } from '@modelcontextprotocol/server';
import { BridgeServer } from './bridge/server.js';
import { BRIDGE_PORT_RANGE, DEFAULT_BRIDGE_PORT } from './bridge/protocol.js';
import { BRIDGE_KEY_ENV, parseBridgeKeys } from './bridge/keys.js';
import { BRIDGE_OFF_REASON, BRIDGE_ORIGINS_ENV, BRIDGE_SWITCH_ENV, parseBridgeSettings } from './bridge/settings.js';
import {
  handleWebpage2pdfStatus,
  handleWebpageToPdf,
  webpage2pdfStatusToolDefinition,
  webpageToPdfToolDefinition,
  type ToolContext,
} from './tools/webpage-to-pdf.js';

const SERVER_NAME = 'webpage2pdf-mcp';

const SERVER_VERSION = ((): string => {
  try {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url));
    return JSON.parse(readFileSync(pkgPath, 'utf8')).version || '0.0.0-unknown';
  } catch {
    return '0.0.0-unknown';
  }
})();

if (process.argv.slice(2).includes('--version')) {
  process.stdout.write(`${SERVER_VERSION}\n`);
  process.exit(0);
}

const log = (msg: string): void => {
  process.stderr.write(`[${SERVER_NAME}] ${msg}\n`);
};

const INSTRUCTIONS =
  'webpage2pdf renders web pages (or the user’s currently open browser tab) into crisp 1920px desktop PDFs ' +
  'with a genuine selectable vector text layer. Use webpage_to_pdf when you need a visual+textual PDF archive ' +
  'of a webpage without mobile 740px layout collapse. Use webpage2pdf_status to inspect Agent Bridge pairing or Chrome availability.';

const ctx: ToolContext = {
  serverVersion: SERVER_VERSION,
  bridge: null,
};

const buildServer = (): Server => {
  const server = new Server(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      title: 'webpage2pdf',
      description:
        'Render webpages into desktop-layout (1920px) PDFs with selectable vector text via Agent Bridge or headless Chrome.',
      websiteUrl: 'https://github.com/igorsaevets/webpage2pdf',
    },
    {
      capabilities: { tools: {} },
      instructions: INSTRUCTIONS,
    },
  );

  server.setRequestHandler('tools/list', async () => ({
    tools: [webpageToPdfToolDefinition, webpage2pdfStatusToolDefinition],
  }));

  server.setRequestHandler('tools/call', async (request) => {
    const toolName = request.params.name;
    const toolArgs = request.params.arguments ?? {};
    if (toolName === 'webpage_to_pdf') {
      return handleWebpageToPdf(toolArgs, ctx);
    }
    if (toolName === 'webpage2pdf_status') {
      return handleWebpage2pdfStatus(ctx);
    }
    return {
      isError: true,
      content: [{ type: 'text' as const, text: `Unknown tool: ${toolName}` }],
    };
  });

  return server;
};

const handle = serveStdio(buildServer, {
  legacy: 'serve',
  onerror: (err) => log(`transport error: ${err.message}`),
});

const bridgeSettings = parseBridgeSettings(process.env);
for (const problem of bridgeSettings.problems) log(problem);

if (bridgeSettings.off) {
  ctx.bridge = null;
  ctx.bridgeDisabledReason = BRIDGE_OFF_REASON;
  log(`bridge off (${BRIDGE_SWITCH_ENV}=off); using headless Chrome only`);
} else {
  const extraOrigins = (process.env[BRIDGE_ORIGINS_ENV] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const { keys, problems } = parseBridgeKeys(process.env[BRIDGE_KEY_ENV]);
  for (const problem of problems) log(`${BRIDGE_KEY_ENV}: ${problem}; ignored`);

  const makeBridge = (port: number): BridgeServer =>
    new BridgeServer({ port, serverVersion: SERVER_VERSION, log, extraOrigins, keys });

  if (bridgeSettings.port !== null) {
    const candidate = makeBridge(bridgeSettings.port);
    candidate.start().then(
      () => {
        ctx.bridge = candidate;
      },
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.bridge = null;
        ctx.bridgeDisabledReason =
          (err as NodeJS.ErrnoException | null)?.code === 'EADDRINUSE'
            ? `port ${bridgeSettings.port} already in use`
            : msg;
        log(`bridge failed on port ${bridgeSettings.port}: ${msg} (headless fallback remains active)`);
      },
    );
  } else {
    (async () => {
      const lastPort = DEFAULT_BRIDGE_PORT + BRIDGE_PORT_RANGE - 1;
      for (let port = DEFAULT_BRIDGE_PORT; port <= lastPort; port++) {
        const candidate = makeBridge(port);
        try {
          await candidate.start();
          ctx.bridge = candidate;
          return;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
            log(`bridge: port ${port} busy, trying next`);
            continue;
          }
          const msg = err instanceof Error ? err.message : String(err);
          ctx.bridge = null;
          ctx.bridgeDisabledReason = msg;
          log(`bridge failed to start: ${msg}`);
          return;
        }
      }
      ctx.bridge = null;
      ctx.bridgeDisabledReason = `all ports ${DEFAULT_BRIDGE_PORT}-${lastPort} busy`;
      log(`bridge: all ports ${DEFAULT_BRIDGE_PORT}-${lastPort} busy (headless fallback remains active)`);
    })();
  }
}

log(`server ${SERVER_VERSION} ready on stdio (tools: webpage_to_pdf, webpage2pdf_status)`);

let shuttingDown = false;
const shutdown = (signal: string): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal} received, closing`);
  setTimeout(() => process.exit(0), 2500).unref();
  const bridgeStop = ctx.bridge ? ctx.bridge.stop() : Promise.resolve();
  Promise.all([handle.close(), bridgeStop]).then(
    () => process.exit(0),
    (err: unknown) => {
      log(`close failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.stdin.once('end', () => shutdown('stdin closed'));
process.stdin.once('close', () => shutdown('stdin closed'));
