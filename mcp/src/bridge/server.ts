import { createServer, type Server as HttpServer, type IncomingMessage } from 'node:http';
import { randomBytes } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { verifyPdfData } from '../engine/pdf-scripts.js';
import {
  BRIDGE_PROTOCOL,
  BridgeError,
  DEFAULT_BRIDGE_PORT,
  type BridgeRenderParams,
  type BridgeRenderResult,
  type ChallengeMessage,
  type PongMessage,
  type RenderRequestMessage,
  type ServerErrorMessage,
  type WelcomeMessage,
} from './protocol.js';
import { BRIDGE_KEY_ENV, clientProof, isHex64, proofMatches, serverProof, type BridgeKey } from './keys.js';

export const WEBPAGE2PDF_CWS_ORIGIN = 'chrome-extension://cegjlapelggifcbenhbbannadlajccbn';

const MAX_HANDSHAKES = 4;
const HANDSHAKE_MS = 5000;
const MAX_WS_PAYLOAD_BYTES = 128 * 1024 * 1024;
export const REFUSAL_NOTE_MS = 5 * 60_000;

const CHROME_EXT_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/;
const MOZ_EXT_ORIGIN_RE = /^moz-extension:\/\/(?:[0-9a-f-]{36}|[a-p]{64})$/i;

const protocolNumber = (p: string): number => Number(/^webpage2pdf-bridge\/(\d+)$/.exec(p)?.[1] ?? NaN);
const printable = (v: unknown, max = 64): string => String(v ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, max);

type Refusal = { code: 'PROTOCOL_MISMATCH' | 'NO_KEY' | 'UNKNOWN_KEY' | 'AUTH_FAILED'; theirs: number; at: number };

type PendingRequest = {
  resolve: (result: BridgeRenderResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class BridgeServer {
  private httpServer: HttpServer | null = null;
  private wss: WebSocketServer | null = null;
  private client: WebSocket | null = null;
  private handshakes = new Set<WebSocket>();
  private pending = new Map<string, PendingRequest>();
  private requestCounter = 0;
  readonly port: number;
  private readonly serverVersion: string;
  private readonly log: (msg: string) => void;
  private readonly extraOrigins: readonly string[];
  private readonly keys: readonly BridgeKey[];
  private readonly handshakeMs: number;
  private lastRefusal: Refusal | null = null;

  constructor(opts: {
    port?: number;
    serverVersion: string;
    log: (msg: string) => void;
    extraOrigins?: readonly string[];
    keys?: readonly BridgeKey[];
    handshakeMs?: number;
  }) {
    this.port = opts.port ?? DEFAULT_BRIDGE_PORT;
    this.serverVersion = opts.serverVersion;
    this.log = opts.log;
    this.extraOrigins = opts.extraOrigins ?? [];
    this.keys = opts.keys ?? [];
    this.handshakeMs = opts.handshakeMs ?? HANDSHAKE_MS;
  }

  isConnected(): boolean {
    return this.client !== null && this.client.readyState === WebSocket.OPEN;
  }

  hasKey(): boolean {
    return this.keys.length > 0;
  }

  keyIds(): string[] {
    return this.keys.map((k) => k.id);
  }

  refusalNote(now = Date.now()): string | null {
    const r = this.lastRefusal;
    if (!r || this.isConnected() || now - r.at > REFUSAL_NOTE_MS) return null;
    const lead = 'webpage2pdf extension tried to connect to Agent Bridge';
    switch (r.code) {
      case 'PROTOCOL_MISMATCH':
        if (Number.isNaN(r.theirs)) {
          return `${lead} with an unrecognized protocol (server expects ${BRIDGE_PROTOCOL}).`;
        }
        return r.theirs > protocolNumber(BRIDGE_PROTOCOL)
          ? `${lead} using webpage2pdf-bridge/${r.theirs}, newer than server ${this.serverVersion} (${BRIDGE_PROTOCOL}). Update webpage2pdf-mcp.`
          : `${lead} using webpage2pdf-bridge/${r.theirs}, older than server ${BRIDGE_PROTOCOL}. Update the webpage2pdf extension.`;
      case 'NO_KEY':
        return `${lead}, but ${BRIDGE_KEY_ENV} is not set on the MCP server. Copy the key from the webpage2pdf popup -> Agent Bridge into ${BRIDGE_KEY_ENV} and restart the MCP client.`;
      case 'UNKNOWN_KEY':
        return `${lead} with a key not present in ${BRIDGE_KEY_ENV}. Paste the key from the webpage2pdf popup into ${BRIDGE_KEY_ENV} and restart the MCP client.`;
      case 'AUTH_FAILED':
        return `${lead}, but HMAC authentication failed against ${BRIDGE_KEY_ENV}. Re-copy the key from the popup and restart the MCP client.`;
    }
  }

  async start(): Promise<void> {
    this.httpServer = createServer((_req, res) => {
      res.writeHead(426, { 'Content-Type': 'text/plain' });
      res.end('WebSocket upgrade required');
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => {
          this.httpServer!.off('error', onError);
          reject(err);
        };
        this.httpServer!.once('error', onError);
        this.httpServer!.listen(this.port, '127.0.0.1', () => {
          this.httpServer!.off('error', onError);
          resolve();
        });
      });
    } catch (err) {
      this.httpServer = null;
      throw err;
    }

    this.wss = new WebSocketServer({
      server: this.httpServer,
      maxPayload: MAX_WS_PAYLOAD_BYTES,
      verifyClient: (info, cb) => {
        if (!this.verifyUpgrade(info.req)) {
          cb(false, 403, 'Forbidden');
          return;
        }
        if (this.handshakes.size >= MAX_HANDSHAKES) {
          cb(false, 503, 'Busy');
          return;
        }
        cb(true);
      },
    });

    this.wss.on('error', (err: Error) => {
      this.log(`bridge wss error: ${err.message}`);
    });

    this.wss.on('connection', (ws, req) => this.handleConnection(ws, req.headers.origin ?? ''));

    const keyNote = this.keys.length
      ? `${this.keys.length} key(s): ${this.keys.map((k) => k.id).join(', ')}`
      : `no ${BRIDGE_KEY_ENV} set (unpaired; headless Chrome fallback active)`;
    this.log(`bridge listening on ws://127.0.0.1:${this.port} (${keyNote})`);
  }

  async stop(): Promise<void> {
    for (const [id, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(new BridgeError('SHUTTING_DOWN', 'the bridge is shutting down'));
      this.pending.delete(id);
    }
    this.client?.terminate();
    this.client = null;

    if (this.wss) {
      for (const socket of this.wss.clients) socket.terminate();
      this.wss.close();
      this.wss = null;
    }
    this.handshakes.clear();
    if (this.httpServer) {
      this.httpServer.closeAllConnections();
      await new Promise<void>((resolve) => {
        this.httpServer!.close(() => resolve());
      });
      this.httpServer = null;
    }
  }

  async renderPdf(params: BridgeRenderParams): Promise<BridgeRenderResult> {
    if (!this.isConnected()) {
      throw new BridgeError('NOT_CONNECTED', 'the webpage2pdf extension is not connected');
    }

    const id = `pdf_${Date.now()}_${++this.requestCounter}`;
    const msg: RenderRequestMessage = {
      type: 'render_pdf',
      id,
      target: params.target,
      options: params.options,
    };

    return new Promise<BridgeRenderResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeError('TIMEOUT', `Extension PDF render timed out after ${params.options.timeoutMs}ms`));
      }, params.options.timeoutMs + 10_000);

      this.pending.set(id, { resolve, reject, timer });
      this.client!.send(JSON.stringify(msg));
    });
  }

  private isTrustedOrigin(origin: string): boolean {
    if (!origin) return false;
    if (origin === WEBPAGE2PDF_CWS_ORIGIN || this.extraOrigins.includes(origin)) return true;
    return CHROME_EXT_ORIGIN_RE.test(origin) || MOZ_EXT_ORIGIN_RE.test(origin);
  }

  private verifyUpgrade(req: IncomingMessage): boolean {
    const origin = req.headers.origin ?? '';
    if (!this.isTrustedOrigin(origin)) {
      this.log(`bridge: rejected Origin "${printable(origin, 120)}"`);
      return false;
    }

    const host = req.headers.host ?? '';
    const allowedHosts = [`127.0.0.1:${this.port}`, `localhost:${this.port}`];
    if (!allowedHosts.includes(host)) {
      this.log(`bridge: rejected Host "${printable(host, 120)}"`);
      return false;
    }

    return true;
  }

  private handleConnection(ws: WebSocket, origin: string): void {
    this.handshakes.add(ws);
    let stage: 'hello' | 'auth' | 'open' | 'closed' = 'hello';
    let key: BridgeKey | null = null;
    let nonceE = '';
    let nonceS = '';
    let peer = '';
    const isKnownOrigin = origin === WEBPAGE2PDF_CWS_ORIGIN || this.extraOrigins.includes(origin);

    const timer = setTimeout(() => {
      if (stage !== 'open') ws.terminate();
    }, this.handshakeMs);

    const drop = (): void => {
      stage = 'closed';
      ws.close();
    };
    const refuse = (code: string, message: string, extra: Partial<ServerErrorMessage> = {}): void => {
      const err: ServerErrorMessage = { type: 'error', code, message, ...extra };
      ws.send(JSON.stringify(err));
      drop();
    };

    ws.on('message', (data) => {
      if (stage === 'closed') return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(data));
      } catch {
        drop();
        return;
      }
      if (!msg || typeof msg !== 'object') {
        drop();
        return;
      }

      if (stage === 'hello') {
        if (msg.type !== 'hello') {
          drop();
          return;
        }
        peer = `${printable(msg.extensionId)} v${printable(msg.extensionVersion, 20)}`;
        if (msg.protocol !== BRIDGE_PROTOCOL) {
          const theirs = protocolNumber(String(msg.protocol));
          this.log(`bridge: refused ${peer}: protocol ${printable(msg.protocol)} !== ${BRIDGE_PROTOCOL}`);
          if (isKnownOrigin) this.lastRefusal = { code: 'PROTOCOL_MISMATCH', theirs, at: Date.now() };
          refuse('PROTOCOL_MISMATCH', `server expects ${BRIDGE_PROTOCOL}`, { protocol: BRIDGE_PROTOCOL });
          return;
        }

        const keyId = /^[0-9a-f]{16}$/.test(String(msg.keyId)) ? String(msg.keyId) : '(none)';
        if (this.keys.length === 0) {
          this.log(`bridge: ${peer} (key ${keyId}) tried to connect, but ${BRIDGE_KEY_ENV} is empty`);
          this.lastRefusal = { code: 'NO_KEY', theirs: NaN, at: Date.now() };
          refuse('NO_KEY', `server has no ${BRIDGE_KEY_ENV}`);
          return;
        }

        key = this.keys.find((k) => k.id === keyId) ?? null;
        if (!key) {
          this.log(`bridge: refused ${peer}: key ${keyId} not in ${BRIDGE_KEY_ENV}`);
          if (isKnownOrigin) this.lastRefusal = { code: 'UNKNOWN_KEY', theirs: NaN, at: Date.now() };
          refuse('UNKNOWN_KEY', `key ${keyId} is not configured in ${BRIDGE_KEY_ENV}`);
          return;
        }

        if (!isHex64(msg.nonceE)) {
          drop();
          return;
        }
        nonceE = msg.nonceE;
        nonceS = randomBytes(32).toString('hex');
        stage = 'auth';
        const challenge: ChallengeMessage = {
          type: 'challenge',
          protocol: BRIDGE_PROTOCOL,
          serverVersion: this.serverVersion,
          nonceS,
          proof: serverProof(key.bytes, this.port, nonceE, nonceS),
        };
        ws.send(JSON.stringify(challenge));
        return;
      }

      if (stage === 'auth') {
        if (msg.type !== 'auth' || !proofMatches(clientProof(key!.bytes, this.port, nonceS, nonceE), msg.proof)) {
          this.log(`bridge: refused ${peer} (key ${key!.id}): invalid HMAC proof`);
          if (isKnownOrigin) this.lastRefusal = { code: 'AUTH_FAILED', theirs: NaN, at: Date.now() };
          refuse('AUTH_FAILED', 'HMAC proof mismatch');
          return;
        }
        clearTimeout(timer);
        this.handshakes.delete(ws);
        if (this.isConnected()) {
          this.log(`bridge: refused ${peer} (key ${key!.id}): another browser already connected`);
          refuse('ALREADY_CONNECTED', 'another browser is connected to this server');
          return;
        }
        stage = 'open';
        this.client = ws;
        this.lastRefusal = null;
        const welcome: WelcomeMessage = { type: 'welcome', protocol: BRIDGE_PROTOCOL, serverVersion: this.serverVersion };
        ws.send(JSON.stringify(welcome));
        this.log(`bridge: extension connected (${peer}, key ${key!.id})`);
        return;
      }

      if (stage !== 'open') return;

      if (msg.type === 'ping') {
        const pong: PongMessage = { type: 'pong' };
        ws.send(JSON.stringify(pong));
        return;
      }

      if (msg.type === 'render_result' && typeof msg.id === 'string') {
        const pending = this.pending.get(msg.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(msg.id);

        if (typeof msg.pdfBase64 !== 'string') {
          pending.reject(new BridgeError('BAD_RESULT', 'extension returned no PDF payload'));
          return;
        }
        const check = verifyPdfData(msg.pdfBase64);
        if (!check.ok) {
          pending.reject(new BridgeError('BAD_RESULT', `extension returned invalid PDF: ${check.reason}`));
          return;
        }

        pending.resolve({
          pdfBase64: msg.pdfBase64,
          url: typeof msg.url === 'string' ? msg.url : '',
          title: typeof msg.title === 'string' ? msg.title : '',
          suggestedFilename: typeof msg.suggestedFilename === 'string' ? msg.suggestedFilename : 'page.pdf',
          sizeBytes: typeof msg.sizeBytes === 'number' ? msg.sizeBytes : check.sizeBytes,
          pageCount: typeof msg.pageCount === 'number' && msg.pageCount > 0 ? msg.pageCount : check.pageCount,
          paper: msg.paper === 'letter' ? 'letter' : 'a4',
          landscape: Boolean(msg.landscape),
          viewportWidth: typeof msg.viewportWidth === 'number' ? msg.viewportWidth : 1920,
          source: msg.source === 'extension-active-tab' ? 'extension-active-tab' : 'extension-url',
          ...(msg.filing && typeof msg.filing === 'object' ? { filing: msg.filing as BridgeRenderResult['filing'] } : {}),
        });
        return;
      }

      if (msg.type === 'render_error' && typeof msg.id === 'string' && msg.id) {
        const pending = this.pending.get(msg.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(msg.id);
        pending.reject(new BridgeError(String(msg.code || 'RENDER_FAILED'), String(msg.message || 'Render failed')));
      }
    });

    ws.on('close', () => {
      clearTimeout(timer);
      this.handshakes.delete(ws);
      if (this.client === ws) {
        this.client = null;
        this.log('bridge: extension disconnected');
        for (const [id, req] of this.pending) {
          clearTimeout(req.timer);
          req.reject(new BridgeError('EXTENSION_DISCONNECTED', 'the extension closed the connection'));
          this.pending.delete(id);
        }
      }
    });

    ws.on('error', (err) => {
      this.log(`bridge: ws error: ${err.message}`);
    });
  }
}
