import { writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  FILING_RECORD_FORMAT,
  checkFilingCopy,
  filingLayoutFromRecord,
  filingNameStamp,
  filingRecordNameFor,
  filingTextFromRecord,
  sha256Hex,
  type FilingRecord,
  type FilingStampPosition,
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
 * Re-check a filing copy that the extension made before the server writes it: the record must be ours, the stamp must
 * stand where it was asked for, the stamp in every page must be what the record says, and the hash must match.
 * Anything else is refused (fail closed).
 */
export async function verifyBridgeFilingCopy(
  pdfBase64: string,
  filing: unknown,
  url: string,
  wantPosition: FilingStampPosition = 'top',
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
    const layout = filingLayoutFromRecord(record);
    if (layout.stampPosition !== wantPosition) {
      return {
        ok: false,
        reason: `the extension put the stamp at the ${layout.stampPosition}, not at the ${wantPosition} as asked (update the webpage2pdf extension)`,
      };
    }
    const bands = record.pdf.bandsPt;
    const near = (a: number, b: number): boolean => Math.abs(a - b) <= 0.01;
    const round2 = (v: number): number => Math.round(v * 100) / 100;
    if (!near(bands.top, round2(layout.topPt)) || !near(bands.bottom, round2(layout.bottomPt))) {
      return { ok: false, reason: 'the record\'s bands differ from the layout the server computes' };
    }
    const free = (record.pdf as { freeBottomPt?: unknown }).freeBottomPt;
    if (free !== undefined && (typeof free !== 'number' || !near(free, round2(layout.freeBottomPt)))) {
      return { ok: false, reason: 'the record\'s free bottom strip differs from the layout the server computes' };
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
