import { lookup } from 'node:dns/promises';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { urlToSafeBase } from '../engine/pdf-scripts.js';

export const RESTRICTED_AUTH_DOMAINS = new Set([
  'accounts.google.com',
  'myaccount.google.com',
  'login.microsoftonline.com',
  'login.live.com',
  'account.live.com',
  'appleid.apple.com',
  'id.apple.com',
  'signin.aws.amazon.com',
]);

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
]);

const BLOCKED_IPV4_RULES: Array<[RegExp, string]> = [
  [/^0\./, 'unspecified network (0.0.0.0/8)'],
  [/^10\./, 'private RFC1918 network (10.0.0.0/8)'],
  [/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, 'shared CGNAT range (100.64.0.0/10)'],
  [/^127\./, 'loopback address (127.0.0.0/8)'],
  [/^169\.254\./, 'link-local / cloud metadata range (169.254.0.0/16)'],
  [/^172\.(1[6-9]|2\d|3[01])\./, 'private RFC1918 network (172.16.0.0/12)'],
  [/^192\.0\.0\./, 'IETF protocol assignment range (192.0.0.0/24)'],
  [/^192\.0\.2\./, 'TEST-NET-1 documentation range (192.0.2.0/24)'],
  [/^192\.88\.99\./, 'deprecated 6to4 relay range (192.88.99.0/24)'],
  [/^192\.168\./, 'private RFC1918 network (192.168.0.0/16)'],
  [/^198\.1[89]\./, 'benchmark testing range (198.18.0.0/15)'],
  [/^198\.51\.100\./, 'TEST-NET-2 documentation range (198.51.100.0/24)'],
  [/^203\.0\.113\./, 'TEST-NET-3 documentation range (203.0.113.0/24)'],
  [/^(22[4-9]|23\d)\./, 'multicast range (224.0.0.0/4)'],
  [/^(24\d|25[0-5])\./, 'reserved IPv4 range (240.0.0.0/4)'],
];

function ipv4FromMappedIpv6(host: string): string | null {
  const lower = host.toLowerCase();
  const mappedPrefix = lower.match(/^(?:::ffff:|0{1,4}:0{1,4}:0{1,4}:0{1,4}:0{1,4}:ffff:)(.+)$/);
  const tail = mappedPrefix?.[1];
  if (!tail) return null;
  if (net.isIPv4(tail)) return tail;
  const hexPair = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hexPair?.[1] || !hexPair?.[2]) return null;
  const hi = parseInt(hexPair[1], 16);
  const lo = parseInt(hexPair[2], 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * The eight 16-bit groups of an IPv6 address that net.isIPv6 accepted, or null when it cannot be read; the caller then
 * falls back to its prefix checks, which refuse.
 */
function ipv6Groups(ip: string): number[] | null {
  let text = ip;
  const tail: number[] = [];
  const dotted = text.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted?.[1] && dotted[2]) {
    if (!net.isIPv4(dotted[2])) return null;
    const [a = 0, b = 0, c = 0, d = 0] = dotted[2].split('.').map(Number);
    tail.push((a << 8) | b, (c << 8) | d);
    text = dotted[1].endsWith('::') ? dotted[1] : dotted[1].slice(0, -1);
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === '') return [];
    const groups: number[] = [];
    for (const g of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      groups.push(parseInt(g, 16));
    }
    return groups;
  };
  const head = parse(halves[0] ?? '');
  const rest = parse(halves[1] ?? '');
  if (!head || !rest) return null;
  const known = head.length + rest.length + tail.length;
  if (halves.length === 1) return known === 8 ? [...head, ...tail] : null;
  if (known > 7) return null;
  return [...head, ...new Array<number>(8 - known).fill(0), ...rest, ...tail];
}

/** RFC 6052 2.1-2.2: the IPv4 address in the last 32 bits of the NAT64 well-known prefix 64:ff9b::/96, or null. */
function ipv4FromNat64(ip: string): string | null {
  const g = ipv6Groups(ip);
  if (!g || g[0] !== 0x64 || g[1] !== 0xff9b || g[2] !== 0 || g[3] !== 0 || g[4] !== 0 || g[5] !== 0) return null;
  const hi = g[6] ?? 0;
  const lo = g[7] ?? 0;
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

export function isBlockedIpLiteral(rawIp: string): string | null {
  const clean = (rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0] ?? '').toLowerCase();
  const ip = clean;
  if (!ip) return 'empty IP';

  if (net.isIPv4(ip)) {
    for (const [re, reason] of BLOCKED_IPV4_RULES) {
      if (re.test(ip)) return reason;
    }
    return null;
  }

  if (net.isIPv6(ip)) {
    const mapped = ipv4FromMappedIpv6(ip);
    if (mapped) return isBlockedIpLiteral(mapped);

    // RFC 6052: on an IPv6-only network a DNS64 resolver answers an IPv4-only name with 64:ff9b::/96 plus its IPv4
    // address, and a NAT64 gateway carries the connection to that address, so the IPv4 address decides. RFC 6052 3.1
    // forbids the prefix for non-global IPv4 addresses; those stay refused. The rest of 64:ff9b::/32, RFC 8215's
    // local-use 64:ff9b:1::/48 included, is refused below.
    const nat64 = ipv4FromNat64(ip);
    if (nat64) {
      const reason = isBlockedIpLiteral(nat64);
      return reason ? `${reason} via NAT64 64:ff9b::/96 (${nat64})` : null;
    }

    if (ip === '::' || ip === '0:0:0:0:0:0:0:0') return 'unspecified IPv6 (::)';
    if (ip === '::1' || ip === '0:0:0:0:0:0:0:1') return 'loopback IPv6 (::1)';
    if (/^f[cd][0-9a-f]{0,2}:/.test(ip)) return 'unique local IPv6 (fc00::/7)';
    if (/^fe[89ab][0-9a-f]?:/.test(ip)) return 'link-local IPv6 (fe80::/10)';
    if (/^ff[0-9a-f]{2}:/.test(ip)) return 'multicast IPv6 (ff00::/8)';
    if (ip.startsWith('64:ff9b:') || ip.startsWith('2002:') || ip.startsWith('2001:db8:') || ip.startsWith('100::')) {
      return 'reserved/transition IPv6 range';
    }
    if (ip === '2001::' || ip.startsWith('2001:0:')) return 'Teredo IPv6 range (2001::/32)';
    return null;
  }

  return null;
}

export function validatePublicWebUrlSync(rawUrl: string): { url: string; hostname: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}". Only http: and https: web URLs are allowed.`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('URLs containing embedded credentials are not allowed.');
  }

  const host = parsed.hostname.replace(/\.$/, '').toLowerCase();
  if (!host) throw new Error('URL has an empty hostname.');

  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
    throw new Error(`Refused private/internal hostname: ${host}`);
  }

  if (RESTRICTED_AUTH_DOMAINS.has(host)) {
    throw new Error(`Refused sensitive authentication domain: ${host}`);
  }

  const unbracketed = host.replace(/^\[|\]$/g, '');
  const literalReason = isBlockedIpLiteral(unbracketed);
  if (literalReason) {
    throw new Error(`Refused IP address (${literalReason}): ${host}`);
  }

  return { url: parsed.toString(), hostname: host };
}

export async function validatePublicWebUrl(
  rawUrl: string,
  opts: { resolveDns?: boolean } = {},
): Promise<{ url: string; hostname: string }> {
  const res = validatePublicWebUrlSync(rawUrl);
  const unbracketed = res.hostname.replace(/^\[|\]$/g, '');

  if (opts.resolveDns !== false && net.isIP(unbracketed) === 0) {
    let records: Array<{ address: string; family: number }>;
    try {
      records = await lookup(unbracketed, { all: true, verbatim: true });
    } catch (e) {
      throw new Error(`DNS resolution failed for ${res.hostname}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!records || records.length === 0) {
      throw new Error(`DNS resolution returned no addresses for ${res.hostname}`);
    }
    for (const rec of records) {
      const reason = isBlockedIpLiteral(rec.address);
      if (reason) {
        throw new Error(`Refused ${res.hostname}: DNS resolved to blocked IP ${rec.address} (${reason})`);
      }
    }
  }

  return res;
}

export function resolveSafePdfOutputPath(rawOutputPath: string | undefined, sourceUrl: string, nameStamp?: string): string {
  // nameStamp: a filing copy passes its local capture time (YYYY-MM-DD_HHMMSS), so two copies of one page made on the
  // same day never overwrite each other.
  const date = nameStamp && /^[0-9_-]{8,24}$/.test(nameStamp) ? nameStamp : new Date().toISOString().slice(0, 10);
  const base = urlToSafeBase(sourceUrl || 'page');

  if (!rawOutputPath || !rawOutputPath.trim()) {
    const rand = Math.random().toString(16).slice(2, 8).padEnd(6, '0');
    const dir = path.join(os.tmpdir(), 'webpage2pdf');
    mkdirSync(dir, { recursive: true });
    return path.join(dir, `${base}-${date}-${rand}.pdf`);
  }

  const trimmed = rawOutputPath.trim();
  if (trimmed.includes('\0')) {
    throw new Error('Invalid output_path: contains null byte.');
  }

  const endsWithSep = trimmed.endsWith('/') || trimmed.endsWith('\\');
  const resolved = path.resolve(trimmed);
  const isExistingDir = existsSync(resolved) && statSync(resolved).isDirectory();

  let finalPath: string;
  if (endsWithSep || isExistingDir) {
    mkdirSync(resolved, { recursive: true });
    finalPath = path.join(resolved, `${base}-${date}.pdf`);
  } else {
    const ext = path.extname(resolved);
    if (!ext) {
      finalPath = `${resolved}.pdf`;
    } else if (ext.toLowerCase() !== '.pdf') {
      throw new Error(`Refused output_path: file extension must be .pdf (got "${ext}").`);
    } else {
      finalPath = resolved;
    }
    mkdirSync(path.dirname(finalPath), { recursive: true });
  }

  return finalPath;
}
