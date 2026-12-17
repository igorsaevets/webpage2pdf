import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { BridgeServer, WEBPAGE2PDF_CWS_ORIGIN } from '../src/bridge/server.js';
import { parseBridgeKeys } from '../src/bridge/keys.js';
import { BRIDGE_PROTOCOL } from '../src/bridge/protocol.js';
import { handleWebpageToPdf } from '../src/tools/webpage-to-pdf.js';

// A-12: the names these tests use resolve to fixed addresses, so the DNS check needs no network. `.example` is
// reserved (RFC 2606): no real resolver answers for it, so a test that passes proves the check read these addresses.
vi.mock('node:dns/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:dns/promises')>();
  const fixed: Record<string, string[]> = {
    'example.com': ['93.184.215.14'],
    'public.a12.example': ['93.184.215.14'],
    'intranet.a12.example': ['10.20.30.40'],
    'router.a12.example': ['192.168.1.1'],
    // A DNS64 resolver (RFC 6147) on an IPv6-only network adds a NAT64 address, 64:ff9b::/96 + the IPv4 address.
    'dns64.a12.example': ['93.184.215.14', '64:ff9b::5db8:d70e'],
    'dns64-intranet.a12.example': ['10.20.30.40', '64:ff9b::a14:1e28'],
  };
  const lookup = async (host: string, opts?: unknown) => {
    const addresses = fixed[host.toLowerCase()];
    if (addresses) return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    return real.lookup(host, opts as never);
  };
  return { ...real, lookup, default: { ...real, lookup } };
});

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

function resultText(res: { content?: Array<{ type: string; text?: string }> }): string {
  return (res.content ?? []).map((c) => (c.type === 'text' ? c.text ?? '' : '')).join('\n');
}

/** A fake extension: completes the handshake, records every render target and answers it with a PDF that
 * "landed" on landedUrl(target) - as the real extension reports the address the tab ended on after redirects. */
async function connectFakeExtension(
  port: number,
  pair: { rawBytes: Buffer; keyId: string },
  landedUrl: (target: { mode: string; url?: string }) => string,
  seen: Array<{ mode: string; url?: string }>,
): Promise<WebSocket> {
  const pdfB64 = makeValidPdfBase64();
  const extensionId = 'abcdefghijklmnopabcdefghijklmnop';
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin: `chrome-extension://${extensionId}` });
  await new Promise<void>((resolve, reject) => {
    const nonceE = randomBytes(32).toString('hex');
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'hello', protocol: BRIDGE_PROTOCOL, extensionId, extensionVersion: '0.7.0', keyId: pair.keyId, nonceE }));
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'challenge') {
        const proof = hmacHex(pair.rawBytes, `${BRIDGE_PROTOCOL}|client|${port}|${msg.nonceS}|${nonceE}`);
        ws.send(JSON.stringify({ type: 'auth', proof }));
      } else if (msg.type === 'welcome') {
        resolve();
      } else if (msg.type === 'error') {
        reject(new Error(`Unexpected handshake error: ${msg.code}`));
      } else if (msg.type === 'render_pdf') {
        seen.push(msg.target);
        ws.send(
          JSON.stringify({
            type: 'render_result',
            id: msg.id,
            pdfBase64: pdfB64,
            url: landedUrl(msg.target),
            title: 'Mock Title',
            suggestedFilename: 'mock.pdf',
            sizeBytes: Buffer.from(pdfB64, 'base64').length,
            pageCount: 2,
            paper: msg.options.paper,
            landscape: msg.options.landscape,
            viewportWidth: msg.options.viewportWidth,
            source: 'extension-url',
          }),
        );
      }
    });
    ws.on('error', reject);
  });
  return ws;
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

  // A-12: the extension sees only the name. A name that resolves to a private address has to be stopped here, before
  // the user's logged-in browser opens it, and so does a page that ends up on such a name after a redirect.
  it('url mode: refuses a name that resolves to a private address before the extension gets it', async () => {
    const pair = makeKeyPair();
    const port = 3149;
    const srv = new BridgeServer({ port, serverVersion: '0.2.0', log: () => {}, keys: pair.keys });
    servers.push(srv);
    await srv.start();
    const seen: Array<{ mode: string; url?: string }> = [];
    const ws = await connectFakeExtension(port, pair, (t) => t.url ?? '', seen);
    expect(srv.isConnected()).toBe(true);

    const outDir = mkdtempSync(path.join(os.tmpdir(), 'w2p-bridge-a12-'));
    tempDirs.push(outDir);
    const outPath = path.join(outDir, 'intranet.pdf');
    const res = await handleWebpageToPdf(
      { url: 'https://intranet.a12.example/wiki', output_path: outPath },
      { serverVersion: '0.2.0', bridge: srv },
    );
    expect(res.isError).toBe(true);
    expect(resultText(res)).toContain('10.20.30.40');
    expect(seen).toEqual([]);
    expect(existsSync(outPath)).toBe(false);
    ws.close();
  });

  it('url mode: refuses and does not save a page that landed on a name resolving to a private address', async () => {
    const pair = makeKeyPair();
    const port = 3150;
    const srv = new BridgeServer({ port, serverVersion: '0.2.0', log: () => {}, keys: pair.keys });
    servers.push(srv);
    await srv.start();
    const seen: Array<{ mode: string; url?: string }> = [];
    const ws = await connectFakeExtension(port, pair, () => 'https://router.a12.example/admin', seen);

    const outDir = mkdtempSync(path.join(os.tmpdir(), 'w2p-bridge-a12-'));
    tempDirs.push(outDir);
    for (const filing of [false, true]) {
      const outPath = path.join(outDir, filing ? 'landed-filing.pdf' : 'landed.pdf');
      const res = await handleWebpageToPdf(
        { url: 'https://public.a12.example/go', output_path: outPath, ...(filing ? { filing_copy: true } : {}) },
        { serverVersion: '0.2.0', bridge: srv },
      );
      expect(res.isError).toBe(true);
      expect(resultText(res)).toContain('192.168.1.1');
      expect(existsSync(outPath)).toBe(false);
    }
    expect(seen.map((t) => t.url)).toEqual(['https://public.a12.example/go', 'https://public.a12.example/go']);
    ws.close();
  });

  // On an IPv6-only network a DNS64 resolver answers a public IPv4-only name with a NAT64 address as well. Such a page
  // is public and renders; a NAT64 address that carries a private IPv4 address is still refused.
  it('url mode: renders a public name that DNS64 also answers with a NAT64 address, refuses a private one', async () => {
    const pair = makeKeyPair();
    const port = 3151;
    const srv = new BridgeServer({ port, serverVersion: '0.2.0', log: () => {}, keys: pair.keys });
    servers.push(srv);
    await srv.start();
    const seen: Array<{ mode: string; url?: string }> = [];
    const ws = await connectFakeExtension(port, pair, (t) => t.url ?? '', seen);

    const outDir = mkdtempSync(path.join(os.tmpdir(), 'w2p-bridge-dns64-'));
    tempDirs.push(outDir);
    const publicPath = path.join(outDir, 'dns64.pdf');
    const resPublic = await handleWebpageToPdf(
      { url: 'https://dns64.a12.example/page', output_path: publicPath },
      { serverVersion: '0.2.0', bridge: srv },
    );
    expect(resultText(resPublic)).not.toContain('Refused');
    expect(resPublic.isError).toBeFalsy();
    expect(existsSync(publicPath)).toBe(true);

    const privatePath = path.join(outDir, 'dns64-intranet.pdf');
    const resPrivate = await handleWebpageToPdf(
      { url: 'https://dns64-intranet.a12.example/wiki', output_path: privatePath },
      { serverVersion: '0.2.0', bridge: srv },
    );
    expect(resPrivate.isError).toBe(true);
    expect(resultText(resPrivate)).toContain('10.20.30.40');
    expect(existsSync(privatePath)).toBe(false);
    expect(seen.map((t) => t.url)).toEqual(['https://dns64.a12.example/page']);
    ws.close();
  });
});
