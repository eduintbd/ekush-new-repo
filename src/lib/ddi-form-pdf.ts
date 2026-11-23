// The Auto Debit Instruction (DDI) form as a real PDF.
//
// A jsPDF rendering of src/app/agent/forms/ddi/page.tsx — same sections, same
// wording, same tables, same acknowledgement, same signature boxes. The page is
// the source of truth: the measurements below are its CSS converted to
// millimetres (A4, 20mm top/bottom and 18mm side padding, 10pt Arial, 1.4 line
// height, 1px rules), so a change to the page's wording or layout has to be
// repeated here.
//
// jsPDF rather than Puppeteer for the reason given in investment-update-pdf.ts:
// no chromium download, no cold-start penalty, no new dependency.
//
// Standard PDF fonts only (Helvetica stands in for Arial; the metrics match).
// Those fonts cover WinAnsi and nothing else, so text goes through pdfSafe():
// no taka sign, no curly quotes, no en dashes, no Bangla.

import { jsPDF } from "jspdf";
import type { DdiFormData } from "@/lib/ddi-form-data";
import { getLogoDataUrl } from "@/lib/print-assets";

// ── Units
const PT = 25.4 / 72; // one point in mm
const PX = 25.4 / 96; // one CSS pixel in mm

// ── Page geometry (the page's `.print-page`: 210mm wide, padding 20mm 18mm)
const PAGE_H = 297;
const MARGIN_X = 18;
const MARGIN_Y = 20;
const CONTENT_W = 210 - 2 * MARGIN_X; // 174

// ── Type
const BODY_PT = 10;
const LINE = 1.4; // the page's line-height
const PARA_LINE = 1.5; // the acknowledgement paragraphs' line-height

// ── Tables (td: border 1px solid #000; padding 6px 8px; label cell 45%, #fafafa)
const RULE = PX;
const CELL_PAD_Y = 6 * PX;
const CELL_PAD_X = 8 * PX;
const LABEL_W = CONTENT_W * 0.45;

type Cell = { text: string; width: number; label?: boolean };

/** Replace what the standard fonts cannot draw with something they can. */
export function pdfSafe(value: string | null | undefined): string {
  return String(value ?? "")
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/…/g, "...")
    .replace(/৳/g, "BDT ") // the taka sign
    .replace(/[  -  ]/g, " ")
    .replace(/[​-‏﻿]/g, "")
    .replace(/[^\x09\x0A\x20-\x7E¡-ÿ]/g, "?");
}

/** DD/MM/YYYY. UTC, like every date sip-dates.ts produces — a date on a bank
 *  mandate must not depend on the timezone of the machine that printed it. */
function fmtDate(d: Date): string {
  return `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}`;
}

function toBytes(src: Uint8Array | string): Uint8Array | null {
  if (typeof src !== "string") return src;
  const m = /^data:[^;,]*;base64,([\s\S]*)$/.exec(src);
  if (!m) return null;
  return new Uint8Array(Buffer.from(m[1], "base64"));
}

function imageFormat(b: Uint8Array): "PNG" | "JPEG" | null {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "PNG";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "JPEG";
  return null;
}

export function ddiFormPdf(data: DdiFormData): Uint8Array {
  // Compressed: the logo and a signature are otherwise stored as raw pixels.
  const doc = new jsPDF({ unit: "mm", format: "a4", orientation: "portrait", compress: true });
  // The title is letter-spaced. Character spacing is PDF text state that
  // outlives the text call that set it, so pin the default to an explicit 0:
  // every other string then resets it.
  doc.setCharSpace(0);
  doc.setTextColor(0, 0, 0);
  doc.setDrawColor(0, 0, 0);
  doc.setLineWidth(RULE);

  let y = MARGIN_Y;

  const font = (style: "normal" | "bold" | "italic" | "bolditalic", pt: number) => {
    doc.setFont("helvetica", style);
    doc.setFontSize(pt);
  };
  /** Height of one line box. */
  const lineH = (pt: number, factor = LINE) => pt * PT * factor;
  /** Baseline of text in a line box whose top edge is `top` — where a browser
   *  puts it: half-leading above, then Arial's ascent. */
  const baseline = (top: number, pt: number, factor = LINE) =>
    top + lineH(pt, factor) / 2 + 0.3465 * pt * PT;
  /** Start a new page unless `h` more millimetres fit on this one. */
  const ensure = (h: number) => {
    if (y + h > PAGE_H - MARGIN_Y + 0.01) {
      doc.addPage();
      y = MARGIN_Y;
    }
  };

  const sectionHeaderH = lineH(12) + 3;
  const sectionHeader = (text: string) => {
    font("bold", 12);
    doc.text(text, MARGIN_X, baseline(y, 12));
    y += sectionHeaderH;
  };

  const cellLines = (c: Cell): string[] => {
    font(c.label ? "bold" : "normal", BODY_PT);
    return doc.splitTextToSize(c.text, c.width - 2 * CELL_PAD_X) as string[];
  };
  const rowHeight = (cells: Cell[]) =>
    Math.max(...cells.map((c) => cellLines(c).length)) * lineH(BODY_PT) + 2 * CELL_PAD_Y;
  const tableHeight = (rows: Cell[][]) => rows.reduce((s, r) => s + rowHeight(r), 0);

  const table = (rows: Cell[][]) => {
    for (const cells of rows) {
      const h = rowHeight(cells);
      ensure(h);
      let x = MARGIN_X;
      for (const c of cells) {
        if (c.label) {
          doc.setFillColor(250, 250, 250);
          doc.rect(x, y, c.width, h, "FD");
        } else {
          doc.rect(x, y, c.width, h, "S");
        }
        const lines = cellLines(c); // also selects the cell's font
        // Cells are vertically centred, as table cells are by default.
        let top = y + (h - lines.length * lineH(BODY_PT)) / 2;
        for (const line of lines) {
          if (line) doc.text(line, x + CELL_PAD_X, baseline(top, BODY_PT));
          top += lineH(BODY_PT);
        }
        x += c.width;
      }
      y += h;
    }
  };
  const twoCol = (pairs: Array<[string, string]>): Cell[][] =>
    pairs.map(([label, value]) => [
      { text: label, width: LABEL_W, label: true },
      { text: pdfSafe(value), width: CONTENT_W - LABEL_W },
    ]);

  const paragraphLines = (text: string): string[] => {
    font("normal", BODY_PT);
    return doc.splitTextToSize(text, CONTENT_W) as string[];
  };
  const paragraphH = (text: string) =>
    paragraphLines(text).length * lineH(BODY_PT, PARA_LINE) + 4;
  /** A justified paragraph. Words are placed one by one rather than through
   *  jsPDF's word-spacing operator, which would leak into later text. */
  const paragraph = (text: string) => {
    const lines = paragraphLines(text);
    lines.forEach((line, i) => {
      const by = baseline(y, BODY_PT, PARA_LINE);
      const words = line.trim().split(/\s+/);
      if (i === lines.length - 1 || words.length < 2) {
        doc.text(line.trim(), MARGIN_X, by);
      } else {
        const used = words.reduce((s, w) => s + doc.getTextWidth(w), 0);
        const gap = (CONTENT_W - used) / (words.length - 1);
        let x = MARGIN_X;
        for (const w of words) {
          doc.text(w, x, by);
          x += doc.getTextWidth(w) + gap;
        }
      }
      y += lineH(BODY_PT, PARA_LINE);
    });
    y += 4;
  };

  const fundName = pdfSafe(data.fundBank.name);
  const holder = pdfSafe(data.accountHolderName);

  // ── Letterhead: three lines on the left, logo on the right, both centred on
  //    the logo's 22mm.
  const LOGO_H = 22;
  {
    const l1 = lineH(14);
    const l2 = lineH(11);
    let top = y + (LOGO_H - (l1 + 2 + l2 + 1 + l2)) / 2;
    font("bolditalic", 14);
    doc.text("Systematic Investment Plan", MARGIN_X, baseline(top, 14));
    top += l1 + 2;
    font("normal", 11);
    doc.text("Asset Manager: Ekush Wealth Management Limited", MARGIN_X, baseline(top, 11));
    top += l2 + 1;
    font("bold", 11);
    doc.text(`Mutual Fund: ${fundName}`, MARGIN_X, baseline(top, 11));

    const logo = getLogoDataUrl();
    if (logo) {
      try {
        const p = doc.getImageProperties(logo);
        const w = (LOGO_H * p.width) / p.height;
        doc.addImage(logo, "PNG", MARGIN_X + CONTENT_W - w, y, w, LOGO_H);
      } catch {
        // A missing or unreadable logo must not stop the mandate printing.
      }
    }
    y += LOGO_H + 10;
  }

  // ── Title: 18pt bold, 3px letter-spacing, centred, ruled underneath.
  {
    const title = "AUTO DEBIT INSTRUCTION FORM";
    const spacing = 3 * PX;
    font("bold", 18);
    const w = doc.getTextWidth(title) + spacing * title.length;
    doc.text(title, MARGIN_X + (CONTENT_W - w) / 2, baseline(y, 18), { charSpace: spacing });
    y += lineH(18) + 3;
    doc.line(MARGIN_X, y, MARGIN_X + CONTENT_W, y);
    y += 8;
  }

  // ── Date of application: one 8mm box per digit, DDMMYYYY.
  {
    const BOX = 8;
    font("bold", BODY_PT);
    const label = "Date of Application";
    doc.text(label, MARGIN_X, baseline(y + (BOX - lineH(BODY_PT)) / 2, BODY_PT));
    let x = MARGIN_X + doc.getTextWidth(label) + 4;
    font("bold", 11);
    for (const digit of fmtDate(data.applicationDate).replace(/\//g, "")) {
      doc.rect(x, y, BOX, BOX, "S");
      doc.text(digit, x + BOX / 2, baseline(y + (BOX - lineH(11)) / 2, 11), { align: "center" });
      x += BOX + 1;
    }
    y += BOX + 8;
  }

  // ── Investor's information
  sectionHeader("INVESTOR'S INFORMATION");
  table([
    [
      { text: "Name of the Investor", width: CONTENT_W * 0.25, label: true },
      { text: holder, width: CONTENT_W * 0.42 },
      { text: "Investor Code", width: CONTENT_W * 0.18, label: true },
      { text: pdfSafe(data.investorCode), width: CONTENT_W * 0.15 },
    ],
  ]);
  y += 6;

  // ── DDI information
  const ddiRows = twoCol([
    ["DDI START DATE", fmtDate(data.startDate)],
    ["DDI END DATE", fmtDate(data.endDate)],
    ["SIP TENURE", `${String(data.tenureYears).padStart(2, "0")} ${data.tenureYears === 1 ? "year" : "years"}`],
    ["DDI PULL DATE OF THE MONTH", data.debitDayLabel],
    ["MONTHLY DDI AMOUNT (BDT)", `BDT ${data.amount.toLocaleString("en-IN")}`],
  ]);
  ensure(sectionHeaderH + rowHeight(ddiRows[0]));
  sectionHeader("DIRECT DEBIT INSTRUCTION (DDI) INFORMATION");
  table(ddiRows);
  y += 4;

  table(
    twoCol([
      ["BANK ACCOUNT NAME", data.investorBank.accountName || data.accountHolderName],
      ["BANK ACCOUNT NUMBER", data.investorBank.accountNumber],
      ["BANK NAME", data.investorBank.bankName],
      ["BRANCH NAME", data.investorBank.branchName],
      ["ROUTING NUMBER", data.investorBank.routingNumber],
    ]),
  );
  y += 6;

  // ── Fund's collection bank
  const fundRows = twoCol([
    ["BANK ACCOUNT NAME", data.fundBank.name],
    ["BANK ACCOUNT NUMBER", data.fundBank.accountNo],
    ["BANK NAME", data.fundBank.bankName],
    ["BRANCH NAME", data.fundBank.branch],
    ["ROUTING NUMBER", data.fundBank.routing],
  ]);
  // Keep the heading and its table together.
  ensure(sectionHeaderH + tableHeight(fundRows));
  const fundHeadingBaseline = baseline(y, 12);
  sectionHeader("FUND'S (COLLECTION) BANK DETAILS");
  font("normal", 9);
  doc.setTextColor(102, 102, 102);
  doc.text("FILLED BY OFFICE", MARGIN_X + CONTENT_W, fundHeadingBaseline, { align: "right" });
  doc.setTextColor(0, 0, 0);
  table(fundRows);
  y += 6;

  // ── Acknowledgement
  const ack1 =
    "I/ We, maintaining an account with the above-mentioned bank, hereby would like to inform you that I/we have " +
    `authorized ${fundName} to debit my/our account through online fund transfer processes by an ` +
    "amount not exceeding the above-mentioned amount. The auto debit instruction will be initiated by the designated " +
    `Bank at the instruction of ${fundName} managed by Ekush Wealth Management Limited. The ` +
    "account shall be debited on a monthly basis and the instruction shall be valid from the debit start date to debit " +
    "end date as mentioned above.";
  const ack2 =
    "I have read and understood the terms and conditions of payment through the Auto-debit payment process, which " +
    "may be altered, modified, and replaced from time to time by Ekush Wealth Management Limited as per regulatory " +
    "requirements.";

  // Signature block: heading, 20mm, then a 25mm signing space above the rule
  // and the caption under it.
  const SIG_SPACE = 25;
  const signatureBlockH = sectionHeaderH - 3 + 20 + SIG_SPACE + 2 + lineH(BODY_PT);
  const ackH = sectionHeaderH + paragraphH(ack1) + paragraphH(ack2);

  // The acknowledgement and the signatures under it are one statement: never
  // split a paragraph across pages, and keep the signatures on the same page
  // as the text they sign whenever both fit on one.
  ensure(ackH + 4 + signatureBlockH);
  ensure(ackH);
  sectionHeader("INVESTOR ACKNOWLEDGEMENT");
  paragraph(ack1);
  paragraph(ack2);
  y += 4; // the signature heading's 8mm top margin, less the paragraph's 4mm

  ensure(signatureBlockH);
  sectionHeader("SIGNATURES AS PER THE BANK ACCOUNT");
  y += 20 - 3;

  const BOX_W = CONTENT_W * 0.45;
  const leftX = MARGIN_X;
  const rightX = MARGIN_X + CONTENT_W - BOX_W;
  const ruleY = y + SIG_SPACE;

  // The investor's stored signature, 20mm high at most, centred above the rule.
  if (data.signature) {
    try {
      const bytes = toBytes(data.signature);
      const format = bytes ? imageFormat(bytes) : null;
      if (bytes && format) {
        const p = doc.getImageProperties(bytes);
        const MAX_H = 20;
        const scale = Math.min(MAX_H / p.height, BOX_W / p.width);
        const w = p.width * scale;
        const h = p.height * scale;
        doc.addImage(bytes, format, leftX + (BOX_W - w) / 2, ruleY - 2 - h, w, h);
      }
    } catch {
      // Unreadable image: leave the line blank for a wet signature.
    }
  }

  const captionY = baseline(ruleY + 2, BODY_PT);
  doc.line(leftX, ruleY, leftX + BOX_W, ruleY);
  font("normal", BODY_PT);
  doc.text("Principal Applicant", leftX + BOX_W / 2, captionY, { align: "center" });

  doc.line(rightX, ruleY, rightX + BOX_W, ruleY);
  const joint = pdfSafe(data.jointApplicantName).trim();
  if (joint) {
    font("bold", BODY_PT);
    const lines = doc.splitTextToSize(joint, BOX_W) as string[];
    lines.forEach((line, i) =>
      doc.text(line, rightX + BOX_W / 2, captionY + i * lineH(BODY_PT), { align: "center" }),
    );
  } else {
    doc.text("Joint Applicant (If Any)", rightX + BOX_W / 2, captionY, { align: "center" });
  }

  return new Uint8Array(doc.output("arraybuffer"));
}
