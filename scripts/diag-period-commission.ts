// Read-only check of the billing-period engine against the as-of preview.
//
//   npx tsx scripts/diag-period-commission.ts <agentId> 2026-11-01 2026-11-30
//
// Prints the period figures, then two consistency checks:
//   1. Upfront is additive over adjacent periods: inception→end equals
//      inception→(start−1) plus start→end.
//   2. A full calendar quarter's trail on the window formula (days ÷ 365) is
//      close to the cadence engine's quarterly row (rate ÷ 4) for the same
//      quarter — they differ only by 92/365 vs 1/4.

import { prisma } from "../src/lib/prisma";
import { computeAgentCommissionPreview, parseAsOf } from "../src/lib/agent-commission-preview";
import { computeAgentCommissionPeriod, parsePeriod } from "../src/lib/agent-commission-period";

const f = (n: number) => n.toFixed(2).padStart(14);
const day = (d: Date) => d.toISOString().slice(0, 10);

async function main(): Promise<void> {
  const [agentId, from, to] = process.argv.slice(2);
  if (!agentId) throw new Error("usage: diag-period-commission.ts <agentId> [from] [to]");
  const period = parsePeriod(from, to);
  const r = await computeAgentCommissionPeriod(prisma, agentId, period);

  console.log(`${r.agentCode} — ${r.agentName}`);
  console.log(`period ${period.start ? day(period.start) : "inception"} → ${day(period.end)}${period.error ? `  (!) ${period.error}` : ""}`);
  console.log(`  trades in period   ${r.totals.txCount}`);
  console.log(`  inflow / outflow   ${f(r.totals.inflow)} / ${f(r.totals.outflow)}`);
  console.log(`  book peak before   ${f(r.peakBefore)}`);
  console.log(`  book peak at end   ${f(r.peakEnd)}`);
  console.log(`  net principal end  ${f(r.netPrincipalEnd)}`);
  console.log(`  new money          ${f(r.newMoney)}`);
  console.log(`  upfront            ${f(r.upfront)}  (${(r.blendedPct * 100).toFixed(4)}%)`);
  console.log(`  trail              ${f(r.totals.trail)}  over ${r.trailRows.length} row(s)`);
  console.log(`  TOTAL              ${f(r.totals.total)}`);
  if (r.replayError) console.log(`  replay error: ${r.replayError}`);
  if (r.unratedFunds.length) console.log(`  unrated funds: ${r.unratedFunds.join(", ")}`);
  console.log(`  warnings: ${r.warnings.length}`);

  console.log("\nlegs with activity or earnings:");
  for (const l of r.legs) {
    if (!l.txCount && !l.upfront && !l.trail) continue;
    console.log(
      `  ${l.investorCode.padEnd(7)} ${l.fundCode.padEnd(5)} txns ${String(l.txCount).padStart(2)}  in ${f(l.inflow)}  out ${f(l.outflow)}  net ${f(l.netPrincipalEnd)}  new ${f(l.newMoney)}  up ${f(l.upfront)}  trail ${f(l.trail)}`,
    );
  }

  console.log("\ntrail rows:");
  for (const t of r.trailRows) {
    console.log(
      `  ${t.investorCode.padEnd(7)} ${t.fundCode.padEnd(5)} ${day(t.windowStart)}→${day(t.windowEnd)} ${String(t.days).padStart(3)}d ${t.tier.padEnd(3)} ${(t.ratePa * 100).toFixed(2)}%  navDays ${String(t.navPoints).padStart(3)}  avgVal ${f(t.avgValue)}  trail ${f(t.trail)}`,
    );
  }

  // ── Check 1: upfront additivity ───────────────────────────────────────
  if (period.start) {
    const dayBefore = new Date(period.start.getTime() - 1);
    const whole = await computeAgentCommissionPeriod(prisma, agentId, parsePeriod("", day(period.end)));
    const pre = await computeAgentCommissionPeriod(prisma, agentId, parsePeriod("", day(dayBefore)));
    const sum = Math.round((pre.newMoney + r.newMoney) * 100) / 100;
    console.log(`\ncheck 1  new money: inception→end ${f(whole.newMoney)} = inception→${day(dayBefore)} ${f(pre.newMoney)} + period ${f(r.newMoney)} = ${f(sum)}  ${Math.abs(sum - whole.newMoney) < 0.01 ? "OK" : "MISMATCH"}`);
  }

  // ── Check 2: a full quarter vs the cadence row ────────────────────────
  const end = period.end;
  const qStartMonth = Math.floor(end.getUTCMonth() / 3) * 3 - 3; // previous full quarter
  const qs = new Date(Date.UTC(end.getUTCFullYear(), qStartMonth, 1));
  const qe = new Date(Date.UTC(end.getUTCFullYear(), qStartMonth + 3, 0));
  const quarter = await computeAgentCommissionPeriod(prisma, agentId, parsePeriod(day(qs), day(qe)));
  const preview = await computeAgentCommissionPreview(prisma, agentId, parseAsOf(day(qe)));
  const cadence = preview.trailRows
    .filter((x) => x.freq === "quarterly" && day(x.quarterStart) === day(qs) && !x.partial)
    .reduce((s, x) => s + x.trail, 0);
  const ratio = cadence > 0 ? quarter.totals.trail / cadence : 0;
  // Row-by-row: where do the two formulas disagree beyond the 92/365 vs 1/4 factor?
  const expectFactor = ((quarter.trailRows[0]?.days ?? 92) * 4) / 365;
  const mineByPair = new Map<string, number>();
  for (const t of quarter.trailRows) {
    const k = `${t.investorCode}|${t.fundCode}`;
    mineByPair.set(k, (mineByPair.get(k) ?? 0) + t.trail);
  }
  const theirsByPair = new Map<string, { trail: number; tier: string; sourcedOn: string; avgUnits: number }>();
  for (const x of preview.trailRows) {
    if (x.freq !== "quarterly" || day(x.quarterStart) !== day(qs) || x.partial) continue;
    theirsByPair.set(`${x.investorCode}|${x.fundCode}`, { trail: x.trail, tier: x.tier, sourcedOn: day(x.sourcedOn), avgUnits: x.avgUnits });
  }
  for (const k of new Set([...mineByPair.keys(), ...theirsByPair.keys()])) {
    const m = mineByPair.get(k) ?? 0;
    const t = theirsByPair.get(k);
    const r = t && t.trail > 0 ? m / t.trail : NaN;
    if (!t || m === 0 || Math.abs(r - expectFactor) > 0.01) {
      const mine = quarter.trailRows.filter((x) => `${x.investorCode}|${x.fundCode}` === k);
      console.log(
        `   ${k.padEnd(13)} window ${f(m)} [${mine.map((x) => `${x.tier} ${x.days}d navDays ${x.navPoints} avgU ${x.avgUnits.toFixed(2)}`).join(" | ")}]  cadence ${t ? `${f(t.trail)} [${t.tier} sourced ${t.sourcedOn} avgU ${t.avgUnits.toFixed(2)}]` : "— (no row)"}`,
      );
    }
  }
  console.log(`check 2  trail ${day(qs)}→${day(qe)}: window formula ${f(quarter.totals.trail)}  cadence row ${f(cadence)}  ratio ${ratio.toFixed(4)} (expect ≈ ${(quarter.trailRows[0]?.days ?? 92) * 4 / 365 > 0 ? ((quarter.trailRows[0]?.days ?? 92) * 4 / 365).toFixed(4) : "n/a"})`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
