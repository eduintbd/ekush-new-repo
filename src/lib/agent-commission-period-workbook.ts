// ExcelJS workbook for the billing-period block on /admin/agents/[id]:
// exactly the figures the block shows for START → END, so the file can never
// disagree with the screen it was downloaded from. Sheets: Summary /
// Per investor / Trail detail / Upfront replay / Terms used.

import ExcelJS from "exceljs";
import type { PeriodResult } from "@/lib/agent-commission-period";

const money = "#,##0.00";
const pct4 = "0.0000%";
const day = (d: Date) => d.toISOString().slice(0, 10);

export async function buildAgentPeriodWorkbook(r: PeriodResult): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "X-System";
  wb.created = new Date();

  buildSummary(wb, r);
  buildLegs(wb, r);
  buildTrail(wb, r);
  buildReplay(wb, r);
  buildTerms(wb, r);

  return Buffer.from(await wb.xlsx.writeBuffer());
}

function startLabel(r: PeriodResult): string {
  return r.period.start ? day(r.period.start) : "inception";
}

function buildSummary(wb: ExcelJS.Workbook, r: PeriodResult): void {
  const s = wb.addWorksheet("Summary");
  s.columns = [
    { header: "", key: "k", width: 34 },
    { header: "", key: "v", width: 22 },
  ];
  const rows: Array<[string, string | number, string?]> = [
    ["Agent", `${r.agentCode} — ${r.agentName}`],
    ["Billing period start", startLabel(r)],
    ["Billing period end", day(r.period.end)],
    ["Generated", new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC"],
    ["", ""],
    ["Trades in period", r.totals.txCount],
    ["Inflow in period (BDT)", r.totals.inflow, money],
    ["Outflow in period (BDT)", r.totals.outflow, money],
    ["", ""],
    ["Book peak before period (BDT)", r.peakBefore, money],
    ["Book peak at period end (BDT)", r.peakEnd, money],
    ["Book net principal at period end (BDT)", r.netPrincipalEnd, money],
    ["New money (upfront base, BDT)", r.newMoney, money],
    ["Upfront rate (blended)", r.blendedPct, pct4],
    ["UPFRONT EARNED (BDT)", r.upfront, money],
    ["CIP reinvestment excluded (BDT)", r.cipOffset, money],
    ["", ""],
    ["TRAIL EARNED (BDT)", r.totals.trail, money],
    ["", ""],
    ["TOTAL FOR PERIOD (BDT)", r.totals.total, money],
  ];
  for (const [k, v, fmt] of rows) {
    const row = s.addRow({ k, v });
    if (fmt) row.getCell("v").numFmt = fmt;
    if (/^(UPFRONT|TRAIL|TOTAL)/.test(k)) row.font = { bold: true };
  }
  s.addRow({});
  if (r.period.error) s.addRow({ k: "NOTE", v: r.period.error }).font = { bold: true, color: { argb: "FFB45309" } };
  if (r.replayError) s.addRow({ k: "UPFRONT REPLAY FAILED", v: r.replayError }).font = { bold: true, color: { argb: "FFB91C1C" } };
  if (!r.upfrontEntitledAtEnd)
    s.addRow({ k: "Upfront suspended on period end", v: "Figure shown is what the replay earned; under suspension it is forfeited." });
  if (r.unratedFunds.length)
    s.addRow({ k: "No term covers", v: r.unratedFunds.join(", ") + " — new money in these funds earned no upfront" });
  if (r.warnings.length) {
    s.addRow({});
    s.addRow({ k: `${r.warnings.length} data warning(s)` }).font = { bold: true };
    for (const w of r.warnings) s.addRow({ k: `${w.investorCode}${w.fundCode ? ` · ${w.fundCode}` : ""} [${w.kind}]`, v: w.detail });
  }
  s.addRow({});
  const notes = [
    "Upfront: the agent's whole book (every sourced investor, all funds) is replayed as one net-principal series from inception. Upfront for the period is paid on new highs reached INSIDE the period above the peak the book had already reached BEFORE it, at the upfront % of the term in force on the end date for the fund that received the money. Redemptions never lower the peak; CIP reinvestment is excluded.",
    "Trail: for each investor × fund, the average of (units held × NAV) over the NAV days inside the period × annual trail rate × days in period ÷ 365. A period crossing the investor's 12-month anniversary is split: Y1 rate before it, Y2+ rate from it.",
    "# txns, inflow and outflow count trades inside the period only. Net principal is cumulative from sourcing to the period end.",
    "This workbook is a view of the period. Posting to commission runs is done from the billing cut-off on the agent page, not from this file.",
  ];
  for (const n of notes) {
    const row = s.addRow({ k: n });
    s.mergeCells(row.number, 1, row.number, 2);
    row.alignment = { wrapText: true, vertical: "top" };
    row.height = 48;
  }
}

function buildLegs(wb: ExcelJS.Workbook, r: PeriodResult): void {
  const s = wb.addWorksheet("Per investor");
  s.columns = [
    { header: "Investor", key: "inv", width: 11 },
    { header: "Name", key: "name", width: 28 },
    { header: "Fund", key: "fund", width: 8 },
    { header: "# txns", key: "n", width: 8 },
    { header: "Inflow (BDT)", key: "in", width: 16, style: { numFmt: money } },
    { header: "Outflow (BDT)", key: "out", width: 16, style: { numFmt: money } },
    { header: "Net principal at end (BDT)", key: "net", width: 22, style: { numFmt: money } },
    { header: "New money (BDT)", key: "new", width: 16, style: { numFmt: money } },
    { header: "Upfront %", key: "rate", width: 11, style: { numFmt: pct4 } },
    { header: "Upfront (BDT)", key: "up", width: 15, style: { numFmt: money } },
    { header: "Trail (BDT)", key: "trail", width: 14, style: { numFmt: money } },
    { header: "Total (BDT)", key: "tot", width: 14, style: { numFmt: money } },
  ];
  s.getRow(1).font = { bold: true };
  s.views = [{ state: "frozen", ySplit: 1 }];
  for (const l of r.legs) {
    s.addRow({
      inv: l.investorCode,
      name: l.investorName,
      fund: l.fundCode,
      n: l.txCount,
      in: l.inflow,
      out: l.outflow,
      net: l.netPrincipalEnd,
      new: l.newMoney,
      rate: l.upfrontPct,
      up: l.upfront,
      trail: l.trail,
      tot: Math.round((l.upfront + l.trail) * 100) / 100,
    });
  }
  if (r.legs.length) {
    const first = 2;
    const last = r.legs.length + 1;
    const tot = s.addRow({ inv: "TOTAL" });
    for (const [key, col] of [
      ["n", "D"],
      ["in", "E"],
      ["out", "F"],
      ["net", "G"],
      ["new", "H"],
      ["up", "J"],
      ["trail", "K"],
      ["tot", "L"],
    ] as const) {
      tot.getCell(key).value = { formula: `SUM(${col}${first}:${col}${last})`, result: undefined };
    }
    tot.font = { bold: true };
    tot.border = { top: { style: "thin" } };
  }
}

function buildTrail(wb: ExcelJS.Workbook, r: PeriodResult): void {
  const s = wb.addWorksheet("Trail detail");
  s.columns = [
    { header: "Investor", key: "inv", width: 11 },
    { header: "Name", key: "name", width: 28 },
    { header: "Fund", key: "fund", width: 8 },
    { header: "Window start", key: "ws", width: 13 },
    { header: "Window end", key: "we", width: 13 },
    { header: "Days", key: "days", width: 7 },
    { header: "Tier", key: "tier", width: 6 },
    { header: "Rate p.a.", key: "rate", width: 11, style: { numFmt: pct4 } },
    { header: "NAV days", key: "nav", width: 10 },
    { header: "Avg units", key: "u", width: 14, style: { numFmt: "#,##0.0000" } },
    { header: "Avg NAV", key: "v", width: 12, style: { numFmt: "#,##0.0000" } },
    { header: "Avg value (BDT)", key: "val", width: 18, style: { numFmt: money } },
    { header: "Trail (BDT)", key: "trail", width: 14, style: { numFmt: money } },
    { header: "Formula", key: "f", width: 44 },
  ];
  s.getRow(1).font = { bold: true };
  s.views = [{ state: "frozen", ySplit: 1 }];
  r.trailRows.forEach((t, i) => {
    const n = i + 2;
    s.addRow({
      inv: t.investorCode,
      name: t.investorName,
      fund: t.fundCode,
      ws: day(t.windowStart),
      we: day(t.windowEnd),
      days: t.days,
      tier: t.tier,
      rate: t.ratePa,
      nav: t.navPoints,
      u: t.avgUnits,
      v: t.avgNav,
      val: t.avgValue,
      trail: t.trail,
      f: { formula: `ROUND(L${n}*H${n}*F${n}/365,2)`, result: t.trail },
    });
  });
  if (r.trailRows.length) {
    const tot = s.addRow({ inv: "TOTAL" });
    tot.getCell("trail").value = { formula: `SUM(M2:M${r.trailRows.length + 1})`, result: undefined };
    tot.font = { bold: true };
    tot.border = { top: { style: "thin" } };
  }
}

function buildReplay(wb: ExcelJS.Workbook, r: PeriodResult): void {
  const s = wb.addWorksheet("Upfront replay");
  s.columns = [
    { header: "Date", key: "d", width: 12 },
    { header: "Investor", key: "inv", width: 11 },
    { header: "Fund", key: "fund", width: 8 },
    { header: "Move", key: "m", width: 8 },
    { header: "Amount (BDT)", key: "amt", width: 16, style: { numFmt: money } },
    { header: "Running net principal", key: "run", width: 20, style: { numFmt: money } },
    { header: "Peak", key: "peak", width: 16, style: { numFmt: money } },
    { header: "New money", key: "new", width: 14, style: { numFmt: money } },
    { header: "Rate", key: "rate", width: 10, style: { numFmt: pct4 } },
    { header: "Upfront (BDT)", key: "up", width: 14, style: { numFmt: money } },
    { header: "Why", key: "why", width: 70 },
  ];
  s.getRow(1).font = { bold: true };
  s.views = [{ state: "frozen", ySplit: 1 }];
  s.addRow({
    d: `Movements inside ${startLabel(r)} → ${day(r.period.end)} only. Peak already reached before the period: ${r.peakBefore.toFixed(2)}.`,
  }).font = { italic: true };
  for (const t of r.trace) {
    s.addRow({
      d: day(t.date),
      inv: t.investorCode,
      fund: t.fundCode,
      m: t.source === "cip" ? "CIP" : t.direction,
      amt: t.delta,
      run: t.running,
      peak: t.peak,
      new: t.newMoney,
      rate: t.rate,
      up: t.upfront,
      why: t.note,
    });
  }
}

function buildTerms(wb: ExcelJS.Workbook, r: PeriodResult): void {
  const s = wb.addWorksheet("Terms used");
  s.columns = [
    { header: "Fund category", key: "cat", width: 16 },
    { header: "Effective from", key: "from", width: 14 },
    { header: "Effective to", key: "to", width: 14 },
    { header: "Upfront %", key: "up", width: 12, style: { numFmt: pct4 } },
    { header: "Trail Y1 % p.a.", key: "y1", width: 14, style: { numFmt: pct4 } },
    { header: "Trail Y2+ % p.a.", key: "y2", width: 16, style: { numFmt: pct4 } },
  ];
  s.getRow(1).font = { bold: true };
  for (const t of r.termsActive) {
    s.addRow({
      cat: t.fundCategory,
      from: day(t.effectiveFrom),
      to: t.effectiveTo ? day(t.effectiveTo) : "open",
      up: t.upfrontPct,
      y1: t.trailY1PctPa,
      y2: t.trailY2PlusPctPa,
    });
  }
  s.addRow({});
  s.addRow({ cat: "Trail uses the latest term per category. Upfront uses the term in force on the period end date." });
}
