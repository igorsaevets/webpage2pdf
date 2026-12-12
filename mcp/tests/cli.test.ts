import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const mcpRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const cliEntry = path.join(mcpRoot, 'dist', 'cli.js');

describe('webpage2pdf CLI', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('prints version cleanly', () => {
    const out = execFileSync(process.execPath, [cliEntry, '--version'], { encoding: 'utf8' }).trim();
    expect(out).toMatch(/^webpage2pdf-mcp \d+\.\d+\.\d+/);
  });

  it('renders https://example.com/ to PDF via --json', () => {
    const outDir = mkdtempSync(path.join(os.tmpdir(), 'w2p-cli-'));
    dirs.push(outDir);
    const outFile = path.join(outDir, 'cli-example.pdf');

    const stdout = execFileSync(
      process.execPath,
      [cliEntry, 'https://example.com/', '-o', outFile, '--json'],
      { encoding: 'utf8', timeout: 60_000 },
    );
    const parsed = JSON.parse(stdout);
    expect(parsed.file_path).toBe(outFile);
    expect(parsed.size_bytes).toBeGreaterThan(3000);
    expect(existsSync(outFile)).toBe(true);
    expect(readFileSync(outFile, 'latin1').startsWith('%PDF-')).toBe(true);
  }, 60_000);
});
