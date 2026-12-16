#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { renderUrlHeadless } from './engine/headless.js';
import type { PaperFormat } from './engine/pdf-scripts.js';
import { resolveSafePdfOutputPath } from './security/ssrf.js';
import { writeFilingCopy } from './tools/filing-output.js';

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
  --filing-copy          Make a filing copy for use as an exhibit: the web address, capture time
                         and "page N of M" stamped on every page where the page cannot reach them,
                         a strip at the bottom edge left empty for the exhibit label, page 1 saying
                         what the PDF is, and <name>.record.json (with the PDF's SHA-256) saved beside it
  --stamp-position <top|bottom>
                         With --filing-copy: the stamp at the top of every page (default) or at the
                         bottom, right under the page's content
  --timeout <ms>         Timeout in milliseconds (default: 30000)
  --json                 Print machine-readable JSON result to stdout
  --version              Print version and exit
  -h, --help             Show this help

Examples:
  webpage2pdf https://example.com -o ./example.pdf
  webpage2pdf https://example.com --paper letter --landscape --width 1440
  webpage2pdf https://example.com --filing-copy -o ./exhibits/
  webpage2pdf https://example.com --filing-copy --stamp-position bottom -o ./exhibits/`;

function fatal(msg: string): never {
  process.stderr.write(`webpage2pdf: ${msg}\n`);
  process.exit(1);
}

function getVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return pkg.version || '0.0.0-unknown';
  } catch {
    return '0.0.0-unknown';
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
  let filingCopy = false;
  let stampPosition: 'top' | 'bottom' | undefined;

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
    } else if (a === '--filing-copy') {
      filingCopy = true;
    } else if (a === '--stamp-position') {
      const p = (args[++i] || '').toLowerCase();
      if (p !== 'top' && p !== 'bottom') fatal('--stamp-position must be top or bottom');
      stampPosition = p;
    } else if (a.startsWith('-')) {
      fatal(`unknown option: ${a}`);
    } else if (!url) {
      url = a;
    } else {
      fatal(`unexpected argument: ${a}`);
    }
  }

  if (!url) fatal('provide a URL to render');
  if (stampPosition && !filingCopy) fatal('--stamp-position places the stamp of a filing copy: add --filing-copy');

  const outFile = resolveSafePdfOutputPath(outputPath, url);
  const res = await renderUrlHeadless(url, {
    paper,
    landscape,
    viewportWidth,
    printBackground,
    displayHeaderFooter,
    timeoutMs,
    ...(filingCopy
      ? { filingCopy: true, filingStampPosition: stampPosition ?? 'top', producer: { name: 'webpage2pdf-mcp CLI', version: getVersion() } }
      : {}),
  });

  if (filingCopy) {
    if (!res.filing) fatal('the filing copy came back without its record');
    const out = writeFilingCopy(outputPath, Buffer.from(res.pdfBase64, 'base64'), res.filing);
    if (jsonMode) {
      process.stdout.write(
        JSON.stringify(
          {
            file_path: out.pdfPath,
            record_path: out.recordPath,
            sha256: out.record.pdf.sha256,
            captured: out.record.capturedAt,
            stamp_position: out.record.stamp.position,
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
        `Saved filing copy ${out.pdfPath} (${res.sizeBytes} bytes, ${res.pageCount} pages)\n` +
          `Record ${out.recordPath}\nSHA-256 ${out.record.pdf.sha256}\n`,
      );
    }
    return;
  }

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
