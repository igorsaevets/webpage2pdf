export const BRIDGE_SWITCH_ENV = 'WEBPAGE2PDF_BRIDGE';
export const BRIDGE_PORT_ENV = 'WEBPAGE2PDF_BRIDGE_PORT';
export const BRIDGE_ORIGINS_ENV = 'WEBPAGE2PDF_BRIDGE_ORIGINS';

export const BRIDGE_OFF_REASON = `it is disabled (${BRIDGE_SWITCH_ENV}=off)`;

const OFF = new Set(['off', '0', 'false', 'no']);
const ON = new Set(['on', '1', 'true', 'yes']);
const LOOKS_LIKE_KEY = /^[A-Za-z0-9_-]{43}=?$/;

export interface BridgeSettings {
  off: boolean;
  port: number | null;
  problems: string[];
}

const valueOf = (raw: string | undefined): string => {
  const s = (raw ?? '').trim();
  return s.includes('${') ? '' : s;
};

export const parseBridgeSettings = (env: Record<string, string | undefined>): BridgeSettings => {
  const problems: string[] = [];

  const sw = valueOf(env[BRIDGE_SWITCH_ENV]);
  const off = OFF.has(sw.toLowerCase());
  if (sw && !off && !ON.has(sw.toLowerCase())) {
    problems.push(
      LOOKS_LIKE_KEY.test(sw)
        ? `${BRIDGE_SWITCH_ENV} holds what looks like an Agent Bridge key; put keys in WEBPAGE2PDF_BRIDGE_KEY. Bridge stays on`
        : `${BRIDGE_SWITCH_ENV} is neither on nor off; bridge stays on`,
    );
  }

  const rawPort = valueOf(env[BRIDGE_PORT_ENV]);
  let port: number | null = null;
  if (rawPort) {
    const n = /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : NaN;
    if (n >= 1 && n <= 65535) {
      port = n;
    } else if (!off) {
      problems.push(`${BRIDGE_PORT_ENV} is not a valid port (1-65535); using default range 3035-3042`);
    }
  }

  return { off, port, problems };
};
