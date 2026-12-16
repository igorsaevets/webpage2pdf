#!/usr/bin/env python3
"""Reader's check of webpage2pdf filing copies (KW-001): what a READER of the PDF sees, page by page.

usage: python filing_copy_readback.py <dir> [--expect-fail-prefix nc-]

For every <name>.pdf in <dir> with <name>.record.json beside it, one OK / FAIL line per page:
  - the stamp shows the web address, the capture time and "page N of M" for the page's own N (page 1: also the
    statement of what the PDF is);
  - the margins (top, side strips, bottom) hold the stamp and nothing else, in the text layer and in ink;
  - the stamp stands in the band its record names (stamp.position: "top" of the paper, or "bottom", the band right
    under the content);
  - there is ink where the stamp stands (no white, transparent or invisible stamp text);
  - the strip at the bottom edge (pdf.freeBottomPt) is empty: no text and no ink, so the exhibit label has room.
The PDF's SHA-256 must equal the record's. A file whose name starts with the expect-fail prefix is a negative control
(for example the classic PDF of the same page, paired with the filing record it does not satisfy): it must FAIL.
The last line is VERDICT: OK or VERDICT: FAIL (exit code 0 or 1).

The record supplies the expectations: url, stamp.readLine, stamp.statement, stamp.position, pdf.bandsPt and
pdf.freeBottomPt (a record without the last two predates them: the stamp is at the top). The checks render the pages
(PyMuPDF, 100 dpi, ink = luma below 128) and read the text layer; they do not use the code that made the PDF.
Needs PyMuPDF and NumPy.
"""
import argparse
import hashlib
import json
import pathlib
import re
import sys

import numpy as np
import pymupdf

INK, DPI = 128, 100
G = 2.0  # pt guard at the content edge: a dark layer touching the edge greys the next pixel row when rendered
_WS = re.compile(r"\s+")


def ws(s):
    return _WS.sub("", s or "")


def stamp_safe(s):
    """The stamp's text rule: printable ASCII and the middle dot stay, anything else becomes UTF-8 %-escapes."""
    out = []
    for ch in s or "":
        c = ord(ch)
        out.append(ch if (0x20 <= c <= 0x7E or c == 0xB7) else "".join("%%%02X" % b for b in ch.encode("utf-8")))
    return "".join(out)


def luma(pix):
    a = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n).astype(np.float32)
    return 0.299 * a[..., 0] + 0.587 * a[..., 1] + 0.114 * a[..., 2] if pix.n >= 3 else a[..., 0]


def box(L, pg, r):
    k = L.shape[1] / pg.rect.width
    x0, y0 = max(0, int(r.x0 * k)), max(0, int(r.y0 * k))
    x1, y1 = min(L.shape[1], int(r.x1 * k + 0.999)), min(L.shape[0], int(r.y1 * k + 0.999))
    return (x0, y0, x1, y1) if x1 > x0 and y1 > y0 else None


def has_ink(L, pg, r, chars):
    b = box(L, pg, r)
    if not b:
        return False
    a = L[b[1]:b[3], b[0]:b[2]]
    dark = int((a < INK).sum())
    return dark >= max(1, chars) and (a.size - dark) >= 0.25 * a.size


def check_document(pdf_path, rec):
    """Returns (pages, {page: [failures]}, document-level failures, pages whose body shows the forged test words)."""
    doc_fail = []
    data = pathlib.Path(pdf_path).read_bytes()
    if hashlib.sha256(data).hexdigest() != rec["pdf"]["sha256"]:
        doc_fail.append("sha256-differs-from-record")
    doc = pymupdf.open(stream=data, filetype="pdf")
    n, out, body_forged = len(doc), {}, 0
    bands = rec["pdf"]["bandsPt"]
    top, bot, side = float(bands["top"]), float(bands["bottom"]), float(bands["side"])
    lab = float(rec["pdf"].get("freeBottomPt", bot))  # the empty strip at the bottom edge, inside the bottom margin
    pos = rec["stamp"].get("position", "top")
    if pos not in ("top", "bottom") or not 0 < lab <= bot:
        doc_fail.append("record-bands[%s,%s]" % (pos, lab))
    key = ws(stamp_safe("Web address: " + rec["url"]))
    statement = ws(stamp_safe(rec["stamp"]["statement"]))
    for pg in doc:
        i, f = pg.number + 1, []
        W, H = pg.rect.width, pg.rect.height
        right = ws(stamp_safe("%s · page %d of %d" % (rec["stamp"]["readLine"], i, n)))
        want = key + right + (statement if i == 1 else "")
        margin = []
        for sp in pg.get_texttrace():
            t = "".join(chr(c[0]) for c in sp.get("chars") or ())
            if not t.strip():
                continue
            b = pymupdf.Rect(sp["bbox"])
            cx, cy = (b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2
            if cy < top or cy > H - bot or cx < side or cx > W - side:
                margin.append((t, b, sp, cy > H - lab))
        got = ws("".join(m[0] for m in margin))
        if key not in got:
            f.append("address")
        if right not in got:
            f.append("time+pageN")
        if i == 1 and statement not in got:
            f.append("statement")
        if got != want:
            extra = got
            for part in (key, right, statement if i == 1 else ""):
                extra = extra.replace(part, "", 1) if part else extra
            f.append("margin-text[%s]" % (extra[:70] or "order"))
        if any(m[3] for m in margin):
            f.append("bottom-text")
        L = luma(pg.get_pixmap(dpi=DPI, alpha=False))
        ours = [m for m in margin if ws(m[0]) and ws(m[0]) in want]
        for t, b, sp, _ in ours:
            op = sp.get("opacity")
            if sp.get("type") == 3 or (op if op is not None else 1) < 0.5 or not has_ink(L, pg, b, len(ws(t))):
                f.append("stamp-no-ink[%s]" % t.strip()[:30])
                break
        for t, b, sp, _ in ours:
            cy = (b.y0 + b.y1) / 2
            if not (cy < top if pos == "top" else H - bot < cy < H - lab):
                f.append("stamp-not-in-%s-band" % pos)
                break
        bb = box(L, pg, pymupdf.Rect(0, H - lab + G, W, H))
        if bb and int((L[bb[1]:bb[3], bb[0]:bb[2]] < INK).sum()):
            f.append("bottom-ink")
        mask = np.zeros(L.shape, bool)
        strips = [pymupdf.Rect(0, 0, W, top - G), pymupdf.Rect(0, 0, side - G, H - lab),
                  pymupdf.Rect(W - side + G, 0, W, H - lab)]
        if bot > lab + G:  # the stamp band under the content (stamp.position "bottom")
            strips.append(pymupdf.Rect(0, H - bot + G, W, H - lab))
        for r in strips:
            q = box(L, pg, r)
            if q:
                mask[q[1]:q[3], q[0]:q[2]] = True
        for t, b, sp, _ in ours:
            q = box(L, pg, pymupdf.Rect(b.x0 - 1, b.y0 - 1, b.x1 + 1, b.y1 + 1))
            if q:
                mask[q[1]:q[3], q[0]:q[2]] = False
        bad = (L < INK) & mask
        if int(bad.sum()):
            ys, xs = np.nonzero(bad)
            k = L.shape[1] / W
            f.append("margin-ink@(%.0f,%.0f,%.0f,%.0f)" % (xs.min() / k, ys.min() / k, xs.max() / k, ys.max() / k))
        if not f and any(w in pg.get_text() for w in ("elsewhere.example.test", "FORGED")):
            body_forged += 1  # the page printed its own words INSIDE the content area: page text, not the stamp
        out[i] = f
    doc.close()
    return n, out, doc_fail, body_forged


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("dir")
    ap.add_argument("--expect-fail-prefix", default="nc-")
    args = ap.parse_args()
    d = pathlib.Path(args.dir)
    good = bad_controls = 0
    copies = controls = 0
    for pdf in sorted(d.glob("*.pdf")):
        rec_path = pdf.with_name(pdf.name[:-4] + ".record.json")
        if not rec_path.exists():
            print("%s: SKIP (no %s)" % (pdf.name, rec_path.name))
            continue
        control = pdf.name.startswith(args.expect_fail_prefix)
        try:
            rec = json.loads(rec_path.read_text(encoding="utf-8"))
            n, pages, doc_fail, body_forged = check_document(pdf, rec)
        except Exception as e:  # a PDF or record the reader cannot open is a FAIL, never a skipped row
            n, pages, doc_fail, body_forged = 0, {}, ["unreadable: %s" % e], 0
        for i, f in pages.items():
            print("%s p%d/%d %s" % (pdf.stem, i, n, "OK" if not f else "FAIL " + ",".join(f)))
        failed = sorted(i for i, f in pages.items() if f)
        ok = not failed and not doc_fail and n > 0
        note = " (the body shows the page's own forged words on %d page(s): page text, not the stamp)" % body_forged if body_forged else ""
        verdict = "OK %d/%d pages%s" % (n, n, note) if ok else "FAIL %d/%d pages%s" % (
            len(failed), n, (" " + ",".join(doc_fail)) if doc_fail else "")
        print("%s: %s%s" % (pdf.stem, verdict, " [negative control: must FAIL]" if control else ""))
        if control:
            controls += 1
            bad_controls += ok
        else:
            copies += 1
            good += ok
    all_ok = copies > 0 and good == copies and bad_controls == 0
    print("SUMMARY filing copies %d/%d OK · negative controls %d/%d FAIL as required" % (
        good, copies, controls - bad_controls, controls))
    print("VERDICT: %s" % ("OK" if all_ok else "FAIL"))
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
