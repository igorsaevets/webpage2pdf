import type { FilingRecord } from '../engine/filing-copy.js';
import type { PaperFormat } from '../engine/pdf-scripts.js';

export const BRIDGE_PROTOCOL = 'webpage2pdf-bridge/1';
export const DEFAULT_BRIDGE_PORT = 3035;
export const BRIDGE_PORT_RANGE = 8; // 3035-3042 (avoids colliding with Page2AI on 3025-3032)

export class BridgeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'BridgeError';
    this.code = code;
  }
}

export type BridgeRenderMode = 'url' | 'active_tab';

export interface BridgeRenderOptions {
  paper: PaperFormat;
  landscape: boolean;
  viewportWidth: number;
  printBackground: boolean;
  displayHeaderFooter: boolean;
  timeoutMs: number;
  /** KW-001: make a filing copy; the extension then returns `filing`, its record. */
  filingCopy?: boolean;
  /** F-11: where a filing copy's stamp goes; absent means 'top'. An older extension ignores it, and the server's
   * re-check then refuses a stamp that is not where it was asked for. */
  filingStampPosition?: 'top' | 'bottom';
}

export interface BridgeRenderParams {
  target: { mode: 'url'; url: string } | { mode: 'active_tab' };
  options: BridgeRenderOptions;
}

export interface BridgeRenderResult {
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
  /** Present when a filing copy was asked for and made (not yet checked by the server). */
  filing?: FilingRecord;
}

// --- Extension -> Server ---

export interface HelloMessage {
  type: 'hello';
  protocol: string;
  extensionId: string;
  extensionVersion: string;
  keyId: string;
  nonceE: string;
}

export interface AuthMessage {
  type: 'auth';
  proof: string;
}

export interface PingMessage {
  type: 'ping';
}

export interface RenderResultMessage {
  type: 'render_result';
  id: string;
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
  filing?: unknown;
}

export type BridgeErrorCode =
  | 'TAB_LOAD_FAILED'
  | 'TAB_BUSY'
  | 'DEVTOOLS_OPEN'
  | 'RENDER_FAILED'
  | 'TIMEOUT'
  | 'RESTRICTED_URL'
  | 'NO_ACTIVE_TAB';

export interface RenderErrorMessage {
  type: 'render_error';
  id: string;
  code: BridgeErrorCode;
  message: string;
}

export type ExtensionMessage = HelloMessage | AuthMessage | PingMessage | RenderResultMessage | RenderErrorMessage;

// --- Server -> Extension ---

export interface ChallengeMessage {
  type: 'challenge';
  protocol: typeof BRIDGE_PROTOCOL;
  serverVersion: string;
  nonceS: string;
  proof: string;
}

export interface WelcomeMessage {
  type: 'welcome';
  protocol: typeof BRIDGE_PROTOCOL;
  serverVersion: string;
}

export interface ServerErrorMessage {
  type: 'error';
  code: string;
  message: string;
  protocol?: string;
}

export interface RenderRequestMessage {
  type: 'render_pdf';
  id: string;
  target: { mode: 'url'; url: string } | { mode: 'active_tab' };
  options: BridgeRenderOptions;
}

export interface PongMessage {
  type: 'pong';
}

export type ServerMessage = ChallengeMessage | WelcomeMessage | ServerErrorMessage | RenderRequestMessage | PongMessage;
