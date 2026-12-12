import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { BridgeServer, WEBPAGE2PDF_CWS_ORIGIN } from '../src/bridge/server.js';
import { parseBridgeKeys } from '../src/bridge/keys.js';
import { BRIDGE_PROTOCOL } from '../src/bridge/protocol.js';
import { handleWebpageToPdf } from '../src/tools/webpage-to-pdf.js';

function makeValidPdfBase64(): string {
  const body =
    '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>\nendobj\n' +
    ' '.repeat(3100) +
    '\n%%EOF\n';
  return Buffer.from(body, 'latin1').toString('base64');
}

function hmacHex(keyBytes: Buffer, text: string): string {
  return createHmac('sha256', keyBytes).update(text).digest('hex');
}

describe('Agent Bridge WebSocket Server (webpage2pdf-bridge/1)', () => {
  const servers: BridgeServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length) {
      await servers.pop()!.stop();
    }
    while (tempDirs.length) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  const makeKeyPair = () => {
    const rawBytes = randomBytes(32);
    const keyStr = rawBytes.toString('base64url');
    const keyId = createHash('sha256').update(rawBytes).digest('hex').slice(0, 16);
    const { keys } = parseBridgeKeys(keyStr);
    return { rawBytes, keyStr, keyId, keys };
  };

  it('rejects non-extension web origins with HTTP 403', async () => {
    const { keys } = makeKeyPair();
    const srv = new BridgeServer({ port: 3145, serverVersion: '0.1.0', log: () => {}, keys });
    servers.push(srv);
    await srv.start();

    await expect(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:3145`, { origin: 'https://evil.example.com' });
        ws.on('open', () => resolve('opened'));
        ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP_${res.statusCode}`)));
        ws.on('error', reject);
      }),
    ).rejects.toThrow(/HTTP_403/);
  });

  it('reports NO_KEY, UNKNOWN_KEY, and AUTH_FAILED cleanly via refusalNote without leaking secrets', async () => {
    // 1. NO_KEY
    const srvNoKey = new BridgeServer({ port: 3146, serverVersion: '0.1.0', log: () => {}, keys: [] });
    servers.push(srvNoKey);
    await srvNoKey.start();

    const errNoKey = await new Promise<Record<string, unknown>>((resolve) => {
      const ws = new WebSocket('ws://127.0.0.1:3146', { origin: WEBPAGE2PDF_CWS_ORIGIN });
      ws.on('open', () =>
        ws.send(
          JSON.stringify({
            type: 'hello',
            protocol: BRIDGE_PROTOCOL,
            extensionId: 'cegjlapelggifcbenhbbannadlajccbn',
            extensionVersion: '0.5.1',
            keyId: '0123456789abcdef',
            nonceE: 'a'.repeat(64),
          }),
        ),
      );
      ws.on('message', (d) => resolve(JSON.parse(String(d))));
    });
    expect(errNoKey.code).toBe('NO_KEY');
    expect(srvNoKey.refusalNote()).toContain('WEBPAGE2PDF_BRIDGE_KEY');

    // 2. UNKNOWN_KEY & AUTH_FAILED
    const { rawBytes, keyStr, keyId, keys } = makeKeyPair();
    const srvWithKey = new BridgeServer({ port: 3147, serverVersion: '0.1.0', log: () => {}, keys });
    servers.push(srvWithKey);
    await srvWithKey.start();

    const errUnknown = await new Promise<Record<string, unknown>>((resolve) => {
      const ws = new WebSocket('ws://127.0.0.1:3147', { origin: WEBPAGE2PDF_CWS_ORIGIN });
      ws.on('open', () =>
        ws.send(
          JSON.stringify({
            type: 'hello',
            protocol: BRIDGE_PROTOCOL,
            extensionId: 'cegjlapelggifcbenhbbannadlajccbn',
            extensionVersion: '0.5.1',
            keyId: 'deadbeefdeadbeef',
            nonceE: 'b'.repeat(64),
          }),
        ),
      );
      ws.on('message', (d) => resolve(JSON.parse(String(d))));
    });
    expect(errUnknown.code).toBe('UNKNOWN_KEY');

    const errBadAuth = await new Promise<Record<string, unknown>>((resolve) => {
      const ws = new WebSocket('ws://127.0.0.1:3147', { origin: WEBPAGE2PDF_CWS_ORIGIN });
      ws.on('open', () =>
        ws.send(
          JSON.stringify({
            type: 'hello',
            protocol: BRIDGE_PROTOCOL,
            extensionId: 'cegjlapelggifcbenhbbannadlajccbn',
            extensionVersion: '0.5.1',
            keyId,
            nonceE: 'c'.repeat(64),
          }),
        ),
      );
      ws.on('message', (d) => {
        const msg = JSON.parse(String(d));
        if (msg.type === 'challenge') {
          ws.send(JSON.stringify({ type: 'auth', proof: '0'.repeat(64) }));
        } else {
          resolve(msg);
        }
      });
    });
    expect(errBadAuth.code).toBe('AUTH_FAILED');
    expect(srvWithKey.refusalNote() || '').not.toContain(keyStr);
    expect(rawBytes.length).toBe(32);
  });

  it('completes HMAC handshake for unpacked chrome-extension origin and renders url + active_tab PDFs', async () => {
    const { rawBytes, keyId, keys } = makeKeyPair();
    const port = 3148;
    const srv = new BridgeServer({ port, serverVersion: '0.1.0', log: () => {}, keys });
    servers.push(srv);
    await srv.start();

    const pdfB64 = makeValidPdfBase64();
    const receivedModes: string[] = [];

    const unpackedOrigin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin: unpackedOrigin });

    await new Promise<void>((resolve, reject) => {
      const nonceE = randomBytes(32).toString('hex');
      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            type: 'hello',
            protocol: BRIDGE_PROTOCOL,
            extensionId: 'abcdefghijklmnopabcdefghijklmnop',
            extensionVersion: '0.5.1',
            keyId,
            nonceE,
          }),
        );
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'challenge') {
          const expectedServer = hmacHex(rawBytes, `${BRIDGE_PROTOCOL}|server|${port}|${nonceE}|${msg.nonceS}`);
          expect(msg.proof).toBe(expectedServer);
          const clientProof = hmacHex(rawBytes, `${BRIDGE_PROTOCOL}|client|${port}|${msg.nonceS}|${nonceE}`);
          ws.send(JSON.stringify({ type: 'auth', proof: clientProof }));
        } else if (msg.type === 'welcome') {
          resolve();
        } else if (msg.type === 'error') {
          reject(new Error(`Unexpected handshake error: ${msg.code}`));
        } else if (msg.type === 'render_pdf') {
          receivedModes.push(msg.target.mode);
          ws.send(
            JSON.stringify({
              type: 'render_result',
              id: msg.id,
              pdfBase64: pdfB64,
              url: msg.target.mode === 'url' ? msg.target.url : 'https://intranet.example.local/app',
              title: 'Mock Title',
              suggestedFilename: 'mock.pdf',
              sizeBytes: Buffer.from(pdfB64, 'base64').length,
              pageCount: 2,
              paper: msg.options.paper,
              landscape: msg.options.landscape,
              viewportWidth: msg.options.viewportWidth,
              source: msg.target.mode === 'url' ? 'extension-url' : 'extension-active-tab',
            }),
          );
        }
      });
      ws.on('error', reject);
    });

    expect(srv.isConnected()).toBe(true);

    const outDir = mkdtempSync(path.join(os.tmpdir(), 'w2p-bridge-test-'));
    tempDirs.push(outDir);

    const resUrl = await handleWebpageToPdf(
      { url: 'https://example.com', output_path: path.join(outDir, 'via-url.pdf') },
      { serverVersion: '0.1.0', bridge: srv },
    );
    expect(resUrl.isError).toBeFalsy();
    expect(existsSync(path.join(outDir, 'via-url.pdf'))).toBe(true);
    expect(readFileSync(path.join(outDir, 'via-url.pdf'), 'latin1').startsWith('%PDF-')).toBe(true);

    const resActive = await handleWebpageToPdf(
      { active_tab: true, output_path: path.join(outDir, 'via-active.pdf'), landscape: true },
      { serverVersion: '0.1.0', bridge: srv },
    );
    expect(resActive.isError).toBeFalsy();
    expect(existsSync(path.join(outDir, 'via-active.pdf'))).toBe(true);
    expect(receivedModes).toEqual(['url', 'active_tab']);

    ws.close();
  });
});
