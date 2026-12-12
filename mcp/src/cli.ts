#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { renderUrlHeadless } from './engine/headless.js';
import type { PaperFormat } from './engine/pdf-scripts.js';
import { resolveSafePdfOutputPath } from './security/ssrf.js';

const HELP = `webpage2pdf — save any webpage as a crisp desktop PDF with selectable text

Usage:
  npx webpage2pdf-mcp <url> [options]   (or: npx webpage2pdf <url> [options])

Options:
  -o, --output <path>    Output .pdf path or directory (default: temp dir)
  --paper <a4|letter>    Page size: a4 (default) or letter
  --landscape            Use landscape orientation
  --width <px>           Desktop viewport width 1024..3840 (default: 1920)
  --no-bg                Disable CSS background graphics
  --no-footer            Omit the source URL footer
  --timeout <ms>         Timeout in milliseconds (default: 30000)
  --json                 Print machine-readable JSON result to stdout
  --version              Print version and exit
  -h, --help             Show this help

Examples:
  webpage2pdf https://example.com -o ./example.pdf
  webpage2pdf https://example.com --paper letter --landscape --width 1440`;

function fatal(msg: string): never {
  process.stderr.write(`webpage2pdf: ${msg}\n`);
  process.exit(1);
}

function getVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return pkg.version || '0.1.0';
  } catch {
    return '0.1.0';
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
    process.stdout.write(HELP + '\n');
    process.exit(0);
  }
  if (args.includes('--version')) {
    process.stdout.write(`webpage2pdf-mcp ${getVersion()}\n`);
    process.exit(0);
  }

  let url: string | undefined;
  let outputPath: string | undefined;
  let paper: PaperFormat = 'a4';
  let landscape = false;
  let viewportWidth = 1920;
  let printBackground = true;
  let displayHeaderFooter = true;
  let timeoutMs = 30000;
  let jsonMode = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '-o' || a === '--output') {
      outputPath = args[++i];
      if (!outputPath) fatal(`${a} requires a file or directory path`);
    } else if (a === '--paper') {
      const p = (args[++i] || '').toLowerCase();
      if (p !== 'a4' && p !== 'letter') fatal('--paper must be a4 or letter');
      paper = p;
    } else if (a === '--landscape') {
      landscape = true;
    } else if (a === '--width') {
      const n = Number(args[++i]);
      if (!Number.isFinite(n) || n < 1024 || n > 3840) fatal('--width must be between 1024 and 3840');
      viewportWidth = Math.round(n);
    } else if (a === '--no-bg') {
      printBackground = false;
    } else if (a === '--no-footer') {
      displayHeaderFooter = false;
    } else if (a === '--timeout') {
      const n = Number(args[++i]);
      if (!Number.isFinite(n) || n < 5000 || n > 120000) fatal('--timeout must be between 5000 and 120000');
      timeoutMs = Math.round(n);
    } else if (a === '--json') {
      jsonMode = true;
    } else if (a.startsWith('-')) {
      fatal(`unknown option: ${a}`);
    } else if (!url) {
      url = a;
    } else {
      fatal(`unexpected argument: ${a}`);
    }
  }

  if (!url) fatal('provide a URL to render');

  const outFile = resolveSafePdfOutputPath(outputPath, url);
  const res = await renderUrlHeadless(url, {
    paper,
    landscape,
    viewportWidth,
    printBackground,
    displayHeaderFooter,
    timeoutMs,
  });
  writeFileSync(outFile, Buffer.from(res.pdfBase64, 'base64'));

  if (jsonMode) {
    process.stdout.write(
      JSON.stringify(
        {
          file_path: outFile,
          url: res.url,
          title: res.title,
          size_bytes: res.sizeBytes,
          page_count: res.pageCount,
          paper: res.paper,
          landscape: res.landscape,
          viewport_width: res.viewportWidth,
        },
        null,
        2,
      ) + '\n',
    );
  } else {
    process.stdout.write(
      `Saved ${outFile} (${res.sizeBytes} bytes, ${res.pageCount > 0 ? res.pageCount + ' pages' : 'ok'})\n`,
    );
  }
}

main().catch((e) => fatal(e instanceof Error ? e.message : String(e)));
