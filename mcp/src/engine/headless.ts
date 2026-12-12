import { existsSync } from 'node:fs';
import path from 'node:path';
import puppeteer, { type HTTPRequest } from 'puppeteer-core';
import { validatePublicWebUrl, validatePublicWebUrlSync } from '../security/ssrf.js';
import {
  SCRIPT_EXPAND_HIDDEN,
  SCRIPT_FORCE_LAZY,
  SCRIPT_POLL_IMAGES,
  SCRIPT_PRELOAD_BG,
  SCRIPT_PREPARE_PRINT_LAYOUT,
  SCRIPT_RESTORE_DETAILS,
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

export async function renderUrlHeadless(rawUrl: string, opts: HeadlessRenderOptions): Promise<HeadlessRenderResult> {
  const { url: safeUrl } = await validatePublicWebUrl(rawUrl, { resolveDns: true });

  const executablePath = findLocalChromeExecutable();
  if (!executablePath) {
    throw new Error(
      'No Chrome, Edge, Brave, or Chromium binary found for headless PDF fallback. Install Google Chrome/Edge, set WEBPAGE2PDF_CHROME_PATH, or connect the webpage2pdf Agent Bridge.',
    );
  }

  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });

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

    const client = await page.target().createCDPSession();
    const cdpEval = async (expr: string, awaitPromise = false): Promise<unknown> => {
      const res = await client.send('Runtime.evaluate', { expression: expr, awaitPromise, returnByValue: true });
      return (res as { result?: { value?: unknown } })?.result?.value;
    };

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

    const computed = computePdfPrintParams({
      paper: opts.paper,
      landscape: opts.landscape,
      viewportWidth: opts.viewportWidth,
      printBackground: opts.printBackground,
      displayHeaderFooter: opts.displayHeaderFooter,
      sourceUrl: finalUrl,
    });

    const pdf = (await client.send('Page.printToPDF', computed.printToPdfParams)) as { data: string };

    await cdpEval(SCRIPT_RESTORE_PRINT_LAYOUT).catch(() => undefined);
    await cdpEval(SCRIPT_RESTORE_DETAILS).catch(() => undefined);

    const verification = verifyPdfData(pdf.data);
    if (!verification.ok) {
      throw new Error(`PDF verification failed: ${verification.reason}`);
    }

    return {
      pdfBase64: pdf.data,
      url: finalUrl,
      title,
      sizeBytes: verification.sizeBytes,
      pageCount: verification.pageCount,
      paper: computed.paper,
      landscape: computed.landscape,
      viewportWidth: computed.viewportWidth,
    };
  } finally {
    await browser.close().catch(() => undefined);
  }
}
