// The extension prints the user's own live tab, so everything the print preparation changes there has to be put back
// afterwards (F-01: the first real-browser run found hidden tab panels left open, a slide's own inline display:none
// wiped and <noscript> image copies left in the page). These tests run the shared preparation scripts in a real
// Chrome page, in the order the extension and the server run them, and compare every element with the page as it was.
// Page code is passed as strings: this package is type-checked without the DOM library.
import puppeteer, { type Browser, type Page } from 'puppeteer-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findLocalChromeExecutable } from '../src/engine/headless.js';
import {
  SCRIPT_EXPAND_HIDDEN,
  SCRIPT_FORCE_LAZY,
  SCRIPT_PRELOAD_BG,
  SCRIPT_RESTORE_AFTER_PRINT,
  SCRIPT_RESTORE_SLIDERS,
} from '../src/engine/pdf-scripts.js';

const chromePath = findLocalChromeExecutable();

const GIF_A = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
const GIF_B = 'data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACw=';
const PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Restore</title>
<style>.swiper-slide.off { display: none }</style></head><body>
<details id="det"><summary>Notes</summary><p>Recalibrated in May.</p></details>
<div role="tabpanel" id="panelA">Panel A</div>
<div role="tabpanel" id="panelB" hidden aria-hidden="true">Panel B</div>
<div role="tabpanel" id="panelC" aria-hidden="true" style="color: rgb(1, 2, 3); display: none">Panel C</div>
<div class="owl-item" id="owl2" style="display: none; color: red">Owl slide 2</div>
<div class="swiper-slide off" id="sw2">Swiper slide 2</div>
<div class="carousel-item" id="bs2" style="opacity: 0.5 !important">Bootstrap item 2</div>
<div class="tn-atom" id="bg1" data-original="/img/bg.png"></div>
<p><img id="lazy" data-src="${GIF_A}" alt="lazy"><noscript><img src="${GIF_B}" alt="fallback"></noscript></p>
</body></html>`;

/** Every element under <body>: its attributes and its inline declarations. Loading attributes (src, srcset, loading,
 * decoding) are left out: making lazy images load is the point of the preparation, and it is harmless to keep. */
const SNAPSHOT = `(function () {
  var skip = { style: 1, src: 1, srcset: 1, loading: 1, decoding: 1 };
  return Array.prototype.map.call(document.querySelectorAll('body *'), function (el) {
    var attrs = {};
    for (var i = 0; i < el.attributes.length; i++) {
      var a = el.attributes[i];
      if (!skip[a.name]) attrs[a.name] = a.value;
    }
    var style = {};
    for (var j = 0; j < el.style.length; j++) {
      var p = el.style[j];
      style[p] = el.style.getPropertyValue(p) + (el.style.getPropertyPriority(p) ? ' !important' : '');
    }
    return { tag: el.tagName.toLowerCase(), id: el.id, attrs: attrs, style: style };
  });
})()`;

const shown = (page: Page, id: string) =>
  page.evaluate(`getComputedStyle(document.getElementById(${JSON.stringify(id)})).display !== 'none'`);

describe.skipIf(!chromePath)('the print preparation puts the live page back (shared engine)', () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await puppeteer.launch({
      executablePath: chromePath!,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
  }, 60_000);

  afterAll(async () => {
    await browser?.close().catch(() => undefined);
  });

  async function freshPage(): Promise<Page> {
    const page = await browser.newPage();
    await page.setContent(PAGE, { waitUntil: 'load' });
    return page;
  }

  it('prints details and tab panels open and slides as on screen, then leaves every element as it was', async () => {
    const p = await freshPage();
    const before = await p.evaluate(SNAPSHOT);
    await p.evaluate(SCRIPT_FORCE_LAZY);
    // The lazy CSS background and the <noscript> image are made to load for the print.
    expect(await p.evaluate(`document.getElementById('bg1').style.backgroundImage`)).toContain('/img/bg.png');
    await p.evaluate(SCRIPT_PRELOAD_BG);
    await p.evaluate(SCRIPT_EXPAND_HIDDEN);
    // While the page is scrolled for lazy images, the hidden slides and panels are shown.
    expect(await shown(p, 'owl2')).toBe(true);
    expect(await shown(p, 'sw2')).toBe(true);
    await p.evaluate(SCRIPT_RESTORE_SLIDERS);

    // What is printed: the details and the tab panels open, every slide back to how the page shows it.
    expect(await p.evaluate(`document.getElementById('det').open`)).toBe(true);
    expect(await shown(p, 'panelB')).toBe(true);
    expect(await shown(p, 'panelC')).toBe(true);
    expect(await shown(p, 'owl2')).toBe(false);
    expect(await shown(p, 'sw2')).toBe(false);
    expect(await p.evaluate(`document.querySelectorAll('img[data-w2p-noscript]').length`)).toBe(1);

    await p.evaluate(SCRIPT_RESTORE_AFTER_PRINT);
    const after = await p.evaluate(SNAPSHOT);
    expect(after).toEqual(before);
    expect(await p.evaluate(`[window.__w2pUnhideUndo, window.__w2pLazyUndo, window.__w2pBgImgs, window.__w2pBgSeen].every(function (v) { return v === undefined; })`)).toBe(true);
    await p.close();
  });

  it('keeps a change the page itself made while the preparation ran', async () => {
    const p = await freshPage();
    await p.evaluate(SCRIPT_FORCE_LAZY);
    await p.evaluate(SCRIPT_EXPAND_HIDDEN);
    // The page's own widgets act in the meantime: the tab script hides panel B again, the carousel shows slide 2.
    await p.evaluate(`document.getElementById('panelB').hidden = true; document.getElementById('owl2').style.display = 'block'`);
    await p.evaluate(SCRIPT_RESTORE_SLIDERS);
    await p.evaluate(SCRIPT_RESTORE_AFTER_PRINT);
    const state = await p.evaluate(`({
      panelBHidden: document.getElementById('panelB').hidden,
      panelBAria: document.getElementById('panelB').getAttribute('aria-hidden'),
      owl2Display: document.getElementById('owl2').style.display,
      markers: document.querySelectorAll('[data-w2p-unhidden], [data-w2p-opened], [data-w2p-noscript]').length,
    })`);
    expect(state).toEqual({ panelBHidden: true, panelBAria: 'true', owl2Display: 'block', markers: 0 });
    await p.close();
  });
});
