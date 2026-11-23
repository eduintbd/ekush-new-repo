// The official investor tax certificate as a real PDF.
//
// src/lib/tax-certificate-html.ts is the source of truth for this document: it
// is what the investor prints from the browser. This file redraws that exact
// page (both the cash-dividend layout and the CIP layout) with jsPDF so an API
// route can hand the certificate to a machine caller, which has no browser to
// print from.
//
// Deliberately NOT rendered through a headless browser, for the reason given in
// investment-update-pdf.ts: puppeteer-core + a ~50 MB chromium download at
// runtime, versus jsPDF which is already a dependency and has no cold start.
//
// Every measurement below is the HTML's own CSS value converted to mm (the
// names say which rule it came from), and every figure, date, registration
// number and ID line comes from the helpers exported by the HTML builder, so
// the two documents cannot drift apart in content. Change the HTML first, then
// mirror the change here.
//
// Fonts: the HTML uses Arial; the PDF uses the built-in Helvetica (metrically
// equivalent). Built-in PDF fonts only cover Latin-1, so every string goes
// through latin1() before it is drawn — see that function.

import { jsPDF } from "jspdf";
import fs from "fs";
import path from "path";
import {
  DASH,
  FUND_REG,
  fmt,
  fmtDateShort,
  idLineHtml,
  type TaxCertificateData,
} from "@/lib/tax-certificate-html";

// ── Units ────────────────────────────────────────────────────────────────
const PT = 25.4 / 72; // 1 CSS/PDF point in mm
const PX = 25.4 / 96; // 1 CSS pixel in mm

// ── Page geometry (from the #tax-cert wrapper) ───────────────────────────
const PAGE_W = 210;
// The HTML page is `min-height:295mm` and its footer is pinned to the bottom of
// that box, so the band ends 2mm above the A4 sheet edge. Kept as-is.
const SHEET_H = 295;
const MARGIN_X = 18;
const CONTENT_W = PAGE_W - MARGIN_X * 2;
const PAD_TOP = 1.2 * 25.4; // "1.2in" top margin (AMC request)

const ORANGE: [number, number, number] = [242, 112, 35]; // #F27023
const GREY_BG: [number, number, number] = [240, 240, 240]; // #f0f0f0

type FontStyle = "normal" | "bold" | "italic";

// ── Images ───────────────────────────────────────────────────────────────
const assetCache = new Map<string, string | null>();

/** A PNG in public/ as a data URL, read once per process (see print-assets.ts). */
function publicPngDataUrl(filename: string): string | null {
  const hit = assetCache.get(filename);
  if (hit !== undefined) return hit;
  let value: string | null;
  try {
    const abs = path.join(process.cwd(), "public", filename);
    value = `data:image/png;base64,${fs.readFileSync(abs).toString("base64")}`;
  } catch {
    // A missing asset must not block the certificate — it renders without it.
    value = null;
  }
  assetCache.set(filename, value);
  return value;
}

function imageFormat(dataUrl: string): string {
  const m = /^data:image\/([a-z0-9+]+)/i.exec(dataUrl);
  const kind = (m?.[1] || "png").toLowerCase();
  return kind === "jpg" || kind === "jpeg" ? "JPEG" : kind.toUpperCase();
}

// ── Text ─────────────────────────────────────────────────────────────────

/**
 * jsPDF's built-in fonts can only draw Latin-1. Anything else (the taka sign,
 * curly quotes, en/em dashes, Bengali digits, accented letters beyond Latin-1)
 * would come out as garbage, so map what has a safe equivalent and replace the
 * rest with "?". The certificate's own fixed wording is already plain ASCII;
 * this matters for names, chalan numbers and other stored values.
 */
export function latin1(input: string): string {
  let s = input
    .replace(/৳\s*/g, "BDT ") // ৳
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/…/g, "...")
    .replace(/•/g, "·")
    .replace(/[  -   　]/g, " ")
    .replace(/[​-‏⁠﻿]/g, "")
    .replace(/[০-৯]/g, (c) => String(c.charCodeAt(0) - 0x09e6)); // Bengali digits
  // Letters with diacritics outside Latin-1 (e.g. "ā") fall back to the base letter.
  s = s.replace(/[^\u0000-ÿ]/g, (c) => {
    const base = c.normalize("NFD").replace(/[̀-ͯ]/g, "");
    return /^[ -ÿ]+$/.test(base) ? base : "?";
  });
  return s;
}

/** Plain text of one of the HTML builder's fragments (tags dropped, entities decoded). */
function htmlToText(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

function setFont(doc: jsPDF, sizePt: number, style: FontStyle = "normal", grey = 0): void {
  doc.setFont("helvetica", style);
  doc.setFontSize(sizePt);
  doc.setTextColor(grey, grey, grey);
}

/**
 * Baseline for a CSS line box: the browser centres the font's content area
 * (Arial: ascent 0.905em, descent 0.212em) in the line box.
 */
function baseline(top: number, lineH: number, sizePt: number): number {
  return top + lineH / 2 + 0.3465 * sizePt * PT;
}

/** Draw one line in a line box whose top edge is `top`. Uses the current font. */
function line(
  doc: jsPDF,
  text: string,
  x: number,
  top: number,
  lineH: number,
  align: "left" | "center" | "right" = "left",
): void {
  doc.text(text, x, baseline(top, lineH, doc.getFontSize()), { align });
}

interface Span {
  text: string;
  bold?: boolean;
}

/**
 * A justified paragraph mixing bold and regular runs (`text-align:justify` with
 * <strong> inside). Returns the height used.
 */
function justifiedParagraph(
  doc: jsPDF,
  spans: Span[],
  x: number,
  top: number,
  width: number,
  sizePt: number,
  lineH: number,
): number {
  // A "word" is a run of non-space text; it can change weight part-way (the
  // full stop straight after the bold fund name).
  type Piece = { text: string; bold: boolean; w: number };
  type Word = { pieces: Piece[]; w: number };
  const words: Word[] = [];
  let current: Word | null = null;
  for (const span of spans) {
    for (const part of span.text.split(/(\s+)/)) {
      if (!part) continue;
      if (/^\s+$/.test(part)) {
        current = null;
        continue;
      }
      doc.setFont("helvetica", span.bold ? "bold" : "normal");
      doc.setFontSize(sizePt);
      const w = doc.getTextWidth(part);
      if (!current) {
        current = { pieces: [], w: 0 };
        words.push(current);
      }
      current.pieces.push({ text: part, bold: !!span.bold, w });
      current.w += w;
    }
  }

  doc.setFont("helvetica", "normal");
  doc.setFontSize(sizePt);
  const spaceW = doc.getTextWidth(" ");

  const lines: Word[][] = [];
  let row: Word[] = [];
  let rowW = 0;
  for (const word of words) {
    const next = row.length ? rowW + spaceW + word.w : word.w;
    if (row.length && next > width) {
      lines.push(row);
      row = [word];
      rowW = word.w;
    } else {
      row.push(word);
      rowW = next;
    }
  }
  if (row.length) lines.push(row);

  lines.forEach((ws, i) => {
    const isLast = i === lines.length - 1;
    const natural = ws.reduce((s, w) => s + w.w, 0);
    const gap =
      !isLast && ws.length > 1 ? (width - natural) / (ws.length - 1) : spaceW;
    const y = baseline(top + i * lineH, lineH, sizePt);
    let cx = x;
    for (const w of ws) {
      for (const p of w.pieces) {
        doc.setFont("helvetica", p.bold ? "bold" : "normal");
        doc.text(p.text, cx, y);
        cx += p.w;
      }
      cx += gap;
    }
  });
  return lines.length * lineH;
}

// ── Bordered tables ──────────────────────────────────────────────────────

interface Cell {
  text: string;
  /** Width as a fraction of the content width (the HTML's colgroup %). */
  w: number;
  align?: "left" | "center" | "right";
  bold?: boolean;
  /** Grey header cell. */
  header?: boolean;
}

const CELL_PAD_X = 8 * PX; // "padding:… 8px"
const BORDER = 1 * PX; // "border:1px solid #000"
// Text sits inside the padding and the cell's half of the shared border.
const CELL_TEXT_INSET = CELL_PAD_X + BORDER / 2;
const CELL_PT = 10; // table cells are 10pt

/** A money cell: right-aligned figure, or the HTML's centred dash for zero. */
function money(n: number, w: number, bold = false): Cell {
  const s = fmt(n);
  return s === DASH
    ? { text: "-", w, align: "center", bold }
    : { text: s, w, align: "right", bold };
}

/**
 * One row of a `border-collapse` table starting at the left margin. Returns the
 * row's height, which is also the distance to the next row's top: collapsed
 * borders are shared, so each row owns one border width in total.
 */
function tableRow(
  doc: jsPDF,
  top: number,
  cells: Cell[],
  lineH: number,
  padY: number,
): number {
  const laid = cells.map((c) => {
    const width = c.w * CONTENT_W;
    const inner = width - CELL_TEXT_INSET * 2;
    setFont(doc, CELL_PT, c.bold || c.header ? "bold" : "normal");
    let size = CELL_PT;
    let lines: string[];
    if (c.align === "right") {
      // Figures never wrap; an exceptionally long one is scaled to its cell.
      const natural = doc.getTextWidth(c.text);
      if (natural > inner) size = Math.max(6, (CELL_PT * inner) / natural);
      lines = [c.text];
    } else {
      lines = doc.splitTextToSize(c.text, inner) as string[];
    }
    return { c, width, lines, size };
  });
  const maxLines = Math.max(1, ...laid.map((l) => l.lines.length));
  const h = maxLines * lineH + padY * 2 + BORDER;

  doc.setDrawColor(0, 0, 0);
  doc.setLineWidth(BORDER);
  let x = MARGIN_X;
  for (const { c, width, lines, size } of laid) {
    if (c.header) {
      doc.setFillColor(...GREY_BG);
      doc.rect(x, top, width, h, "FD");
    } else {
      doc.rect(x, top, width, h, "S");
    }
    setFont(doc, size, c.bold || c.header ? "bold" : "normal");
    const align = c.align ?? "left";
    const tx =
      align === "right"
        ? x + width - CELL_TEXT_INSET
        : align === "center"
          ? x + width / 2
          : x + CELL_TEXT_INSET;
    // Cells are vertically centred (the default for table cells).
    const blockTop = top + (h - lines.length * lineH) / 2;
    lines.forEach((t, i) => {
      doc.text(t, tx, baseline(blockTop + i * lineH, lineH, CELL_PT), { align });
    });
    x += width;
  }
  return h;
}

/** Consecutive rows; returns the table's total height. */
function table(
  doc: jsPDF,
  top: number,
  rows: Cell[][],
  lineH: number,
  padY: number,
): number {
  let y = top;
  for (const r of rows) y += tableRow(doc, y, r, lineH, padY);
  return y - top;
}

// ── Footer ───────────────────────────────────────────────────────────────

/** The orange band with contact details and the verification QR. */
function drawFooter(doc: jsPDF, qrDataUrl: string | null): void {
  const padX = 14;
  const padY = 5;
  const qrBox = 16; // 16mm white tile (box-sizing:border-box), 1mm padding
  const bandH = qrBox + padY * 2;
  const bandTop = SHEET_H - bandH;
  const midY = bandTop + bandH / 2;

  doc.setFillColor(...ORANGE);
  doc.rect(0, bandTop, PAGE_W, bandH, "F");

  const white = () => doc.setTextColor(255, 255, 255);

  // Left: company name + address.
  const nameLH = 9.5 * 1.5 * PT;
  const addrLH = 8.5 * 1.5 * PT;
  const leftTop = midY - (nameLH + addrLH) / 2;
  const company = "Ekush Wealth Management Limited";
  const address = "House 17, Road 1, Block A, Niketon, Dhaka-1212";
  setFont(doc, 9.5, "bold");
  white();
  const companyW = doc.getTextWidth(company);
  line(doc, company, padX, leftTop, nameLH);
  setFont(doc, 8.5, "normal");
  white();
  const leftW = Math.max(companyW, doc.getTextWidth(address));
  line(doc, address, padX, leftTop + nameLH, addrLH);

  // Middle: two right-aligned columns, 6mm apart, inside 8mm side padding.
  // `justify-content:space-between` puts equal gaps either side of the block.
  const col1 = ["info@ekushwml.com", "www.ekushwml.com"];
  const col2 = ["+8801713-086101", "+8801303-957569"];
  const midLH = 8.5 * 1.6 * PT;
  const w1 = Math.max(...col1.map((t) => doc.getTextWidth(t)));
  const w2 = Math.max(...col2.map((t) => doc.getTextWidth(t)));
  const midW = 8 + w1 + 6 + w2 + 8;
  const free = PAGE_W - padX * 2 - leftW - midW - qrBox;
  const midLeft = padX + leftW + Math.max(0, free / 2);
  const midTop = midY - midLH;
  const col1Right = midLeft + 8 + w1;
  const col2Right = col1Right + 6 + w2;
  col1.forEach((t, i) => line(doc, t, col1Right, midTop + i * midLH, midLH, "right"));
  col2.forEach((t, i) => line(doc, t, col2Right, midTop + i * midLH, midLH, "right"));

  // Right: QR on a white rounded tile.
  const qrX = PAGE_W - padX - qrBox;
  const qrY = midY - qrBox / 2;
  doc.setFillColor(255, 255, 255);
  doc.roundedRect(qrX, qrY, qrBox, qrBox, 2 * PX, 2 * PX, "F");
  if (qrDataUrl) {
    try {
      doc.addImage(qrDataUrl, imageFormat(qrDataUrl), qrX + 1, qrY + 1, qrBox - 2, qrBox - 2);
    } catch {
      // Unreadable image: leave the white tile.
    }
  }
}

// ── The certificate ──────────────────────────────────────────────────────

/**
 * Draw one certificate onto the current page of `doc` (A4 portrait, mm).
 * Returns the same doc so several certificates can be chained into one file.
 */
export function drawTaxCertificate(doc: jsPDF, data: TaxCertificateData): jsPDF {
  // Same branch as buildTaxCertificateBody().
  const isCip = (data.dividendMethod || "").toUpperCase() === "CIP";

  const regInfo = FUND_REG[data.fundCode] || FUND_REG.EFUF;
  const title = data.investorTitle || "Mr./Ms.";
  const issueYear = data.periodEnd
    ? new Date(data.periodEnd).getFullYear()
    : new Date().getFullYear();
  const issueDate = `1st July ${issueYear}`;
  const holder = latin1(`${title} ${data.investorName}`);
  const fundName = latin1(data.fundName);

  // Cash layout only: dividend/chalan blocks and the denser "compact" spacing
  // that keeps them on one page. The CIP layout always uses the roomy values.
  const hasDividend =
    !isCip &&
    (data.totalGrossDividend !== 0 || data.totalTax !== 0 || data.totalNetDividend !== 0);
  const hasChalan = hasDividend && !!(data.chalanNumber || data.chalanDate);
  const compact = hasDividend || hasChalan;

  const lh = compact ? 1.32 : 1.45; // body line-height
  const cellPadY = (compact ? 2 : 4) * PX;
  const fundTopMargin = compact ? 4 : 8;
  const regBottomMargin = compact ? 3 : 6;
  const figuresBottomMargin = compact ? 3 : 8;
  const noteTopMargin = compact ? 3 : 6;
  const LH = (sizePt: number) => sizePt * lh * PT;

  // Logo: anchored to the page, top 16mm / right 18mm, 52mm wide, height auto.
  const logo = data.logoDataUrl ?? publicPngDataUrl("ekush-logo.png");
  if (logo) {
    try {
      const props = doc.getImageProperties(logo);
      const w = 52;
      const h = (w * props.height) / props.width;
      doc.addImage(logo, imageFormat(logo), PAGE_W - MARGIN_X - w, 16, w, h);
    } catch {
      // Unreadable image: the letter still stands without its logo.
    }
  }

  let y = PAD_TOP;

  // Header: issue date + investor.
  setFont(doc, 11, "bold");
  line(doc, issueDate, MARGIN_X, y, LH(11));
  y += LH(11) + 6;
  for (const t of doc.splitTextToSize(holder, CONTENT_W) as string[]) {
    line(doc, t, MARGIN_X, y, LH(11));
    y += LH(11);
  }
  setFont(doc, 10, "normal");
  const idLine = latin1(htmlToText(idLineHtml(data, isCip ? "National ID" : "NID")));
  line(doc, idLine, MARGIN_X, y, LH(10));
  y += LH(10);
  line(doc, latin1(`TIN: ${data.tinNumber || "N/A"}`), MARGIN_X, y, LH(10));
  y += LH(10);

  // Fund block.
  y += fundTopMargin;
  setFont(doc, 15, "bold");
  for (const t of doc.splitTextToSize(fundName.toUpperCase(), CONTENT_W) as string[]) {
    line(doc, t, PAGE_W / 2, y, LH(15), "center");
    y += LH(15);
  }
  y += 2;
  setFont(doc, 9.5, "normal", 0x33);
  for (const t of [
    "Registered under the Bangladesh Securities & Exchange Commission",
    "(Mutual Fund) Rules, 2001.",
  ]) {
    line(doc, t, PAGE_W / 2, y, LH(9.5), "center");
    y += LH(9.5);
  }
  y += 4;

  // Registration table: shrink-wrapped and centred, no borders.
  const regRows: Array<[string, string]> = [
    ["Registration No", regInfo.regNo],
    ["Sponsor", "Ekush Wealth Management Limited"],
    ["Asset Manager", "Ekush Wealth Management Limited"],
    ["Trustee", "Sandhani Life Insurance Co. Ltd"],
    ["Custodian", "BRAC Bank Limited"],
  ];
  setFont(doc, 10, "bold");
  const regLabelW = Math.max(...regRows.map(([l]) => doc.getTextWidth(l)));
  setFont(doc, 10, "normal");
  const regValueW = Math.max(...regRows.map(([, v]) => doc.getTextWidth(v)));
  const regColonW = doc.getTextWidth(":") + 16 * PX;
  const regLeft = (PAGE_W - (regLabelW + regColonW + regValueW)) / 2;
  const regRowH = LH(10) + 2 * PX;
  for (const [label, value] of regRows) {
    setFont(doc, 10, "bold");
    line(doc, label, regLeft, y, regRowH);
    setFont(doc, 10, "normal");
    line(doc, ":", regLeft + regLabelW + 8 * PX, y, regRowH);
    line(doc, value, regLeft + regLabelW + regColonW, y, regRowH);
    y += regRowH;
  }
  y += regBottomMargin;

  // To Whom It May Concern (underlined).
  setFont(doc, 12.5, "bold");
  const heading = "To Whom It May Concern";
  line(doc, heading, PAGE_W / 2, y, LH(12.5), "center");
  const headingW = doc.getTextWidth(heading);
  const underlineY = baseline(y, LH(12.5), 12.5) + 0.1 * 12.5 * PT;
  doc.setDrawColor(0, 0, 0);
  doc.setLineWidth(0.06 * 12.5 * PT);
  doc.line(PAGE_W / 2 - headingW / 2, underlineY, PAGE_W / 2 + headingW / 2, underlineY);
  y += LH(12.5) + 4;

  // Certifying sentence. The CIP letter uses a pronoun taken from the title.
  let pronoun = "Their";
  if (isCip) {
    const t = (data.investorTitle || "").toLowerCase();
    pronoun = /^(mrs|ms|miss)/.test(t) ? "Her" : /^mr/.test(t) ? "His" : "Their";
  }
  setFont(doc, 10.5, "normal");
  y += justifiedParagraph(
    doc,
    [
      { text: "This is to certify " },
      { text: holder, bold: true },
      { text: " is a registered unit holder of " },
      { text: fundName, bold: true },
      {
        text: `. ${pronoun} detailed information regarding investment in the fund is given below:`,
      },
    ],
    MARGIN_X,
    y,
    CONTENT_W,
    10.5,
    LH(10.5),
  );
  y += 5;

  // Investment Period + Investor Code (plain table: 2px cell spacing, 1px padding).
  const infoRows: Array<[string, string]> = [
    [
      "Investment Period",
      `${fmtDateShort(data.periodStart)}, to ${fmtDateShort(data.periodEnd)}`,
    ],
    ["Investor Code", latin1(data.investorCode)],
  ];
  setFont(doc, 10.5, "bold");
  const infoLabelW = Math.max(...infoRows.map(([l]) => doc.getTextWidth(l)));
  const infoRowH = LH(10.5) + 2 * PX;
  const infoGap = 2 * PX;
  const infoLabelX = MARGIN_X + 3 * PX;
  const infoColonX = infoLabelX + infoLabelW + 10 * PX + 3 * PX;
  y += infoGap;
  for (const [label, value] of infoRows) {
    setFont(doc, 10.5, "bold");
    line(doc, label, infoLabelX, y, infoRowH);
    setFont(doc, 10.5, "normal");
    line(doc, ":", infoColonX, y, infoRowH);
    const valueX = infoColonX + doc.getTextWidth(":") + 10 * PX + 3 * PX;
    setFont(doc, 10.5, "bold");
    line(doc, value, valueX, y, infoRowH);
    y += infoRowH + infoGap;
  }
  y += 4;

  const cellLH = LH(CELL_PT);

  if (isCip) {
    // Particulars | Opening | Closing, then the CIP breakdown.
    const wide = 0.56;
    const narrow = (1 - wide) / 2;
    y += table(
      doc,
      y,
      [
        [
          { text: "Particulars", w: wide, header: true },
          { text: "Opening Balances", w: narrow, header: true, align: "center" },
          { text: "Closing Balances", w: narrow, header: true, align: "center" },
        ],
        [
          { text: "Cost Value of Investment", w: wide },
          money(data.beginningCostValue, narrow),
          money(data.endingCostValue, narrow),
        ],
        [
          { text: "Market Value of Investment", w: wide },
          money(data.beginningMarketValue, narrow),
          money(data.endingMarketValue, narrow),
        ],
        [
          { text: "Total Unrealized Gain", w: wide },
          money(data.beginningUnrealizedGain, narrow),
          money(data.endingUnrealizedGain, narrow),
        ],
      ],
      cellLH,
      cellPadY,
    );
    y += 2; // the borderless 2mm spacer row

    //   B (CIP)               = gross dividend (the reinvested amount)
    //   A (Additional Invest) = total additions at cost − the reinvested CIP
    //   C (Redemption)        = total redemption at cost
    //   Net (A+B−C)           = net investment
    const cip = data.totalGrossDividend;
    const additional = data.totalAdditionAtCost - data.totalGrossDividend;
    const labelW = wide + narrow;
    y += table(
      doc,
      y,
      [
        [
          { text: "Total Realized Gain during the Period", w: labelW },
          money(data.totalRealizedGain, narrow),
        ],
        [
          { text: "Additional Investment during the Period (A)", w: labelW },
          money(additional, narrow),
        ],
        [{ text: "Cumulative Investment Plan (CIP) (B)", w: labelW }, money(cip, narrow)],
        [
          { text: "Total Redemption during the Period (C)", w: labelW },
          money(data.totalRedemptionAtCost, narrow),
        ],
        [
          { text: "Net Investment during the Period (A+B-C)", w: labelW },
          money(data.netInvestment, narrow),
        ],
      ],
      cellLH,
      cellPadY,
    );
    y += 4;
  } else {
    // Opening | Closing balances, side by side (32 / 18 / 32 / 18).
    const L = 0.32;
    const V = 0.18;
    y += table(
      doc,
      y,
      [
        [
          { text: "Opening Balances", w: L + V, header: true, align: "center" },
          { text: "Closing Balances", w: L + V, header: true, align: "center" },
        ],
        [
          { text: "Cost Value of Investment", w: L },
          money(data.beginningCostValue, V),
          { text: "Cost Value of Investment", w: L },
          money(data.endingCostValue, V),
        ],
        [
          { text: "Market Value of Investment", w: L },
          money(data.beginningMarketValue, V),
          { text: "Market Value of Investment", w: L },
          money(data.endingMarketValue, V),
        ],
        [
          { text: "Total Unrealized Gain/(Loss)", w: L },
          money(data.beginningUnrealizedGain, V),
          { text: "Total Unrealized Gain/(Loss)", w: L },
          money(data.endingUnrealizedGain, V),
        ],
      ],
      cellLH,
      cellPadY,
    );
    y += 4;

    // During the period (82 / 18 so the divider lines up with the table above).
    const W = 0.82;
    y += table(
      doc,
      y,
      [
        [
          { text: "Total Realized Gain during the Period", w: W },
          money(data.totalRealizedGain, V),
        ],
        [
          { text: "Total Addition during the Period", w: W },
          money(data.totalAdditionAtCost, V),
        ],
        [
          { text: "Total Redemption during the Period", w: W },
          money(data.totalRedemptionAtCost, V),
        ],
        [
          {
            text: "Net Investment (Net of Addition and Redemption) during the Period",
            w: W,
          },
          money(data.netInvestment, V),
        ],
      ],
      cellLH,
      cellPadY,
    );
    y += 4;

    if (hasDividend) {
      y += table(
        doc,
        y,
        [
          [{ text: "Dividend Summary", w: 1, header: true, align: "left" }],
          [{ text: "Gross Dividend", w: W }, money(data.totalGrossDividend, V)],
          [{ text: "Tax Deducted at Source", w: W }, money(data.totalTax, V)],
          [{ text: "Net Dividend", w: W }, money(data.totalNetDividend, V, true)],
        ],
        cellLH,
        cellPadY,
      );
      y += 4;
    }

    if (hasChalan) {
      y += table(
        doc,
        y,
        [
          [
            { text: "Chalan Number", w: W },
            { text: latin1(data.chalanNumber || "-"), w: V, align: "right" },
          ],
          [
            { text: "Chalan Date", w: W },
            { text: latin1(data.chalanDate || "-"), w: V, align: "right" },
          ],
        ],
        cellLH,
        cellPadY,
      );
      y += 4;
    }
  }

  // Closing notes (their vertical margins collapse to the larger of the two).
  setFont(doc, 9, "italic", 0x33);
  line(doc, "(All figures in Bangladeshi Taka)", MARGIN_X, y, LH(9));
  y += LH(9) + Math.max(figuresBottomMargin, noteTopMargin);
  setFont(doc, 9, "italic", 0x55);
  line(
    doc,
    isCip
      ? "This computer-generated statement does not require any signature."
      : "This is a computer-generated certificate and does not require a signature.",
    MARGIN_X,
    y,
    LH(9),
  );

  drawFooter(doc, data.qrDataUrl ?? publicPngDataUrl("cert-qr.png"));
  return doc;
}

/**
 * The investor tax certificate as PDF bytes (A4 portrait, one page).
 *
 * Renders the CIP layout exactly when the HTML builder would
 * (`dividendMethod` is "CIP", any case); otherwise the cash-dividend layout.
 * The logo and QR are read from public/ unless `logoDataUrl` / `qrDataUrl`
 * are supplied on `data`.
 */
export function taxCertificatePdf(data: TaxCertificateData): Uint8Array {
  const doc = new jsPDF({ unit: "mm", format: "a4", orientation: "portrait" });
  drawTaxCertificate(doc, data);
  return new Uint8Array(doc.output("arraybuffer"));
}
