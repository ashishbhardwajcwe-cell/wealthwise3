/**
 * OCR path for the unlisted-shares price importer.
 *
 * The partner's daily PDF is sometimes a designed export with ALL text drawn
 * as vector outlines (zero fonts) — text extraction finds nothing. This
 * module renders each page to a PNG (pdf-parse + @napi-rs/canvas) and OCRs it
 * with tesseract.js (fully offline: language data ships via
 * @tesseract.js-data/eng), then classifies each OCR line into a data row
 * with classifyOcrLine().
 *
 * CONFIDENTIALITY: the dealer-price column is excluded by x-coordinate band
 * inside classifyOcrLine — dealer tokens are never read into a row, logged,
 * or printed. See unlisted-matching.mjs.
 *
 * The bands come from each page's COLUMN HEADER ("Retail Price", "Dealer
 * Price", "Depository Applicable", "Minimum Lot Size"), read by
 * detectColumnLayout below, never from fixed positions: in Dec 2026 the
 * partner moved the dealer column in front of the depository, and the old
 * positional rule took it for the retail price. A page whose header can't be
 * read reuses the previous page's layout (same template); if no page yields
 * one, the read throws rather than guess which number is the retail price.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { classifyOcrLine, findOcrHeaderDate, ocrColumnLayout, rupeeGlyphLikely } from "./unlisted-matching.mjs";

const require = createRequire(import.meta.url);

const isDepositoryLine = (line) => line.words.some((w) => /nsdl|cds{1,2}l/i.test(String(w.text).replace(/[^a-z]/gi, "")));

/**
 * Read the column-header row of one rendered page and return its column
 * bands (ocrColumnLayout), or null. The header is light text on a dark band
 * that full-page OCR drops, so the strip just above the first data row is
 * cropped, enlarged 3× and OCR'd — as-is, then inverted. Only header LABELS
 * are used; the strip ends above the first data row, so no price is read here.
 */
export async function detectColumnLayout({ worker, img, createCanvas, firstDataY, width, height }) {
  if (!(firstDataY > 0)) return null;
  const k = 3;
  const y0 = Math.max(0, Math.round(firstDataY - height * 0.07));
  const h = Math.round(firstDataY - 2) - y0;
  if (h < 8) return null;
  for (const invert of [false, true]) {
    const c = createCanvas(width * k, h * k);
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, y0, width, h, 0, 0, width * k, h * k);
    if (invert) {
      const d = ctx.getImageData(0, 0, width * k, h * k);
      for (let i = 0; i < d.data.length; i += 4) {
        d.data[i] = 255 - d.data[i]; d.data[i + 1] = 255 - d.data[i + 1]; d.data[i + 2] = 255 - d.data[i + 2];
      }
      ctx.putImageData(d, 0, 0);
    }
    const { data } = await worker.recognize(c.toBuffer("image/png"), {}, { blocks: true });
    const words = [];
    for (const b of data.blocks ?? []) for (const p of b.paragraphs ?? []) for (const l of p.lines ?? []) {
      for (const w of l.words) words.push({ text: w.text, x0: w.bbox.x0 / k, x1: w.bbox.x1 / k, y0: w.bbox.y0 / k, y1: w.bbox.y1 / k });
    }
    const layout = ocrColumnLayout(words, width);
    if (layout) return layout;
  }
  return null;
}

/**
 * Column layout for every page of a rendered PDF: { layouts, missing } where
 * layouts[i] is page i's bands (its own header, else the previous page's).
 * Throws when no page has a readable header.
 */
export async function columnLayoutsForPages({ worker, pages, loadImage, createCanvas, ocrData }) {
  const layouts = [];
  let last = null;
  const missing = [];
  for (const [i, page] of pages.entries()) {
    const img = await loadImage(page.buf);
    const dataLines = [];
    for (const b of ocrData[i]?.blocks ?? []) for (const p of b.paragraphs ?? []) for (const l of p.lines ?? []) {
      if (isDepositoryLine(l)) dataLines.push(l);
    }
    const firstDataY = dataLines.length ? Math.min(...dataLines.map((l) => l.bbox.y0)) : 0;
    const own = await detectColumnLayout({ worker, img, createCanvas, firstDataY, width: img.width, height: img.height });
    if (own) last = own;
    else if (dataLines.length) missing.push(i + 1);
    layouts.push(own ?? last);
  }
  if (!layouts.some(Boolean)) {
    throw new Error(
      "Couldn't read the price list's column header (\"Retail Price\" … ) on any page, so there is no safe way to\n" +
      "  tell the retail column from the dealer column. Refusing to read prices rather than guess.",
    );
  }
  // A page before the first readable header borrows the first one found.
  const firstFound = layouts.find(Boolean);
  const filled = layouts.map((l) => l ?? firstFound);

  // Measure the document: does it print a ₹ glyph before retail prices? Only
  // retail-band tokens of data rows are looked at.
  const retailTokens = [];
  for (const [i, L] of filled.entries()) {
    for (const b of ocrData[i]?.blocks ?? []) for (const p of b.paragraphs ?? []) for (const l of p.lines ?? []) {
      if (!isDepositoryLine(l)) continue;
      for (const w of l.words) {
        const c = (w.bbox.x0 + w.bbox.x1) / 2;
        if (c >= L.retailStart && c < L.retailEnd) retailTokens.push(w.text);
      }
    }
  }
  const phantomRupee = rupeeGlyphLikely(retailTokens);
  return { layouts: filled.map((l) => ({ ...l, phantomRupee })), missing, phantomRupee };
}

/**
 * Two OCR readings of the same list, reconciled row by row. Rows are paired by
 * page and vertical position (fraction of page height). A row is accepted only
 * when both readings found it and agree on the retail price and (when both
 * read one) the lot size; the primary reading's name is kept. Anything else is
 * reported as skipped for manual entry — a digit OCR got wrong in one reading
 * (₹196 vs ₹194, ₹44 read as ₹4) is far more often caught than repeated.
 *
 * rows: { name, price, lotSize?, page, yc } — skips carry name+retail-zone
 * text only, never the dealer column (see classifyOcrLine's context).
 */
export function reconcileOcrReadings(primary, secondary, { tolerance = 0.006 } = {}) {
  const rows = [];
  const skipped = [];
  const used = new Set();
  const nearest = (r, pool, taken) => {
    let best = null;
    for (const [i, o] of pool.entries()) {
      if (o.page !== r.page || taken?.has(i)) continue;
      const d = Math.abs(o.yc - r.yc);
      if (d <= tolerance && (!best || d < best.d)) best = { i, o, d };
    }
    return best;
  };
  for (const a of primary.rows) {
    const m = nearest(a, secondary.rows, used);
    if (!m) {
      // The other reading may have SKIPPED this row as unreadable — report once.
      const s = nearest(a, secondary.skipped);
      skipped.push({
        line: `page ${a.page}: ${a.name}`,
        reason: s ? `second OCR reading couldn't read this row (${s.o.reason}) — enter it manually` : "found by only one of two OCR readings — enter it manually",
      });
      continue;
    }
    used.add(m.i);
    const b = m.o;
    if (a.price !== b.price) {
      skipped.push({ line: `page ${a.page}: ${a.name}`, reason: `two OCR readings disagree on the retail price (₹${a.price} vs ₹${b.price}) — enter it manually` });
      continue;
    }
    if (a.lotSize !== undefined && b.lotSize !== undefined && a.lotSize !== b.lotSize) {
      skipped.push({ line: `page ${a.page}: ${a.name}`, reason: `two OCR readings disagree on the lot size (${a.lotSize} vs ${b.lotSize}) — enter it manually` });
      continue;
    }
    const { page, yc, ...row } = a;
    if (row.lotSize === undefined && b.lotSize !== undefined) row.lotSize = b.lotSize;
    rows.push(row);
  }
  for (const s of primary.skipped) skipped.push({ line: s.line, reason: s.reason });
  for (const [i, b] of secondary.rows.entries()) {
    if (used.has(i) || nearest(b, primary.skipped)) continue;
    skipped.push({ line: `page ${b.page}: ${b.name}`, reason: "found by only one of two OCR readings — enter it manually" });
  }
  return { rows, skipped };
}

/** One OCR reading of the whole PDF at one render scale. */
async function readAtScale({ PDFParse, bytes, scale, worker, loadImage, createCanvas, log }) {
  const parser = new PDFParse({ data: bytes });
  let shots;
  try {
    shots = await parser.getScreenshot({ scale });
  } finally {
    await parser.destroy();
  }
  const rows = [];
  const skipped = [];
  let headerDateRaw = null;
  const pages = [];
  const ocrData = [];
  for (const page of shots.pages) {
    const buf = page.nodeBuffer ?? (page.dataUrl ? Buffer.from(page.dataUrl.split(",")[1], "base64") : null);
    if (!buf) continue;
    const { data } = await worker.recognize(buf, {}, { blocks: true, text: true });
    if (!headerDateRaw && data.text) headerDateRaw = findOcrHeaderDate(data.text);
    const img = await loadImage(buf);
    pages.push({ buf, width: page.width ?? img.width, height: img.height });
    ocrData.push(data);
  }

  const { layouts, missing, phantomRupee } = await columnLayoutsForPages({ worker, pages, loadImage, createCanvas, ocrData });
  if (missing.length) log(`  [${scale}×] column header not readable on page(s) ${missing.join(", ")} — using the previous page's columns`);

  for (const [i, data] of ocrData.entries()) {
    const { width: pageWidth, height: pageHeight } = pages[i];
    let pageRows = 0;
    for (const block of data.blocks ?? []) {
      for (const para of block.paragraphs ?? []) {
        for (const line of para.lines ?? []) {
          const words = line.words.map((w) => ({
            text: w.text,
            x0: w.bbox.x0,
            x1: w.bbox.x1,
            // Per-symbol boxes let classifyOcrLine correct the ₹-glyph
            // misread geometrically (see retailFromSymbols).
            symbols: (w.symbols ?? []).map((s) => ({ text: s.text, x0: s.bbox.x0, x1: s.bbox.x1 })),
          }));
          const parsed = classifyOcrLine(words, pageWidth, layouts[i]);
          if (!parsed) continue;
          const yc = (line.bbox.y0 + line.bbox.y1) / 2 / pageHeight;
          if (parsed.error) {
            // parsed.context is redacted to the name+retail zone — it can
            // never contain the dealer column.
            skipped.push({ line: `page ${i + 1}: ${parsed.context ?? ""}`, reason: parsed.error, page: i + 1, yc });
            continue;
          }
          rows.push({ ...parsed, page: i + 1, yc });
          pageRows++;
        }
      }
    }
    log(`  [${scale}×] page ${i + 1}/${ocrData.length}: ${pageRows} rows`);
  }
  return { rows, skipped, headerDateRaw, pages: ocrData.length, phantomRupee };
}

/** Render each PDF page and OCR it into rows — twice, at two render scales,
 *  keeping only rows both readings agree on (reconcileOcrReadings).
 *  Returns { rows, skipped, headerDateRaw, pages }. */
export async function ocrPriceListPdf(filePath, { scales = [3, 2], log = () => {} } = {}) {
  let PDFParse, createWorker, OEM;
  try {
    ({ PDFParse } = await import("pdf-parse"));
    ({ createWorker, OEM } = await import("tesseract.js"));
    require.resolve("@napi-rs/canvas"); // page rendering needs a node canvas
  } catch {
    throw new Error(
      "OCR mode needs pdf-parse, tesseract.js, @tesseract.js-data/eng and @napi-rs/canvas.\n" +
      "They're in devDependencies — run: npm install",
    );
  }
  const langDir = require.resolve("@tesseract.js-data/eng/package.json").replace(/package\.json$/, "4.0.0");
  const { loadImage, createCanvas } = await import("@napi-rs/canvas");
  const bytes = readFileSync(filePath);

  const worker = await createWorker("eng", OEM.LSTM_ONLY, {
    langPath: langDir,
    gzip: true,
    cacheMethod: "none",
  });
  const reads = [];
  try {
    for (const scale of scales) {
      reads.push(await readAtScale({ PDFParse, bytes, scale, worker, loadImage, createCanvas, log }));
    }
  } finally {
    await worker.terminate();
  }
  const [primary, secondary] = reads;
  if (!primary.phantomRupee) log("  retail prices print without a ₹ glyph — a leading 3 is kept as a real digit");

  const strip = ({ page, yc, ...r }) => r;
  if (!secondary) return { rows: primary.rows.map(strip), skipped: primary.skipped.map(({ line, reason }) => ({ line, reason })), headerDateRaw: primary.headerDateRaw, pages: primary.pages };
  const { rows, skipped } = reconcileOcrReadings(primary, secondary);
  log(`  OCR consensus (${scales.join("× vs ")}×): ${rows.length} rows agree · ${skipped.length} for manual entry`);
  return { rows, skipped, headerDateRaw: primary.headerDateRaw ?? secondary.headerDateRaw, pages: primary.pages };
}
