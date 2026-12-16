import {
  SCRIPT_EXPAND_HIDDEN,
  SCRIPT_FORCE_LAZY,
  SCRIPT_INSTALL_RAF_SHIM,
  SCRIPT_POLL_IMAGES,
  SCRIPT_PRELOAD_BG,
  SCRIPT_PREPARE_PRINT_LAYOUT,
  SCRIPT_REMOVE_RAF_SHIM,
  SCRIPT_RESTORE_AFTER_PRINT,
  SCRIPT_RESTORE_PRINT_LAYOUT,
  SCRIPT_RESTORE_SLIDERS,
  SCRIPT_SCROLL_BOUNCE,
  SCRIPT_SCROLL_STAGED,
  SCRIPT_DETECT_TRANSLATION,
  computePdfPrintParams,
  urlToSafeBase as sharedUrlToSafeBase,
  verifyPdfData,
  type PaperFormat,
} from '../mcp/src/engine/pdf-scripts';
import {
  buildFilingRecord,
  buildFilingStatement,
  bytesToBase64,
  computeFilingLayout,
  filingNameStamp,
  filingPrintParams,
  filingRecordNameFor,
  formatCaptureTime,
  makeFilingCopy,
  type FilingContext,
  type FilingLayout,
  type FilingRecord,
  type FilingStampPosition,
} from '../mcp/src/engine/filing-copy';
import {
  BridgeActionError,
  BridgeManager,
  RECONNECT_ALARM,
  checkBridgeUrlRefusal,
  isBridgeKey,
  makeBridgeKey,
  type BridgeRenderRequest,
  type BridgeRenderResponse,
} from '../utils/agent-bridge';
import { isRestrictedUrl, parseFriendlyError } from '../utils/errors';

export default defineBackground(() => {
  console.log('[webpage2pdf] background loaded — v8 (MCP Agent Bridge + print overflow containment)');

  const CONTEXT_MENU_ID = 'webpage2pdf-save-page';
  const BRIDGE_STORAGE_KEY = 'agentBridge';
  const BRIDGE_PORT_KEY = 'agentBridgePort';
  const BRIDGE_KEY_KEY = 'agentBridgeKey';

  const busyTabs = new Set<number>();
  let bridgeManager: BridgeManager | null = null;
  let keyChain: Promise<string> = Promise.resolve('');

  const getBridgeKey = (renew = false): Promise<string> => {
    keyChain = keyChain.catch(() => '').then(async () => {
      const stored = await chrome.storage.local.get(BRIDGE_KEY_KEY);
      if (!renew && isBridgeKey(stored[BRIDGE_KEY_KEY])) return stored[BRIDGE_KEY_KEY] as string;
      const key = makeBridgeKey();
      await chrome.storage.local.set({ [BRIDGE_KEY_KEY]: key });
      return key;
    });
    return keyChain;
  };

  function waitForTabLoad(tabId: number, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        chrome.tabs.onRemoved.removeListener(onRemoved);
      };
      const done = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const fail = (msg: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new BridgeActionError('TAB_LOAD_FAILED', msg));
      };
      const timer = setTimeout(() => fail(`Tab load timed out after ${timeoutMs}ms`), Math.min(timeoutMs, 45_000));
      const onUpdated = (id: number, info: chrome.tabs.OnUpdatedInfo) => {
        if (id === tabId && info.status === 'complete') done();
      };
      const onRemoved = (id: number) => {
        if (id === tabId) fail('Background tab was closed before finishing load');
      };
      chrome.tabs.onUpdated.addListener(onUpdated);
      chrome.tabs.onRemoved.addListener(onRemoved);
      chrome.tabs
        .get(tabId)
        .then((t) => {
          if (t.status === 'complete') done();
        })
        .catch(() => fail('Tab not found'));
    });
  }

  async function handleBridgeRender(req: BridgeRenderRequest): Promise<BridgeRenderResponse> {
    const opts = {
      paper: (req.options?.paper === 'letter' ? 'letter' : 'a4') as PaperFormat,
      landscape: Boolean(req.options?.landscape),
      viewportWidth: typeof req.options?.viewportWidth === 'number' ? req.options.viewportWidth : 1920,
      printBackground: req.options?.printBackground !== false,
      displayHeaderFooter: req.options?.displayHeaderFooter !== false,
      timeoutMs: Math.max(5000, Math.min(120000, Number(req.options?.timeoutMs) || 30000)),
      filingCopy: req.options?.filingCopy === true,
      filingStampPosition: (req.options?.filingStampPosition === 'bottom' ? 'bottom' : 'top') as FilingStampPosition,
    };
    const nameFor = (u: string, filing?: FilingRecord): string =>
      `${sharedUrlToSafeBase(u)}-${filing ? filingNameStamp(filing) : new Date().toISOString().slice(0, 10)}.pdf`;

    if (req.target.mode === 'active_tab') {
      let [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab?.id || (tab.url ?? '').startsWith('chrome-extension://')) {
        const candidates = await chrome.tabs.query({ active: true });
        const webTab = candidates.find((t) => t.id && !(t.url ?? '').startsWith('chrome-extension://'));
        if (webTab) tab = webTab;
        else if (!tab?.id) tab = candidates[0];
      }
      if (!tab?.id) throw new BridgeActionError('NO_ACTIVE_TAB', 'No active browser tab found');

      const tabUrl = tab.url ?? '';
      const refusal = checkBridgeUrlRefusal(tabUrl, 'active_tab');
      if (refusal) throw new BridgeActionError('RESTRICTED_URL', refusal);
      if (busyTabs.has(tab.id)) {
        throw new BridgeActionError('TAB_BUSY', 'Active tab is already rendering a PDF');
      }

      busyTabs.add(tab.id);
      setBadge('AI', '#7c5cf0');
      const genMsg = chrome.i18n.getMessage('toastGenerating') || 'Capturing active tab for AI agent…';
      await showToast(tab.id, `🤖 webpage2pdf: ${genMsg}`, 'info');

      try {
        const rendered = await renderTabToPdf(tab.id, tabUrl, { ...opts, isBackgroundTab: false, requestedUrl: tabUrl });
        setBadge('✓', '#10b981', 3000);
        await showToast(tab.id, '✓ PDF captured for AI agent', 'success');
        return {
          pdfBase64: rendered.base64,
          url: tabUrl,
          title: rendered.title || tab.title || '',
          suggestedFilename: nameFor(tabUrl, rendered.filing),
          sizeBytes: rendered.verification.sizeBytes,
          pageCount: rendered.verification.pageCount,
          paper: rendered.paper,
          landscape: rendered.landscape,
          viewportWidth: rendered.viewportWidth,
          source: 'extension-active-tab',
          ...(rendered.filing ? { filing: rendered.filing } : {}),
        };
      } catch (e: any) {
        setBadge('ERR', '#ef4444', 3500);
        const friendly = parseFriendlyError(e);
        await showToast(tab.id, `✗ ${friendly}`, 'error');
        if (/another debugger is already attached/i.test(String(e?.message || e))) {
          throw new BridgeActionError('DEVTOOLS_OPEN', friendly);
        }
        throw e;
      } finally {
        busyTabs.delete(tab.id);
      }
    }

    const reqUrl = req.target.url;
    const preRefusal = checkBridgeUrlRefusal(reqUrl, 'url');
    if (preRefusal) throw new BridgeActionError('RESTRICTED_URL', preRefusal);

    const created = await chrome.tabs.create({ url: reqUrl, active: false });
    if (!created?.id) {
      throw new BridgeActionError('TAB_LOAD_FAILED', 'Failed to create background tab');
    }
    const bgTabId = created.id;
    busyTabs.add(bgTabId);

    try {
      await waitForTabLoad(bgTabId, opts.timeoutMs);
      const tab = await chrome.tabs.get(bgTabId);
      const landedUrl = tab.url ?? reqUrl;
      const postRefusal = checkBridgeUrlRefusal(landedUrl, 'url');
      if (postRefusal) {
        throw new BridgeActionError('RESTRICTED_URL', `Redirected to refused URL: ${postRefusal}`);
      }

      const rendered = await renderTabToPdf(bgTabId, landedUrl, { ...opts, isBackgroundTab: true, requestedUrl: reqUrl });
      return {
        pdfBase64: rendered.base64,
        url: landedUrl,
        title: rendered.title || tab.title || '',
        suggestedFilename: nameFor(landedUrl, rendered.filing),
        sizeBytes: rendered.verification.sizeBytes,
        pageCount: rendered.verification.pageCount,
        paper: rendered.paper,
        landscape: rendered.landscape,
        viewportWidth: rendered.viewportWidth,
        source: 'extension-url',
        ...(rendered.filing ? { filing: rendered.filing } : {}),
      };
    } finally {
      busyTabs.delete(bgTabId);
      await chrome.tabs.remove(bgTabId).catch(() => {});
    }
  }

  async function initBridge(): Promise<void> {
    const stored = await chrome.storage.local.get([BRIDGE_STORAGE_KEY, BRIDGE_PORT_KEY]);
    const enabled = stored[BRIDGE_STORAGE_KEY] === true;
    const port = typeof stored[BRIDGE_PORT_KEY] === 'number' ? stored[BRIDGE_PORT_KEY] : undefined;

    bridgeManager = new BridgeManager(() => getBridgeKey(), handleBridgeRender, port);
    bridgeManager.setStateCallback((state, problem) => {
      void chrome.runtime
        .sendMessage({
          type: 'WEBPAGE2PDF_BRIDGE_STATUS',
          state,
          problem,
          connectedCount: bridgeManager?.connectedCount() ?? 0,
        })
        .catch(() => {});
    });

    if (enabled) {
      bridgeManager.enable();
    }
  }

  const bridgeReady = initBridge();

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === RECONNECT_ALARM) {
      void bridgeReady.then(() => bridgeManager?.onAlarm(alarm.name));
    }
  });
  chrome.runtime.onStartup.addListener(() => {
    void bridgeReady;
  });

  function setBadge(text: string, color: string, autoClearMs = 0) {
    try {
      chrome.action.setBadgeText({ text });
      chrome.action.setBadgeBackgroundColor({ color });
      if (autoClearMs > 0) {
        setTimeout(() => {
          chrome.action.setBadgeText({ text: '' });
        }, autoClearMs);
      }
    } catch {}
  }

  async function showToast(tabId: number, message: string, type: 'info' | 'success' | 'error' = 'info') {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: (msg: string, t: 'info' | 'success' | 'error') => {
          const id = 'webpage2pdf-hud-toast';
          let el = document.getElementById(id);
          if (!el) {
            el = document.createElement('div');
            el.id = id;
            el.style.cssText = `
              position: fixed;
              bottom: 24px;
              right: 24px;
              z-index: 2147483647;
              padding: 12px 18px;
              border-radius: 10px;
              font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
              font-size: 13px;
              font-weight: 600;
              box-shadow: 0 10px 30px rgba(0,0,0,0.6), 0 0 0 1px rgba(255,255,255,0.1);
              transition: opacity 0.25s ease, transform 0.25s ease;
              pointer-events: none;
              display: flex;
              align-items: center;
              gap: 10px;
              line-height: 1.4;
            `;
            document.documentElement.appendChild(el);
          }
          if (t === 'error') {
            el.style.background = '#7f1d1d';
            el.style.color = '#fee2e2';
            el.style.border = '1px solid #ef4444';
          } else if (t === 'success') {
            el.style.background = '#064e3b';
            el.style.color = '#d1fae5';
            el.style.border = '1px solid #10b981';
          } else {
            el.style.background = '#1e1b4b';
            el.style.color = '#e0e7ff';
            el.style.border = '1px solid #6366f1';
          }
          el.textContent = msg;
          el.style.opacity = '1';
          el.style.transform = 'translateY(0) scale(1)';

          if (t !== 'info') {
            setTimeout(() => {
              if (el) {
                el.style.opacity = '0';
                el.style.transform = 'translateY(8px) scale(0.96)';
                setTimeout(() => el?.remove(), 300);
              }
            }, 3500);
          }
        },
        args: [message, type],
      });
    } catch {
      // Ignored on restricted internal pages like chrome://
    }
  }

  function setupContextMenu() {
    try {
      chrome.contextMenus.removeAll(() => {
        chrome.contextMenus.create(
          {
            id: CONTEXT_MENU_ID,
            title: chrome.i18n.getMessage('contextMenuSave') || 'Save page as PDF (desktop)',
            contexts: ['page', 'selection', 'frame'],
          },
          () => {
            if (chrome.runtime.lastError) {
              console.warn('[webpage2pdf] contextMenu error:', chrome.runtime.lastError.message);
            }
          }
        );
      });
    } catch (e) {
      console.warn('[webpage2pdf] setupContextMenu exception:', e);
    }
  }

  // Register on install/update and top-level startup
  chrome.runtime.onInstalled.addListener(() => {
    setupContextMenu();
  });
  setupContextMenu();

  async function handleContextMenuSave(tabId: number, url: string) {
    if (isRestrictedUrl(url)) {
      setBadge('ERR', '#ef4444', 4000);
      const friendly = parseFriendlyError(new Error('cannot access a chrome:// URL'));
      await showToast(tabId, `⚠️ ${friendly}`, 'error');
      return;
    }

    if (busyTabs.has(tabId)) {
      await showToast(tabId, '⚠️ PDF generation already in progress…', 'info');
      return;
    }
    busyTabs.add(tabId);
    setBadge('...', '#7c5cf0');
    const genMsg = chrome.i18n.getMessage('toastGenerating') || 'Generating desktop PDF (1920px)…';
    await showToast(tabId, `📄 webpage2pdf: ${genMsg}`, 'info');

    try {
      const res = await generatePdf(tabId, url, true);
      setBadge('✓', '#10b981', 3500);
      const savedMsg = chrome.i18n.getMessage('toastSaved') || 'PDF saved successfully ✓';
      const fileLabel = res?.filename ? ` (${res.filename})` : '';
      await showToast(tabId, `✓ ${savedMsg}${fileLabel}`, 'success');
    } catch (e: any) {
      setBadge('ERR', '#ef4444', 4000);
      const friendly = parseFriendlyError(e);
      await showToast(tabId, `✗ ${friendly}`, 'error');
    } finally {
      busyTabs.delete(tabId);
    }
  }

  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId === CONTEXT_MENU_ID && tab?.id) {
      await handleContextMenuSave(tab.id, tab.url ?? '');
    }
  });

  chrome.commands.onCommand.addListener(async (command) => {
    if (command === 'save-page-pdf') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id) {
        await handleContextMenuSave(tab.id, tab.url ?? '');
      }
    }
  });

  chrome.action.onClicked.addListener(async (tab) => {
    if (!tab.id) return;
    try { await handleContextMenuSave(tab.id, tab.url ?? ''); } catch (e) { console.error('[webpage2pdf] action click failed', e); }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'GENERATE_PDF') {
      const tabId = msg.tabId as number | undefined;
      const url = msg.url as string | undefined;
      if (tabId) {
        generatePdf(tabId, url ?? '')
          .then((res) => sendResponse({ ok: true, ...res }))
          // The popup words the reason for the user: worded here as well, it read "Failed to generate PDF: Failed to
          // generate PDF: ..." (F-01).
          .catch((e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
        return true;
      }
    }
    if (msg?.type === 'GET_SETTINGS') {
      getSettings().then(s => sendResponse(s));
      return true;
    }
    if (msg?.type === 'WEBPAGE2PDF_BRIDGE_TOGGLE') {
      const enabled = Boolean(msg.enabled);
      void chrome.storage.local.set({ [BRIDGE_STORAGE_KEY]: enabled });
      void bridgeReady.then(() => {
        if (enabled) bridgeManager?.enable();
        else bridgeManager?.disable();
      });
      return undefined;
    }
    if (msg?.type === 'WEBPAGE2PDF_BRIDGE_STATUS_QUERY') {
      void bridgeReady.then(() =>
        sendResponse({
          state: bridgeManager?.getState() ?? 'disconnected',
          problem: bridgeManager?.getProblem() ?? null,
          connectedCount: bridgeManager?.connectedCount() ?? 0,
        }),
      );
      return true;
    }
    if (msg?.type === 'WEBPAGE2PDF_BRIDGE_KEY') {
      const renew = msg.renew === true;
      void getBridgeKey(renew).then(async (key) => {
        sendResponse({ key });
        if (renew) {
          await bridgeReady;
          bridgeManager?.restart();
        }
      });
      return true;
    }
  });

  // ── Types & Settings ──────────────────────────────────────────────
  type Paper = 'a4' | 'letter';
  type SaveMode = 'ask' | 'downloads' | 'custom';
  interface Settings { paper: Paper; saveMode: SaveMode; customDir: string; customPath: string; filingCopy: boolean; filingStampPosition: FilingStampPosition; }
  const DEFAULTS: Settings = { paper: 'a4', saveMode: 'ask', customDir: '', customPath: '', filingCopy: false, filingStampPosition: 'top' };

  async function getSettings(): Promise<Settings> {
    try {
      const raw: any = await chrome.storage.sync.get({ paper: 'a4', saveMode: 'ask', customDir: '', customPath: '', filingCopy: false, filingStampPosition: 'top', saveModeOld: undefined });
      let sm: string = raw.saveMode ?? (raw.saveModeOld === 'auto' ? 'downloads' : 'ask');
      if (sm === 'auto') sm = 'downloads';
      const paper = raw.paper === 'letter' ? 'letter' : 'a4';
      const saveMode: SaveMode = sm === 'custom' ? 'custom' : sm === 'downloads' ? 'downloads' : 'ask';
      const customDir = typeof raw.customDir === 'string' ? raw.customDir.trim() : '';
      const customPath = typeof raw.customPath === 'string' ? raw.customPath.trim() : '';
      const filingStampPosition: FilingStampPosition = raw.filingStampPosition === 'bottom' ? 'bottom' : 'top';
      return { paper, saveMode, customDir, customPath, filingCopy: raw.filingCopy === true, filingStampPosition };
    } catch { return DEFAULTS; }
  }

  // ── Filename helpers ──────────────────────────────────────────────
  function sanitizeCustomDir(dir: string): string {
    let s = dir.replace(/\\/g, '/').trim();
    s = s.replace(/^[a-zA-Z]:\//, '');
    s = s.replace(/^\/+/, '');
    const parts = s.split('/').map(p => p.trim()).filter(p => p && p !== '.' && p !== '..');
    const safe = parts.map(p => p.replace(/[<>:"|?*\x00-\x1F]/g, '_').replace(/\.+$/g, '').slice(0, 80)).filter(Boolean);
    return safe.join('/');
  }

  function buildFilename(sourceUrl: string, settings: Settings, nameStamp?: string): string {
    // nameStamp: a filing copy's local capture time (YYYY-MM-DD_HHMMSS), so copies made the same day do not collide.
    const date = nameStamp ?? new Date().toISOString().slice(0, 10);
    const base = sharedUrlToSafeBase(sourceUrl);
    const file = `${base}-${date}.pdf`;
    if (settings.saveMode === 'downloads' && settings.customDir) {
      const dir = sanitizeCustomDir(settings.customDir);
      return dir ? `${dir}/${file}` : file;
    }
    return file;
  }

  function isAbsolutePath(p: string): boolean {
    return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\') || p.startsWith('/');
  }

  // ── Download helpers ──────────────────────────────────────────────
  async function downloadViaDataUrlOrBlob(base64: string, filename: string, saveAs: boolean, mime = 'application/pdf'): Promise<number> {
    const dataUrl = `data:${mime};base64,${base64}`;
    try {
      const id = await downloadsDownload({ url: dataUrl, filename, saveAs });
      return id;
    } catch (e) {
      console.warn('[webpage2pdf] dataUrl download failed, trying blob fallback', e);
    }
    try {
      const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
      const blob = new Blob([bytes], { type: mime });
      const blobUrl = URL.createObjectURL(blob);
      try {
        const id = await downloadsDownload({ url: blobUrl, filename, saveAs });
        return id;
      } finally {
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
      }
    } catch (e) { throw e; }
  }

  function downloadsDownload(opts: chrome.downloads.DownloadOptions): Promise<number> {
    return new Promise((resolve, reject) => {
      try {
        chrome.downloads.download(opts, (downloadId) => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message));
          else if (downloadId === undefined) reject(new Error('downloads.download returned undefined'));
          else resolve(downloadId);
        });
      } catch (e) { reject(e); }
    });
  }

  async function trySaveViaNativeHost(absoluteDir: string, filenameOnly: string, base64: string): Promise<boolean> {
    const hostName = 'com.webpage2pdf.host';
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendNativeMessage(hostName, { action: 'save', dir: absoluteDir, filename: filenameOnly, data: base64 }, (response: any) => {
          const err = chrome.runtime.lastError;
          if (err) { console.warn('[webpage2pdf] native host not available:', err.message); resolve(false); return; }
          if (response && response.ok) { console.log('[webpage2pdf] saved via native host:', response.path); resolve(true); }
          else { console.warn('[webpage2pdf] native host error:', response); resolve(false); }
        });
      } catch (e) { console.warn('[webpage2pdf] sendNativeMessage threw', e); resolve(false); }
    });
  }

  // ── CDP helpers ───────────────────────────────────────────────────
  async function cdpEval(d: chrome.debugger.Debuggee, expr: string, awaitPromise = false): Promise<any> {
    try {
      return await chrome.debugger.sendCommand(d, 'Runtime.evaluate', { expression: expr, awaitPromise });
    } catch (e) {
      console.warn('[webpage2pdf] cdpEval failed', e);
    }
  }

  async function cdpTry(d: chrome.debugger.Debuggee, method: string, params?: Record<string, unknown>): Promise<void> {
    try { await chrome.debugger.sendCommand(d, method, params); } catch (e) { console.warn('[webpage2pdf] ' + method, e); }
  }

  // ── v4: Translation detection (logging only) ─────────────────────
  async function detectTranslated(tabId: number): Promise<boolean> {
    try {
      const res: any = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const html = document.documentElement;
          if (html.classList.contains('translated-ltr') || html.classList.contains('translated-rtl')) return true;
          if (html.getAttribute('translated-ltr') !== null || html.getAttribute('translated-rtl') !== null) return true;
          if (document.getElementById('google_translate_element') || document.getElementById('goog-gt-tt') || document.querySelector('.goog-te-banner-frame')) return true;
          if (document.querySelector('link[href*="translate.googleapis.com"]')) return true;
          const deeplSel = ['[id*="deepl"]', '[class*="deepl"]', '[class*="dl-"]', 'iframe[src*="deepl.com"]', 'iframe[src*="deepl"]', '[data-deepl]', '[data-testid*="deepl"]'];
          for (const sel of deeplSel) { try { if (document.querySelector(sel)) return true; } catch {} }
          const w: any = window as any;
          if (w.__deepl || w.deepl || w.DeepL) return true;
          for (const attr of Array.from(html.attributes)) {
            if (attr.name.toLowerCase().includes('deepl') || attr.value.toLowerCase().includes('deepl')) return true;
          }
          return false;
        },
      });
      return !!res?.[0]?.result;
    } catch { return false; }
  }

  // ── KW-001: filing copy ───────────────────────────────────────────
  async function browserVersionString(): Promise<string> {
    try {
      const uad: any = (navigator as any).userAgentData;
      if (uad?.getHighEntropyValues) {
        const hv: any = await uad.getHighEntropyValues(['fullVersionList']);
        const list: Array<{ brand: string; version: string }> = Array.isArray(hv?.fullVersionList) ? hv.fullVersionList : [];
        const pick = list.find((b) => !/not.?a.?brand|chromium/i.test(b.brand)) ?? list.find((b) => /chromium/i.test(b.brand));
        if (pick) return `${pick.brand} ${pick.version}`;
      }
    } catch {}
    const m = /Chrome\/([\d.]+)/.exec(navigator.userAgent);
    return m ? `Chrome ${m[1]}` : 'a Chromium-based browser';
  }

  /** Take one print listener off the window it is on, and put it back. They call the browser's own removeEventListener
   * and addEventListener: Angular's zone.js replaces both and keeps the originals under __zone_symbol__, and its
   * addEventListener would not give the listener back to the browser while the page still has zone listeners for that
   * event (zone.js events.ts, customScheduleGlobal). */
  const PRINT_HANDLER_OFF = 'function (t, h, c) { if (this["on" + t] === h) { this["on" + t] = null; return true; }'
    + ' var P = EventTarget.prototype; (P.__zone_symbol__removeEventListener || P.removeEventListener).call(this, t, h, c); return false; }';
  const PRINT_HANDLER_BACK = 'function (t, h, o, attr) { var P = EventTarget.prototype;'
    + ' if (!attr) (P.__zone_symbol__addEventListener || P.addEventListener).call(this, t, h, o);'
    + ' else if (this["on" + t] === null) this["on" + t] = h; }';

  /** Page.printToPDF with the page's own print handlers kept out of it. A beforeprint handler runs just before the
   * page is laid out for printing, so a page could rewrite what the filing copy shows. Every beforeprint and afterprint
   * listener and on-attribute handler of the page's windows (the top one and every frame printed with it) is taken off
   * for the print call and put back afterwards. Event-listener breakpoints watch the print: if a
   * print handler still runs (one the page added meanwhile, or one another extension added), the copy is refused.
   *
   * Two simpler ways do not work in the user's own tab (F-01, measured in Chrome 159):
   * - Emulation.setScriptExecutionDisabled drops every task that comes due while it is on: requestAnimationFrame
   *   loops, timer chains and MessageChannel schedulers (React's among them) stopped for good.
   * - Stopping a handler at its breakpoint needs Debugger.resume({terminateOnResume}) or Runtime.terminateExecution,
   *   and V8 refuses both to extensions ("not allowed for untrusted clients"), which left the page paused.
   * Two limits. A listener added with an AbortSignal comes back without it. The listeners come back in the order
   * DOMDebugger.getEventListeners lists them, capture listeners first: where a page mixes capture and other print
   * listeners on a window, the capture ones then run first. The console's getEventListeners(), which keeps the page's
   * order, is not open to extensions: V8 leaves the command-line API out for untrusted clients (injected-script.cc,
   * InjectedScript::Scope::installCommandLineAPI). */
  async function printWithPrintHandlersDetached(debuggee: chrome.debugger.Debuggee, params: Record<string, unknown>): Promise<any> {
    const send = (method: string, p: Record<string, unknown> = {}): Promise<any> => chrome.debugger.sendCommand(debuggee, method, p);
    const group = 'w2p-print-handlers';
    let printing = false;
    let handlersRan = 0;
    // The main-world context of every frame that prints with the page. A frame in another process gets no print
    // events (Chromium crbug.com/455764). DOMDebugger.getEventListeners only lists the listeners of the context the
    // window object was taken in, so each window is taken in its own frame's context.
    const contexts: number[] = [];
    const onEvent = (source: chrome.debugger.Debuggee, method: string, p?: any) => {
      if (source.tabId !== debuggee.tabId) return;
      if (method === 'Runtime.executionContextCreated' && p?.context?.auxData?.isDefault === true) contexts.push(p.context.id);
      if (method !== 'Debugger.paused') return;
      if (printing && p?.reason === 'EventListener' && /^listener:(before|after)print$/.test(String(p?.data?.eventName ?? ''))) handlersRan++;
      // Every pause resumes as is: a paused page would hold the print, and an extension cannot stop the handler.
      send('Debugger.resume').catch(() => {});
    };
    // An on-attribute handler (window.onbeforeprint) is listed among the listeners at its place; removeEventListener
    // cannot take it off, so it is set to null and later set back.
    type Detached = { win: string; type: string; handler: string; attr: boolean; options: { capture: boolean; once: boolean; passive: boolean } };
    const detached: Detached[] = [];
    chrome.debugger.onEvent.addListener(onEvent);
    try {
      await send('Debugger.enable');
      for (const eventName of ['beforeprint', 'afterprint']) await send('DOMDebugger.setEventListenerBreakpoint', { eventName });
      await send('Runtime.enable'); // reports every existing context before it returns

      const wins: string[] = [];
      for (const contextId of contexts) {
        try {
          const w = await send('Runtime.evaluate', { expression: 'window', contextId, objectGroup: group });
          if (w?.result?.objectId) wins.push(w.result.objectId);
        } catch {} // a frame that went away meanwhile
      }
      for (const win of wins) {
        const found = await send('DOMDebugger.getEventListeners', { objectId: win });
        for (const l of found?.listeners ?? []) {
          if (l.type !== 'beforeprint' && l.type !== 'afterprint') continue;
          const handler = l.originalHandler?.objectId ?? l.handler?.objectId;
          if (!handler) continue;
          const off = await send('Runtime.callFunctionOn', {
            objectId: win,
            functionDeclaration: PRINT_HANDLER_OFF,
            arguments: [{ value: l.type }, { objectId: handler }, { value: !!l.useCapture }],
            returnByValue: true,
          });
          detached.push({ win, type: l.type, handler, attr: off?.result?.value === true, options: { capture: !!l.useCapture, once: !!l.once, passive: !!l.passive } });
        }
      }

      printing = true;
      const printed = await send('Page.printToPDF', params);
      printing = false;
      if (handlersRan > 0) {
        throw new Error('A print handler of this page or of another extension ran during the print, so no filing copy was made.');
      }
      return printed;
    } finally {
      printing = false;
      for (const eventName of ['beforeprint', 'afterprint']) {
        try { await send('DOMDebugger.removeEventListenerBreakpoint', { eventName }); } catch {}
      }
      try { await send('Debugger.disable'); } catch {}
      chrome.debugger.onEvent.removeListener(onEvent);
      for (const d of detached) {
        try {
          // An on-attribute handler the page set meanwhile is kept.
          await send('Runtime.callFunctionOn', {
            objectId: d.win,
            functionDeclaration: PRINT_HANDLER_BACK,
            arguments: [{ value: d.type }, { objectId: d.handler }, { value: d.options }, { value: d.attr }],
          });
        } catch {}
      }
      try { await send('Runtime.releaseObjectGroup', { objectGroup: group }); } catch {}
      try { await send('Runtime.disable'); } catch {}
    }
  }

  /** Before the preparation: the tab's width and what the user is looking at - the element a third of the way down the
   * viewport (fixed and sticky bars skipped) and its distance from the top - with the scroll position as a fallback.
   * Chrome's "started debugging" bar opens and closes around the save and changes the viewport height, so on a page
   * with 100vh sections the same scroll position shows other content afterwards (F-01: 1500 came back as 1556).
   * The element is the first one no taller than half the viewport at that line or up to 160 px below it: when the line
   * falls between two paragraphs the hit is their container, whose top does not move when content inside it above the
   * view grows (F-01: a lazy image the print loaded moved the view 49 px). A taller element is the fallback. */
  const REMEMBER_LIVE_VIEW = `(function () {
    window.__w2pScrollY = window.scrollY; window.__w2pInnerW = window.innerWidth;
    var x = window.innerWidth / 2, y = Math.round(window.innerHeight / 3), coarse = null;
    for (var dy = 0; dy <= 160; dy += 8) {
      var els = document.elementsFromPoint(x, y + dy);
      for (var i = 0; i < els.length; i++) {
        var el = els[i], pinned = false;
        if (el === document.documentElement || el === document.body) continue;
        for (var a = el; a && a !== document.body; a = a.parentElement) {
          var pos = getComputedStyle(a).position;
          if (pos === 'fixed' || pos === 'sticky') { pinned = true; break; }
        }
        if (pinned) continue;
        var r = el.getBoundingClientRect();
        if (r.height <= window.innerHeight / 2) { window.__w2pAnchor = { el: el, top: r.top }; return; }
        if (!coarse) coarse = { el: el, top: r.top };
        break;
      }
    }
    if (coarse) window.__w2pAnchor = coarse;
  })()`;

  /** After the print, with the 1920 px emulation cleared: tells the page its viewport changed and brings back what the
   * user was looking at, once the tab has its own width again. Restored while the print width was still emulated, it
   * landed elsewhere after the page reflowed (F-01: 1500 px came back as 1164-1220). A hidden tab - Chrome minimized or
   * covered by another window, as when an AI agent asks over the bridge - gets its width back only when it is shown
   * again, so the page then restores the view itself, on the first real resize (F-01, a page with overflow-anchor: none
   * saved from a minimized window: restored at once, paragraph 17 came back as paragraph 24; with scroll anchoring on,
   * Chrome kept the view by itself). The listener goes through zone.js's own addEventListener when the page has one. */
  const RESTORE_LIVE_VIEW = `(function () {
    var a = window.__w2pAnchor, w = window.__w2pInnerW, y = window.__w2pScrollY;
    delete window.__w2pScrollY; delete window.__w2pInnerW; delete window.__w2pAnchor;
    window.dispatchEvent(new Event('resize'));
    function restore() {
      if (a && a.el.isConnected) window.scrollBy({ top: a.el.getBoundingClientRect().top - a.top, left: 0, behavior: 'instant' });
      else if (typeof y === 'number') window.scrollTo({ top: y, left: 0, behavior: 'instant' });
    }
    if (w === undefined || window.innerWidth === w) { restore(); return 'now'; }
    var P = EventTarget.prototype, printW = window.innerWidth;
    var add = P.__zone_symbol__addEventListener || P.addEventListener;
    var remove = P.__zone_symbol__removeEventListener || P.removeEventListener;
    function onResize(e) {
      if (!e.isTrusted || window.innerWidth === printW) return;
      remove.call(window, 'resize', onResize, true);
      if (window.innerWidth === w) restore();
    }
    add.call(window, 'resize', onResize, true);
    return 'when the tab is shown again';
  })()`;

  async function restoreLiveViewport(debuggee: chrome.debugger.Debuggee) {
    for (let i = 0; i < 20; i++) {
      const back = (await cdpEval(debuggee, 'window.__w2pInnerW === undefined || window.innerWidth === window.__w2pInnerW'))?.result?.value;
      if (back !== false) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const how = (await cdpEval(debuggee, RESTORE_LIVE_VIEW))?.result?.value;
    console.debug('[webpage2pdf] view restored:', how);
  }

  /** Print the prepared tab as the unstamped base of a filing copy, with the page's print handlers kept out of it. */
  async function printFilingBase(
    debuggee: chrome.debugger.Debuggee,
    p: { sourceUrl: string; paper: PaperFormat; landscape: boolean; printBackground: boolean; viewportWidth: number; stampPosition: FilingStampPosition },
  ) {
    let translation: FilingContext['translation'] = { detected: false, how: 'translation check failed: no result' };
    try {
      const raw = (await cdpEval(debuggee, SCRIPT_DETECT_TRANSLATION))?.result?.value;
      if (typeof raw === 'string') {
        const t = JSON.parse(raw);
        translation = { detected: t?.detected === true, how: String(t?.how ?? '') };
      }
    } catch {}
    const ctx: FilingContext = {
      producer: { name: 'the webpage2pdf extension', version: chrome.runtime.getManifest().version },
      browser: await browserVersionString(),
      session: 'own-profile',
      translation,
    };
    const captured = formatCaptureTime(new Date());
    const text = { url: p.sourceUrl, readLine: captured.readLine, statement: buildFilingStatement(ctx) };
    const layout: FilingLayout = computeFilingLayout({
      paper: p.paper,
      landscape: p.landscape,
      viewportWidth: p.viewportWidth,
      text,
      stampPosition: p.stampPosition,
    });
    const printed = await printWithPrintHandlersDetached(debuggee, filingPrintParams(layout, p.printBackground));
    if (typeof printed?.data !== 'string') throw new Error('Page.printToPDF returned no data');
    const check = verifyPdfData(printed.data);
    if (!check.ok) throw new Error(`PDF verification failed: ${check.reason}`);
    return { printedBase64: printed.data as string, layout, text, ctx, captured };
  }

  // ── Core: renderTabToPdf + generatePdf ──────────────────────────
  async function renderTabToPdf(
    targetTabId: number,
    sourceUrl: string,
    opts: {
      paper: PaperFormat;
      landscape: boolean;
      viewportWidth: number;
      printBackground: boolean;
      displayHeaderFooter: boolean;
      isBackgroundTab?: boolean;
      /** KW-001: stamp a filing copy and return its record. */
      filingCopy?: boolean;
      /** F-11: the filing copy's stamp at the top of every page (default) or at the bottom, under the content. */
      filingStampPosition?: FilingStampPosition;
      /** The address that was asked for, when the tab may have been redirected (the record states both). */
      requestedUrl?: string;
    },
  ) {
    const debuggee = { tabId: targetTabId };
    let attached = false;

    try {
      await chrome.debugger.attach(debuggee, '1.3');
      attached = true;

      let pageLoadedAt: string | null = null;
      if (opts.filingCopy) {
        const origin = (await cdpEval(debuggee, 'performance.timeOrigin'))?.result?.value;
        if (typeof origin === 'number' && Number.isFinite(origin)) pageLoadedAt = new Date(Math.round(origin)).toISOString();
      }

      if (opts.isBackgroundTab) {
        await cdpTry(debuggee, 'Page.setWebLifecycleState', { state: 'active' });
        await cdpTry(debuggee, 'Emulation.setFocusEmulationEnabled', { enabled: true });
        await cdpEval(debuggee, SCRIPT_INSTALL_RAF_SHIM);
      } else {
        await cdpEval(debuggee, REMEMBER_LIVE_VIEW);
      }

      const DESKTOP_H = 1080;
      const viewportWidth = Math.min(3840, Math.max(1024, Math.round(opts.viewportWidth || 1920)));
      await cdpTry(debuggee, 'Emulation.setEmulatedMedia', { media: 'screen' });
      await cdpTry(debuggee, 'Emulation.setDeviceMetricsOverride', {
        width: viewportWidth,
        height: DESKTOP_H,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdpEval(debuggee, 'window.dispatchEvent(new Event("resize"))');
      await sleep(500);

      // ① Force lazy images + CSS backgrounds to eager + noscript fallbacks
      await cdpEval(debuggee, SCRIPT_FORCE_LAZY);

      // ② Preload CSS background-image URLs into browser cache (tracked in window.__w2pBgImgs)
      await cdpEval(debuggee, SCRIPT_PRELOAD_BG);

      // ③ Temporarily expand hidden slider/carousel/tab/details content
      await cdpEval(debuggee, SCRIPT_EXPAND_HIDDEN);
      await sleep(200);

      // ④ Staged scroll — triggers IntersectionObserver on all sections
      await cdpEval(debuggee, SCRIPT_SCROLL_STAGED, true);
      await sleep(600);

      // ⑤ Bounce scroll (bottom→top) — catches observers that fire on scroll-up
      await cdpEval(debuggee, SCRIPT_SCROLL_BOUNCE, true);
      await sleep(400);

      // ⑥ Restore sliders to original state (only active slide visible for print)
      await cdpEval(debuggee, SCRIPT_RESTORE_SLIDERS);

      // ⑦ Wait for fonts
      try {
        await cdpEval(debuggee, 'document.fonts ? document.fonts.ready.then(function(){return true}) : Promise.resolve(true)', true);
      } catch {}

      // ⑧ Poll image & CSS background completion (8s deadline)
      const pendingResult = await cdpEval(debuggee, SCRIPT_POLL_IMAGES, true);
      const pendingCount = pendingResult?.result?.value ?? '?';
      if (pendingCount !== 0) console.log('[webpage2pdf] images still pending after deadline:', pendingCount);
      await sleep(200);

      const titleEval = await cdpEval(debuggee, 'document.title || ""');
      const title = typeof titleEval?.result?.value === 'string' ? titleEval.result.value : '';

      // ⑨ Scroll to top before preparing fixed headers & printing
      await cdpEval(debuggee, 'window.scrollTo(0, 0)');

      // ⑩ Prepare print layout (hide toast/off-canvas/bottom widgets, unstick headers, contain horizontal overflow)
      await cdpEval(debuggee, SCRIPT_PREPARE_PRINT_LAYOUT);
      await sleep(100);

      if (opts.filingCopy) {
        const base = await printFilingBase(debuggee, {
          sourceUrl,
          paper: opts.paper,
          landscape: opts.landscape,
          printBackground: opts.printBackground,
          viewportWidth,
          stampPosition: opts.filingStampPosition ?? 'top',
        });
        if (!opts.isBackgroundTab) {
          // The scroll position comes back in `finally`, once the tab's own viewport is back.
          await cdpEval(debuggee, SCRIPT_RESTORE_PRINT_LAYOUT);
          await cdpEval(debuggee, SCRIPT_RESTORE_AFTER_PRINT);
        } else {
          await cdpEval(debuggee, SCRIPT_REMOVE_RAF_SHIM);
        }
        // Stamp, self-check (fail closed) and hash: the same engine code as the MCP server.
        const made = await makeFilingCopy(base.printedBase64, base.layout, base.text);
        const record = buildFilingRecord({
          url: sourceUrl,
          requestedUrl: opts.requestedUrl ?? sourceUrl,
          title,
          captured: base.captured,
          pageLoadedAt,
          file: null,
          sha256: made.sha256,
          bytes: made.bytes.length,
          pages: made.pageCount,
          layout: base.layout,
          ctx: base.ctx,
          text: base.text,
        });
        const stampedBase64 = bytesToBase64(made.bytes);
        const stampedCheck = verifyPdfData(stampedBase64);
        if (!stampedCheck.ok) throw new Error(`PDF verification failed: ${stampedCheck.reason}`);
        return {
          base64: stampedBase64,
          title,
          verification: stampedCheck,
          paper: base.layout.paper,
          landscape: base.layout.landscape,
          viewportWidth: base.layout.viewportWidth,
          paperWidth: base.layout.widthPt / 72,
          paperHeight: base.layout.heightPt / 72,
          scale: base.layout.scale,
          filing: record,
        };
      }

      const computed = computePdfPrintParams({
        paper: opts.paper,
        landscape: opts.landscape,
        viewportWidth,
        printBackground: opts.printBackground,
        displayHeaderFooter: opts.displayHeaderFooter,
        sourceUrl,
      });

      const pdf: any = await chrome.debugger.sendCommand(debuggee, 'Page.printToPDF', computed.printToPdfParams);
      const base64: string = pdf.data;

      const verification = verifyPdfData(base64);
      console.log('[webpage2pdf] verification:', JSON.stringify(verification));
      if (!verification.ok) {
        throw new Error(`PDF verification failed: ${verification.reason}`);
      }

      if (!opts.isBackgroundTab) {
        await cdpEval(debuggee, SCRIPT_RESTORE_PRINT_LAYOUT);
        await cdpEval(debuggee, SCRIPT_RESTORE_AFTER_PRINT);
      } else {
        await cdpEval(debuggee, SCRIPT_REMOVE_RAF_SHIM);
      }

      return {
        base64,
        title,
        verification,
        paper: computed.paper,
        landscape: computed.landscape,
        viewportWidth: computed.viewportWidth,
        paperWidth: computed.paperWidth,
        paperHeight: computed.paperHeight,
        scale: computed.scale,
      };
    } catch (e) {
      if (!opts.isBackgroundTab) {
        // Puts back every slide, tab panel, <details> and image copy the preparation changed, whatever step failed.
        try { await cdpEval(debuggee, SCRIPT_RESTORE_AFTER_PRINT); } catch {}
        try { await cdpEval(debuggee, SCRIPT_RESTORE_PRINT_LAYOUT); } catch {}
      } else {
        try { await cdpEval(debuggee, SCRIPT_REMOVE_RAF_SHIM); } catch {}
      }
      throw e;
    } finally {
      if (attached) {
        try { await chrome.debugger.sendCommand(debuggee, 'Emulation.clearDeviceMetricsOverride'); } catch {}
        try { await chrome.debugger.sendCommand(debuggee, 'Emulation.setEmulatedMedia', { media: '' }); } catch {}
        if (!opts.isBackgroundTab) {
          try { await restoreLiveViewport(debuggee); } catch {}
        }
        try { await chrome.debugger.detach(debuggee); } catch {}
      }
    }
  }

  async function generatePdf(sourceTabId: number, sourceUrl: string, alreadyLocked = false) {
    if (isRestrictedUrl(sourceUrl)) {
      throw new Error('cannot attach to this target: restricted URL');
    }
    if (!alreadyLocked && busyTabs.has(sourceTabId)) {
      throw new Error('PDF generation already in progress on this tab');
    }
    if (!alreadyLocked) busyTabs.add(sourceTabId);

    try {
      const settings = await getSettings();
      const isTranslated = await detectTranslated(sourceTabId);
      if (isTranslated) console.log('[webpage2pdf] translated page — live tab preserves translation');

      const rendered = await renderTabToPdf(sourceTabId, sourceUrl, {
        paper: settings.paper,
        landscape: false,
        viewportWidth: 1920,
        printBackground: true,
        displayHeaderFooter: true,
        isBackgroundTab: false,
        filingCopy: settings.filingCopy,
        filingStampPosition: settings.filingStampPosition,
      });

      const base64 = rendered.base64;
      const verification = rendered.verification;
      const filing = rendered.filing;
      const nameStamp = filing ? filingNameStamp(filing) : undefined;
      // The record of a filing copy names the PDF it describes and lies beside it.
      const recordBase64 = (pdfName: string): string => {
        const full: FilingRecord = { ...filing!, pdf: { ...filing!.pdf, file: pdfName.split('/').pop() || pdfName } };
        return bytesToBase64(new TextEncoder().encode(`${JSON.stringify(full, null, 2)}\n`));
      };

      // ── Save ──
      const filenameOnly = buildFilename(sourceUrl, { ...settings, customDir: settings.saveMode === 'downloads' ? settings.customDir : '' }, nameStamp);

      if (settings.saveMode === 'custom' && settings.customPath) {
        const abs = settings.customPath.trim();
        if (isAbsolutePath(abs)) {
          const ok = await trySaveViaNativeHost(abs, filenameOnly, base64);
          if (ok) {
            if (filing && !(await trySaveViaNativeHost(abs, filingRecordNameFor(filenameOnly), recordBase64(filenameOnly)))) {
              throw new Error('The filing copy was saved, but its record could not be written beside it');
            }
            return { filename: abs.replace(/[\\/]+$/, '') + '\\' + filenameOnly, downloadId: -1, paper: settings.paper, via: 'native', verification };
          } else {
            console.warn('[webpage2pdf] native host unavailable, falling back to Downloads');
            const fallback = await downloadViaDataUrlOrBlob(base64, filenameOnly, false);
            if (filing) await downloadViaDataUrlOrBlob(recordBase64(filenameOnly), filingRecordNameFor(filenameOnly), false, 'application/json');
            return { filename: filenameOnly + ' (fallback: native host not installed)', downloadId: fallback, paper: settings.paper, warning: 'native_host_missing', verification };
          }
        } else {
          throw new Error('Custom path must be absolute (e.g. D:\\MyPdfs)');
        }
      }

      const saveAs = settings.saveMode === 'ask';
      const fname = buildFilename(sourceUrl, settings, nameStamp);
      console.log('[webpage2pdf] downloading', {
        paper: settings.paper,
        paperWidth: rendered.paperWidth,
        paperHeight: rendered.paperHeight,
        scale: rendered.scale,
        filename: fname,
        saveAs,
        bytes: verification.sizeBytes,
        pages: verification.pageCount,
        saveMode: settings.saveMode,
      });
      const downloadId = await downloadViaDataUrlOrBlob(base64, fname, saveAs);
      console.log('[webpage2pdf] download started id', downloadId, fname);
      if (filing) {
        // Same save mode as the PDF: with "ask", the dialog opens in the folder just chosen for the PDF.
        await downloadViaDataUrlOrBlob(recordBase64(fname), filingRecordNameFor(fname), saveAs, 'application/json');
      }
      return { filename: fname, downloadId, paper: settings.paper, saveMode: settings.saveMode, verification };
    } catch (e) {
      console.error('[webpage2pdf] generatePdf error', e);
      throw e;
    } finally {
      if (!alreadyLocked) busyTabs.delete(sourceTabId);
    }
  }

  function sleep(ms: number) { return new Promise<void>(function(r){ setTimeout(r, ms); }); }
});
