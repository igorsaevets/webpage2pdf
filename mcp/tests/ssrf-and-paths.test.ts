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

  // RFC 6052: an address in the NAT64 well-known prefix 64:ff9b::/96 carries an IPv4 address in its last 32 bits, and
  // a DNS64 resolver on an IPv6-only network answers every IPv4-only name with one. Refusing the whole prefix refused
  // every public IPv4-only site on such a network; the address it carries is what decides.
  it('judges the IPv4 address a NAT64 well-known-prefix address carries, and refuses the rest of 64:ff9b::/32', () => {
    expect(isBlockedIpLiteral('64:ff9b::808:808')).toBeNull(); // 8.8.8.8
    expect(isBlockedIpLiteral('64:ff9b::5db8:d70e')).toBeNull(); // 93.184.215.14
    expect(isBlockedIpLiteral('64:ff9b::8.8.8.8')).toBeNull();
    expect(isBlockedIpLiteral('64:ff9b:0:0:0:0:808:808')).toBeNull();
    expect(isBlockedIpLiteral('[64:ff9b::808:808]')).toBeNull();
    expect(validatePublicWebUrlSync('http://[64:ff9b::808:808]/').url).toBe('http://[64:ff9b::808:808]/');

    // RFC 6052 3.1: the well-known prefix never carries a non-global IPv4 address; such an address stays refused.
    expect(isBlockedIpLiteral('64:ff9b::7f00:1')).toContain('127.0.0.1'); // loopback
    expect(isBlockedIpLiteral('64:ff9b::a14:1e28')).toContain('10.20.30.40'); // RFC 1918
    expect(isBlockedIpLiteral('64:ff9b::a9fe:a9fe')).not.toBeNull(); // 169.254.169.254, cloud metadata
    expect(isBlockedIpLiteral('64:ff9b::192.168.1.1')).not.toBeNull();
    expect(isBlockedIpLiteral('64:ff9b::')).not.toBeNull(); // 0.0.0.0
    expect(() => validatePublicWebUrlSync('http://[64:ff9b::7f00:1]/')).toThrow();

    // RFC 8215's local-use 64:ff9b:1::/48 is not globally reachable, and the rest of 64:ff9b::/32 is unassigned.
    expect(isBlockedIpLiteral('64:ff9b:1::808:808')).not.toBeNull();
    expect(isBlockedIpLiteral('64:ff9b:1:2:3::808:808')).not.toBeNull();
    expect(isBlockedIpLiteral('64:ff9b:2::808:808')).not.toBeNull();
    expect(isBlockedIpLiteral('64:ff9b:0:0:1::808:808')).not.toBeNull();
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
