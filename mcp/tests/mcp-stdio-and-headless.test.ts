import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const mcpRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const serverEntry = path.join(mcpRoot, 'dist', 'index.js');

function startMcpServer() {
  const proc = spawn(process.execPath, [serverEntry], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, WEBPAGE2PDF_BRIDGE: 'off' },
  });

  let stdoutBuf = '';
  const waiters = new Map<number, (msg: Record<string, any>) => void>();

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk: string) => {
    stdoutBuf += chunk;
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (typeof msg.id === 'number' && waiters.has(msg.id)) {
          const resolve = waiters.get(msg.id)!;
          waiters.delete(msg.id);
          resolve(msg);
        }
      } catch {}
    }
  });

  let reqId = 0;
  const call = (method: string, params: Record<string, unknown> = {}, timeoutMs = 45_000) => {
    const id = ++reqId;
    return new Promise<Record<string, any>>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`Timeout waiting for ${method} (id=${id})`));
      }, timeoutMs);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  };

  const notify = (method: string, params: Record<string, unknown> = {}) => {
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  };

  return { proc, call, notify };
}

describe('MCP stdio server & real headless Chrome fallback', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('lists tools, checks status, renders real portrait & landscape PDFs, and exits when stdin closes', async () => {
    const outDir = mkdtempSync(path.join(os.tmpdir(), 'w2p-mcp-e2e-'));
    dirs.push(outDir);

    const { proc, call, notify } = startMcpServer();
    try {
      const init = await call('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'vitest-client', version: '1.0.0' },
      });
      expect(init.result.serverInfo.name).toBe('webpage2pdf-mcp');
      notify('notifications/initialized');

      const tools = await call('tools/list');
      const names = (tools.result.tools as Array<{ name: string }>).map((t) => t.name);
      expect(names).toContain('webpage_to_pdf');
      expect(names).toContain('webpage2pdf_status');

      const statusRes = await call('tools/call', { name: 'webpage2pdf_status', arguments: {} });
      const statusText = statusRes.result.content[0].text as string;
      expect(statusText).toContain('bridge_protocol: webpage2pdf-bridge/1');
      expect(statusText).toContain('headless_chrome:');

      const a4Path = path.join(outDir, 'example-a4.pdf');
      const pdfA4 = await call(
        'tools/call',
        {
          name: 'webpage_to_pdf',
          arguments: { url: 'https://example.com/', output_path: a4Path, paper: 'a4', landscape: false },
        },
        60_000,
      );
      expect(pdfA4.result.isError).toBeFalsy();
      expect(pdfA4.result.content[0].text).toContain('1 pages');
      expect(existsSync(a4Path)).toBe(true);
      const rawA4 = readFileSync(a4Path, 'latin1');
      expect(rawA4.startsWith('%PDF-')).toBe(true);

      const landPath = path.join(outDir, 'example-letter-land.pdf');
      const pdfLand = await call(
        'tools/call',
        {
          name: 'webpage_to_pdf',
          arguments: { url: 'https://example.com/', output_path: landPath, paper: 'letter', landscape: true },
        },
        60_000,
      );
      expect(pdfLand.result.isError).toBeFalsy();
      expect(pdfLand.result.content[0].text).toContain('1 pages');
      expect(existsSync(landPath)).toBe(true);
      expect(readFileSync(landPath, 'latin1').startsWith('%PDF-')).toBe(true);

      const { execFileSync } = await import('node:child_process');
      const pyCheck = execFileSync(
        'python',
        [
          '-c',
          `import pypdf, sys, json
def info(p):
    r = pypdf.PdfReader(p)
    mb = r.pages[0].mediabox
    txt = r.pages[0].extract_text() or ''
    return {
        'w': round(float(mb.width), 1),
        'h': round(float(mb.height), 1),
        'hasDomainText': ('documentation examples' in txt.lower()) and ('https://example.com/' in txt),
    }
print(json.dumps({'a4': info(sys.argv[1]), 'land': info(sys.argv[2])}))`,
          a4Path,
          landPath,
        ],
        { encoding: 'utf8' },
      );
      const parsedPdfs = JSON.parse(pyCheck);
      expect(parsedPdfs.a4.hasDomainText).toBe(true);
      expect(Math.abs(parsedPdfs.a4.w - 595.4)).toBeLessThan(2);
      expect(Math.abs(parsedPdfs.a4.h - 841.7)).toBeLessThan(2);
      expect(parsedPdfs.land.hasDomainText).toBe(true);
      expect(Math.abs(parsedPdfs.land.w - 792.0)).toBeLessThan(2);
      expect(Math.abs(parsedPdfs.land.h - 612.0)).toBeLessThan(2);

      // active_tab without Agent Bridge should return helpful error
      const noActiveBridge = await call('tools/call', {
        name: 'webpage_to_pdf',
        arguments: { active_tab: true },
      });
      expect(noActiveBridge.result.isError).toBe(true);
      expect(noActiveBridge.result.content[0].text).toContain('Agent Bridge');
    } finally {
      const exitPromise = new Promise<number | null>((resolve) => {
        proc.once('exit', (code) => resolve(code));
      });
      proc.stdin.end();
      const code = await Promise.race([
        exitPromise,
        new Promise<string>((r) => setTimeout(() => r('TIMEOUT'), 3000)),
      ]);
      expect(code).not.toBe('TIMEOUT');
      if (proc.exitCode === null) proc.kill();
    }
  }, 90_000);
});
