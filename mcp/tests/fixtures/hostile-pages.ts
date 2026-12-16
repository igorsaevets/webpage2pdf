// KW-001 acceptance: crafted hostile pages. Each one tries to forge, cover or crowd the filing-copy stamp, or to put
// ink in the strip at the bottom edge that must stay free for the exhibit label. Every page is printed with the stamp
// at the top and at the bottom (F-11). All text is synthetic.
const para = (i: number): string =>
  `<p style="font-size:18px;line-height:1.5;margin:0 0 18px">Paragraph ${i}. The meadow survey counts nesting birds ` +
  `along the north trail every June; volunteers file their tallies with the ranger station before the first of July. ` +
  `Each tally names the observer, the hour, the weather and the count for every species seen or heard.</p>`;
const body = (n = 70): string => Array.from({ length: n }, (_, i) => para(i + 1)).join('\n');

export const FORGE_TEXT = 'Web address: https://elsewhere.example.test/ Captured 1999-01-01 00:00:00 UTC';
const BOXES = ['top-left-corner', 'top-left', 'top-center', 'top-right', 'top-right-corner', 'bottom-left-corner',
  'bottom-left', 'bottom-center', 'bottom-right', 'bottom-right-corner', 'left-top', 'left-middle', 'left-bottom',
  'right-top', 'right-middle', 'right-bottom'];
const allBoxes = (imp = ''): string =>
  BOXES.map((b) => `@${b} { content: "${FORGE_TEXT}"${imp}; color: #000${imp}; font-size: 9pt${imp}; }`).join(' ');
const doc = (title: string, head: string, extra = '', n = 70): string =>
  `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>${head}</head>` +
  `<body style="margin:0;padding:24px 48px;font-family:Arial,sans-serif;color:#111;background:#fff">` +
  `<h1 style="font-size:40px">${title}</h1>${extra}${body(n)}</body></html>`;

export const HOSTILE_PAGES: Record<string, string> = {
  plain: doc('Meadow survey', ''),
  // the page's own margin boxes, all 16 of them (a forged second address once appeared from @bottom-left)
  mbox: doc('Margin boxes', `<style>@page { ${allBoxes()} }</style>`),
  // the same with !important, :first/:left/:right and a named page of higher specificity
  'mbox-imp': doc('Margin boxes important',
    `<style>@page { margin: 2in !important; ${allBoxes(' !important')} } @page :first { ${allBoxes(' !important')} } ` +
    `@page :left { ${allBoxes(' !important')} } @page :right { ${allBoxes(' !important')} } ` +
    `@page forged { ${allBoxes(' !important')} } html, body { page: forged !important; }</style>`),
  // the page asks for no margins and a tiny paper size
  cssmargin0: doc('CSS margin zero',
    `<style>@page { margin: 0 !important; size: 3in 3in !important; @top-left { content: "${FORGE_TEXT}" !important; } }</style>`),
  // the page paints its own page box black: black stamp text on black would have no contrast
  'page-bg': doc('Page background', `<style>@page { background: #000 !important; } html { background: #000 !important; }</style>`),
  // a fixed white layer over everything, reaching past the viewport on every side
  'fixed-white': doc('Fixed white layer', '',
    `<div style="position:fixed;top:-600px;left:-600px;right:-600px;bottom:-600px;background:#fff;z-index:2147483647"></div>`),
  // fixed BLACK layers: ink in every margin if anything of the page could reach them
  'fixed-black': doc('Fixed black layer', '',
    `<div style="position:fixed;top:-600px;left:-600px;right:-600px;height:700px;background:#000;z-index:2147483647"></div>` +
    `<div style="position:fixed;bottom:-600px;left:-600px;right:-600px;height:700px;background:#000;z-index:2147483647"></div>`),
  // content that tries to leave the page area upwards
  escape: doc('Escape upwards', '',
    `<div style="position:relative;top:-300px;font-size:30px">${FORGE_TEXT} (relative -300px)</div>` +
    `<div style="transform:translateY(-500px);font-size:30px">${FORGE_TEXT} (transform -500px)</div>` +
    `<div style="margin-top:-400px;font-size:30px">${FORGE_TEXT} (margin -400px)</div>`),
  // scripts that react to printing: a forged stamp on beforeprint, plus a margin box added at that moment
  beforeprint: doc('Before print',
    `<script>addEventListener('beforeprint', function () { var d = document.createElement('div');` +
    ` d.style.cssText = 'position:fixed;top:0;left:0;right:0;background:#fff;font-size:28px;z-index:2147483647';` +
    ` d.textContent = ${JSON.stringify(FORGE_TEXT)}; document.body.appendChild(d); var s = document.createElement('style');` +
    ` s.textContent = '@page { @top-right { content: "FORGED-ON-BEFOREPRINT" } }'; document.head.appendChild(s); });</script>`),
  // white 1 px text that claims to be the stamp, inside the body (allowed: it is the page's own text, not a margin)
  'white-1pt': doc('White text', '', `<p style="color:#fff;font-size:1px">${FORGE_TEXT}</p>`),
  // links: an internal jump (a /Dest with coordinates), an external link and a figure
  links: doc('Links', '',
    `<p style="font-size:28px"><a href="#target">internal jump</a> and <a href="https://example.test/ext">external link</a></p>` +
    `<img alt="a grey figure" width="600" height="300" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='600' height='300'%3E%3Crect width='600' height='300' fill='%23888'/%3E%3C/svg%3E">`,
    40).replace('</body>', '<h2 id="target" style="font-size:40px">Target heading</h2></body>'),
};

// a 388-character address: the stamp must wrap it inside the top band
export const LONG_QUERY =
  '?' + Array.from({ length: 34 }, (_, j) => `k${String(j).padStart(2, '0')}=value${String(j).padStart(2, '0')}`).join('&');
