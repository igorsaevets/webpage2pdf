import type { BridgeProblem } from '../../utils/agent-bridge';
import { isRestrictedUrl, parseFriendlyError } from '../../utils/errors';

const btn = document.getElementById('btn') as HTMLButtonElement;
const logEl = document.getElementById('log') as HTMLDivElement;
const settingsLink = document.getElementById('settingsLink') as HTMLAnchorElement | null;
const hintEl = document.getElementById('hint') as HTMLDivElement | null;

const bridgeToggle = document.getElementById('bridgeToggle') as HTMLInputElement;
const bridgeStatusEl = document.getElementById('bridgeStatus') as HTMLSpanElement;
const bridgePanel = document.getElementById('bridgePanel') as HTMLDivElement;
const bridgeHelp = document.getElementById('bridgeHelp') as HTMLParagraphElement;
const bridgeKeyEl = document.getElementById('bridgeKey') as HTMLElement;
const bridgeKeyShow = document.getElementById('bridgeKeyShow') as HTMLButtonElement;
const bridgeKeyCopy = document.getElementById('bridgeKeyCopy') as HTMLButtonElement;
const bridgeKeyNew = document.getElementById('bridgeKeyNew') as HTMLButtonElement;

settingsLink?.addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});
document.getElementById('openDownloads')?.addEventListener('click', (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: 'chrome://downloads' });
});

// Localize HTML
document.querySelectorAll('[data-i18n]').forEach((el) => {
  const key = el.getAttribute('data-i18n');
  if (key) {
    const msg = chrome.i18n.getMessage(key);
    if (msg) el.innerHTML = msg;
  }
});

// Progressive enhancement accessibility role for browsers without native <input switch>
if (bridgeToggle && !('switch' in HTMLInputElement.prototype)) {
  bridgeToggle.setAttribute('role', 'switch');
}

const KEY_MASK = '••••••••••••';

const BRIDGE_PROBLEMS: Record<BridgeProblem, [string, string]> = {
  'no-server': [
    'waiting for MCP server',
    'Start your AI MCP client with webpage2pdf-mcp (ports 3035-3042).',
  ],
  'no-key': [
    'server has no key',
    'The MCP server is running without WEBPAGE2PDF_BRIDGE_KEY. Copy the key below into its config and restart the client.',
  ],
  'unknown-key': [
    'server key mismatch',
    'The MCP server holds a different key. Copy the key below into WEBPAGE2PDF_BRIDGE_KEY and restart the client.',
  ],
  refused: [
    'key refused',
    'Authentication failed. Re-copy WEBPAGE2PDF_BRIDGE_KEY and restart the MCP client.',
  ],
  untrusted: [
    'port 3035: untrusted',
    'Another process on port 3035 failed HMAC proof verification.',
  ],
  'outdated-server': [
    'update webpage2pdf-mcp',
    'The MCP server is older than this extension. Update webpage2pdf-mcp.',
  ],
  'outdated-extension': [
    'update webpage2pdf',
    'The MCP server is newer than this extension. Update the extension.',
  ],
  busy: [
    'another browser connected',
    'Another browser profile already holds the MCP server bridge slot.',
  ],
};

function updateBridgeUi(state: string, problem: BridgeProblem | null = null) {
  if (!bridgeToggle.checked) {
    bridgeStatusEl.textContent = chrome.i18n.getMessage('bridgeStatusOff') || 'Off';
    bridgeStatusEl.dataset.state = 'disconnected';
    delete bridgeStatusEl.dataset.problem;
    bridgeHelp.textContent = '';
    return;
  }

  const withProblem = state !== 'connected' && problem != null;
  if (withProblem && problem) {
    const [label, help] = BRIDGE_PROBLEMS[problem];
    bridgeStatusEl.textContent = label;
    bridgeStatusEl.dataset.state = state;
    bridgeStatusEl.dataset.problem = problem;
    bridgeHelp.textContent = help;
    return;
  }

  delete bridgeStatusEl.dataset.problem;
  bridgeStatusEl.dataset.state = state;
  if (state === 'connected') {
    bridgeStatusEl.textContent = chrome.i18n.getMessage('bridgeStatusConnected') || 'Connected';
    bridgeHelp.textContent =
      chrome.i18n.getMessage('bridgeHelpConnected') ||
      'AI agents can now render URLs and your active tab via webpage2pdf-mcp.';
  } else if (state === 'connecting') {
    bridgeStatusEl.textContent = chrome.i18n.getMessage('bridgeStatusConnecting') || 'Connecting…';
    bridgeHelp.textContent = 'Scanning local MCP ports 3035-3042…';
  } else {
    bridgeStatusEl.textContent = 'Disconnected';
    bridgeHelp.textContent = 'Bridge enabled. Waiting for webpage2pdf-mcp.';
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.readOnly = true;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    try {
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      area.remove();
    }
  }
}

async function fetchBridgeKey(renew = false): Promise<string> {
  const res = (await chrome.runtime.sendMessage({ type: 'WEBPAGE2PDF_BRIDGE_KEY', renew }).catch(() => null)) as {
    key?: string;
  } | null;
  return res?.key ?? '';
}

async function initBridgeUi() {
  let keyVisible = false;
  let renewArmed: ReturnType<typeof setTimeout> | null = null;

  bridgeToggle.addEventListener('change', () => {
    const enabled = bridgeToggle.checked;
    bridgePanel.hidden = !enabled;
    chrome.runtime.sendMessage({ type: 'WEBPAGE2PDF_BRIDGE_TOGGLE', enabled });
    updateBridgeUi(enabled ? 'connecting' : 'disconnected', null);
    if (enabled) void fetchBridgeKey(false);
  });

  bridgeKeyShow.addEventListener('click', async () => {
    keyVisible = !keyVisible;
    bridgeKeyEl.textContent = keyVisible ? await fetchBridgeKey(false) : KEY_MASK;
    bridgeKeyShow.textContent = keyVisible
      ? chrome.i18n.getMessage('bridgeBtnHide') || 'Hide'
      : chrome.i18n.getMessage('bridgeBtnShow') || 'Show';
  });

  bridgeKeyCopy.addEventListener('click', async () => {
    const key = await fetchBridgeKey(false);
    const copied = key ? await copyText(key) : false;
    bridgeKeyCopy.textContent = copied
      ? chrome.i18n.getMessage('bridgeBtnCopied') || 'Copied'
      : 'Copy failed';
    setTimeout(() => {
      bridgeKeyCopy.textContent = chrome.i18n.getMessage('bridgeBtnCopy') || 'Copy key';
    }, 2000);
  });

  bridgeKeyNew.addEventListener('click', async () => {
    if (!renewArmed) {
      bridgeKeyNew.textContent = 'Click again to confirm';
      renewArmed = setTimeout(() => {
        renewArmed = null;
        bridgeKeyNew.textContent = chrome.i18n.getMessage('bridgeBtnNew') || 'New key';
      }, 5000);
      return;
    }
    clearTimeout(renewArmed);
    renewArmed = null;
    bridgeKeyNew.textContent = chrome.i18n.getMessage('bridgeBtnNew') || 'New key';
    const key = await fetchBridgeKey(true);
    if (keyVisible) bridgeKeyEl.textContent = key;
    bridgeHelp.textContent = 'New key generated. Update WEBPAGE2PDF_BRIDGE_KEY and restart your MCP client.';
  });

  const stored = await chrome.storage.local.get('agentBridge');
  const enabled = stored.agentBridge === true;
  bridgeToggle.checked = enabled;
  bridgePanel.hidden = !enabled;
  if (!enabled) {
    updateBridgeUi('disconnected', null);
    return;
  }

  const reply = (await chrome.runtime.sendMessage({ type: 'WEBPAGE2PDF_BRIDGE_STATUS_QUERY' }).catch(() => null)) as {
    state?: string;
    problem?: BridgeProblem | null;
  } | null;
  updateBridgeUi(reply?.state ?? 'connecting', reply?.problem ?? null);
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'WEBPAGE2PDF_BRIDGE_STATUS') {
    updateBridgeUi(String(msg.state || 'disconnected'), (msg.problem ?? null) as BridgeProblem | null);
  }
});

void initBridgeUi();

async function checkCurrentTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.url && isRestrictedUrl(tab.url)) {
      showLog(
        '⚠️ ' +
          (chrome.i18n.getMessage('errRestrictedPage') ||
            'Cannot capture internal browser pages (chrome://, Web Store). Try on any standard website.'),
      );
      btn.disabled = true;
      btn.style.opacity = '0.5';
    }
  } catch {}
}
void checkCurrentTab();

/** A reason the popup found itself, already worded for the user; any other error is worded by parseFriendlyError. */
class UserFacingError extends Error {}

btn.addEventListener('click', async () => {
  btn.disabled = true;
  btn.textContent = chrome.i18n.getMessage('statusGenerating') || 'Generating…';
  showLog(chrome.i18n.getMessage('logAttaching') || 'Attaching debugger, forcing desktop 1920px, rendering PDF…');
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new UserFacingError(chrome.i18n.getMessage('logActiveTab') || 'No active tab');
    if (isRestrictedUrl(tab.url)) {
      throw new UserFacingError(
        chrome.i18n.getMessage('errRestrictedPage') ||
          'Cannot capture internal browser pages (chrome://, Web Store). Try on any standard website.',
      );
    }
    showLog(`Tab ${tab.id} - ${(tab.url || '').slice(0, 70)} …`);
    const res: any = await chrome.runtime.sendMessage({ type: 'GENERATE_PDF', tabId: tab.id, url: tab.url });
    if (!res?.ok) throw new Error(res?.error ?? 'unknown error');
    const extra =
      res.warning === 'native_host_missing'
        ? '\n' + (chrome.i18n.getMessage('logSavedNative') || '⚠️ Native Host not installed - saved to Downloads.')
        : '';
    const via = res.via === 'native' ? ' (native host)' : '';
    showLog(`✓ Saved: ${res.filename}${via} (${res.paper ?? 'a4'}) - download #${res.downloadId}${extra}`);
    btn.textContent = chrome.i18n.getMessage('statusSaved') || 'Saved ✓';
    void refreshHint();
  } catch (e: any) {
    const msg = e instanceof UserFacingError ? e.message : parseFriendlyError(e);
    showLog('✗ ' + msg);
    btn.textContent = chrome.i18n.getMessage('statusError') || 'Error - retry';
    console.error(e);
  } finally {
    btn.disabled = false;
    setTimeout(() => (btn.textContent = chrome.i18n.getMessage('btnSaveDesktop') || 'Save as PDF (desktop)'), 4000);
  }
});

function showLog(s: string) {
  logEl.textContent = s;
  logEl.classList.add('show');
}

async function refreshHint() {
  const v: any = await chrome.storage.sync.get({ paper: 'a4', saveMode: 'ask', customDir: '', customPath: '' });
  let sm = v.saveMode;
  if (sm === 'auto') sm = 'downloads';
  let desc = '';

  if (sm === 'ask') desc = chrome.i18n.getMessage('hintAsk') || 'Ask where to save';
  else if (sm === 'downloads')
    desc = (chrome.i18n.getMessage('hintAuto') || 'Auto: Downloads/$1').replace('$1', v.customDir ? `${v.customDir}/` : '');
  else if (sm === 'custom')
    desc = (chrome.i18n.getMessage('hintCustom') || 'Custom: $1').replace('$1', v.customPath ? v.customPath : '⚙️');

  const paperStr = (chrome.i18n.getMessage('hintPaper') || 'Paper: $1').replace('$1', v.paper === 'letter' ? 'Letter' : 'A4');

  if (hintEl) hintEl.textContent = `${paperStr} · ${desc}`;
}

void refreshHint();
chrome.storage.onChanged.addListener(() => void refreshHint());
