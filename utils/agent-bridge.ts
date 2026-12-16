import type { BridgeErrorCode, BridgeRenderOptions } from '../mcp/src/bridge/protocol';
import type { FilingRecord } from '../mcp/src/engine/filing-copy';
import type { PaperFormat } from '../mcp/src/engine/pdf-scripts';
import { isRestrictedUrl } from './errors';

export const BRIDGE_PROTOCOL = 'webpage2pdf-bridge/1';
export const DEFAULT_BRIDGE_PORT = 3035;
export const BRIDGE_PORT_RANGE = 8; // 3035-3042
export const RECONNECT_ALARM = 'webpage2pdf-bridge-reconnect';

const RECONNECT_ALARM_MINUTES = 0.5;
const PING_INTERVAL_MS = 20_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const HANDSHAKE_MS = 10_000;

export type BridgeState = 'disconnected' | 'connecting' | 'connected';
export type BridgeProblem =
  | 'no-server'
  | 'no-key'
  | 'unknown-key'
  | 'refused'
  | 'untrusted'
  | 'outdated-server'
  | 'outdated-extension'
  | 'busy';

export interface BridgeRenderRequest {
  id: string;
  target: { mode: 'url'; url: string } | { mode: 'active_tab' };
  options: BridgeRenderOptions;
}

export interface BridgeRenderResponse {
  pdfBase64: string;
  url: string;
  title: string;
  suggestedFilename: string;
  sizeBytes: number;
  pageCount: number;
  paper: PaperFormat;
  landscape: boolean;
  viewportWidth: number;
  source: 'extension-url' | 'extension-active-tab';
  /** KW-001: present when options.filingCopy asked for a filing copy; the server re-checks it before writing. */
  filing?: FilingRecord;
}

export class BridgeActionError extends Error {
  readonly code: BridgeErrorCode;

  constructor(code: BridgeErrorCode, message: string) {
    super(message);
    this.name = 'BridgeActionError';
    this.code = code;
  }
}

export type BridgeRenderHandler = (req: BridgeRenderRequest) => Promise<BridgeRenderResponse>;

const RESTRICTED_AUTH_DOMAINS = new Set([
  'accounts.google.com',
  'myaccount.google.com',
  'login.microsoftonline.com',
  'login.live.com',
  'account.live.com',
  'appleid.apple.com',
  'id.apple.com',
  'signin.aws.amazon.com',
]);

const BLOCKED_NAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
]);

const BLOCKED_IPV4: RegExp[] = [
  /^0\./,
  /^10\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.0\.[02]\./,
  /^192\.88\.99\./,
  /^192\.168\./,
  /^198\.1[89]\./,
  /^198\.51\.100\./,
  /^203\.0\.113\./,
  /^(22[4-9]|23\d)\./,
  /^(24\d|25[0-5])\./,
];

const BLOCKED_IPV6_PREFIXES = ['fc', 'fd', 'fe8', 'fe9', 'fea', 'feb', 'ff', '::ffff:', '64:ff9b:', '2002:', '2001:db8:', '100:', '2001::', '2001:0:'];

function isPrivateOrBlockedHost(host: string): boolean {
  const h = (host.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0] ?? '').replace(/\.$/, '');
  if (!h) return true;
  if (BLOCKED_NAMES.has(h) || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) {
    return true;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    return BLOCKED_IPV4.some((re) => re.test(h));
  }
  if (h.includes(':')) {
    const mappedHex = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex?.[1] && mappedHex?.[2]) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return BLOCKED_IPV4.some((re) => re.test(ipv4));
    }
    const mappedDotted = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mappedDotted?.[1]) {
      return BLOCKED_IPV4.some((re) => re.test(mappedDotted[1]!));
    }
    return h === '::' || h === '::1' || BLOCKED_IPV6_PREFIXES.some((p) => h.startsWith(p));
  }
  return false;
}

export function checkBridgeUrlRefusal(url: string | undefined, mode: 'url' | 'active_tab'): string | null {
  if (!url) return 'Tab URL is empty';
  if (isRestrictedUrl(url)) {
    return 'Refused internal or restricted browser URL';
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'Invalid URL';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `Refused non-web protocol: ${parsed.protocol}`;
  }
  const host = parsed.hostname.replace(/\.$/, '').toLowerCase();
  if (RESTRICTED_AUTH_DOMAINS.has(host)) {
    return `Refused sensitive authentication domain: ${host}`;
  }
  if (mode === 'url') {
    if (parsed.username || parsed.password) {
      return 'Refused URL with embedded credentials';
    }
    if (isPrivateOrBlockedHost(host)) {
      return `Refused private/loopback/metadata host: ${host}`;
    }
  }
  return null;
}

// --- Key & Web Crypto helpers ---

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const fromBase64Url = (s: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(
    atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)),
    (c) => c.charCodeAt(0),
  );

const toHex = (bytes: ArrayBuffer | Uint8Array): string =>
  Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');

const fromHex = (s: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));

const isHex64 = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

export const makeBridgeKey = (): string => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

export const isBridgeKey = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9_-]{43}$/.test(s);

interface HandshakeKey {
  id: string;
  hmac: CryptoKey;
}

async function loadKey(key: string): Promise<HandshakeKey> {
  const bytes = fromBase64Url(key);
  const id = toHex(await crypto.subtle.digest('SHA-256', bytes)).slice(0, 16);
  const hmac = await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  return { id, hmac };
}

const protocolNumber = (p: unknown): number => Number(/^webpage2pdf-bridge\/(\d+)$/.exec(String(p))?.[1] ?? NaN);

type Stage = 'hello' | 'auth' | 'open' | 'closed';
type StateCallback = (state: BridgeState, problem: BridgeProblem | null) => void;

export class BridgeClient {
  private ws: WebSocket | null = null;
  private stage: Stage = 'closed';
  private state: BridgeState = 'disconnected';
  private problem: BridgeProblem | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private connectGen = 0;
  private activeRequests = new Set<string>();
  private enabled = false;
  private readonly port: number;
  private onStateChange: StateCallback | null = null;
  private readonly getKey: () => Promise<string>;
  private readonly renderHandler: BridgeRenderHandler;

  constructor(getKey: () => Promise<string>, renderHandler: BridgeRenderHandler, port = DEFAULT_BRIDGE_PORT) {
    this.getKey = getKey;
    this.renderHandler = renderHandler;
    this.port = port;
  }

  getState(): BridgeState {
    return this.state;
  }

  getProblem(): BridgeProblem | null {
    return this.problem;
  }

  isConnected(): boolean {
    return this.state === 'connected';
  }

  isBusy(): boolean {
    return this.activeRequests.size > 0;
  }

  setStateCallback(cb: StateCallback | null): void {
    this.onStateChange = cb;
  }

  enable(): void {
    this.enabled = true;
    this.reconnectAttempt = 0;
    void chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: RECONNECT_ALARM_MINUTES });
    void this.connect();
  }

  disable(): void {
    this.enabled = false;
    this.connectGen++;
    void chrome.alarms.clear(RECONNECT_ALARM);
    this.clearReconnect();
    this.cleanup();
    this.setProblem(null);
  }

  onAlarm(name: string): void {
    if (name !== RECONNECT_ALARM || !this.enabled || this.state !== 'disconnected') return;
    this.clearReconnect();
    void this.connect();
  }

  restart(): void {
    if (!this.enabled) return;
    this.clearReconnect();
    this.cleanup();
    this.reconnectAttempt = 0;
    void this.connect();
  }

  private async connect(): Promise<void> {
    if (!this.enabled || this.state !== 'disconnected') return;
    const gen = ++this.connectGen;
    this.setState('connecting');

    let key: HandshakeKey;
    try {
      key = await loadKey(await this.getKey());
    } catch {
      if (gen !== this.connectGen) return;
      this.setState('disconnected');
      this.scheduleReconnect();
      return;
    }
    if (gen !== this.connectGen || !this.enabled || this.ws) return;

    let ws: WebSocket;
    try {
      ws = new WebSocket(`ws://127.0.0.1:${this.port}`);
    } catch {
      this.setProblem('no-server');
      this.setState('disconnected');
      this.scheduleReconnect();
      return;
    }

    this.ws = ws;
    this.stage = 'hello';
    const nonceE = toHex(crypto.getRandomValues(new Uint8Array(32)));
    let opened = false;
    let heard = false;
    let queue = Promise.resolve();

    this.handshakeTimer = setTimeout(() => {
      if (this.ws === ws && this.stage !== 'open') this.distrust(ws);
    }, HANDSHAKE_MS);

    ws.onopen = () => {
      opened = true;
      ws.send(
        JSON.stringify({
          type: 'hello',
          protocol: BRIDGE_PROTOCOL,
          extensionId: chrome.runtime.id,
          extensionVersion: chrome.runtime.getManifest().version,
          keyId: key.id,
          nonceE,
        }),
      );
    };

    ws.onmessage = (event) => {
      heard = true;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        this.distrust(ws);
        return;
      }
      queue = queue.then(() => this.handleMessage(ws, msg, key, nonceE)).catch(() => this.distrust(ws));
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      if (!heard && this.stage !== 'closed') {
        this.setProblem(opened ? 'untrusted' : 'no-server');
      }
      this.cleanup();
      if (this.enabled) this.scheduleReconnect();
    };

    ws.onerror = () => {
      // onclose handles cleanup after onerror
    };
  }

  private async handleMessage(
    ws: WebSocket,
    msg: Record<string, unknown>,
    key: HandshakeKey,
    nonceE: string,
  ): Promise<void> {
    if (this.ws !== ws || this.stage === 'closed') return;
    const type = String(msg.type || '');

    if (this.stage === 'hello') {
      if (type === 'error') {
        this.setProblem(this.problemOf(msg, false));
        this.stage = 'closed';
        ws.close();
        return;
      }
      if (type !== 'challenge' || msg.protocol !== BRIDGE_PROTOCOL || !isHex64(msg.nonceS) || !isHex64(msg.proof)) {
        this.distrust(ws);
        return;
      }
      const nonceS = msg.nonceS;
      const verified = await crypto.subtle.verify(
        'HMAC',
        key.hmac,
        fromHex(msg.proof),
        new TextEncoder().encode(`${BRIDGE_PROTOCOL}|server|${this.port}|${nonceE}|${nonceS}`),
      );
      if (this.ws !== ws || this.stage !== 'hello') return;
      if (!verified) {
        this.distrust(ws);
        return;
      }
      const proof = toHex(
        await crypto.subtle.sign(
          'HMAC',
          key.hmac,
          new TextEncoder().encode(`${BRIDGE_PROTOCOL}|client|${this.port}|${nonceS}|${nonceE}`),
        ),
      );
      if (this.ws !== ws || this.stage !== 'hello') return;
      this.stage = 'auth';
      ws.send(JSON.stringify({ type: 'auth', proof }));
      return;
    }

    if (this.stage === 'auth') {
      if (type === 'welcome' && msg.protocol === BRIDGE_PROTOCOL) {
        this.stage = 'open';
        if (this.handshakeTimer != null) {
          clearTimeout(this.handshakeTimer);
          this.handshakeTimer = null;
        }
        this.reconnectAttempt = 0;
        this.setProblem(null);
        this.setState('connected');
        this.startPing();
        return;
      }
      if (type === 'error') {
        this.setProblem(this.problemOf(msg, true));
        this.stage = 'closed';
        ws.close();
        return;
      }
      this.distrust(ws);
      return;
    }

    if (type === 'render_pdf') {
      const req = msg as unknown as BridgeRenderRequest;
      if (!req.id) return;
      void this.executeRender(req);
    }
  }

  private async executeRender(req: BridgeRenderRequest): Promise<void> {
    this.activeRequests.add(req.id);
    try {
      const res = await this.renderHandler(req);
      if (!this.canSend()) return;
      this.ws!.send(
        JSON.stringify({
          type: 'render_result',
          id: req.id,
          ...res,
        }),
      );
    } catch (e) {
      if (!this.canSend()) return;
      const code: BridgeErrorCode = e instanceof BridgeActionError ? e.code : 'RENDER_FAILED';
      const message = e instanceof Error ? e.message : String(e);
      this.ws!.send(
        JSON.stringify({
          type: 'render_error',
          id: req.id,
          code,
          message,
        }),
      );
    } finally {
      this.activeRequests.delete(req.id);
    }
  }

  private problemOf(msg: Record<string, unknown>, proven: boolean): BridgeProblem {
    switch (msg.code) {
      case 'NO_KEY':
        return 'no-key';
      case 'UNKNOWN_KEY':
        return 'unknown-key';
      case 'ALREADY_CONNECTED':
        return 'busy';
      case 'PROTOCOL_MISMATCH':
        return protocolNumber(msg.protocol) > protocolNumber(BRIDGE_PROTOCOL)
          ? 'outdated-extension'
          : 'outdated-server';
      case 'AUTH_FAILED':
        return proven ? 'refused' : 'outdated-server';
      default:
        return 'refused';
    }
  }

  private canSend(): boolean {
    return this.ws?.readyState === WebSocket.OPEN && this.stage === 'open';
  }

  private cleanup(): void {
    this.stopPing();
    if (this.handshakeTimer != null) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.stage = 'closed';
    this.activeRequests.clear();
    this.setState('disconnected');
  }

  private distrust(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.setProblem('untrusted');
    this.stage = 'closed';
    try {
      ws.close();
    } catch {}
  }

  private setState(s: BridgeState): void {
    if (this.state === s) return;
    this.state = s;
    this.onStateChange?.(s, this.problem);
  }

  private setProblem(p: BridgeProblem | null): void {
    if (this.problem === p) return;
    this.problem = p;
    this.onStateChange?.(this.state, p);
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (this.canSend()) this.ws!.send(JSON.stringify({ type: 'ping' }));
    }, PING_INTERVAL_MS);
  }

  private stopPing(): void {
    if (this.pingTimer != null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (!this.enabled || this.reconnectTimer != null) return;
    const delay = Math.min(1000 * 2 ** this.reconnectAttempt, MAX_RECONNECT_DELAY_MS);
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer != null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}

export class BridgeManager {
  private clients = new Map<number, BridgeClient>();
  private onStateChange: StateCallback | null = null;

  constructor(getKey: () => Promise<string>, renderHandler: BridgeRenderHandler, singlePort?: number) {
    if (singlePort != null) {
      this.clients.set(singlePort, new BridgeClient(getKey, renderHandler, singlePort));
    } else {
      for (let p = DEFAULT_BRIDGE_PORT; p < DEFAULT_BRIDGE_PORT + BRIDGE_PORT_RANGE; p++) {
        this.clients.set(p, new BridgeClient(getKey, renderHandler, p));
      }
    }
    for (const c of this.clients.values()) {
      c.setStateCallback(() => this.onStateChange?.(this.getState(), this.getProblem()));
    }
  }

  setStateCallback(cb: StateCallback | null): void {
    this.onStateChange = cb;
  }

  enable(): void {
    for (const c of this.clients.values()) c.enable();
  }

  disable(): void {
    for (const c of this.clients.values()) c.disable();
  }

  onAlarm(name: string): void {
    for (const c of this.clients.values()) c.onAlarm(name);
  }

  restart(): void {
    for (const c of this.clients.values()) c.restart();
  }

  isConnected(): boolean {
    for (const c of this.clients.values()) {
      if (c.isConnected()) return true;
    }
    return false;
  }

  connectedCount(): number {
    let n = 0;
    for (const c of this.clients.values()) {
      if (c.isConnected()) n++;
    }
    return n;
  }

  getState(): BridgeState {
    let anyConnected = false;
    let anyConnecting = false;
    for (const c of this.clients.values()) {
      const s = c.getState();
      if (s === 'connected') anyConnected = true;
      else if (s === 'connecting') anyConnecting = true;
    }
    if (anyConnected) return 'connected';
    if (anyConnecting) return 'connecting';
    return 'disconnected';
  }

  getProblem(): BridgeProblem | null {
    if (this.isConnected()) return null;
    for (const c of this.clients.values()) {
      const p = c.getProblem();
      if (p) return p;
    }
    return null;
  }

  isBusy(): boolean {
    for (const c of this.clients.values()) {
      if (c.isBusy()) return true;
    }
    return false;
  }
}
