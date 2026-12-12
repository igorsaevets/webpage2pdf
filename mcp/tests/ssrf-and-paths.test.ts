import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computePdfPrintParams, verifyPdfData } from '../src/engine/pdf-scripts.js';
import { isBlockedIpLiteral, resolveSafePdfOutputPath, validatePublicWebUrl, validatePublicWebUrlSync } from '../src/security/ssrf.js';

describe('SSRF, IP-literal, output_path & PDF math guards', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('blocks private, loopback, metadata, OAuth, and non-HTTP(S) URLs', async () => {
    const blockedUrls = [
      'http://127.0.0.1/admin',
      'http://10.0.0.1/internal',
      'http://169.254.169.254/latest/meta-data/',
      'http://192.168.1.1/',
      'http://172.16.5.4/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:7f00:1]/',
      'http://localhost:3000/',
      'https://accounts.google.com/signin',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:pass@example.com/',
    ];

    for (const u of blockedUrls) {
      expect(() => validatePublicWebUrlSync(u), `Expected sync block for ${u}`).toThrow();
      await expect(validatePublicWebUrl(u, { resolveDns: false })).rejects.toThrow();
    }

    expect(isBlockedIpLiteral('8.8.8.8')).toBeNull();
    expect(isBlockedIpLiteral('127.0.0.1')).not.toBeNull();
    expect(isBlockedIpLiteral('::ffff:192.168.1.1')).not.toBeNull();
    expect(validatePublicWebUrlSync('https://example.com/docs').hostname).toBe('example.com');
  });

  it('validates output_path strictly as .pdf or directory', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'w2p-path-'));
    dirs.push(tmp);

    expect(() => resolveSafePdfOutputPath(path.join(tmp, 'evil.exe'), 'https://example.com')).toThrow(/\.pdf/i);
    expect(() => resolveSafePdfOutputPath(path.join(tmp, 'evil.js'), 'https://example.com')).toThrow(/\.pdf/i);

    const exact = resolveSafePdfOutputPath(path.join(tmp, 'report.pdf'), 'https://example.com');
    expect(exact.endsWith('report.pdf')).toBe(true);

    const noExt = resolveSafePdfOutputPath(path.join(tmp, 'report'), 'https://example.com');
    expect(noExt.endsWith('report.pdf')).toBe(true);

    const inDir = resolveSafePdfOutputPath(tmp, 'https://example.com/docs');
    expect(inDir.startsWith(tmp)).toBe(true);
    expect(inDir.endsWith('.pdf')).toBe(true);

    const defPath = resolveSafePdfOutputPath(undefined, 'https://example.com');
    expect(defPath.endsWith('.pdf')).toBe(true);
    expect(existsSync(path.dirname(defPath))).toBe(true);
  });

  it('computes accurate portrait/landscape scales and validates PDF headers', () => {
    const a4Portrait = computePdfPrintParams({ paper: 'a4', landscape: false, viewportWidth: 1920 });
    expect(a4Portrait.scale).toBeCloseTo((8.27 - 0.8) * 96 / 1920, 4);

    const letterLandscape = computePdfPrintParams({ paper: 'letter', landscape: true, viewportWidth: 1920 });
    expect(letterLandscape.scale).toBeCloseTo((11 - 0.8) * 96 / 1920, 4);

    const a4Narrow = computePdfPrintParams({ paper: 'a4', landscape: false, viewportWidth: 1440 });
    expect(a4Narrow.scale).toBeCloseTo((8.27 - 0.8) * 96 / 1440, 4);

    expect(verifyPdfData('').ok).toBe(false);
    expect(verifyPdfData(Buffer.from('not a pdf ' + 'x'.repeat(4000)).toString('base64')).ok).toBe(false);
  });
});
