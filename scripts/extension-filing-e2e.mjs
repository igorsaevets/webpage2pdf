#!/usr/bin/env node
// End-to-end check of the extension's filing copy in a real Chrome.
//
//   node scripts/extension-filing-e2e.mjs --chrome <chrome executable> --out <new scratch folder>
//        [--ext <unpacked extension, default .output/chrome-mv3>] [--server <default mcp/dist/index.js>]
//        [--real-url https://example.com/] [--only popup|bridge] [--headed] [--keep-profile]
//
// In a fresh profile under --out it:
//  1. installs the unpacked extension over CDP (Chrome 137+ ignores --load-extension; loading over a pipe needs
//     --enable-unsafe-extension-debugging), and checks the build: no nativeMessaging permission, and no call in the
//     service worker that does not work there (URL.createObjectURL) or belongs to the removed native host (HARD-1);
//  2. turns the filing copy on in the options page, picks the stamp position (top, then bottom) and saves to Downloads;
//  3. clicks "Save" in the real popup on local test pages (a live page, a hostile page, a page whose PDF is over
//     2 MB) and waits for the PDF and its .record.json in the download folder; then stores the removed "custom"
//     save mode, as an older version left it, and checks that the options page shows Downloads and the save goes there;
//  4. checks that the live page runs its scripts again and looks as it did before the print;
//  5. Agent Bridge: starts the MCP server paired with the extension's key on a free port and asks it for filing
//     copies of --real-url ('url' mode, top and bottom) and of the live page ('active_tab' mode);
//  6. runs mcp/scripts/filing_copy_readback.py (needs PyMuPDF and NumPy) over every saved pair.
// Prints OK or FAIL per check and ends with VERDICT: OK or VERDICT: FAIL. The bridge key is never printed.
// Negative control: the same command with --ext pointing at an older build must end with VERDICT: FAIL.
import { spawn, spawnSync } from 'node:child_process';
import { randomFillSync } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';
import { HOSTILE_PAGES } from '../mcp/tests/fixtures/hostile-pages.ts';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
};
const flag = (name) => process.argv.includes(`--${name}`);
const CHROME = arg('chrome', process.env.WEBPAGE2PDF_CHROME_PATH);
const OUT = arg('out') ? path.resolve(arg('out')) : '';
const EXT = path.resolve(arg('ext', path.join(REPO, '.output', 'chrome-mv3')));
const SERVER = path.resolve(arg('server', path.join(REPO, 'mcp', 'dist', 'index.js')));
const REAL_URL = arg('real-url', 'https://example.com/');
const ONLY = arg('only', 'all');
const HEADED = flag('headed');
if (!CHROME || !OUT) {
  console.error('usage: node scripts/extension-filing-e2e.mjs --chrome <chrome executable> --out <new folder> [--ext <dir>]');
  process.exit(2);
}
if (existsSync(OUT) && readdirSync(OUT).length > 0) {
  console.error(`--out must be a new or empty folder: ${OUT}`);
  process.exit(2);
}
setTimeout(() => {
  console.log('E2E TIMEOUT after 15 min · VERDICT: FAIL');
  process.exit(3);
}, 15 * 60_000).unref();
const PROFILE = path.join(OUT, 'profile');
const DL = path.join(OUT, 'downloads');
const ACCEPT = path.join(OUT, 'accept');
for (const d of [path.join(PROFILE, 'Default'), DL, ACCEPT]) mkdirSync(d, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? '' });
    console.log(`OK   ${name}${detail ? ` - ${detail}` : ''}`);
  } catch (e) {
    // Puppeteer's "Waiting failed" carries its reason in the cause.
    const why = e?.cause ? ` (${String(e.cause?.message ?? e.cause).split('\n')[0]})` : '';
    const detail = (String(e?.message ?? e).split('\n')[0] + why).slice(0, 400);
    results.push({ name, ok: false, detail });
    console.log(`FAIL ${name} - ${detail}`);
  }
}

// ---- local test pages ----------------------------------------------------------------------------------------
// A 24-bit BMP of random noise: it does not compress, so two of them make the PDF larger than 2 MB.
function noiseBmp(w, h) {
  const row = Math.ceil((w * 3) / 4) * 4;
  const b = Buffer.alloc(54 + row * h);
  b.write('BM', 0, 'ascii');
  b.writeUInt32LE(b.length, 2);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(w, 18);
  b.writeInt32LE(h, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(24, 28);
  b.writeUInt32LE(row * h, 34);
  randomFillSync(b, 54);
  return b;
}
const NOISE = [noiseBmp(1200, 800), noiseBmp(1200, 800)];
const SMALL = noiseBmp(96, 64);
const para = (i) =>
  `<p style="font-size:18px;line-height:1.5;margin:0 0 18px">Paragraph ${i}. The river gauge at the old mill is read ` +
  'every morning, and the readings reach the county office by noon.</p>';
// The live page carries what the print preparation touches: fixed and sticky bars, a closed <details>, a hidden tab
// panel, a slide hidden by an inline style, a lazy image with a <noscript> fallback, and two counters (a timer and
// requestAnimationFrame) that show whether its scripts run, and print listeners that record any beforeprint or
// afterprint event that reaches the page: two plain ones, an on-attribute handler between them and a once + capture one.
// After a save they must all be back with the same options, in the same order except that capture listeners come first.
const LIVE =
  '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Live page</title><style>' +
  'body{margin:0;font-family:Arial,sans-serif;color:#111;background:#fff}' +
  '#hdr{position:fixed;top:0;left:0;right:0;height:48px;line-height:48px;padding:0 24px;background:#0b3d66;color:#fff;z-index:10}' +
  '#nav{position:sticky;top:48px;background:#e8eef4;padding:8px 24px}' +
  '#hero{height:100vh;background:#cfe0ee;padding:80px 48px 0}main{padding:24px 48px}</style></head><body>' +
  '<header id="hdr">River gauge log - ticks <span id="ticks">0</span>, frames <span id="frames">0</span></header>' +
  '<div id="hero"><h1>River gauge log</h1></div><nav id="nav">Readings - Stations - Contacts</nav><main>' +
  '<details id="det"><summary>Station notes</summary><p>The gauge was recalibrated in May.</p></details>' +
  '<div role="tabpanel" id="panelA">Panel A: this week</div>' +
  '<div role="tabpanel" id="panelB" hidden aria-hidden="true">Panel B: last week</div>' +
  '<div class="owl-item" id="slide2" style="display:none">Slide 2 of the photo strip</div>' +
  '<p><img id="lazy" data-src="/img/a.bmp" width="96" height="64" alt="gauge photo">' +
  '<noscript><img src="/img/a.bmp" width="96" height="64" alt="gauge photo"></noscript></p>' +
  Array.from({ length: 60 }, (_, i) => para(i + 1)).join('') +
  '</main><script>window.__ticks=0;setInterval(function(){window.__ticks++;' +
  "document.getElementById('ticks').textContent=String(window.__ticks);},100);window.__frames=0;" +
  "(function f(){window.__frames++;document.getElementById('frames').textContent=String(window.__frames);" +
  'requestAnimationFrame(f);})();window.__printEvents=[];' +
  "addEventListener('beforeprint',function(){window.__printEvents.push('beforeprint');});" +
  "window.onbeforeprint=function(){window.__printEvents.push('attr-beforeprint');};" +
  "addEventListener('beforeprint',function(){window.__onceUsed=true;window.__printEvents.push('once-beforeprint');},{once:true,capture:true});" +
  "addEventListener('beforeprint',function(){window.__printEvents.push('late-beforeprint');});" +
  "addEventListener('afterprint',function(){window.__printEvents.push('afterprint');});</script></body></html>";
const BIG =
  '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Large page</title></head>' +
  '<body style="margin:0;padding:24px 48px;font-family:Arial,sans-serif"><h1>Large page</h1>' +
  '<p>Two images of noise make the PDF of this page larger than 2 MB.</p>' +
  '<img src="/noise/0.bmp" width="1200" height="800" alt="noise 0"><img src="/noise/1.bmp" width="1200" height="800" alt="noise 1">' +
  '</body></html>';
const http = createServer((req, res) => {
  const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
  const send = (type, body) => res.writeHead(200, { 'content-type': type }).end(body);
  if (p === '/live') return send('text/html; charset=utf-8', LIVE);
  if (p === '/big') return send('text/html; charset=utf-8', BIG);
  if (p.startsWith('/noise/')) return send('image/bmp', NOISE[p.endsWith('1.bmp') ? 1 : 0]);
  if (p.startsWith('/img/')) return send('image/bmp', SMALL);
  const html = HOSTILE_PAGES[p.slice(1)];
  if (html) return send('text/html; charset=utf-8', html);
  res.writeHead(404).end('not found');
});
await new Promise((r) => http.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${http.address().port}`;

// ---- Chrome with the extension ----------------------------------------------------------------------------------
writeFileSync(
  path.join(PROFILE, 'Default', 'Preferences'),
  JSON.stringify({
    download: { default_directory: DL, prompt_for_download: false, directory_upgrade: true },
    savefile: { default_directory: DL },
  }),
);
const browser = await puppeteer.launch({
  executablePath: CHROME,
  pipe: true,
  headless: !HEADED,
  defaultViewport: null,
  // Puppeteer's defaults switch off background throttling, extensions and more: start Chrome as a user would.
  ignoreDefaultArgs: true,
  args: [
    '--enable-unsafe-extension-debugging',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-search-engine-choice-screen',
    // Other windows on the tester's screen must not hide this one's pages (Windows hides a covered window's tabs);
    // the check that needs a hidden page minimizes the window itself.
    '--disable-backgrounding-occluded-windows',
    `--user-data-dir=${PROFILE}`,
    '--window-size=1400,900',
    ...(HEADED ? [] : ['--headless=new']),
  ],
});
const manifest = JSON.parse(readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
const EXT_ID = await browser.installExtension(EXT);
const ext = (await browser.extensions()).get(EXT_ID);
// The extension's service worker console goes to <OUT>/sw-console.txt: when a save fails, its reason is there.
// Called again after the extension restarts (the bridge checks), since the restart starts a new worker.
// A session attached to a service worker keeps it from ever being stopped (Puppeteer's TargetManager says so and
// detaches its own sessions from service workers): stopWorkerConsole() detaches this one before the worker is closed.
let swConsole = null;
async function stopWorkerConsole() {
  await swConsole?.detach().catch(() => {});
  swConsole = null;
}
async function captureWorkerConsole() {
  const file = path.join(OUT, 'sw-console.txt');
  await stopWorkerConsole(); // one session at a time: two printed every line twice
  try {
    const t = await browser.waitForTarget(
      (x) => x.type() === 'service_worker' && x.url().startsWith(`chrome-extension://${EXT_ID}/`),
      { timeout: 10000 },
    );
    const s = await t.createCDPSession();
    swConsole = s;
    const line = (text) => appendFileSync(file, `${new Date().toISOString()} ${text}
`);
    s.on('Runtime.consoleAPICalled', (e) => line(`${e.type} ${e.args.map((a) => a.value ?? a.description ?? a.type).join(' ')}`));
    s.on('Runtime.exceptionThrown', (e) => line(`exception ${e.exceptionDetails?.exception?.description ?? e.exceptionDetails?.text}`));
    await s.send('Runtime.enable');
  } catch (e) {
    appendFileSync(file, `console capture failed: ${e.message}
`);
  }
}
await captureWorkerConsole();
console.log(`chrome ${await browser.version()} · extension ${manifest.version} (${EXT_ID}) from ${path.basename(path.dirname(EXT))} · pages ${BASE}`);

async function extPage(file) {
  const p = await browser.newPage();
  await p.goto(`chrome-extension://${EXT_ID}/${file}`, { waitUntil: 'load' });
  return p;
}
async function openPage(route) {
  const p = await browser.newPage();
  await p.goto(`${BASE}${route}`, { waitUntil: 'load' });
  await p.bringToFront();
  return p;
}

async function setOptions(position) {
  const opt = await extPage('options.html');
  try {
    await opt.click('input[name="saveMode"][value="downloads"]');
    if (!(await opt.$eval('#filingCopy', (el) => el.checked))) await opt.click('#filingCopy');
    await opt.click(`input[name="filingStampPosition"][value="${position}"]`);
    await sleep(500);
    const s = await opt.evaluate(() => chrome.storage.sync.get(null));
    const got = { saveMode: s.saveMode, filingCopy: s.filingCopy, filingStampPosition: s.filingStampPosition };
    if (got.saveMode !== 'downloads' || got.filingCopy !== true || got.filingStampPosition !== position) {
      throw new Error(`chrome.storage.sync reads ${JSON.stringify(got)}`);
    }
    return `chrome.storage.sync ${JSON.stringify(got)}`;
  } finally {
    await opt.close();
  }
}

async function popupSave(page) {
  await page.bringToFront();
  await page.triggerExtensionAction(ext);
  const t = await browser.waitForTarget((x) => x.url().startsWith(`chrome-extension://${EXT_ID}/popup.html`), { timeout: 10000 });
  const pop = await t.asPage();
  await pop.waitForSelector('#btn', { visible: true });
  await pop.click('#btn');
  await pop.waitForFunction(() => /[✓✗]/.test(document.getElementById('log')?.textContent ?? ''), {
    timeout: 180000,
    polling: 250,
  });
  const log = (await pop.$eval('#log', (el) => el.textContent ?? '')).trim();
  await pop.close().catch(() => {});
  return log;
}

// Waits for the PDF and its record in the download folder and moves both into ACCEPT.
async function takeDownloads() {
  const t0 = Date.now();
  let last = '';
  let pdfStableAt = 0;
  for (;;) {
    const all = readdirSync(DL);
    const busy = all.some((f) => f.endsWith('.crdownload') || f.endsWith('.tmp'));
    const pdfs = all.filter((f) => f.endsWith('.pdf'));
    const recs = all.filter((f) => f.endsWith('.record.json'));
    const sig = all.map((f) => `${f}:${statSync(path.join(DL, f)).size}`).join('|');
    if (!busy && pdfs.length > 0 && sig === last) {
      if (recs.length > 0 || (pdfStableAt && Date.now() - pdfStableAt > 8000)) {
        for (const f of [...pdfs, ...recs]) renameSync(path.join(DL, f), path.join(ACCEPT, f));
        return { pdfs, recs };
      }
      pdfStableAt ||= Date.now();
    }
    if (Date.now() - t0 > 90000) return { pdfs, recs, timedOut: true, all };
    last = sig;
    await sleep(500);
  }
}

function readRecord(recName) {
  return JSON.parse(readFileSync(path.join(ACCEPT, recName), 'utf8'));
}

function assertPair({ pdfs, recs, timedOut, all }, position, title) {
  if (timedOut) throw new Error(`downloads not complete after 90 s: ${JSON.stringify(all)}`);
  if (pdfs.length !== 1) throw new Error(`expected 1 PDF, got ${JSON.stringify(pdfs)}`);
  const pdf = pdfs[0];
  const recName = pdf.replace(/\.pdf$/, '.record.json');
  if (!recs.includes(recName)) throw new Error(`no ${recName} beside ${pdf} (records: ${JSON.stringify(recs)})`);
  const rec = readRecord(recName);
  const pos = rec.stamp?.position ?? 'top';
  const size = statSync(path.join(ACCEPT, pdf)).size;
  if (pos !== position) throw new Error(`record says stamp.position ${pos}, expected ${position}`);
  if (rec.pdf?.file !== pdf) throw new Error(`record pdf.file ${rec.pdf?.file} != ${pdf}`);
  if (title && rec.title !== title) throw new Error(`record title "${rec.title}" != "${title}"`);
  return { pdf, size, pages: rec.pdf?.pages, rec };
}

// ---- the live page: does it run and look as before? -------------------------------------------------------------
const LOAD_ATTRS = new Set(['src', 'srcset', 'loading', 'decoding']);
function snapshotFn() {
  const els = [...document.querySelectorAll('body *')].filter((el) => !el.closest('#webpage2pdf-hud-toast'));
  return {
    els: els.map((el) => {
      // An inline style is compared by its declarations: "display:none" and "display: none;" are the same style.
      const attrs = [...el.attributes].map((a) => [a.name, a.name === 'style' ? el.style.cssText : a.value]);
      const cs = getComputedStyle(el);
      return { tag: el.tagName.toLowerCase(), attrs, layout: `${cs.display}/${cs.position}/${cs.visibility}` };
    }),
    scrollY: Math.round(window.scrollY),
    // What the user sees: the paragraph a third of the way down the viewport and its distance from the top. The scroll
    // position alone can differ when content above it changed size: the print loads lazy images.
    view: (() => {
      const ps = [...document.querySelectorAll('main > p')];
      const y = window.innerHeight / 3;
      const i = ps.findIndex((el) => el.getBoundingClientRect().bottom > y); // the line may fall between two paragraphs
      return i < 0 ? null : { p: i, top: ps[i].getBoundingClientRect().top };
    })(),
    lazyBox: Math.round(document.getElementById('lazy')?.parentElement?.getBoundingClientRect().height ?? -1),
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    print: matchMedia('print').matches,
    htmlStyle: document.documentElement.getAttribute('style') ?? '',
    bodyStyle: document.body.getAttribute('style') ?? '',
    styleTags: document.querySelectorAll('style').length,
    printEvents: (window.__printEvents ?? []).join(','),
  };
}
// Attributes that only load content (a lazy image getting its src) and an emptied style="" do not change the page.
const sigOf = (e) =>
  `${e.tag} [${e.attrs
    .filter(([n, v]) => !LOAD_ATTRS.has(n) && !(n === 'style' && v.trim() === ''))
    .map(([n, v]) => `${n}=${v}`)
    .sort()
    .join(' ')}] ${e.layout}`;
function compareSnapshots(a, b) {
  const diffs = [];
  for (const k of ['innerWidth', 'innerHeight', 'print', 'htmlStyle', 'bodyStyle', 'styleTags', 'printEvents']) {
    if (a[k] !== b[k]) diffs.push(`${k} ${JSON.stringify(a[k])} -> ${JSON.stringify(b[k])}`);
  }
  if (!a.view || !b.view || a.view.p !== b.view.p || Math.abs(a.view.top - b.view.top) > 1) {
    diffs.push(`view ${JSON.stringify(a.view)} -> ${JSON.stringify(b.view)} (scrollY ${a.scrollY} -> ${b.scrollY})`);
  }
  const count = (list) => list.reduce((m, s) => m.set(s, (m.get(s) ?? 0) + 1), new Map());
  const ca = count(a.els.map(sigOf));
  const cb = count(b.els.map(sigOf));
  for (const [s, n] of ca) if ((cb.get(s) ?? 0) < n) diffs.push(`gone or changed: ${s}`);
  for (const [s, n] of cb) if ((ca.get(s) ?? 0) < n) diffs.push(`new or changed: ${s}`);
  return diffs;
}
function heardPrintEvents() {
  const once = !window.__onceUsed;
  window.__printEvents = [];
  for (const t of ['beforeprint', 'beforeprint', 'afterprint']) window.dispatchEvent(new Event(t));
  const got = window.__printEvents.join(',');
  window.__printEvents = [];
  return { once, got };
}
async function rates(page) {
  const t0 = await page.evaluate(() => [window.__ticks, window.__frames]);
  await sleep(1000);
  const t1 = await page.evaluate(() => [window.__ticks, window.__frames]);
  return { timer: t1[0] - t0[0], frames: t1[1] - t0[1] };
}
async function liveBefore(page) {
  await page.bringToFront();
  await page.evaluate(() => window.scrollTo(0, 1500));
  const r = await rates(page);
  return { ...(await page.evaluate(snapshotFn)), rates: r };
}
let liveRuns = 0;
async function liveAfter(page, before) {
  // A hidden page (window minimized, screen locked) runs its timers once a second and no animation frames, whatever
  // the extension did, and keeps the size it had when it was hidden: wait until it is shown again, and say so
  // (F-01 run16: hidden for a few seconds right after a save, for no reason the harness could see).
  let hiddenMs = 0;
  while ((await page.evaluate(() => document.visibilityState)) !== 'visible' && hiddenMs < 30000) {
    if (hiddenMs === 0) await page.bringToFront().catch(() => {});
    await sleep(500);
    hiddenMs += 500;
  }
  const hiddenNote = hiddenMs ? ` · the page was hidden for ${hiddenMs / 1000} s before the check` : '';
  // Chrome's "started debugging this browser" bar takes some height while the debugger is attached and closes a few
  // seconds after it detaches: wait for the viewport to come back before comparing.
  for (let i = 0; i < 20 && (await page.evaluate(() => window.innerHeight)) !== before.innerHeight; i++) await sleep(500);
  const r = await rates(page);
  const after = await page.evaluate(snapshotFn);
  const problems = [];
  if (hiddenMs >= 30000) problems.push('the page stayed hidden for 30 s (window minimized or screen locked?)');
  if (r.timer < Math.min(5, before.rates.timer)) problems.push(`setInterval ran ${r.timer} times in 1 s (before: ${before.rates.timer})`);
  if (r.frames < Math.min(10, before.rates.frames)) problems.push(`requestAnimationFrame ran ${r.frames} times in 1 s (before: ${before.rates.frames})`);
  problems.push(...compareSnapshots(before, after));
  // The page's print listeners must be back, in their order and with their options: dispatch the events by hand, on
  // this page and on a fresh copy of it that was never printed.
  const control = await openPage('/live');
  const want = await control.evaluate(heardPrintEvents);
  await control.close();
  const heard = await page.evaluate(heardPrintEvents);
  // The extension gives a page's capture listeners back before its other ones (DOMDebugger.getEventListeners lists
  // them first, and extensions cannot read the page's own order): the once + capture listener now runs first.
  const order = want.got.replace('beforeprint,attr-beforeprint,once-beforeprint,', 'once-beforeprint,beforeprint,attr-beforeprint,');
  if (order === want.got) problems.push(`the control page heard [${want.got}], not the order this check expects`);
  const expected = heard.once ? order : want.got.replace('once-beforeprint,', '');
  if (heard.got !== expected) problems.push(`print listeners after the save: heard [${heard.got}], expected [${expected}]`);
  writeFileSync(path.join(OUT, `live-${++liveRuns}.txt`), `${problems.join('\n') || 'no differences'}\n`);
  if (problems.length) throw new Error(problems.slice(0, 8).join(' | ') + (problems.length > 8 ? ` (+${problems.length - 8} more)` : ''));
  return `timer ${r.timer}/s (before ${before.rates.timer}), frames ${r.frames}/s (before ${before.rates.frames}), ${after.els.length} elements as before, paragraph ${after.view.p} at ${Math.round(after.view.top)} px as before (scrollY ${before.scrollY} -> ${after.scrollY}; the lazy image's line ${before.lazyBox} -> ${after.lazyBox} px)${hiddenNote}`;
}

function pdfTextHas(pdfPath, needles) {
  const code =
    "import sys,fitz; t=''.join(p.get_text() for p in fitz.open(sys.argv[1])); " +
    "print(','.join(s for s in sys.argv[2:] if s in t) or 'CLEAN')";
  const r = spawnSync('python', ['-c', code, pdfPath, ...needles], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`python text check failed: ${(r.stderr || '').trim().split('\n').pop()}`);
  return r.stdout.trim();
}

// ---- 1: the build -------------------------------------------------------------------------------------------------
// HARD-1: the native host save mode is gone (A-01), and the service worker makes no call that does not exist there:
// URL.createObjectURL is not available in a service worker, so a branch built on it can only fail (A-02).
await check('build: no nativeMessaging, no native host or blob URL call in the service worker', () => {
  const perms = [...(manifest.permissions ?? []), ...(manifest.optional_permissions ?? [])];
  if (perms.includes('nativeMessaging')) throw new Error(`the manifest asks for nativeMessaging: ${JSON.stringify(perms)}`);
  const swFile = manifest.background?.service_worker ?? 'background.js';
  const sw = readFileSync(path.join(EXT, swFile), 'utf8');
  const calls = ['sendNativeMessage', 'createObjectURL'].filter((s) => sw.includes(s));
  if (calls.length) throw new Error(`${swFile} still calls ${calls.join(', ')}`);
  return `permissions ${JSON.stringify(perms)}; ${swFile} calls neither sendNativeMessage nor createObjectURL`;
});

// ---- 1-4: options page and popup ---------------------------------------------------------------------------------
if (ONLY === 'all' || ONLY === 'popup') {
  await check('options: filing copy on, stamp at the top', () => setOptions('top'));
  const live = await openPage('/live');
  let before = await liveBefore(live);
  await check('popup save, top: live page', async () => {
    const log = await popupSave(live);
    if (!log.includes('✓')) throw new Error(`popup log: ${log}`);
    const r = assertPair(await takeDownloads(), 'top', 'Live page');
    // Printed open: the closed <details> and the hidden tab panel. Printed as on screen: the slide hidden by its own
    // inline style (the preparation shows slides only while it scrolls, so that their images load).
    const seen = pdfTextHas(path.join(ACCEPT, r.pdf), ['recalibrated in May', 'Panel B: last week', 'Slide 2 of the photo strip']);
    if (seen !== 'recalibrated in May,Panel B: last week') throw new Error(`the PDF text holds [${seen}], expected the details and panel B, not slide 2`);
    return `${r.pdf} (${r.size} bytes, ${r.pages} pages; details and panel B printed open, slide 2 hidden as on screen)`;
  });
  await check('live page after the popup save: scripts run, layout as before', () => liveAfter(live, before));
  const printReactor = await openPage('/beforeprint');
  await check('popup save, top: page that rewrites itself on beforeprint', async () => {
    const log = await popupSave(printReactor);
    if (!log.includes('✓')) throw new Error(`popup log: ${log}`);
    const r = assertPair(await takeDownloads(), 'top', 'Before print');
    const forged = pdfTextHas(path.join(ACCEPT, r.pdf), ['FORGED-ON-BEFOREPRINT', 'elsewhere.example.test']);
    if (forged !== 'CLEAN') throw new Error(`the page's beforeprint handler reached the PDF: ${forged}`);
    const ran = await printReactor.evaluate(() => document.body.innerText.includes('elsewhere.example.test'));
    if (ran) throw new Error('the beforeprint handler ran in the live page');
    const back = await printReactor.evaluate(() => {
      window.dispatchEvent(new Event('beforeprint'));
      return document.body.innerText.includes('elsewhere.example.test');
    });
    if (!back) throw new Error('the page lost its beforeprint handler: it did not run on a beforeprint dispatched by hand');
    return `${r.pdf} (${r.size} bytes): no forged text, the handler did not run, and it is back on the page`;
  });
  await printReactor.close();
  // A print handler the extension cannot take off - here one in another script world, as another extension's content
  // script would add it - runs during the print. Then no filing copy may come out.
  const other = await openPage('/plain');
  await check('popup save, top: refused when another extension handles beforeprint', async () => {
    const s = await other.createCDPSession();
    try {
      const { frameTree } = await s.send('Page.getFrameTree');
      const { executionContextId } = await s.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'another-extension' });
      await s.send('Runtime.evaluate', {
        contextId: executionContextId,
        expression: "addEventListener('beforeprint', function () { document.body.setAttribute('data-other-extension', 'ran'); })",
      });
      const log = await popupSave(other);
      if (!log.includes('✗') || !log.includes('print handler')) throw new Error(`popup log: ${log}`);
      await sleep(3000);
      const saved = readdirSync(DL).filter((f) => f.endsWith('.pdf') || f.endsWith('.record.json'));
      if (saved.length) throw new Error(`files were saved: ${saved.join(', ')}`);
      return `refused, nothing saved: ${log.slice(-160)}`;
    } finally {
      await s.detach().catch(() => {});
    }
  });
  await other.close();
  const hostile = await openPage('/mbox-imp');
  await check('popup save, top: hostile page (margin boxes, !important)', async () => {
    const log = await popupSave(hostile);
    if (!log.includes('✓')) throw new Error(`popup log: ${log}`);
    const r = assertPair(await takeDownloads(), 'top', 'Margin boxes important');
    return `${r.pdf} (${r.size} bytes, ${r.pages} pages)`;
  });
  await check('options: stamp at the bottom', () => setOptions('bottom'));
  await check('popup save, bottom: hostile page', async () => {
    const log = await popupSave(hostile);
    if (!log.includes('✓')) throw new Error(`popup log: ${log}`);
    const r = assertPair(await takeDownloads(), 'bottom', 'Margin boxes important');
    return `${r.pdf} (${r.size} bytes, ${r.pages} pages)`;
  });
  await live.reload({ waitUntil: 'load' });
  before = await liveBefore(live);
  await check('popup save, bottom: live page', async () => {
    const log = await popupSave(live);
    if (!log.includes('✓')) throw new Error(`popup log: ${log}`);
    const r = assertPair(await takeDownloads(), 'bottom', 'Live page');
    return `${r.pdf} (${r.size} bytes, ${r.pages} pages)`;
  });
  await check('live page after the second popup save', () => liveAfter(live, before));
  // Not checked here: the context menu and the keyboard shortcut (handleContextMenuSave). Chrome's own context menu
  // cannot be clicked over CDP, and a key press sent over CDP does not reach an extension's shortcut (F-01 run16:
  // Alt+Shift+P, no download in 90 s).
  const big = await openPage('/big');
  await check('popup save, bottom: PDF over 2 MB (data: URL download)', async () => {
    const log = await popupSave(big);
    if (!log.includes('✓')) throw new Error(`popup log: ${log}`);
    const r = assertPair(await takeDownloads(), 'bottom', 'Large page');
    if (r.size <= 2 * 1024 * 1024) throw new Error(`the PDF is only ${r.size} bytes: the page did not make a PDF over 2 MB`);
    return `${r.pdf} (${r.size} bytes, ${r.pages} pages)`;
  });
  await big.close();
  // A-01: an older version could store saveMode "custom" (an absolute path through a native host). That mode is
  // removed; such a setting must read as Downloads in the options page and save there, with no native host warning.
  await check('stored "custom" save mode (removed): options show Downloads, the popup saves there', async () => {
    const opt = await extPage('options.html');
    let radios;
    try {
      await opt.evaluate(() => chrome.storage.sync.set({ saveMode: 'custom', customPath: 'C:\\webpage2pdf-e2e-nowhere' }));
      await opt.reload({ waitUntil: 'load' });
      await sleep(500);
      radios = await opt.$$eval('input[name="saveMode"]', (els) => els.map((e) => `${e.value}${e.checked ? '*' : ''}`).join(','));
    } finally {
      await opt.close();
    }
    if (radios !== 'ask,downloads*') throw new Error(`the options page shows save modes ${radios}, expected ask,downloads* (Downloads picked)`);
    const log = await popupSave(hostile);
    if (!log.includes('✓') || /native host/i.test(log)) throw new Error(`popup log: ${log}`);
    const r = assertPair(await takeDownloads(), 'bottom', 'Margin boxes important');
    return `options ${radios}; ${r.pdf} (${r.size} bytes) in Downloads, no native host warning`;
  });
  const reset = await extPage('options.html');
  await reset.evaluate(async () => {
    await chrome.storage.sync.set({ saveMode: 'downloads' });
    await chrome.storage.sync.remove('customPath');
  });
  await reset.close();
  await hostile.close();
  await live.close();
}

// ---- 5: Agent Bridge with the MCP server ------------------------------------------------------------------------
class Mcp {
  constructor(child) {
    this.child = child;
    this.next = 1;
    this.pending = new Map();
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        const done = this.pending.get(msg.id);
        if (done) {
          this.pending.delete(msg.id);
          done(msg);
        }
      }
    });
  }
  request(method, params, timeoutMs = 240000) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no answer in ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, (m) => {
        clearTimeout(timer);
        if (m.error) reject(new Error(`${method}: ${m.error.message}`));
        else resolve(m.result);
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  notify(method) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  }
  async tool(name, args) {
    const r = await this.request('tools/call', { name, arguments: args });
    return { text: (r.content ?? []).map((c) => c.text ?? '').join('\n'), isError: r.isError === true };
  }
}
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = createNetServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const lineOf = (text, key) => (text.split('\n').find((l) => l.startsWith(`${key}: `)) ?? '').slice(key.length + 2).trim();

let server = null;
if (ONLY === 'all' || ONLY === 'bridge') {
  let mcp = null;
  await check('bridge: server paired with the extension key, extension connected', async () => {
    const opt = await extPage('options.html');
    const key = await opt.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'WEBPAGE2PDF_BRIDGE_KEY', renew: false }))?.key ?? null);
    if (!key) {
      await opt.close();
      throw new Error('the extension gave no bridge key');
    }
    const port = await freePort();
    const log = openSync(path.join(OUT, 'server.log'), 'w');
    server = spawn(process.execPath, [SERVER], {
      env: {
        ...process.env,
        WEBPAGE2PDF_BRIDGE_KEY: key,
        WEBPAGE2PDF_BRIDGE_ORIGINS: `chrome-extension://${EXT_ID}`,
        WEBPAGE2PDF_BRIDGE_PORT: String(port),
        WEBPAGE2PDF_CHROME_PATH: CHROME,
      },
      stdio: ['pipe', 'pipe', log],
    });
    closeSync(log);
    mcp = new Mcp(server);
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'extension-filing-e2e', version: '1' } });
    mcp.notify('notifications/initialized');
    // The port is read when the service worker starts: store it, switch the bridge on, stop the worker and wake it
    // with a message (Chrome's "test service worker termination with Puppeteer" recipe). chrome.runtime.reload()
    // unloads an extension installed over CDP and does not load it back (F-01: ERR_BLOCKED_BY_CLIENT afterwards).
    await opt.evaluate((p) => chrome.storage.local.set({ agentBridgePort: p, agentBridge: true }), port);
    const swTarget = await browser.waitForTarget(
      (x) => x.type() === 'service_worker' && x.url().startsWith(`chrome-extension://${EXT_ID}/`),
      { timeout: 10000 },
    );
    const timeline = path.join(OUT, 'bridge-connect.txt');
    await stopWorkerConsole();
    const t0 = Date.now();
    await (await swTarget.worker())?.close();
    const swRunning = () =>
      browser.targets().some((x) => x.type() === 'service_worker' && x.url().startsWith(`chrome-extension://${EXT_ID}/`));
    while (swRunning() && Date.now() - t0 < 10000) await sleep(100);
    appendFileSync(timeline, `worker stopped: ${!swRunning()} after ${Date.now() - t0} ms
`);
    const woke = await opt
      .evaluate(async () => JSON.stringify(await chrome.runtime.sendMessage({ type: 'WEBPAGE2PDF_BRIDGE_STATUS_QUERY' })))
      .catch((e) => `failed: ${e.message}`);
    appendFileSync(timeline, `wake message answered after ${Date.now() - t0} ms: ${woke}
`);
    await opt.close().catch(() => {});
    for (let i = 0; i < 180; i++) {
      await sleep(500);
      if (i % 10 === 0) appendFileSync(timeline, `t=${i / 2} s: extension service worker running: ${swRunning()}
`);
      const s = await mcp.tool('webpage2pdf_status', {});
      if (/extension_connected: yes/.test(s.text)) {
        await captureWorkerConsole(); // the restart started a new service worker
        return `port ${port}, connected after ${(i + 1) * 0.5} s`;
      }
    }
    const st = await extPage('options.html');
    const why = await st.evaluate(async () => JSON.stringify(await chrome.runtime.sendMessage({ type: 'WEBPAGE2PDF_BRIDGE_STATUS_QUERY' }))).catch((e) => `status query failed: ${e.message}`);
    const stored = await st.evaluate(async () => JSON.stringify(await chrome.storage.local.get(['agentBridge', 'agentBridgePort']))).catch(() => '?');
    await st.close().catch(() => {});
    await captureWorkerConsole();
    throw new Error(`not connected after 90 s: the extension reports ${why}, storage ${stored} (server log: ${path.join(OUT, 'server.log')})`);
  });

  const bridgeCase = async (args, via, position) => {
    if (!mcp) throw new Error('no server');
    const r = await mcp.tool('webpage_to_pdf', { ...args, filing_copy: true, output_path: `${ACCEPT}${path.sep}` });
    const first = r.text.split('\n')[0];
    if (r.isError || !/^Saved filing copy/.test(first)) throw new Error(first);
    const got = { via: lineOf(r.text, 'via'), position: lineOf(r.text, 'stamp_position') };
    if (got.via !== via || got.position !== position) throw new Error(`${first} · via ${got.via} · stamp_position ${got.position}`);
    const pdf = lineOf(r.text, 'file_path');
    const rec = lineOf(r.text, 'record_path');
    if (!existsSync(pdf) || !existsSync(rec)) throw new Error(`missing file: ${pdf} or ${rec}`);
    return { pdf, rec, first, title: lineOf(r.text, 'title') };
  };
  await check(`bridge url mode, top: ${REAL_URL}`, async () => {
    const r = await bridgeCase({ url: REAL_URL }, 'extension-url', 'top');
    return `${path.basename(r.pdf)} · title "${r.title}" · ${r.first}`;
  });
  await check(`bridge url mode, bottom: ${REAL_URL}`, async () => {
    const r = await bridgeCase({ url: REAL_URL, filing_stamp_position: 'bottom' }, 'extension-url', 'bottom');
    return `${path.basename(r.pdf)} · title "${r.title}" · ${r.first}`;
  });
  const live = await openPage('/live');
  const before = await liveBefore(live);
  await check('bridge active_tab, top: live page', async () => {
    const r = await bridgeCase({ active_tab: true }, 'extension-active-tab', 'top');
    const hit = pdfTextHas(r.pdf, ['webpage2pdf: ', 'captured for AI agent']);
    if (hit !== 'CLEAN') throw new Error(`the PDF shows the extension's toast: ${hit}`);
    return `${path.basename(r.pdf)} · no toast text in the PDF · ${r.first}`;
  });
  await check('live page after the active_tab print', () => liveAfter(live, before));
  // An AI agent usually asks while the user is in another program, so Chrome's window is covered or minimized and its
  // pages are hidden. Minimize the window for the save, then bring it back and compare the page with what it was.
  const before2 = await liveBefore(live);
  const cdp = await live.createCDPSession();
  const { windowId } = await cdp.send('Browser.getWindowForTarget');
  const setWindow = (windowState) => cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState } });
  const minimizedSave = async () => {
    await setWindow('minimized');
    try {
      const hidden = await live.evaluate(() => document.visibilityState);
      if (hidden !== 'hidden') throw new Error(`the minimized window's page is ${hidden}, not hidden`);
      const r = await bridgeCase({ active_tab: true }, 'extension-active-tab', 'top');
      return `${path.basename(r.pdf)} · the page was hidden during the save · ${r.first}`;
    } finally {
      await setWindow('normal');
      await live.bringToFront();
    }
  };
  await check('bridge active_tab, top, window minimized: live page', minimizedSave);
  await check('live page after the save from a minimized window', () => liveAfter(live, before2));
  // A page can switch Chrome's scroll anchoring off (overflow-anchor: none); then nothing but the extension's own
  // restore brings the view back once the window is shown again.
  await live.evaluate(() => { document.documentElement.style.overflowAnchor = 'none'; });
  const before3 = await liveBefore(live);
  await check('bridge active_tab, window minimized, page without scroll anchoring', minimizedSave);
  await check('live page without scroll anchoring after the save from a minimized window', () => liveAfter(live, before3));
  await cdp.detach().catch(() => {});
  await live.close();
  const hostile = await openPage('/mbox-imp');
  await check('bridge active_tab, bottom: hostile page', async () => {
    const r = await bridgeCase({ active_tab: true, filing_stamp_position: 'bottom' }, 'extension-active-tab', 'bottom');
    return `${path.basename(r.pdf)} · ${r.first}`;
  });
  await hostile.close();
}

// ---- 6: read every saved pair back -----------------------------------------------------------------------------
await check('readback of every saved pair (filing_copy_readback.py)', async () => {
  const pairs = readdirSync(ACCEPT).filter((f) => f.endsWith('.pdf')).length;
  if (pairs === 0) throw new Error('nothing was saved');
  const r = spawnSync('python', [path.join(REPO, 'mcp', 'scripts', 'filing_copy_readback.py'), ACCEPT], { encoding: 'utf8' });
  writeFileSync(path.join(OUT, 'readback.txt'), `${r.stdout ?? ''}${r.stderr ?? ''}`);
  const lines = (r.stdout ?? '').trim().split('\n');
  const verdict = lines.at(-1)?.trim() ?? '';
  if (verdict !== 'VERDICT: OK') {
    const fails = lines.filter((l) => /FAIL/.test(l)).slice(0, 4).join(' | ');
    throw new Error(`${verdict || 'no verdict'} · ${fails || (r.stderr ?? '').trim().split('\n').pop()}`);
  }
  return `${pairs} PDF(s): ${verdict}`;
});

// ---- done ---------------------------------------------------------------------------------------------------------
server?.kill();
await browser.close();
http.close();
if (!flag('keep-profile')) rmSync(PROFILE, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
writeFileSync(path.join(OUT, 'results.json'), `${JSON.stringify({ extension: manifest.version, extId: EXT_ID, results }, null, 2)}\n`);
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
console.log(failed ? 'VERDICT: FAIL' : 'VERDICT: OK');
process.exit(failed ? 1 : 0);
