import { existsSync } from 'node:fs';
import path from 'node:path';
import puppeteer, { type HTTPRequest, type Page } from 'puppeteer-core';
import { validatePublicWebUrl, validatePublicWebUrlSync } from '../security/ssrf.js';
import {
  buildFilingRecord,
  buildFilingStatement,
  computeFilingLayout,
  filingPrintParams,
  formatCaptureTime,
  makeFilingCopy,
  type FilingContext,
  type FilingRecord,
  type FilingSession,
  type FilingStampPosition,
} from './filing-copy.js';
import {
  SCRIPT_DETECT_TRANSLATION,
  SCRIPT_EXPAND_HIDDEN,
  SCRIPT_FORCE_LAZY,
  SCRIPT_POLL_IMAGES,
  SCRIPT_PRELOAD_BG,
  SCRIPT_PREPARE_PRINT_LAYOUT,
  SCRIPT_RESTORE_AFTER_PRINT,
  SCRIPT_RESTORE_PRINT_LAYOUT,
  SCRIPT_RESTORE_SLIDERS,
  SCRIPT_SCROLL_BOUNCE,
  SCRIPT_SCROLL_STAGED,
  computePdfPrintParams,
  verifyPdfData,
  type PaperFormat,
} from './pdf-scripts.js';

export interface HeadlessRenderOptions {
  paper: PaperFormat;
  landscape: boolean;
  viewportWidth: number;
  printBackground: boolean;
  displayHeaderFooter: boolean;
  timeoutMs: number;
  /** KW-001: print a filing copy - the address, capture time and "page N of M" stamped on every page in a band the
   * page cannot reach, a strip at the bottom edge left empty for the exhibit label, page 1 saying what the PDF is. */
  filingCopy?: boolean;
  /** F-11: the filing copy's stamp at the 'top' of every page (the default) or at the 'bottom', under the content. */
  filingStampPosition?: FilingStampPosition;
  /** Who prints, for the filing copy's page-1 statement and record. */
  producer?: { name: string; version: string };
}

export interface HeadlessRenderResult {
  pdfBase64: string;
  url: string;
  title: string;
  sizeBytes: number;
  pageCount: number;
  paper: PaperFormat;
  landscape: boolean;
  viewportWidth: number;
  /** Present for a filing copy: how it was made (the caller adds the file name and writes it beside the PDF). */
  filing?: FilingRecord;
}

/** What the caller knows about a page it has loaded. */
export interface LoadedPageMeta {
  requestedUrl: string;
  finalUrl: string;
  title: string;
  /** Browser product and version, e.g. 'HeadlessChrome/158.0.8127.108'. */
  browser: string;
  session: FilingSession;
}

export function findLocalChromeExecutable(): string | null {
  const envCandidates = [
    process.env.WEBPAGE2PDF_CHROME_PATH,
    process.env.CHROME_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
  ];
  for (const p of envCandidates) {
    if (p && existsSync(p)) return p;
  }

  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const pf = process.env['PROGRAMFILES'] || 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const localApp = process.env['LOCALAPPDATA'] || '';
    candidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(localApp ? [path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ...(localApp ? [path.join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe')] : []),
      path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      ...(localApp ? [path.join(localApp, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')] : []),
      ...(localApp ? [path.join(localApp, 'Chromium', 'Application', 'chrome.exe')] : []),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/bin/microsoft-edge',
      '/usr/bin/brave-browser',
    );
  }

  for (const p of candidates) {
    if (p && existsSync(p)) return p;
  }
  return null;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The variable that switches Chrome's sandbox off, for a machine where Chrome cannot start with it. */
export const NO_SANDBOX_ENV = 'WEBPAGE2PDF_CHROME_NO_SANDBOX';

/**
 * A-11: Chrome's launch flags. This path renders addresses an AI agent sends, so the sandbox stays on. It goes off
 * only where Chrome cannot start with it: on Linux as root (Chrome refuses to run as root with the sandbox on), or
 * when the user sets WEBPAGE2PDF_CHROME_NO_SANDBOX=1 (for example a container without user namespaces).
 */
export function headlessChromeArgs(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  uid: number | undefined = process.getuid?.(),
): string[] {
  const args = ['--disable-dev-shm-usage'];
  const optedOut = env[NO_SANDBOX_ENV] === '1';
  const linuxRoot = platform === 'linux' && uid === 0;
  if (optedOut || linuxRoot) args.unshift('--no-sandbox', '--disable-setuid-sandbox');
  return args;
}

/**
 * A launch error that names the sandbox gets the way out added; any other error is returned as it is. Chrome's own
 * texts: "No usable sandbox!" and "Running as root without --no-sandbox is not supported" on Linux
 * (zygote_host_impl_linux.cc), "Sandbox cannot access executable" on Windows (pptr.dev/troubleshooting).
 */
export function explainChromeLaunchError(e: unknown, platform: NodeJS.Platform = process.platform): Error {
  const err = e instanceof Error ? e : new Error(String(e));
  if (!/sandbox/i.test(err.message)) return err;
  // Both anchors were read on https://pptr.dev/troubleshooting on 2026-12-16. The page has sandbox sections for
  // Windows and Linux only, so any other system gets the page itself.
  const help =
    platform === 'win32'
      ? 'https://pptr.dev/troubleshooting#chrome-reports-sandbox-errors-on-windows'
      : platform === 'linux'
        ? 'https://pptr.dev/troubleshooting#setting-up-chrome-linux-sandbox'
        : 'https://pptr.dev/troubleshooting';
  // An MCP client starts this server with the environment of its own configuration, not the user's shell.
  return new Error(
    `${err.message}\n\nChrome could not start its sandbox on this machine. Fix the sandbox (see ${help}), or, ` +
      `only if you trust the pages it will render, set ${NO_SANDBOX_ENV}=1 to run headless Chrome without it: ` +
      `for an MCP client, in the "env" of this server's entry in the client's configuration, then restart the ` +
      `client; for the webpage2pdf command, in the shell that runs it.`,
  );
}

export async function renderUrlHeadless(rawUrl: string, opts: HeadlessRenderOptions): Promise<HeadlessRenderResult> {
  const { url: safeUrl } = await validatePublicWebUrl(rawUrl, { resolveDns: true });

  const executablePath = findLocalChromeExecutable();
  if (!executablePath) {
    throw new Error(
      'No Chrome, Edge, Brave, or Chromium binary found for headless PDF fallback. Install Google Chrome/Edge, set WEBPAGE2PDF_CHROME_PATH, or connect the webpage2pdf Agent Bridge.',
    );
  }

  let browser: Awaited<ReturnType<typeof puppeteer.launch>>;
  try {
    browser = await puppeteer.launch({ executablePath, headless: true, args: headlessChromeArgs() });
  } catch (e) {
    throw explainChromeLaunchError(e);
  }

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: opts.viewportWidth, height: 1080, deviceScaleFactor: 1, isMobile: false });
    await page.setRequestInterception(true);

    page.on('request', async (req: HTTPRequest) => {
      const reqUrl = req.url();
      try {
        if (reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank') {
          if (!req.isInterceptResolutionHandled()) await req.continue();
          return;
        }
        validatePublicWebUrlSync(reqUrl);
        if (req.isNavigationRequest()) {
          await validatePublicWebUrl(reqUrl, { resolveDns: true });
        }
        if (!req.isInterceptResolutionHandled()) await req.continue();
      } catch {
        try {
          if (!req.isInterceptResolutionHandled()) await req.abort('blockedbyclient');
        } catch {}
      }
    });

    try {
      await page.goto(safeUrl, { waitUntil: 'networkidle2', timeout: opts.timeoutMs });
    } catch (navErr) {
      const currentUrl = page.url();
      const readyState = await page.evaluate('document.readyState').catch(() => '');
      if (
        !currentUrl ||
        currentUrl === 'about:blank' ||
        currentUrl.startsWith('chrome-error://') ||
        (readyState !== 'interactive' && readyState !== 'complete')
      ) {
        throw navErr;
      }
    }

    const landedUrl = page.url();
    if (landedUrl && landedUrl !== 'about:blank') {
      await validatePublicWebUrl(landedUrl, { resolveDns: true });
    }
    const finalUrl = landedUrl && landedUrl !== 'about:blank' ? landedUrl : safeUrl;
    const title = await page.title().catch(() => '');
    const browserVersion = await browser.version().catch(() => 'an unidentified Chromium browser');

    return await printLoadedPage(page, opts, {
      requestedUrl: safeUrl,
      finalUrl,
      title,
      browser: browserVersion,
      session: 'fresh-headless-profile',
    });
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/**
 * Prepare a page that is already loaded (lazy images, sliders, fixed layers) and print it: the classic PDF, or with
 * opts.filingCopy the filing copy. Navigation and the SSRF guard stay with the caller (renderUrlHeadless); the
 * tests call this directly on local crafted pages.
 */
export async function printLoadedPage(page: Page, opts: HeadlessRenderOptions, meta: LoadedPageMeta): Promise<HeadlessRenderResult> {
  const client = await page.target().createCDPSession();
  const cdpEval = async (expr: string, awaitPromise = false): Promise<unknown> => {
    const res = await client.send('Runtime.evaluate', { expression: expr, awaitPromise, returnByValue: true });
    return (res as { result?: { value?: unknown } })?.result?.value;
  };

  let pageLoadedAt: string | null = null;
  if (opts.filingCopy) {
    const origin = await cdpEval('performance.timeOrigin').catch(() => undefined);
    if (typeof origin === 'number' && Number.isFinite(origin)) pageLoadedAt = new Date(Math.round(origin)).toISOString();
  }

  await client.send('Emulation.setEmulatedMedia', { media: 'screen' });
  await client.send('Emulation.setDeviceMetricsOverride', {
    width: opts.viewportWidth,
    height: 1080,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdpEval('window.dispatchEvent(new Event("resize"))');
  await sleep(500);

  await cdpEval(SCRIPT_FORCE_LAZY);
  await cdpEval(SCRIPT_PRELOAD_BG);
  await cdpEval(SCRIPT_EXPAND_HIDDEN);
  await sleep(200);
  await cdpEval(SCRIPT_SCROLL_STAGED, true);
  await sleep(600);
  await cdpEval(SCRIPT_SCROLL_BOUNCE, true);
  await sleep(400);
  await cdpEval(SCRIPT_RESTORE_SLIDERS);

  try {
    await cdpEval('document.fonts ? document.fonts.ready.then(function(){return true}) : Promise.resolve(true)', true);
  } catch {}

  await cdpEval(SCRIPT_POLL_IMAGES, true);
  await sleep(200);
  await cdpEval('window.scrollTo(0, 0)');
  await cdpEval(SCRIPT_PREPARE_PRINT_LAYOUT);
  await sleep(100);

  if (!opts.filingCopy) {
    const computed = computePdfPrintParams({
      paper: opts.paper,
      landscape: opts.landscape,
      viewportWidth: opts.viewportWidth,
      printBackground: opts.printBackground,
      displayHeaderFooter: opts.displayHeaderFooter,
      sourceUrl: meta.finalUrl,
    });

    const pdf = (await client.send('Page.printToPDF', computed.printToPdfParams)) as { data: string };

    await cdpEval(SCRIPT_RESTORE_PRINT_LAYOUT).catch(() => undefined);
    await cdpEval(SCRIPT_RESTORE_AFTER_PRINT).catch(() => undefined);

    const verification = verifyPdfData(pdf.data);
    if (!verification.ok) {
      throw new Error(`PDF verification failed: ${verification.reason}`);
    }

    return {
      pdfBase64: pdf.data,
      url: meta.finalUrl,
      title: meta.title,
      sizeBytes: verification.sizeBytes,
      pageCount: verification.pageCount,
      paper: computed.paper,
      landscape: computed.landscape,
      viewportWidth: computed.viewportWidth,
    };
  }

  let translation: FilingContext['translation'] = { detected: false, how: 'translation check failed: no result' };
  try {
    const raw = await cdpEval(SCRIPT_DETECT_TRANSLATION);
    if (typeof raw === 'string') {
      const t = JSON.parse(raw) as { detected?: unknown; how?: unknown };
      translation = { detected: t.detected === true, how: String(t.how ?? '') };
    }
  } catch {}
  const ctx: FilingContext = {
    producer: opts.producer ?? { name: 'webpage2pdf-mcp', version: 'unknown' },
    browser: meta.browser,
    session: meta.session,
    translation,
  };
  const captured = formatCaptureTime(new Date());
  const text = { url: meta.finalUrl, readLine: captured.readLine, statement: buildFilingStatement(ctx) };
  const layout = computeFilingLayout({
    paper: opts.paper,
    landscape: opts.landscape,
    viewportWidth: opts.viewportWidth,
    text,
    stampPosition: opts.filingStampPosition,
  });

  // Page scripts are paused for the print call only: no beforeprint handler can rewrite the page as it is printed.
  // Pausing drops every task that comes due meanwhile (timers, animation frames), which is harmless here because this
  // page is closed after the print; the extension prints the user's own tab and stops only the print handlers instead.
  let printed: { data: string };
  await client.send('Emulation.setScriptExecutionDisabled', { value: true });
  try {
    printed = (await client.send('Page.printToPDF', filingPrintParams(layout, opts.printBackground))) as { data: string };
  } finally {
    await client.send('Emulation.setScriptExecutionDisabled', { value: false }).catch(() => undefined);
  }

  await cdpEval(SCRIPT_RESTORE_PRINT_LAYOUT).catch(() => undefined);
  await cdpEval(SCRIPT_RESTORE_AFTER_PRINT).catch(() => undefined);

  const verification = verifyPdfData(printed.data);
  if (!verification.ok) {
    throw new Error(`PDF verification failed: ${verification.reason}`);
  }

  const made = await makeFilingCopy(printed.data, layout, text);
  const record = buildFilingRecord({
    url: meta.finalUrl,
    requestedUrl: meta.requestedUrl,
    title: meta.title,
    captured,
    pageLoadedAt,
    file: null,
    sha256: made.sha256,
    bytes: made.bytes.length,
    pages: made.pageCount,
    layout,
    ctx,
    text,
  });

  return {
    pdfBase64: Buffer.from(made.bytes).toString('base64'),
    url: meta.finalUrl,
    title: meta.title,
    sizeBytes: made.bytes.length,
    pageCount: made.pageCount,
    paper: layout.paper,
    landscape: layout.landscape,
    viewportWidth: layout.viewportWidth,
    filing: record,
  };
}
