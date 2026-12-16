// Shared 1920px Desktop PDF pre-print, overflow-containment, verification, and math helpers.
// Used identically by the Chrome Extension (WXT/Vite) and the MCP Server / CLI (Node + puppeteer-core).
// All injected SCRIPT_* strings are plain ES5/ES6 JavaScript (no TypeScript syntax) so they execute safely via CDP Runtime.evaluate.

export type PaperFormat = 'a4' | 'letter';

export interface PdfPrintConfig {
  paper?: PaperFormat;
  landscape?: boolean;
  viewportWidth?: number;
  printBackground?: boolean;
  displayHeaderFooter?: boolean;
  sourceUrl?: string;
}

export interface ComputedPdfPrintParams {
  paper: PaperFormat;
  landscape: boolean;
  viewportWidth: number;
  paperWidth: number;
  paperHeight: number;
  scale: number;
  printToPdfParams: Record<string, unknown>;
}

export interface PdfVerification {
  ok: boolean;
  sizeBytes: number;
  pageCount: number;
  reason?: string;
}

export const SCRIPT_FORCE_LAZY = `(function(){
  try {
    document.querySelectorAll('img[loading="lazy"]').forEach(function(i){i.loading='eager';i.decoding='sync';});
    document.querySelectorAll('[loading="lazy"]').forEach(function(el){try{el.loading='eager';}catch(e){}});
    document.querySelectorAll('img[data-src], img[data-lazy-src], img[data-original], img[data-lazy], img[data-delayed-url]').forEach(function(img){
      var ds=(img.getAttribute('data-src')||img.getAttribute('data-lazy-src')||img.getAttribute('data-original')||img.getAttribute('data-lazy')||img.getAttribute('data-delayed-url')||'').trim();
      if(ds && !img.src) img.src=ds;
      if(ds && img.src!==ds) { try{img.src=ds;}catch(e){} }
      var dss=img.getAttribute('data-srcset')||img.getAttribute('data-lazy-srcset');
      if(dss) img.srcset=dss;
    });
    // Non-<img> lazy CSS backgrounds (e.g. Tilda .t-bgimg/.tn-atom[data-original], Elementor [data-bg])
    window.__w2pBgImgs = window.__w2pBgImgs || [];
    window.__w2pBgSeen = window.__w2pBgSeen || {};
    document.querySelectorAll('[data-bg]:not(img), [data-bg-src]:not(img), [data-background-image]:not(img), [data-lazy-bg]:not(img), [data-original]:not(img)').forEach(function(el){
      var explicitBg=(el.getAttribute('data-bg')||el.getAttribute('data-bg-src')||el.getAttribute('data-background-image')||el.getAttribute('data-lazy-bg')||'').trim();
      var origBg=(el.getAttribute('data-original')||'').trim();
      var val=explicitBg||origBg;
      if(!val || !/^(https?:\\/\\/|\\/\\/|\\/|\\.)/i.test(val) || val.startsWith('data:') || val.startsWith('blob:')) return;
      if(!explicitBg && origBg){
        var isBgEl=el.classList.contains('t-bgimg') || el.classList.contains('tn-atom');
        if(!isBgEl){
          try{ if(getComputedStyle(el).backgroundImage!=='none') isBgEl=true; }catch(e){}
        }
        if(!isBgEl && /\\.(jpe?g|png|webp|gif|svg|avif|bmp)(\\?|#|$)/i.test(val)) isBgEl=true;
        if(!isBgEl) return;
      }
      var safeVal=val.replace(/["\\\\]/g, '\\\\$&');
      // Recorded so that SCRIPT_RESTORE_AFTER_PRINT can put the element's own inline value back.
      var bgUndo={ el: el, hadStyle: el.hasAttribute('style'), oldValue: el.style.getPropertyValue('background-image'), oldPriority: el.style.getPropertyPriority('background-image') };
      el.style.setProperty('background-image', 'url("' + safeVal + '")', 'important');
      bgUndo.value=el.style.getPropertyValue('background-image');
      (window.__w2pLazyUndo = window.__w2pLazyUndo || []).push(bgUndo);
      if(!window.__w2pBgSeen[val] && window.__w2pBgImgs.length < 250){
        window.__w2pBgSeen[val]=1;
        var bgImg=new Image();
        bgImg.src=val;
        window.__w2pBgImgs.push(bgImg);
      }
    });
    document.querySelectorAll('source[data-srcset]').forEach(function(s){
      var ds=s.getAttribute('data-srcset'); if(ds) s.setAttribute('srcset', ds);
    });
    document.querySelectorAll('video[data-poster]').forEach(function(v){
      var p=v.getAttribute('data-poster'); if(p) v.poster=p;
    });
    document.querySelectorAll('noscript').forEach(function(ns){
      var temp=document.createElement('div'); temp.innerHTML=ns.textContent||'';
      var imgs=temp.querySelectorAll('img');
      imgs.forEach(function(img){
        var existing=ns.parentElement?ns.parentElement.querySelector('img[data-src="'+img.src+'"]'):null;
        if(!existing&&img.src&&ns.parentElement) {
          var clone=img.cloneNode(true);
          clone.setAttribute('data-w2p-noscript','1');
          ns.parentElement.insertBefore(clone, ns);
        }
      });
    });
    document.querySelectorAll('img').forEach(function(img){
      try{ if(!img.complete || img.naturalWidth===0){ var s=img.src; img.src=''; img.src=s; } }catch(e){}
    });
  } catch(e){}
  return true;
})()`;

export const SCRIPT_PRELOAD_BG = `(function(){
  try {
    window.__w2pBgImgs = window.__w2pBgImgs || [];
    window.__w2pBgSeen = window.__w2pBgSeen || {};
    var count=0;
    var all=document.querySelectorAll('*');
    var max=Math.min(all.length, 5000);
    for(var i=0; i<max; i++){
      var style;
      try{ style=getComputedStyle(all[i]); }catch(e){ continue; }
      var bg=style.backgroundImage;
      if(!bg || bg==='none') continue;
      var matches=bg.match(/url\\(['"]?([^'"\\)\\s]+)['"]?\\)/g);
      if(!matches) continue;
      for(var j=0; j<matches.length; j++){
        var src=matches[j].replace(/url\\(['"]?/,'').replace(/['"]?\\)/,'');
        if(src && !window.__w2pBgSeen[src] && !src.startsWith('data:') && !src.startsWith('blob:')){
          window.__w2pBgSeen[src]=1;
          if(window.__w2pBgImgs.length < 250){
            count++;
            var img=new Image(); img.src=src;
            window.__w2pBgImgs.push(img);
          }
        }
      }
    }
    console.log('[w2p] preloaded '+count+' CSS background images');
  } catch(e){}
  return true;
})()`;

export const SCRIPT_EXPAND_HIDDEN = `(function(){
  try {
    // Every change is recorded in window.__w2pUnhideUndo so that it can be put back exactly: slides before the print
    // (SCRIPT_RESTORE_SLIDERS), tab panels after it (SCRIPT_RESTORE_AFTER_PRINT). One rule changes an element at most.
    var undo = window.__w2pUnhideUndo = window.__w2pUnhideUndo || [];
    function claim(el, group){
      if(el.hasAttribute('data-w2p-unhidden')) return false;
      undo.push({ el: el, group: group, kind: 'claim', hadStyle: el.hasAttribute('style') });
      el.setAttribute('data-w2p-unhidden','1');
      return true;
    }
    function setProp(el, group, prop, val){
      var u = { el: el, group: group, kind: 'style', name: prop, oldValue: el.style.getPropertyValue(prop), oldPriority: el.style.getPropertyPriority(prop) };
      el.style.setProperty(prop, val, 'important');
      u.value = el.style.getPropertyValue(prop);
      undo.push(u);
    }
    function setAttr(el, group, name, val){
      undo.push({ el: el, group: group, kind: 'attr', name: name, old: el.getAttribute(name), value: val });
      if(val === null) el.removeAttribute(name); else el.setAttribute(name, val);
    }
    // Swiper slides
    document.querySelectorAll('.swiper-slide').forEach(function(s){
      if((getComputedStyle(s).display==='none' || getComputedStyle(s).visibility==='hidden') && claim(s, 'slide')){
        setProp(s, 'slide', 'visibility', 'visible');
        setProp(s, 'slide', 'display', 'block');
      }
    });
    // Slick slides
    document.querySelectorAll('.slick-slide[aria-hidden="true"]').forEach(function(s){
      if(claim(s, 'slide')) setProp(s, 'slide', 'visibility', 'visible');
    });
    // Bootstrap carousel items
    document.querySelectorAll('.carousel-item:not(.active)').forEach(function(s){
      if(!claim(s, 'slide')) return;
      setProp(s, 'slide', 'display', 'block');
      setProp(s, 'slide', 'position', 'absolute');
      setProp(s, 'slide', 'visibility', 'visible');
      setProp(s, 'slide', 'opacity', '0');
    });
    // Owl carousel
    document.querySelectorAll('.owl-item').forEach(function(s){
      if(getComputedStyle(s).display==='none' && claim(s, 'slide')) setProp(s, 'slide', 'display', 'block');
    });
    // Flickity
    document.querySelectorAll('.flickity-slider .slide, .flickity-cell').forEach(function(s){
      if(getComputedStyle(s).display==='none' && claim(s, 'slide')) setProp(s, 'slide', 'display', 'block');
    });
    // Splide
    document.querySelectorAll('.splide__slide').forEach(function(s){
      if(getComputedStyle(s).visibility==='hidden' && claim(s, 'slide')) setProp(s, 'slide', 'visibility', 'visible');
    });
    // Generic tab panels: printed open, like closed <details>
    document.querySelectorAll('[role="tabpanel"][hidden], [role="tabpanel"][aria-hidden="true"]').forEach(function(s){
      if(!claim(s, 'panel')) return;
      setAttr(s, 'panel', 'hidden', null);
      setAttr(s, 'panel', 'aria-hidden', 'false');
      setProp(s, 'panel', 'display', 'block');
    });
    // details/summary — expand all
    document.querySelectorAll('details:not([open])').forEach(function(d){
      d.setAttribute('open','');
      d.setAttribute('data-w2p-opened','1');
    });
    // Force-load images in now-visible elements
    document.querySelectorAll('[data-w2p-unhidden] img, [data-w2p-opened] img').forEach(function(img){
      var ds=img.getAttribute('data-src')||img.getAttribute('data-lazy-src')||img.getAttribute('data-lazy')||'';
      if(ds && (!img.src || img.src==='about:blank')) img.src=ds;
      if(!img.complete){ var s=img.src; img.src=''; img.src=s; }
    });
    var unhidden=document.querySelectorAll('[data-w2p-unhidden]').length;
    var opened=document.querySelectorAll('[data-w2p-opened]').length;
    console.log('[w2p] expanded: '+unhidden+' slider items, '+opened+' details');
  } catch(e){}
  return true;
})()`;

/** Replays window.__w2pUnhideUndo backwards for one group ('slide', 'panel') or for all (null). A value the page itself
 * changed after SCRIPT_EXPAND_HIDDEN is left as the page set it. */
const RESTORE_UNHIDDEN_FN = `function w2pRestoreUnhidden(group){
  var undo = window.__w2pUnhideUndo || [];
  var keep = [];
  for (var i = undo.length - 1; i >= 0; i--) {
    var u = undo[i];
    if (group && u.group !== group) { keep.unshift(u); continue; }
    try {
      var el = u.el;
      if (u.kind === 'style') {
        if (el.style.getPropertyValue(u.name) === u.value && el.style.getPropertyPriority(u.name) === 'important') {
          if (u.oldValue) el.style.setProperty(u.name, u.oldValue, u.oldPriority); else el.style.removeProperty(u.name);
        }
      } else if (u.kind === 'attr') {
        if (el.getAttribute(u.name) === u.value) {
          if (u.old === null) el.removeAttribute(u.name); else el.setAttribute(u.name, u.old);
        }
      } else {
        el.removeAttribute('data-w2p-unhidden');
        if (!u.hadStyle && el.style.length === 0) el.removeAttribute('style');
      }
    } catch(e){}
  }
  if (keep.length) window.__w2pUnhideUndo = keep; else delete window.__w2pUnhideUndo;
}`;

/** Before the print: slides go back to how the page shows them (only the active one). */
export const SCRIPT_RESTORE_SLIDERS = `(function(){
  ${RESTORE_UNHIDDEN_FN}
  try { w2pRestoreUnhidden('slide'); } catch(e){}
  return true;
})()`;

/** After the print (and on failure): everything else the preparation changed in the page goes back - tab panels,
 * <details>, the <noscript> image copies, lazy CSS backgrounds - so the user's live tab is left as it was. Images
 * that were made to load stay loaded. */
export const SCRIPT_RESTORE_AFTER_PRINT = `(function(){
  ${RESTORE_UNHIDDEN_FN}
  try { w2pRestoreUnhidden(null); } catch(e){}
  try {
    document.querySelectorAll('[data-w2p-opened]').forEach(function(d){
      d.removeAttribute('open');
      d.removeAttribute('data-w2p-opened');
    });
  } catch(e){}
  try {
    document.querySelectorAll('img[data-w2p-noscript]').forEach(function(img){ img.remove(); });
  } catch(e){}
  try {
    var bg = window.__w2pLazyUndo || [];
    for (var i = bg.length - 1; i >= 0; i--) {
      var u = bg[i];
      if (u.el.style.getPropertyValue('background-image') !== u.value || u.el.style.getPropertyPriority('background-image') !== 'important') continue;
      if (u.oldValue) u.el.style.setProperty('background-image', u.oldValue, u.oldPriority); else u.el.style.removeProperty('background-image');
      if (!u.hadStyle && u.el.style.length === 0) u.el.removeAttribute('style');
    }
  } catch(e){}
  delete window.__w2pLazyUndo;
  delete window.__w2pBgImgs;
  delete window.__w2pBgSeen;
  return true;
})()`;

export const SCRIPT_SCROLL_STAGED = `new Promise(function(resolve){
  var h=Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
  var steps=10; var i=0;
  function step(){
    if(i>steps){ window.scrollTo(0,0); resolve(true); return; }
    window.scrollTo(0, Math.round(h*i/steps));
    window.dispatchEvent(new Event('scroll'));
    i++;
    setTimeout(step, 150);
  }
  step();
})`;

export const SCRIPT_SCROLL_BOUNCE = `new Promise(function(resolve){
  var h=Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
  window.scrollTo(0,h);
  setTimeout(function(){ window.scrollTo(0,0); resolve(true); }, 400);
})`;

export const SCRIPT_POLL_IMAGES = `new Promise(function(resolve){
  var deadline=Date.now()+8000;
  function check(){
    var imgs=Array.from(document.images);
    var bgImgs=Array.isArray(window.__w2pBgImgs) ? window.__w2pBgImgs : [];
    var pendingDoc=imgs.filter(function(i){return !i.complete || i.naturalWidth===0;});
    var pendingBg=bgImgs.filter(function(i){return !i.complete;});
    var pendingCount=pendingDoc.length + pendingBg.length;
    if(pendingCount===0 || Date.now()>deadline) resolve(pendingCount);
    else setTimeout(check, 200);
  }
  check();
})`;

// Ensures hidden background tabs still fire requestAnimationFrame callbacks so rAF-gated SPAs render cleanly.
export const SCRIPT_INSTALL_RAF_SHIM = `(function(){
  try {
    if (window.__w2pOrigRAF) return true;
    var origRAF = window.requestAnimationFrame.bind(window);
    var origCAF = window.cancelAnimationFrame.bind(window);
    window.__w2pOrigRAF = origRAF;
    window.__w2pOrigCAF = origCAF;
    var timerIds = {};
    var nextId = 100000;
    window.requestAnimationFrame = function(cb) {
      if (!document.hidden) return origRAF(cb);
      var id = ++nextId;
      var t = setTimeout(function() {
        delete timerIds[id];
        try { cb(performance.now()); } catch(e){}
      }, 16);
      timerIds[id] = t;
      return id;
    };
    window.cancelAnimationFrame = function(id) {
      if (timerIds[id] !== undefined) {
        clearTimeout(timerIds[id]);
        delete timerIds[id];
        return;
      }
      return origCAF(id);
    };
  } catch(e){}
  return true;
})()`;

export const SCRIPT_REMOVE_RAF_SHIM = `(function(){
  try {
    if (window.__w2pOrigRAF) {
      window.requestAnimationFrame = window.__w2pOrigRAF;
      delete window.__w2pOrigRAF;
    }
    if (window.__w2pOrigCAF) {
      window.cancelAnimationFrame = window.__w2pOrigCAF;
      delete window.__w2pOrigCAF;
    }
  } catch(e){}
  return true;
})()`;

export const SCRIPT_PREPARE_PRINT_LAYOUT = `(function(){
  try {
    var undo = window.__w2pStyleUndo = [];
    var savedKeys = new WeakMap();
    function setStyle(el, prop, val, prio) {
      var map = savedKeys.get(el);
      if (!map) { map = {}; savedKeys.set(el, map); }
      if (!(prop in map)) {
        map[prop] = true;
        undo.push([el, prop, el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop)]);
      }
      el.style.setProperty(prop, val, prio || 'important');
    }

    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var toast = document.getElementById('webpage2pdf-hud-toast');
    if (toast) setStyle(toast, 'display', 'none', 'important');

    var all = document.querySelectorAll('*');
    var max = Math.min(all.length, 15000);

    // Pass 1: Classify fixed/sticky elements before mutating (avoids layout thrashing)
    var toHideFixed = [];
    var toUnstickFixed = [];
    var toUnstickSticky = [];
    for (var i = 0; i < max; i++) {
      var el = all[i];
      if (el === toast) continue;
      var style;
      try { style = window.getComputedStyle(el); } catch(e) { continue; }
      if (style.position === 'fixed') {
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
        var r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        if (r.left >= vw - 1 || r.right <= 1 || r.top >= vh - 1 || r.bottom <= 1) {
          toHideFixed.push(el);
        } else if (r.top > vh * 0.55 && r.height < vh * 0.4) {
          toHideFixed.push(el);
        } else {
          toUnstickFixed.push(el);
        }
      } else if (style.position === 'sticky') {
        toUnstickSticky.push(el);
      }
    }
    for (var a = 0; a < toHideFixed.length; a++) setStyle(toHideFixed[a], 'display', 'none', 'important');
    for (var b = 0; b < toUnstickFixed.length; b++) setStyle(toUnstickFixed[b], 'position', 'absolute', 'important');
    for (var c = 0; c < toUnstickSticky.length; c++) setStyle(toUnstickSticky[c], 'position', 'relative', 'important');

    // Pass 2a: Detect clipping containers whose position:absolute descendants have untransformed layout left > vw
    var preTransformOverflow = new Set();
    for (var pIdx = 0; pIdx < max; pIdx++) {
      var elAbs = all[pIdx];
      if (elAbs === toast || elAbs === document.documentElement || elAbs === document.body) continue;
      var csAbs;
      try { csAbs = window.getComputedStyle(elAbs); } catch(e) { continue; }
      if (csAbs.position !== 'absolute' || csAbs.display === 'none') continue;
      var lx = 0;
      var cur = elAbs;
      var hops = 0;
      while (cur && hops < 30) {
        lx += (cur.offsetLeft || 0);
        cur = cur.offsetParent;
        hops++;
      }
      if (lx > vw + 2) {
        var anc = elAbs.offsetParent;
        var ancHops = 0;
        while (anc && anc !== document.body && anc !== document.documentElement && ancHops < 30) {
          var ancCs;
          try { ancCs = window.getComputedStyle(anc); } catch(e) { break; }
          var aox = ancCs.overflowX;
          if (aox === 'hidden' || aox === 'clip' || aox === 'auto' || aox === 'scroll') {
            preTransformOverflow.add(anc);
            break;
          }
          anc = anc.parentElement;
          ancHops++;
        }
      }
    }

    // Pass 2: Contain horizontal overflow in clipping containers so Blink printingMaximumShrinkFactor (1.5x) does not trigger
    var toContain = [];
    var containedSet = new Set();
    for (var j = 0; j < max; j++) {
      var el2 = all[j];
      if (el2 === document.documentElement || el2 === document.body) continue;
      var cs2;
      try { cs2 = window.getComputedStyle(el2); } catch(e) { continue; }
      if (cs2.display === 'none') continue;
      var ox = cs2.overflowX;
      var clipsX = (ox === 'hidden' || ox === 'clip' || ox === 'auto' || ox === 'scroll');
      if (!clipsX) continue;
      var hasPreTransform = preTransformOverflow.has(el2);
      var hasScrollOverflow = el2.scrollWidth > el2.clientWidth + 2;
      if (hasScrollOverflow || hasPreTransform) {
        var rect2 = el2.getBoundingClientRect();
        if (rect2.width > 0 && rect2.height > 0 && rect2.width <= vw + 2 && (hasPreTransform || rect2.left + el2.scrollWidth > vw + 2 || el2.scrollWidth > vw + 2)) {
          var curContain = (cs2.contain || '').trim();
          var nextContain = 'size';
          if (curContain && curContain !== 'none') {
            var parts = curContain.split(/\\s+/);
            var hasSize = false;
            for (var k = 0; k < parts.length; k++) {
              if (parts[k] === 'inline-size') parts[k] = 'size';
              if (parts[k] === 'size') hasSize = true;
            }
            if (!hasSize) parts.push('size');
            nextContain = parts.join(' ');
          }
          toContain.push({ el: el2, w: rect2.width, h: rect2.height, containVal: nextContain });
          containedSet.add(el2);
        }
      }
    }
    for (var cIdx = 0; cIdx < toContain.length; cIdx++) {
      var item = toContain[cIdx];
      setStyle(item.el, 'box-sizing', 'border-box', 'important');
      setStyle(item.el, 'width', item.w + 'px', 'important');
      setStyle(item.el, 'height', item.h + 'px', 'important');
      setStyle(item.el, 'contain', item.containVal, 'important');
    }

    // Pass 3: Fallback for uncontained off-screen position:absolute elements directly under html/body
    var docOx = window.getComputedStyle(document.documentElement).overflowX;
    var bodyOx = document.body ? window.getComputedStyle(document.body).overflowX : '';
    var rootClipsX = docOx === 'hidden' || docOx === 'clip' || bodyOx === 'hidden' || bodyOx === 'clip';
    if (rootClipsX || document.documentElement.scrollWidth > vw + 2) {
      var toHideAbs = [];
      for (var m = 0; m < max; m++) {
        var el3 = all[m];
        if (el3 === toast || el3 === document.documentElement || el3 === document.body) continue;
        var cs3;
        try { cs3 = window.getComputedStyle(el3); } catch(e) { continue; }
        if (cs3.position !== 'absolute' || cs3.display === 'none') continue;
        var inContained = false;
        var p = el3;
        while (p) {
          if (containedSet.has(p)) { inContained = true; break; }
          p = p.parentElement;
        }
        if (inContained) continue;
        var r3 = el3.getBoundingClientRect();
        if (r3.width > 0 && r3.height > 0 && (r3.left >= vw - 1 || r3.right <= 1)) {
          var bleedsOnScreen = false;
          if (el3.scrollWidth > r3.width + 2 || el3.children.length > 0) {
            var desc = el3.querySelectorAll('*');
            var dMax = Math.min(desc.length, 200);
            for (var d = 0; d < dMax; d++) {
              var dr = desc[d].getBoundingClientRect();
              if (dr.width > 0 && dr.height > 0 && dr.right > 1 && dr.left < vw - 1) {
                bleedsOnScreen = true;
                break;
              }
            }
          }
          if (!bleedsOnScreen) toHideAbs.push(el3);
        }
      }
      for (var hIdx = 0; hIdx < toHideAbs.length; hIdx++) {
        setStyle(toHideAbs[hIdx], 'display', 'none', 'important');
      }
    }
    console.log('[w2p] print layout prepared: hid=' + toHideFixed.length + ' unstuck=' + (toUnstickFixed.length + toUnstickSticky.length) + ' contained=' + toContain.length);
  } catch(e){}
  return true;
})()`;

export const SCRIPT_RESTORE_PRINT_LAYOUT = `(function(){
  try {
    var undo = window.__w2pStyleUndo;
    if (Array.isArray(undo)) {
      for (var i = undo.length - 1; i >= 0; i--) {
        var item = undo[i];
        try {
          if (item[2]) item[0].style.setProperty(item[1], item[2], item[3] || '');
          else item[0].style.removeProperty(item[1]);
        } catch(e){}
      }
    }
    delete window.__w2pStyleUndo;
    delete window.__w2pBgImgs;
    delete window.__w2pBgSeen;
  } catch(e){}
  return true;
})()`;

function decodeBase64Latin1(chunk: string): string {
  const g = globalThis as { Buffer?: { from(input: string, enc: string): { toString(enc: string): string } } };
  if (typeof g.Buffer !== 'undefined') {
    return g.Buffer.from(chunk, 'base64').toString('latin1');
  }
  return atob(chunk);
}

export function verifyPdfData(base64: string): PdfVerification {
  if (!base64 || base64.length < 100) {
    return { ok: false, sizeBytes: 0, pageCount: 0, reason: 'Empty or trivially small PDF data' };
  }

  const pad = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const sizeBytes = Math.floor((base64.length * 3) / 4) - pad;

  try {
    const headerRaw = decodeBase64Latin1(base64.slice(0, 24));
    if (!headerRaw.startsWith('%PDF-')) {
      return { ok: false, sizeBytes, pageCount: 0, reason: 'Invalid PDF header — not %PDF-' };
    }
  } catch {
    return { ok: false, sizeBytes, pageCount: 0, reason: 'Failed to decode base64 header' };
  }

  if (sizeBytes < 3000) {
    return { ok: false, sizeBytes, pageCount: 0, reason: `Suspiciously small (${sizeBytes} bytes) — likely blank` };
  }

  let pageCount = -1;
  try {
    let scanText = '';
    if (base64.length <= 262144) {
      scanText = decodeBase64Latin1(base64);
    } else {
      const headRaw = decodeBase64Latin1(base64.slice(0, 131072));
      const tailStart = base64.length - 262144;
      const alignedStart = tailStart + ((4 - (tailStart % 4)) % 4);
      const tailRaw = decodeBase64Latin1(base64.slice(alignedStart));
      scanText = headRaw + '\n' + tailRaw;
    }

    const pagesMatches = Array.from(
      scanText.matchAll(/\/Type\s*\/Pages\b[^>]*?\/Count\s+(\d+)|\/Count\s+(\d+)[^>]*?\/Type\s*\/Pages\b/g),
    );
    let maxCount = -1;
    for (const m of pagesMatches) {
      const cap = m[1] || m[2];
      if (!cap) continue;
      const n = parseInt(cap, 10);
      if (Number.isFinite(n) && n > maxCount) maxCount = n;
    }
    if (maxCount > 0) {
      pageCount = maxCount;
    } else {
      const fallbackMatches = Array.from(scanText.matchAll(/\/Count\s+(\d+)/g));
      for (const m of fallbackMatches) {
        const cap = m[1];
        if (!cap) continue;
        const n = parseInt(cap, 10);
        if (Number.isFinite(n) && n > maxCount) maxCount = n;
      }
      if (maxCount > 0) pageCount = maxCount;
    }
  } catch {}

  return { ok: true, sizeBytes, pageCount };
}

export function escapeFooterHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function buildFooterHtml(sourceUrl: string): string {
  const esc = escapeFooterHtml(sourceUrl || 'about:blank');
  return `<div style="width:100%; padding:0 0.4in; box-sizing:border-box; font-family:-apple-system,Arial,sans-serif;"><div style="font-size:7.5px; color:#6b7280; line-height:1.35; text-align:center; word-break:break-all; overflow-wrap:anywhere; white-space:normal; border-top:1px solid #e5e7eb; padding-top:6px;">${esc}</div></div>`;
}

export function urlToSafeBase(url: string): string {
  try {
    const u = new URL(url);
    const host = u.hostname || 'page';
    let path = (u.pathname || '').replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
    let base = host;
    if (path) base += '-' + path.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '');
    base = base
      .toLowerCase()
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/\.+$/g, '');
    if (base.length > 80) base = base.slice(0, 80).replace(/-+$/, '');
    return base || 'page';
  } catch {
    const fallback = url
      .replace(/^https?:\/\//, '')
      .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
      .trim()
      .slice(0, 80);
    return fallback || 'page';
  }
}

export function computePdfPrintParams(config: PdfPrintConfig = {}): ComputedPdfPrintParams {
  const paper: PaperFormat = config.paper === 'letter' ? 'letter' : 'a4';
  const landscape = Boolean(config.landscape);
  const rawW = typeof config.viewportWidth === 'number' && Number.isFinite(config.viewportWidth)
    ? Math.round(config.viewportWidth)
    : 1920;
  const viewportWidth = Math.min(3840, Math.max(1024, rawW));
  const printBackground = config.printBackground !== false;
  const displayHeaderFooter = config.displayHeaderFooter !== false;

  const isLetter = paper === 'letter';
  const paperWidth = isLetter ? 8.5 : 8.27;
  const paperHeight = isLetter ? 11 : 11.69;
  const horizontalSpanInches = (landscape ? paperHeight : paperWidth) - 0.8;
  const rawScale = (horizontalSpanInches * 96) / viewportWidth;
  const scale = Math.min(2, Math.max(0.1, rawScale));
  const marginBottom = displayHeaderFooter ? 0.6 : 0.4;

  const printToPdfParams: Record<string, unknown> = {
    landscape,
    paperWidth,
    paperHeight,
    marginTop: 0.4,
    marginBottom,
    marginLeft: 0.4,
    marginRight: 0.4,
    printBackground,
    preferCSSPageSize: false,
    scale,
    displayHeaderFooter,
    headerTemplate: '<div></div>',
    footerTemplate: displayHeaderFooter ? buildFooterHtml(config.sourceUrl ?? 'about:blank') : '<div></div>',
    generateTaggedPDF: true,
  };

  return { paper, landscape, viewportWidth, paperWidth, paperHeight, scale, printToPdfParams };
}

/**
 * Machine-translation markers in the live page (Chrome translate classes, Google Translate elements, DeepL markers).
 * Evaluates to a JSON string {"detected":boolean,"how":string}, so it comes back by value through any CDP client.
 * A marker seen is not proof of a translation, and none seen is not proof of none: the filing copy states which.
 */
export const SCRIPT_DETECT_TRANSLATION = `(function(){
  function out(d, how){ return JSON.stringify({ detected: d, how: how }); }
  try {
    var html = document.documentElement;
    if (html.classList.contains('translated-ltr') || html.classList.contains('translated-rtl')) return out(true, 'class translated-ltr/rtl on <html>');
    if (html.getAttribute('translated-ltr') !== null || html.getAttribute('translated-rtl') !== null) return out(true, 'attribute translated-ltr/rtl on <html>');
    if (document.getElementById('google_translate_element') || document.getElementById('goog-gt-tt') || document.querySelector('.goog-te-banner-frame')) return out(true, 'Google Translate element');
    if (document.querySelector('link[href*="translate.googleapis.com"]')) return out(true, 'translate.googleapis.com stylesheet');
    var deeplSel = ['[id*="deepl"]', '[class*="deepl"]', 'iframe[src*="deepl"]', '[data-deepl]', '[data-testid*="deepl"]'];
    for (var i = 0; i < deeplSel.length; i++) { try { if (document.querySelector(deeplSel[i])) return out(true, 'DeepL marker ' + deeplSel[i]); } catch (e) {} }
    if (window.__deepl || window.deepl || window.DeepL) return out(true, 'DeepL global');
    for (var j = 0; j < html.attributes.length; j++) {
      var a = html.attributes[j];
      if (a.name.toLowerCase().indexOf('deepl') >= 0 || String(a.value).toLowerCase().indexOf('deepl') >= 0) return out(true, 'DeepL attribute on <html>');
    }
    return out(false, 'no Chrome, Google or DeepL translation marker in the page');
  } catch (e) {
    return out(false, 'translation check failed: ' + (e && e.message ? e.message : String(e)));
  }
})()`;
