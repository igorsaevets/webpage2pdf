// KW-001 acceptance for the filing copy.
// - Always: unit tests, the crafted hostile pages printed through the shared engine with the structural check on every
//   page, the negative control (the classic, pre-KW-001 PDF must fail that check) and the MCP tool's filing_copy path.
// - WEBPAGE2PDF_ACCEPTANCE_OUT=<dir>: also writes every PDF with its record (and nc-*.pdf, the classic negative
//   control, paired with the filing record it fails) for the reader's check, scripts/filing_copy_readback.py.
// - WEBPAGE2PDF_REAL_PAGES=1: also three real public pages, rendered headless with the SSRF guard on.
// - F-11: every crafted page is printed twice, with the stamp at the top (the default) and at the bottom; a copy whose
//   record names the other position is a negative control too (nc-position-*).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer, { type Browser } from 'puppeteer-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FILING_RECORD_FORMAT,
  buildFilingStatement,
  checkFilingCopy,
  computeFilingLayout,
  filingLayoutFromRecord,
  filingNameStamp,
  filingRecordNameFor,
  filingStampBand,
  filingStampLines,
  filingTextFromRecord,
  formatCaptureTime,
  stampSafeText,
  type FilingRecord,
  type FilingStampPosition,
} from '../src/engine/filing-copy.js';
import { findLocalChromeExecutable, printLoadedPage, renderUrlHeadless, type HeadlessRenderResult } from '../src/engine/headless.js';
import { verifyBridgeFilingCopy } from '../src/tools/filing-output.js';
import { handleWebpageToPdf, webpageToPdfInputSchema, webpageToPdfToolDefinition } from '../src/tools/webpage-to-pdf.js';
import { HOSTILE_PAGES, LONG_QUERY } from './fixtures/hostile-pages.js';

const mcpRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const chromePath = findLocalChromeExecutable();
const OUT = process.env.WEBPAGE2PDF_ACCEPTANCE_OUT || '';
const REAL = process.env.WEBPAGE2PDF_REAL_PAGES === '1';
const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

/** The server's own re-check of a filing copy, from nothing but the PDF and its record. */
async function recheck(bytes: Uint8Array, record: FilingRecord) {
  return checkFilingCopy(bytes, filingLayoutFromRecord(record), filingTextFromRecord(record));
}
const FREE_BOTTOM_PT = (16 / 25.4) * 72;

function saveForReadback(name: string, res: HeadlessRenderResult, record: FilingRecord): void {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  const pdfName = `${name}.pdf`;
  writeFileSync(path.join(OUT, pdfName), Buffer.from(res.pdfBase64, 'base64'));
  const full: FilingRecord = { ...record, pdf: { ...record.pdf, file: pdfName } };
  writeFileSync(path.join(OUT, filingRecordNameFor(pdfName)), `${JSON.stringify(full, null, 2)}\n`);
}

describe('filing copy: units', () => {
  it('formats the capture time in UTC and local time with the offset', () => {
    const t = formatCaptureTime(new Date(Date.UTC(2026, 11, 15, 1, 2, 3)), -480);
    expect(t.utc).toBe('2026-12-15T01:02:03Z');
    expect(t.local).toBe('2026-12-14T17:02:03-08:00');
    expect(t.readLine).toBe('Captured 2026-12-15 01:02:03 UTC · local time 2026-12-14 17:02:03 UTC-08:00');
    expect(formatCaptureTime(new Date(Date.UTC(2026, 0, 1, 0, 0, 0)), 330).local).toBe('2026-01-01T05:30:00+05:30');
  });

  it('prints only printable ASCII and the middle dot; everything else as UTF-8 %-escapes', () => {
    expect(stampSafeText('https://example.test/café?q=1 · x')).toBe('https://example.test/caf%C3%A9?q=1 · x');
    // a right-to-left override cannot reorder what is printed
    expect(stampSafeText('a‮b')).toBe('a%E2%80%AEb');
    expect(stampSafeText('tab\tnewline\n')).toBe('tab%09newline%0A');
  });

  it('names the file after the local capture time and the record after the PDF', () => {
    expect(filingNameStamp({ capturedAt: { utc: '2026-12-15T01:02:03Z', local: '2026-12-14T17:02:03-08:00' } })).toBe('2026-12-14_170203');
    expect(filingRecordNameFor('exhibits/example-com-2026-12-14_170203.pdf')).toBe('exhibits/example-com-2026-12-14_170203.record.json');
  });

  it('lays out A4 and Letter with the same bands; refuses a stamp over 40% of the page', () => {
    const text = { url: 'https://example.test/a', readLine: formatCaptureTime(new Date(0), 0).readLine, statement: 'What this is: a test.' };
    const a4 = computeFilingLayout({ paper: 'a4', landscape: false, viewportWidth: 1920, text });
    expect(a4.widthPt).toBeCloseTo(595.44, 2);
    expect(a4.heightPt).toBeCloseTo(841.68, 2);
    expect(a4.sidePt).toBeCloseTo(28.8, 3);
    expect(a4.bottomPt).toBeCloseTo((16 / 25.4) * 72, 3);
    expect(a4.topPt).toBeGreaterThanOrEqual((18 / 25.4) * 72 - 1e-9);
    expect(a4.scale).toBeCloseTo(0.3735, 4);
    const letterLand = computeFilingLayout({ paper: 'letter', landscape: true, viewportWidth: 1440, text });
    expect(letterLand.widthPt).toBeCloseTo(792, 3);
    expect(letterLand.heightPt).toBeCloseTo(612, 3);
    expect(() =>
      computeFilingLayout({ paper: 'a4', landscape: true, viewportWidth: 1920, text: { ...text, url: 'https://example.test/' + 'x'.repeat(40_000) } }),
    ).toThrow(/too long for a filing copy stamp/);
  });

  it('F-11: the stamp band is at the top or right under the content; the strip at the bottom edge stays empty', () => {
    const text = { url: 'https://example.test/a', readLine: formatCaptureTime(new Date(0), 0).readLine, statement: 'What this is: a test.' };
    const top = computeFilingLayout({ paper: 'a4', landscape: false, viewportWidth: 1920, text });
    const bottom = computeFilingLayout({ paper: 'a4', landscape: false, viewportWidth: 1920, text, stampPosition: 'bottom' });
    expect(top.stampPosition).toBe('top');
    expect(bottom.stampPosition).toBe('bottom');
    expect(top.freeBottomPt).toBeCloseTo(FREE_BOTTOM_PT, 6);
    expect(bottom.freeBottomPt).toBeCloseTo(FREE_BOTTOM_PT, 6);
    expect(top.bottomPt).toBeCloseTo(FREE_BOTTOM_PT, 6);
    expect(bottom.topPt).toBeCloseTo(28.8, 6);
    // the same stamp height, moved under the content; the free strip stays below it
    expect(bottom.bottomPt).toBeCloseTo(FREE_BOTTOM_PT + top.topPt, 6);
    expect(bottom.contentHeightPt).toBeCloseTo(bottom.heightPt - 28.8 - FREE_BOTTOM_PT - top.topPt, 6);
    const [t0, t1] = filingStampBand(top);
    expect(t0).toBeCloseTo(top.heightPt - top.topPt, 6);
    expect(t1).toBeCloseTo(top.heightPt, 6);
    const [b0, b1] = filingStampBand(bottom);
    expect(b0).toBeCloseTo(FREE_BOTTOM_PT, 6);
    expect(b1).toBeCloseTo(FREE_BOTTOM_PT + top.topPt, 6);
    expect(filingStampLines(text, bottom, 1, 2)).toEqual(filingStampLines(text, top, 1, 2));
    expect(() =>
      computeFilingLayout({ paper: 'a4', landscape: false, viewportWidth: 1920, text, stampPosition: 'left' as FilingStampPosition }),
    ).toThrow(/Unknown filing copy stamp position/);
    expect(() =>
      computeFilingLayout({ paper: 'a4', landscape: true, viewportWidth: 1920, stampPosition: 'bottom', text: { ...text, url: 'https://example.test/' + 'x'.repeat(40_000) } }),
    ).toThrow(/too long for a filing copy stamp/);
  });

  it('puts the page-1 statement on page 1 only and says what the copy is', () => {
    const statement = buildFilingStatement({
      producer: { name: 'webpage2pdf-mcp', version: '9.9.9' },
      browser: 'HeadlessChrome/1.2.3.4',
      session: 'fresh-headless-profile',
      translation: { detected: false, how: 'no Chrome, Google or DeepL translation marker in the page' },
    });
    expect(statement).toContain('a filing copy of a web page, made by webpage2pdf-mcp 9.9.9 from a live view');
    expect(statement).toContain('not signed in');
    expect(statement).toContain('Machine translation: not detected.');
    const text = { url: 'https://example.test/a', readLine: 'Captured X', statement };
    const layout = computeFilingLayout({ paper: 'a4', landscape: false, viewportWidth: 1920, text });
    const p1 = filingStampLines(text, layout, 1, 3).join(' ');
    const p2 = filingStampLines(text, layout, 2, 3).join(' ');
    expect(p1).toContain('What this is:');
    expect(p2).not.toContain('What this is:');
    expect(p2).toContain('Captured X · page 2 of 3');
  });

  it('declares filing_copy and filing_stamp_position in the MCP tool schema', () => {
    const props = webpageToPdfToolDefinition.inputSchema.properties as Record<string, { type: string; enum?: string[] }>;
    expect(props.filing_copy?.type).toBe('boolean');
    expect(props.filing_stamp_position?.type).toBe('string');
    expect(props.filing_stamp_position?.enum).toEqual(['top', 'bottom']);
    const ok = (a: Record<string, unknown>): boolean => webpageToPdfInputSchema.safeParse(a).success;
    expect(ok({ url: 'https://example.com/', filing_copy: true, filing_stamp_position: 'bottom' })).toBe(true);
    expect(ok({ url: 'https://example.com/', filing_copy: true, filing_stamp_position: 'top' })).toBe(true);
    expect(ok({ url: 'https://example.com/', filing_stamp_position: 'bottom' })).toBe(false);
    expect(ok({ url: 'https://example.com/', filing_copy: true, filing_stamp_position: 'left' })).toBe(false);
  });
});

describe.skipIf(!chromePath)('filing copy: crafted hostile pages (shared engine, headless)', () => {
  let server: Server;
  let base = '';
  let browser: Browser;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      const name = u.pathname.startsWith('/long/') ? 'plain' : u.pathname.slice(1);
      const html = HOSTILE_PAGES[name];
      if (!html) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await puppeteer.launch({
      executablePath: chromePath!,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
  }, 60_000);

  afterAll(async () => {
    await browser?.close().catch(() => undefined);
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  });

  // Navigation and SSRF stay in renderUrlHeadless (which refuses 127.0.0.1); the page-level print is the same code.
  async function render(url: string, filingCopy: boolean, paper: 'a4' | 'letter' = 'a4', landscape = false, stampPosition: FilingStampPosition = 'top') {
    const page = await browser.newPage();
    try {
      await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1, isMobile: false });
      await page.goto(url, { waitUntil: 'networkidle2', timeout: 30_000 });
      return await printLoadedPage(
        page,
        {
          paper,
          landscape,
          viewportWidth: 1920,
          printBackground: true,
          displayHeaderFooter: true, // the pre-KW-001 default; a filing copy ignores it
          timeoutMs: 30_000,
          filingCopy,
          filingStampPosition: stampPosition,
          producer: { name: 'webpage2pdf-mcp acceptance', version: '0' },
        },
        { requestedUrl: url, finalUrl: page.url(), title: await page.title(), browser: await browser.version(), session: 'fresh-headless-profile' },
      );
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  type Case = [string, string, 'a4' | 'letter', boolean];
  const baseCases: Case[] = [
    ...Object.keys(HOSTILE_PAGES).map((n): Case => [n, `/${n}`, 'a4', false]),
    ['long', `/long/bulletins/2026/meadow-survey${LONG_QUERY}`, 'a4', false],
    ['plain-letter-landscape', '/plain', 'letter', true],
  ];
  const cases: Array<[...Case, FilingStampPosition]> = [
    ...baseCases.map((c): [...Case, FilingStampPosition] => [...c, 'top']),
    ...baseCases.map((c): [...Case, FilingStampPosition] => [`${c[0]}-bottom`, c[1], c[2], c[3], 'bottom']),
  ];

  for (const [name, route, paper, landscape, position] of cases) {
    it(`${name}: stamped on every page, record and hash agree, the check passes`, async () => {
      const url = `${base}${route}`;
      const res = await render(url, true, paper, landscape, position);
      const record = res.filing!;
      expect(record.format).toBe(FILING_RECORD_FORMAT);
      expect(record.url).toBe(url);
      expect(record.stamp.position).toBe(position);
      expect(record.pdf.freeBottomPt).toBeCloseTo(FREE_BOTTOM_PT, 1);
      expect(record.printer.scriptsPausedForPrint).toBe(true);
      const bytes = new Uint8Array(Buffer.from(res.pdfBase64, 'base64'));
      expect(sha256(bytes)).toBe(record.pdf.sha256);
      expect(record.pdf.bytes).toBe(bytes.length);
      const check = await recheck(bytes, record);
      expect(check.problems).toEqual([]);
      expect(check.ok).toBe(true);
      expect(check.pages).toBe(record.pdf.pages);
      expect(check.pages).toBe(res.pageCount);
      expect(check.pages).toBeGreaterThan(name.startsWith('links') ? 0 : 1);
      saveForReadback(name, res, record);
    }, 120_000);
  }

  it('negative control: the classic PDF (the pre-KW-001 output) fails the same check', async () => {
    const url = `${base}/plain`;
    const filing = await render(url, true);
    const classic = await render(url, false);
    expect(classic.filing).toBeUndefined();
    const check = await recheck(new Uint8Array(Buffer.from(classic.pdfBase64, 'base64')), filing.filing!);
    expect(check.ok).toBe(false);
    expect(check.problems.length).toBeGreaterThan(0);
    if (OUT) {
      // the reader's check must fail it too: the classic PDF paired with the record it does not satisfy
      writeFileSync(path.join(OUT, 'nc-plain.pdf'), Buffer.from(classic.pdfBase64, 'base64'));
      writeFileSync(path.join(OUT, 'nc-plain.record.json'), `${JSON.stringify({ ...filing.filing!, pdf: { ...filing.filing!.pdf, file: 'nc-plain.pdf' } }, null, 2)}\n`);
    }
  }, 120_000);

  it('F-11 negative control: a record that names the other stamp position fails the check and the server re-check', async () => {
    const url = `${base}/plain`;
    const r2 = (v: number): number => Math.round(v * 100) / 100;
    for (const [made, claimed] of [['top', 'bottom'], ['bottom', 'top']] as const) {
      const res = await render(url, true, 'a4', false, made);
      const record = res.filing!;
      const bytes = new Uint8Array(Buffer.from(res.pdfBase64, 'base64'));
      // the record lies about the position only: the same text and hash, the bands of the claimed position
      const claimedLayout = computeFilingLayout({ paper: 'a4', landscape: false, viewportWidth: 1920, text: filingTextFromRecord(record), stampPosition: claimed });
      const lying: FilingRecord = {
        ...record,
        pdf: { ...record.pdf, bandsPt: { top: r2(claimedLayout.topPt), bottom: r2(claimedLayout.bottomPt), side: r2(claimedLayout.sidePt) } },
        stamp: { ...record.stamp, position: claimed },
      };
      const check = await recheck(bytes, lying);
      expect(check.ok).toBe(false);
      expect(check.problems.join(' ')).toMatch(/content clip|stamp band/);
      // the server keeps the copy only when the stamp stands where it was asked for and where its record says
      expect((await verifyBridgeFilingCopy(res.pdfBase64, lying, url, claimed)).ok).toBe(false);
      const otherAsked = await verifyBridgeFilingCopy(res.pdfBase64, record, url, claimed);
      expect(otherAsked.ok).toBe(false);
      expect(otherAsked.ok ? '' : otherAsked.reason).toMatch(new RegExp(`at the ${made}, not at the ${claimed}`));
      expect((await verifyBridgeFilingCopy(res.pdfBase64, record, url, made)).ok).toBe(true);
      const unknown = { ...record, stamp: { ...record.stamp, position: 'left' } } as unknown as FilingRecord;
      expect((await verifyBridgeFilingCopy(res.pdfBase64, unknown, url, made)).ok).toBe(false);
      // a record from before F-11 has no stamp.position: it means the top
      const { position: _dropped, ...legacyStamp } = record.stamp;
      const legacy = { ...record, stamp: legacyStamp } as unknown as FilingRecord;
      expect(filingLayoutFromRecord(legacy).stampPosition).toBe('top');
      expect((await recheck(bytes, legacy)).ok).toBe(made === 'top');
      if (OUT) {
        const name = `nc-position-${made}-claims-${claimed}`;
        writeFileSync(path.join(OUT, `${name}.pdf`), Buffer.from(bytes));
        writeFileSync(path.join(OUT, `${name}.record.json`), `${JSON.stringify({ ...lying, pdf: { ...lying.pdf, file: `${name}.pdf` } }, null, 2)}\n`);
      }
    }
  }, 120_000);

  it('a tampered copy fails: the stamp text of one page changed after the fact', async () => {
    const res = await render(`${base}/plain`, true);
    const record = res.filing!;
    const tampered: FilingRecord = { ...record, stamp: { ...record.stamp, readLine: record.stamp.readLine.replace(/\d{2}:\d{2}:\d{2} UTC/, '00:00:00 UTC') } };
    const check = await recheck(new Uint8Array(Buffer.from(res.pdfBase64, 'base64')), tampered);
    expect(check.ok).toBe(false);
  }, 120_000);
});

describe.skipIf(!chromePath)('filing copy: the MCP tool writes the PDF and its record (network: example.com)', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'w2p-filing-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('filing_copy: true -> PDF + .record.json beside it, hash and check agree', async () => {
    const result = await handleWebpageToPdf(
      { url: 'https://example.com/', filing_copy: true, output_path: tmp + path.sep },
      { serverVersion: '0.0.0-test', bridge: null, bridgeDisabledReason: 'test' },
    );
    const text = (result.content?.[0] as { text?: string })?.text ?? '';
    expect(result.isError, text).toBeFalsy();
    const pdfPath = /file_path: (.+)/.exec(text)?.[1]?.trim() ?? '';
    const recordPath = /record_path: (.+)/.exec(text)?.[1]?.trim() ?? '';
    expect(text).toContain('filing_copy: yes');
    // the file name carries the local capture time (seconds), so two copies of a page never overwrite each other
    expect(pdfPath).toMatch(/example\.com-\d{4}-\d{2}-\d{2}_\d{6}\.pdf$/);
    expect(recordPath).toBe(filingRecordNameFor(pdfPath));
    const bytes = new Uint8Array(readFileSync(pdfPath));
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as FilingRecord;
    expect(record.pdf.file).toBe(path.basename(pdfPath));
    expect(record.printer.name).toBe('webpage2pdf-mcp');
    expect(record.printer.version).toBe('0.0.0-test');
    expect(record.view.session).toBe('fresh-headless-profile');
    expect(sha256(bytes)).toBe(record.pdf.sha256);
    expect((await recheck(bytes, record)).ok).toBe(true);
  }, 120_000);

  it('F-11: filing_stamp_position "bottom" -> the record and the result say bottom, the check passes', async () => {
    const result = await handleWebpageToPdf(
      { url: 'https://example.com/', filing_copy: true, filing_stamp_position: 'bottom', output_path: tmp + path.sep },
      { serverVersion: '0.0.0-test', bridge: null, bridgeDisabledReason: 'test' },
    );
    const text = (result.content?.[0] as { text?: string })?.text ?? '';
    expect(result.isError, text).toBeFalsy();
    expect(text).toContain('stamp_position: bottom');
    const pdfPath = /file_path: (.+)/.exec(text)?.[1]?.trim() ?? '';
    const recordPath = /record_path: (.+)/.exec(text)?.[1]?.trim() ?? '';
    const bytes = new Uint8Array(readFileSync(pdfPath));
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as FilingRecord;
    expect(record.stamp.position).toBe('bottom');
    expect(sha256(bytes)).toBe(record.pdf.sha256);
    expect((await recheck(bytes, record)).ok).toBe(true);
  }, 120_000);

  it('F-11: filing_stamp_position without filing_copy is refused before anything is rendered', async () => {
    const result = await handleWebpageToPdf(
      { url: 'https://example.com/', filing_stamp_position: 'bottom', output_path: tmp + path.sep },
      { serverVersion: '0.0.0-test', bridge: null, bridgeDisabledReason: 'test' },
    );
    const text = (result.content?.[0] as { text?: string })?.text ?? '';
    expect(result.isError).toBe(true);
    expect(text).toContain('filing_copy');
  });
});

// The built CLI: runs once `npm run build` has produced dist/ with the filing code (skipped on an older build).
const cliEntry = path.join(mcpRoot, 'dist', 'cli.js');
const builtWithFiling = existsSync(path.join(mcpRoot, 'dist', 'tools', 'filing-output.js'));
// F-11: the stamp position reached the build (the tests run before `npm run build`, so on an older dist this is false)
const builtWithStampPosition = builtWithFiling && readFileSync(cliEntry, 'utf8').includes('--stamp-position');
describe.skipIf(!chromePath || !builtWithFiling)('filing copy: the built CLI (--filing-copy)', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'w2p-filing-cli-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('--filing-copy --json reports the record and the hash', () => {
    const run = spawnSync(process.execPath, [cliEntry, 'https://example.com/', '--filing-copy', '-o', tmp + path.sep, '--json'], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(run.status, run.stderr).toBe(0);
    const out = JSON.parse(run.stdout) as { file_path: string; record_path: string; sha256: string };
    expect(existsSync(out.file_path)).toBe(true);
    expect(out.record_path).toBe(filingRecordNameFor(out.file_path));
    expect(sha256(new Uint8Array(readFileSync(out.file_path)))).toBe(out.sha256);
    const record = JSON.parse(readFileSync(out.record_path, 'utf8')) as FilingRecord;
    expect(record.printer.name).toBe('webpage2pdf-mcp CLI');
    if (builtWithStampPosition) expect(record.stamp.position).toBe('top');
  }, 150_000);

  it.skipIf(!builtWithStampPosition)('F-11: --stamp-position bottom puts the stamp at the bottom; without --filing-copy it is refused', () => {
    const run = spawnSync(
      process.execPath,
      [cliEntry, 'https://example.com/', '--filing-copy', '--stamp-position', 'bottom', '-o', tmp + path.sep, '--json'],
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(run.status, run.stderr).toBe(0);
    const out = JSON.parse(run.stdout) as { record_path: string; stamp_position: string };
    expect(out.stamp_position).toBe('bottom');
    const record = JSON.parse(readFileSync(out.record_path, 'utf8')) as FilingRecord;
    expect(record.stamp.position).toBe('bottom');
    const refused = spawnSync(process.execPath, [cliEntry, 'https://example.com/', '--stamp-position', 'bottom'], { encoding: 'utf8', timeout: 30_000 });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('add --filing-copy');
    const bad = spawnSync(process.execPath, [cliEntry, 'https://example.com/', '--filing-copy', '--stamp-position', 'left'], { encoding: 'utf8', timeout: 30_000 });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('--stamp-position must be top or bottom');
  }, 150_000);
});

// Three real public pages, rendered exactly as a user's request would be (SSRF guard on, fresh headless profile).
// travel.state.gov was tried first (2026-12-16): it served headless Chrome a Cloudflare "Attention Required!" block
// page, so it is not used here - a filing copy of it is a faithful copy of the block page, not of the bulletin.
const REAL_PAGES: Array<[string, string, FilingStampPosition]> = [
  ['real-uscis-policy-manual', 'https://www.uscis.gov/policy-manual/volume-12-part-d-chapter-2', 'top'],
  ['real-wikipedia-pdf', 'https://en.wikipedia.org/wiki/PDF', 'top'],
  ['real-mdn-css-page', 'https://developer.mozilla.org/en-US/docs/Web/CSS/@page', 'top'],
  ['real-wikipedia-pdf-bottom', 'https://en.wikipedia.org/wiki/PDF', 'bottom'],
];
describe.skipIf(!chromePath || !REAL)('filing copy: real pages (WEBPAGE2PDF_REAL_PAGES=1)', () => {
  for (const [name, url, position] of REAL_PAGES) {
    it(`${name}: stamped and checked on every page`, async () => {
      const res = await renderUrlHeadless(url, {
        paper: 'a4',
        landscape: false,
        viewportWidth: 1920,
        printBackground: true,
        displayHeaderFooter: true,
        timeoutMs: 60_000,
        filingCopy: true,
        filingStampPosition: position,
        producer: { name: 'webpage2pdf-mcp acceptance', version: '0' },
      });
      const record = res.filing!;
      const bytes = new Uint8Array(Buffer.from(res.pdfBase64, 'base64'));
      expect(record.stamp.position).toBe(position);
      expect(sha256(bytes)).toBe(record.pdf.sha256);
      const check = await recheck(bytes, record);
      expect(check.problems).toEqual([]);
      expect(check.pages).toBe(record.pdf.pages);
      saveForReadback(name, res, record);
    }, 180_000);
  }
});
