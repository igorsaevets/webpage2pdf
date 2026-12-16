import { writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  FILING_RECORD_FORMAT,
  checkFilingCopy,
  computeFilingLayout,
  filingNameStamp,
  filingRecordNameFor,
  filingTextFromRecord,
  sha256Hex,
  type FilingRecord,
} from '../engine/filing-copy.js';
import { resolveSafePdfOutputPath } from '../security/ssrf.js';

export function filingRecordPathFor(pdfPath: string): string {
  return filingRecordNameFor(pdfPath);
}

/** Write the filing copy and, beside it, the record of how it was made. */
export function writeFilingCopy(
  rawOutputPath: string | undefined,
  pdfBytes: Uint8Array,
  record: FilingRecord,
): { pdfPath: string; recordPath: string; record: FilingRecord } {
  const pdfPath = resolveSafePdfOutputPath(rawOutputPath, record.url, filingNameStamp(record));
  const recordPath = filingRecordPathFor(pdfPath);
  const full: FilingRecord = { ...record, pdf: { ...record.pdf, file: path.basename(pdfPath) } };
  writeFileSync(pdfPath, pdfBytes);
  writeFileSync(recordPath, `${JSON.stringify(full, null, 2)}\n`, 'utf8');
  return { pdfPath, recordPath, record: full };
}

/**
 * Re-check a filing copy that the extension made before the server writes it: the record must be ours, the stamp in
 * every page must be what the record says, and the hash must match. Anything else is refused (fail closed).
 */
export async function verifyBridgeFilingCopy(
  pdfBase64: string,
  filing: unknown,
  url: string,
): Promise<{ ok: true; record: FilingRecord; bytes: Buffer } | { ok: false; reason: string }> {
  if (!filing || typeof filing !== 'object') {
    return { ok: false, reason: 'the extension returned no filing record (update the webpage2pdf extension)' };
  }
  const record = filing as FilingRecord;
  if (record.format !== FILING_RECORD_FORMAT) return { ok: false, reason: `unknown record format ${String(record.format)}` };
  if (record.url !== url) return { ok: false, reason: 'the record names another address than the result' };
  const bytes = Buffer.from(pdfBase64, 'base64');
  try {
    const text = filingTextFromRecord(record);
    const layout = computeFilingLayout({
      paper: record.pdf.paper,
      landscape: record.pdf.landscape,
      viewportWidth: record.printer.viewportWidth,
      text,
    });
    const bands = record.pdf.bandsPt;
    const near = (a: number, b: number): boolean => Math.abs(a - b) <= 0.01;
    if (!near(bands.top, Math.round(layout.topPt * 100) / 100) || !near(bands.bottom, Math.round(layout.bottomPt * 100) / 100)) {
      return { ok: false, reason: 'the record\'s bands differ from the layout the server computes' };
    }
    const check = await checkFilingCopy(new Uint8Array(bytes), layout, text);
    if (!check.ok) return { ok: false, reason: `the server's check failed: ${check.problems.slice(0, 5).join('; ')}` };
    if (check.pages !== record.pdf.pages) return { ok: false, reason: 'the page count differs from the record' };
    const sha = await sha256Hex(new Uint8Array(bytes));
    if (sha !== record.pdf.sha256) return { ok: false, reason: 'the PDF hash differs from the record' };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
  return { ok: true, record, bytes };
}
