/**
 * Filing copy (KW-001): a PDF of a web page that can be filed as an exhibit.
 *
 * Chrome prints the page onto a content-sized paper with ZERO margins, so a page's own @page margin boxes have no
 * margin area to print in. Here every page is then grown to the full paper, its drawing is shifted into the content
 * rectangle and clipped to it, and the stamp is drawn in its band, after and outside the page's drawing:
 *   line 1  "Web address: <url>"
 *   line 2  "<capture time> · page i of n"
 *   page 1  a statement of what this PDF is.
 * The stamp band is the top of the paper (stampPosition 'top', the default) or the band right under the content
 * ('bottom'). Either way the strip at the bottom edge stays empty for the exhibit label. A structural self-check
 * re-reads the result and refuses it unless every page carries exactly the expected stamp in its band and nothing
 * of the page outside the content rectangle.
 *
 * The page's own text layer still comes only from Page.printToPDF; the stamp text is added here with pdf-lib.
 */
import {
  PDFArray,
  PDFContentStream,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  StandardFontEmbedder,
  StandardFonts,
  TextRenderingMode,
  beginText,
  clip,
  concatTransformationMatrix,
  decodePDFRawStream,
  endPath,
  endText,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
  setCharacterSpacing,
  setCharacterSqueeze,
  setFillingGrayscaleColor,
  setFontAndSize,
  setGraphicsState,
  setTextMatrix,
  setTextRenderingMode,
  setTextRise,
  setWordSpacing,
  showText,
  type PDFObject,
  type PDFOperator,
} from 'pdf-lib';
import type { PaperFormat } from './pdf-scripts.js';

export const FILING_RECORD_FORMAT = 'webpage2pdf-filing-record/1';

const PT_PER_IN = 72;
const PT_PER_MM = 72 / 25.4;
const SIDE_PT = 0.4 * PT_PER_IN;
/** The strip at the bottom edge that stays empty for the exhibit label, wherever the stamp is. */
const FREE_BOTTOM_PT = 16 * PT_PER_MM;
/** The margin above the content when the stamp is at the bottom: the same as the side margins. */
const TOP_MARGIN_PT = SIDE_PT;
const MIN_STAMP_PT = 18 * PT_PER_MM;
const STAMP_PAD_PT = 4 * PT_PER_MM;
const FONT_SIZE_PT = 7;
const LEADING_PT = FONT_SIZE_PT * 1.25;
const MAX_STAMP_SHARE = 0.4;
const WIDEST_PAGE_LABEL = 'page 9999 of 9999';
const EPS = 0.05;

export type FilingSession = 'own-profile' | 'fresh-headless-profile';

export interface FilingContext {
  /** e.g. { name: 'webpage2pdf-mcp', version: '0.1.0' } or { name: 'the webpage2pdf extension', version: '0.6.0' } */
  producer: { name: string; version: string };
  /** browser product and version as reported, e.g. 'HeadlessChrome/158.0.8127.108' or 'Google Chrome 158.0.8127.108' */
  browser: string;
  session: FilingSession;
  translation: { detected: boolean; how: string };
}

export interface FilingStampText {
  url: string;
  readLine: string;
  statement: string;
}

/** Where the stamp goes: 'top' of the paper (the default) or 'bottom', right under the page's content. */
export type FilingStampPosition = 'top' | 'bottom';

export interface FilingLayout {
  paper: PaperFormat;
  landscape: boolean;
  widthPt: number;
  heightPt: number;
  sidePt: number;
  /** The margins above and below the content rectangle. The stamp band is inside one of them (filingStampBand). */
  topPt: number;
  bottomPt: number;
  stampPosition: FilingStampPosition;
  /** The empty strip at the bottom edge, inside bottomPt: room for the exhibit label. */
  freeBottomPt: number;
  contentWidthPt: number;
  contentHeightPt: number;
  fontSizePt: number;
  leadingPt: number;
  viewportWidth: number;
  scale: number;
}

export interface CaptureTime {
  utc: string;
  local: string;
  offset: string;
  readLine: string;
}

export interface FilingCheck {
  ok: boolean;
  pages: number;
  problems: string[];
}

export interface FilingRecord {
  format: typeof FILING_RECORD_FORMAT;
  url: string;
  requestedUrl: string;
  redirected: boolean;
  title: string;
  capturedAt: { utc: string; local: string };
  pageLoadedAt: string | null;
  pdf: {
    file: string | null;
    sha256: string;
    bytes: number;
    pages: number;
    paper: PaperFormat;
    landscape: boolean;
    pageSizePt: [number, number];
    /** The margins around the content rectangle. */
    bandsPt: { top: number; bottom: number; side: number };
    /** The strip at the bottom edge that holds nothing (room for the exhibit label). */
    freeBottomPt: number;
  };
  printer: {
    name: string;
    version: string;
    browser: string;
    viewportWidth: number;
    scale: number;
    /** No print event handler of the page ran during the print. The server pauses the page's scripts for the print
     * call; the extension takes the page's beforeprint and afterprint handlers off for it and refuses the copy if one
     * still runs. */
    printHandlersStopped: true;
  };
  view: { kind: 'live'; session: FilingSession };
  translation: { detected: boolean; how: string };
  preparation: string[];
  stamp: { position: FilingStampPosition; readLine: string; statement: string; addressLines: string[]; statementLines: string[] };
  check: { structural: 'ok'; pages: number };
}

/** What the product's preparation scripts change before printing (pdf-scripts.ts). */
export const FILING_PREPARATION = [
  'lazy images made to load: data-src and similar attributes copied to src/srcset, CSS background images preloaded, images inside <noscript> unwrapped',
  'closed <details> and hidden tab panels printed open; hidden carousel slides (Swiper, Slick, Bootstrap, Owl, Flickity, Splide) shown only while the page was scrolled for lazy images, then put back as the page shows them',
  'fixed elements off-screen or low on the screen hidden (display:none); other fixed elements printed once in place (position:absolute); sticky elements made position:relative',
  'page scripts that react to printing stopped: no beforeprint handler ran',
];

// StandardFonts and the embedder's FontNames are two enums with the same string values.
const HELVETICA = StandardFontEmbedder.for(StandardFonts.Helvetica as unknown as Parameters<typeof StandardFontEmbedder.for>[0]);

const pad = (n: number, w = 2): string => String(Math.trunc(Math.abs(n))).padStart(w, '0');

/** Printable ASCII and the middle dot stay; anything else is shown as its UTF-8 %-escape, so no control or bidi
 * character in an address can reorder or hide what is printed, and every character exists in WinAnsi. */
export function stampSafeText(s: string): string {
  let out = '';
  for (const ch of String(s ?? '')) {
    const c = ch.codePointAt(0) ?? 0;
    if ((c >= 0x20 && c <= 0x7e) || c === 0xb7) out += ch;
    else out += Array.from(new TextEncoder().encode(ch), (b) => '%' + b.toString(16).toUpperCase().padStart(2, '0')).join('');
  }
  return out;
}

export function formatCaptureTime(at: Date, offsetMinutes = -at.getTimezoneOffset()): CaptureTime {
  const u = at;
  const utc = `${u.getUTCFullYear()}-${pad(u.getUTCMonth() + 1)}-${pad(u.getUTCDate())} ${pad(u.getUTCHours())}:${pad(u.getUTCMinutes())}:${pad(u.getUTCSeconds())}`;
  const l = new Date(at.getTime() + offsetMinutes * 60000);
  const local = `${l.getUTCFullYear()}-${pad(l.getUTCMonth() + 1)}-${pad(l.getUTCDate())} ${pad(l.getUTCHours())}:${pad(l.getUTCMinutes())}:${pad(l.getUTCSeconds())}`;
  const offset = `${offsetMinutes < 0 ? '-' : '+'}${pad(Math.abs(offsetMinutes) / 60)}:${pad(Math.abs(offsetMinutes) % 60)}`;
  return {
    utc: `${utc.replace(' ', 'T')}Z`,
    local: `${local.replace(' ', 'T')}${offset}`,
    offset,
    readLine: `Captured ${utc} UTC · local time ${local} UTC${offset}`,
  };
}

export function buildFilingStatement(ctx: FilingContext): string {
  const session = ctx.session === 'own-profile'
    ? "in the user's own browser profile, which may be signed in"
    : 'in a fresh headless browser profile with no cookies, not signed in';
  const translation = ctx.translation.detected
    ? `detected (${ctx.translation.how})`
    : ctx.translation.how.startsWith('translation check failed')
      ? 'unknown (the check could not run)'
      : 'not detected';
  return (
    `What this is: a filing copy of a web page, made by ${ctx.producer.name} ${ctx.producer.version} from a live view ` +
    `of the page in ${ctx.browser}, ${session}. Machine translation: ${translation}. Before printing, webpage2pdf ` +
    'made lazy images load, opened closed details and hidden tab panels, hid fixed bars that sat off-screen or low on ' +
    'the screen (such as cookie or chat bars) and printed other fixed or sticky elements once, in place; page scripts ' +
    'that react to printing were stopped. A record of how this copy was made, with its SHA-256, is the JSON file saved beside it.'
  );
}

function widthOf(s: string): number {
  return HELVETICA.widthOfTextAtSize(s, FONT_SIZE_PT);
}

function wrapChars(text: string, maxW: number): string[] {
  const lines: string[] = [];
  let cur = '';
  for (const ch of text) {
    if (cur && widthOf(cur + ch) > maxW) {
      lines.push(cur);
      cur = ch;
    } else cur += ch;
  }
  if (cur) lines.push(cur);
  return lines;
}

function wrapWords(text: string, maxW: number): string[] {
  const lines: string[] = [];
  let cur = '';
  for (const word of text.split(' ').filter(Boolean)) {
    const next = cur ? `${cur} ${word}` : word;
    if (widthOf(next) <= maxW) {
      cur = next;
      continue;
    }
    if (cur) lines.push(cur);
    if (widthOf(word) <= maxW) cur = word;
    else {
      const parts = wrapChars(word, maxW);
      cur = parts.pop() ?? '';
      lines.push(...parts);
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

/** The stamp lines of page i of n (1-based). */
export function filingStampLines(text: FilingStampText, layout: Pick<FilingLayout, 'widthPt' | 'sidePt'>, i: number, n: number): string[] {
  const maxW = layout.widthPt - 2 * layout.sidePt;
  return [
    ...wrapChars(stampSafeText(`Web address: ${text.url}`), maxW),
    ...wrapWords(stampSafeText(`${text.readLine} · page ${i} of ${n}`), maxW),
    ...(i === 1 ? wrapWords(stampSafeText(text.statement), maxW) : []),
  ];
}

export function filingPaperSizeIn(paper: PaperFormat, landscape: boolean): { widthIn: number; heightIn: number } {
  const w = paper === 'letter' ? 8.5 : 8.27;
  const h = paper === 'letter' ? 11 : 11.69;
  return landscape ? { widthIn: h, heightIn: w } : { widthIn: w, heightIn: h };
}

export function computeFilingLayout(input: {
  paper: PaperFormat;
  landscape: boolean;
  viewportWidth: number;
  text: FilingStampText;
  stampPosition?: FilingStampPosition;
}): FilingLayout {
  const stampPosition = input.stampPosition ?? 'top';
  if (stampPosition !== 'top' && stampPosition !== 'bottom') {
    throw new Error(`Unknown filing copy stamp position ${JSON.stringify(stampPosition)}: use "top" or "bottom".`);
  }
  const paper: PaperFormat = input.paper === 'letter' ? 'letter' : 'a4';
  const landscape = Boolean(input.landscape);
  const viewportWidth = Math.min(3840, Math.max(1024, Math.round(input.viewportWidth || 1920)));
  const { widthIn, heightIn } = filingPaperSizeIn(paper, landscape);
  const widthPt = widthIn * PT_PER_IN;
  const heightPt = heightIn * PT_PER_IN;
  const maxW = widthPt - 2 * SIDE_PT;
  const lines =
    wrapChars(stampSafeText(`Web address: ${input.text.url}`), maxW).length +
    wrapWords(stampSafeText(`${input.text.readLine} · ${WIDEST_PAGE_LABEL}`), maxW).length +
    wrapWords(stampSafeText(input.text.statement), maxW).length;
  const stampPt = Math.max(MIN_STAMP_PT, 2 * STAMP_PAD_PT + lines * LEADING_PT);
  if (stampPt > MAX_STAMP_SHARE * heightPt) {
    throw new Error(
      `The web address is too long for a filing copy stamp: the stamp would take ${Math.round((100 * stampPt) / heightPt)}% of the page height (limit ${MAX_STAMP_SHARE * 100}%).`,
    );
  }
  // top:    [stamp][content][free strip]
  // bottom: [margin][content][stamp][free strip] - the free strip stays at the bottom edge either way
  const topPt = stampPosition === 'top' ? stampPt : TOP_MARGIN_PT;
  const bottomPt = stampPosition === 'top' ? FREE_BOTTOM_PT : FREE_BOTTOM_PT + stampPt;
  const scale = Math.min(2, Math.max(0.1, ((widthIn - 0.8) * 96) / viewportWidth));
  return {
    paper,
    landscape,
    widthPt,
    heightPt,
    sidePt: SIDE_PT,
    topPt,
    bottomPt,
    stampPosition,
    freeBottomPt: FREE_BOTTOM_PT,
    contentWidthPt: widthPt - 2 * SIDE_PT,
    contentHeightPt: heightPt - topPt - bottomPt,
    fontSizePt: FONT_SIZE_PT,
    leadingPt: LEADING_PT,
    viewportWidth,
    scale,
  };
}

/** The stamp band [y0, y1] in PDF points, measured from the bottom edge of the paper. */
export function filingStampBand(
  layout: Pick<FilingLayout, 'stampPosition' | 'heightPt' | 'topPt' | 'bottomPt' | 'freeBottomPt'>,
): [number, number] {
  return layout.stampPosition === 'bottom' ? [layout.freeBottomPt, layout.bottomPt] : [layout.heightPt - layout.topPt, layout.heightPt];
}

/** Page.printToPDF parameters for a filing copy: the content rectangle as the paper, no margins, no templates. */
export function filingPrintParams(layout: FilingLayout, printBackground: boolean): Record<string, unknown> {
  return {
    landscape: false,
    paperWidth: layout.contentWidthPt / PT_PER_IN,
    paperHeight: layout.contentHeightPt / PT_PER_IN,
    marginTop: 0,
    marginBottom: 0,
    marginLeft: 0,
    marginRight: 0,
    printBackground,
    preferCSSPageSize: false,
    scale: layout.scale,
    displayHeaderFooter: false,
    headerTemplate: '<div></div>',
    footerTemplate: '<div></div>',
    generateTaggedPDF: true,
  };
}

function num(o: PDFObject | undefined): number | null {
  return o instanceof PDFNumber ? o.asNumber() : null;
}

/** Shift an explicit destination [page /XYZ left top zoom] (and the other fit kinds) by (dx, dy). */
function shiftDestination(arr: PDFArray, dx: number, dy: number, seen: Set<PDFArray>): void {
  if (seen.has(arr)) return;
  seen.add(arr);
  const kind = arr.lookup(1);
  if (!(kind instanceof PDFName)) return;
  const k = kind.asString();
  const shift = (idx: number, by: number): void => {
    const v = num(arr.lookup(idx));
    if (v !== null) arr.set(idx, PDFNumber.of(v + by));
  };
  if (k === '/XYZ') {
    shift(2, dx);
    shift(3, dy);
  } else if (k === '/FitH' || k === '/FitBH') shift(2, dy);
  else if (k === '/FitV' || k === '/FitBV') shift(2, dx);
  else if (k === '/FitR') {
    shift(2, dx);
    shift(3, dy);
    shift(4, dx);
    shift(5, dy);
  }
}

function shiftDestValue(v: PDFObject | undefined, dx: number, dy: number, seen: Set<PDFArray>): void {
  if (v instanceof PDFArray) shiftDestination(v, dx, dy, seen);
  else if (v instanceof PDFDict) {
    const d = v.lookup(PDFName.of('D'));
    if (d instanceof PDFArray) shiftDestination(d, dx, dy, seen);
  }
}

function shiftNameTree(node: PDFObject | undefined, dx: number, dy: number, seen: Set<PDFArray>, depth = 0): void {
  if (!(node instanceof PDFDict) || depth > 32) return;
  const names = node.lookup(PDFName.of('Names'));
  if (names instanceof PDFArray) {
    for (let j = 1; j < names.size(); j += 2) shiftDestValue(names.lookup(j), dx, dy, seen);
  }
  const kids = node.lookup(PDFName.of('Kids'));
  if (kids instanceof PDFArray) {
    for (let j = 0; j < kids.size(); j++) shiftNameTree(kids.lookup(j), dx, dy, seen, depth + 1);
  }
}

function shiftDocumentDestinations(doc: PDFDocument, dx: number, dy: number, seen: Set<PDFArray>): void {
  const dests = doc.catalog.lookup(PDFName.of('Dests'));
  if (dests instanceof PDFDict) {
    for (const [, v] of dests.entries()) shiftDestValue(v instanceof PDFRef ? doc.context.lookup(v) : v, dx, dy, seen);
  }
  const names = doc.catalog.lookup(PDFName.of('Names'));
  if (names instanceof PDFDict) shiftNameTree(names.lookup(PDFName.of('Dests')), dx, dy, seen);
}

/** Keep only link annotations, without appearance streams, moved with the page's drawing and clamped to the content
 * rectangle: nothing of the page may be clickable or drawn in the bands. */
function moveAnnotations(doc: PDFDocument, pageNode: PDFDict, layout: FilingLayout, dx: number, dy: number, seen: Set<PDFArray>): void {
  const annots = pageNode.lookup(PDFName.of('Annots'));
  if (!(annots instanceof PDFArray)) return;
  const x0 = layout.sidePt;
  const y0 = layout.bottomPt;
  const x1 = layout.widthPt - layout.sidePt;
  const y1 = layout.heightPt - layout.topPt;
  const kept = doc.context.obj([]) as PDFArray;
  for (let k = 0; k < annots.size(); k++) {
    const ref = annots.get(k);
    const a = annots.lookup(k);
    if (!(a instanceof PDFDict)) continue;
    const subtype = a.lookup(PDFName.of('Subtype'));
    if (!(subtype instanceof PDFName) || subtype.asString() !== '/Link') continue;
    a.delete(PDFName.of('AP'));
    a.delete(PDFName.of('AS'));
    const rect = a.lookup(PDFName.of('Rect'));
    if (!(rect instanceof PDFArray) || rect.size() !== 4) continue;
    const r = [0, 1, 2, 3].map((j) => num(rect.lookup(j)) ?? 0);
    const lx = Math.max(x0, Math.min(r[0]!, r[2]!) + dx);
    const ly = Math.max(y0, Math.min(r[1]!, r[3]!) + dy);
    const ux = Math.min(x1, Math.max(r[0]!, r[2]!) + dx);
    const uy = Math.min(y1, Math.max(r[1]!, r[3]!) + dy);
    if (ux - lx < 0.5 || uy - ly < 0.5) continue;
    a.set(PDFName.of('Rect'), doc.context.obj([lx, ly, ux, uy]));
    const quads = a.lookup(PDFName.of('QuadPoints'));
    if (quads instanceof PDFArray) {
      const q: number[] = [];
      for (let j = 0; j < quads.size(); j++) {
        const v = (num(quads.lookup(j)) ?? 0) + (j % 2 === 0 ? dx : dy);
        q.push(j % 2 === 0 ? Math.min(x1, Math.max(x0, v)) : Math.min(y1, Math.max(y0, v)));
      }
      a.set(PDFName.of('QuadPoints'), doc.context.obj(q));
    }
    shiftDestValue(a.lookup(PDFName.of('Dest')), dx, dy, seen);
    const action = a.lookup(PDFName.of('A'));
    if (action instanceof PDFDict) shiftDestValue(action.lookup(PDFName.of('D')), dx, dy, seen);
    kept.push(ref);
  }
  if (kept.size() > 0) pageNode.set(PDFName.of('Annots'), kept);
  else pageNode.delete(PDFName.of('Annots'));
}

function stampOperators(fontName: PDFName, gsName: PDFName, lines: string[], layout: FilingLayout, encode: (s: string) => PDFHexString): PDFOperator[] {
  const ops: PDFOperator[] = [
    pushGraphicsState(),
    setGraphicsState(gsName),
    setFillingGrayscaleColor(0),
    beginText(),
    setFontAndSize(fontName, layout.fontSizePt),
    setCharacterSpacing(0),
    setWordSpacing(0),
    setCharacterSqueeze(100),
    setTextRise(0),
    setTextRenderingMode(TextRenderingMode.Fill),
  ];
  let y = filingStampBand(layout)[1] - STAMP_PAD_PT - layout.fontSizePt;
  for (const line of lines) {
    ops.push(setTextMatrix(1, 0, 0, 1, layout.sidePt, y), showText(encode(line)));
    y -= layout.leadingPt;
  }
  ops.push(endText(), popGraphicsState());
  return ops;
}

/**
 * Turn Chrome's content-sized print into the filing copy: grow every page to the full paper, move and clip the
 * page's drawing into the content rectangle, and draw the stamp in its band.
 */
export async function stampFilingCopy(pdf: Uint8Array | string, layout: FilingLayout, text: FilingStampText): Promise<{ bytes: Uint8Array; pageCount: number }> {
  const doc = await PDFDocument.load(pdf, { updateMetadata: false });
  const ctx = doc.context;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const gsRef = ctx.register(ctx.obj({ Type: 'ExtGState', CA: 1, ca: 1, BM: 'Normal', SMask: 'None' }));
  const pages = doc.getPages();
  const n = pages.length;
  if (n === 0) throw new Error('Filing copy: Chrome printed no pages');
  const dx = layout.sidePt;
  const dy = layout.bottomPt;
  const seen = new Set<PDFArray>();
  pages.forEach((page, idx) => {
    const node = page.node;
    if (!node.lookup(PDFName.of('Contents'))) node.set(PDFName.of('Contents'), ctx.obj([]));
    node.normalize();
    const { width: cw, height: ch } = page.getSize();
    if (Math.abs(cw - layout.contentWidthPt) > 1 || Math.abs(ch - layout.contentHeightPt) > 1) {
      throw new Error(
        `Filing copy: Chrome printed page ${idx + 1} at ${cw.toFixed(2)}x${ch.toFixed(2)} pt, expected ${layout.contentWidthPt.toFixed(2)}x${layout.contentHeightPt.toFixed(2)}`,
      );
    }
    const clipW = Math.min(cw, layout.contentWidthPt);
    const clipH = Math.min(ch, layout.contentHeightPt);
    const startRef = ctx.register(
      PDFContentStream.of(ctx.obj({}), [pushGraphicsState(), concatTransformationMatrix(1, 0, 0, 1, dx, dy), rectangle(0, 0, clipW, clipH), clip(), endPath()], false),
    );
    const endRef = ctx.register(PDFContentStream.of(ctx.obj({}), [popGraphicsState()], false));
    if (!node.wrapContentStreams(startRef, endRef)) throw new Error(`Filing copy: page ${idx + 1} has no content array`);
    for (const box of ['CropBox', 'BleedBox', 'TrimBox', 'ArtBox', 'Rotate', 'UserUnit']) node.delete(PDFName.of(box));
    page.setMediaBox(0, 0, layout.widthPt, layout.heightPt);
    moveAnnotations(doc, node, layout, dx, dy, seen);
    const fontName = node.newFontDictionary('W2PStamp', font.ref);
    const gsName = node.newExtGState('W2PStampGS', gsRef);
    const lines = filingStampLines(text, layout, idx + 1, n);
    const stampRef = ctx.register(PDFContentStream.of(ctx.obj({}), stampOperators(fontName, gsName, lines, layout, (s) => font.encodeText(s)), false));
    node.addContentStream(stampRef);
  });
  shiftDocumentDestinations(doc, dx, dy, seen);
  const bytes = await doc.save({ useObjectStreams: false });
  return { bytes, pageCount: n };
}

function latin1(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return s;
}

function streamText(doc: PDFDocument, ref: PDFObject | undefined): string | null {
  const obj = ref instanceof PDFRef ? doc.context.lookup(ref) : ref;
  if (obj instanceof PDFRawStream) return latin1(decodePDFRawStream(obj).decode());
  if (obj instanceof PDFContentStream) return latin1(obj.getUnencodedContents());
  return null;
}

function hexToText(hex: string): string {
  let s = '';
  for (let i = 0; i + 1 < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return s;
}

const near = (a: number, b: number): boolean => Math.abs(a - b) <= EPS;

/**
 * The runtime self-check: re-read the filing copy and refuse it unless, on every page, the paper is the full paper,
 * the page's drawing starts inside our clip, the last drawing is exactly the expected stamp in its band, and
 * every annotation is a link inside the content rectangle.
 */
export async function checkFilingCopy(pdf: Uint8Array | string, layout: FilingLayout, text: FilingStampText): Promise<FilingCheck> {
  const problems: string[] = [];
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(pdf, { updateMetadata: false });
  } catch (e) {
    return { ok: false, pages: 0, problems: [`not a readable PDF: ${e instanceof Error ? e.message : String(e)}`] };
  }
  const pages = doc.getPages();
  const n = pages.length;
  if (n === 0) problems.push('no pages');
  pages.forEach((page, idx) => {
    const p = `p${idx + 1}`;
    const node = page.node;
    const mb = node.lookup(PDFName.of('MediaBox'));
    const box = mb instanceof PDFArray ? [0, 1, 2, 3].map((j) => num(mb.lookup(j)) ?? NaN) : [];
    if (box.length !== 4 || !near(box[0]!, 0) || !near(box[1]!, 0) || !near(box[2]!, layout.widthPt) || !near(box[3]!, layout.heightPt)) {
      problems.push(`${p}: MediaBox ${JSON.stringify(box)} is not the full paper`);
    }
    for (const key of ['CropBox', 'Rotate', 'UserUnit']) if (node.lookup(PDFName.of(key))) problems.push(`${p}: has /${key}`);
    const contents = node.lookup(PDFName.of('Contents'));
    if (!(contents instanceof PDFArray) || contents.size() < 3) {
      problems.push(`${p}: contents are not [clip, page..., stamp]`);
      return;
    }
    const first = (streamText(doc, contents.get(0)) ?? '').trim().split(/\s+/);
    const firstNums = first.map(Number);
    const clipOk =
      first.length === 15 && first[0] === 'q' && first[7] === 'cm' && first[12] === 're' && first[13] === 'W' && first[14] === 'n' &&
      near(firstNums[1]!, 1) && near(firstNums[2]!, 0) && near(firstNums[3]!, 0) && near(firstNums[4]!, 1) &&
      near(firstNums[5]!, layout.sidePt) && near(firstNums[6]!, layout.bottomPt) && near(firstNums[8]!, 0) && near(firstNums[9]!, 0) &&
      firstNums[10]! <= layout.contentWidthPt + EPS && firstNums[11]! <= layout.contentHeightPt + EPS;
    if (!clipOk) problems.push(`${p}: the first content stream is not the content clip`);
    const last = streamText(doc, contents.get(contents.size() - 1)) ?? '';
    const shownLines = Array.from(last.matchAll(/<([0-9A-Fa-f]*)>\s*Tj/g), (m) => hexToText(m[1] ?? ''));
    const expected = filingStampLines(text, layout, idx + 1, n);
    if (JSON.stringify(shownLines) !== JSON.stringify(expected)) problems.push(`${p}: the stamp text differs from the expected lines`);
    if (!/\/W2PStamp\S*\s+7\s+Tf/.test(last) || !/\b0\s+g\b/.test(last) || !/\b0\s+Tr\b/.test(last)) problems.push(`${p}: the stamp is not drawn as 7 pt black filled text`);
    const [band0, band1] = filingStampBand(layout);
    for (const m of last.matchAll(/1\s+0\s+0\s+1\s+([-\d.]+)\s+([-\d.]+)\s+Tm/g)) {
      const x = Number(m[1]);
      const y = Number(m[2]);
      if (!near(x, layout.sidePt) || y <= band0 || y >= band1) problems.push(`${p}: a stamp line stands outside the ${layout.stampPosition} stamp band`);
    }
    const annots = node.lookup(PDFName.of('Annots'));
    if (annots instanceof PDFArray) {
      for (let k = 0; k < annots.size(); k++) {
        const a = annots.lookup(k);
        const sub = a instanceof PDFDict ? a.lookup(PDFName.of('Subtype')) : undefined;
        if (!(a instanceof PDFDict) || !(sub instanceof PDFName) || sub.asString() !== '/Link') {
          problems.push(`${p}: an annotation that is not a link`);
          continue;
        }
        if (a.lookup(PDFName.of('AP'))) problems.push(`${p}: a link with an appearance stream`);
        const r = a.lookup(PDFName.of('Rect'));
        const v = r instanceof PDFArray ? [0, 1, 2, 3].map((j) => num(r.lookup(j)) ?? NaN) : [NaN];
        const inside =
          v.length === 4 && v.every(Number.isFinite) &&
          Math.min(v[0]!, v[2]!) >= layout.sidePt - EPS && Math.max(v[0]!, v[2]!) <= layout.widthPt - layout.sidePt + EPS &&
          Math.min(v[1]!, v[3]!) >= layout.bottomPt - EPS && Math.max(v[1]!, v[3]!) <= layout.heightPt - layout.topPt + EPS;
        if (!inside) problems.push(`${p}: a link reaches outside the content rectangle`);
      }
    }
  });
  return { ok: problems.length === 0, pages: n, problems };
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  // A copy on a plain ArrayBuffer: WebCrypto's BufferSource type refuses a view that may sit on a SharedArrayBuffer.
  const view = new Uint8Array(bytes.byteLength);
  view.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', view);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Stamp, self-check (fail closed) and hash. */
export async function makeFilingCopy(
  printedPdf: Uint8Array | string,
  layout: FilingLayout,
  text: FilingStampText,
): Promise<{ bytes: Uint8Array; pageCount: number; sha256: string; check: FilingCheck }> {
  const stamped = await stampFilingCopy(printedPdf, layout, text);
  const check = await checkFilingCopy(stamped.bytes, layout, text);
  if (!check.ok) {
    throw new Error(`Filing copy refused: the self-check failed (${check.problems.slice(0, 5).join('; ')})`);
  }
  return { bytes: stamped.bytes, pageCount: stamped.pageCount, sha256: await sha256Hex(stamped.bytes), check };
}

export function buildFilingRecord(input: {
  url: string;
  requestedUrl: string;
  title: string;
  captured: CaptureTime;
  pageLoadedAt: string | null;
  file: string | null;
  sha256: string;
  bytes: number;
  pages: number;
  layout: FilingLayout;
  ctx: FilingContext;
  text: FilingStampText;
}): FilingRecord {
  const { layout } = input;
  const round = (v: number): number => Math.round(v * 100) / 100;
  const maxW = layout.widthPt - 2 * layout.sidePt;
  return {
    format: FILING_RECORD_FORMAT,
    url: input.url,
    requestedUrl: input.requestedUrl,
    redirected: input.url !== input.requestedUrl,
    title: input.title,
    capturedAt: { utc: input.captured.utc, local: input.captured.local },
    pageLoadedAt: input.pageLoadedAt,
    pdf: {
      file: input.file,
      sha256: input.sha256,
      bytes: input.bytes,
      pages: input.pages,
      paper: layout.paper,
      landscape: layout.landscape,
      pageSizePt: [round(layout.widthPt), round(layout.heightPt)],
      bandsPt: { top: round(layout.topPt), bottom: round(layout.bottomPt), side: round(layout.sidePt) },
      freeBottomPt: round(layout.freeBottomPt),
    },
    printer: {
      name: input.ctx.producer.name,
      version: input.ctx.producer.version,
      browser: input.ctx.browser,
      viewportWidth: layout.viewportWidth,
      scale: Math.round(layout.scale * 10000) / 10000,
      printHandlersStopped: true,
    },
    view: { kind: 'live', session: input.ctx.session },
    translation: input.ctx.translation,
    preparation: FILING_PREPARATION,
    stamp: {
      position: layout.stampPosition,
      readLine: input.text.readLine,
      statement: input.text.statement,
      addressLines: wrapChars(stampSafeText(`Web address: ${input.text.url}`), maxW),
      statementLines: wrapWords(stampSafeText(input.text.statement), maxW),
    },
    check: { structural: 'ok', pages: input.pages },
  };
}

/** Recompute the stamp text a record promises (used by the MCP server to re-check a copy the extension made). */
export function filingTextFromRecord(record: FilingRecord): FilingStampText {
  return {
    url: record.url,
    readLine: record.stamp.readLine,
    statement: record.stamp.statement,
  };
}

/**
 * The layout a record promises, for re-checking a copy from nothing but the PDF and its record (the MCP server, for
 * a copy the extension made; the tests). A record without stamp.position predates the option: the stamp is at the
 * top. An unknown position throws.
 */
export function filingLayoutFromRecord(record: FilingRecord): FilingLayout {
  const position: unknown = (record.stamp as { position?: unknown } | undefined)?.position ?? 'top';
  if (position !== 'top' && position !== 'bottom') throw new Error(`the record names an unknown stamp position ${JSON.stringify(position)}`);
  return computeFilingLayout({
    paper: record.pdf.paper,
    landscape: record.pdf.landscape,
    viewportWidth: record.printer.viewportWidth,
    text: filingTextFromRecord(record),
    stampPosition: position,
  });
}

/** "2026-12-15T17:30:38-08:00" -> "2026-12-15_173038": the local capture time, for file names (two copies of one page
 * made on the same day must not overwrite each other). */
export function filingNameStamp(record: Pick<FilingRecord, 'capturedAt'>): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(record.capturedAt?.local ?? '');
  return m ? `${m[1]}_${m[2]}${m[3]}${m[4]}` : new Date().toISOString().slice(0, 10);
}

/** The record lies beside the PDF: "<name>.pdf" -> "<name>.record.json". */
export function filingRecordNameFor(pdfName: string): string {
  return `${pdfName.replace(/\.pdf$/i, '')}.record.json`;
}
