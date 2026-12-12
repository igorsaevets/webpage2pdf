import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { BRIDGE_PROTOCOL } from './protocol.js';

export const BRIDGE_KEY_ENV = 'WEBPAGE2PDF_BRIDGE_KEY';

export interface BridgeKey {
  /** First 16 hex digits of SHA-256(key): safe identifier for logs, never the secret itself. */
  id: string;
  bytes: Buffer;
}

const KEY_PATTERN = /^[A-Za-z0-9_-]{43}=?$/;
const NAME_PREFIX = new RegExp(`^(?:export\\s+)?["']?${BRIDGE_KEY_ENV}["']?\\s*[:=]\\s*`);
const HEX64 = /^[0-9a-f]{64}$/;

export const keyIdOf = (bytes: Buffer): string =>
  createHash('sha256').update(bytes).digest('hex').slice(0, 16);

export const parseBridgeKeys = (raw: string | undefined): { keys: BridgeKey[]; problems: string[] } => {
  const keys: BridgeKey[] = [];
  const problems: string[] = [];
  const entries = (raw ?? '').split(',');
  entries.forEach((entry, i) => {
    const s = entry.trim().replace(NAME_PREFIX, '').replace(/^["']+|["']+$/g, '').trim();
    if (s === '' || s.includes('${')) return;
    if (!KEY_PATTERN.test(s)) {
      problems.push(
        `entry ${i + 1} of ${entries.length} is not a valid webpage2pdf key (${s.length} characters; expected 43)`,
      );
      return;
    }
    const bytes = Buffer.from(s.replace(/=$/, ''), 'base64url');
    const id = keyIdOf(bytes);
    if (!keys.some((k) => k.id === id)) keys.push({ id, bytes });
  });
  return { keys, problems };
};

export const isHex64 = (v: unknown): v is string => typeof v === 'string' && HEX64.test(v);

const proofOf = (key: Buffer, text: string): string =>
  createHmac('sha256', key).update(text).digest('hex');

export const serverProof = (key: Buffer, port: number, nonceE: string, nonceS: string): string =>
  proofOf(key, `${BRIDGE_PROTOCOL}|server|${port}|${nonceE}|${nonceS}`);

export const clientProof = (key: Buffer, port: number, nonceS: string, nonceE: string): string =>
  proofOf(key, `${BRIDGE_PROTOCOL}|client|${port}|${nonceS}|${nonceE}`);

export const proofMatches = (expected: string, got: unknown): boolean =>
  isHex64(got) && timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(got, 'hex'));
