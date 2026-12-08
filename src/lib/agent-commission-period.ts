// Billing-period commission for one agent: "what did this agent earn between
// START and END?" — both upfront and trail, on exactly that window.
//
// This is a VIEW, not a posting basis. The as-of preview
// (`agent-commission-preview.ts`) and the posting runs keep working from the
// single billing cut-off; this engine answers the accountant's period question
// beside them and writes nothing. Decided with the admin on 2026-12-08:
//
//   UPFRONT  historical replay. The book's net-principal series is replayed
//            from inception; upfront for the period = new highs reached
//            INSIDE the period above the peak the book had already reached
//            BEFORE the period. Independent of the stored watermark, so
//            re-running a closed month always gives the same figure. Rate =
//            the term in force on the END date, for the fund that received
//            the money (same resolver the posting run uses).
//   TRAIL    computed directly on the window, not on the term's monthly or
//            quarterly cadence: average holding value over the NAV days inside
//            the window × annual rate × days-in-window ÷ 365. A window that
//            straddles the investor's 12-month anniversary is split into a
//            Y1 part and a Y2+ part, each on its own days.
//   INFLOW   # txns, inflow and outflow count only trades inside the window.
//            Net principal is still cumulative (upfront needs the history).
//
// Blank start = inception (the period upfront is then everything the book has
// ever earned); blank end = today.

import type { PrismaClient } from "@/generated/prisma";
import { categoryForFund, type FundCode } from "@/lib/ekush-web/types";
import {
  addMonths,
  parseAsOf,
  round2,
  termFor,
  termsFromAgentRows,
  type Term,
} from "@/lib/agent-commission-preview";
import {
  computeCombinedWatermarkUpfront,
  fetchAgentInvestorTxns,
  flattenToAgentSeries,
  isUpfrontEntitled,
  makeRateResolver,
  principalDelta,
  type FetchWarning,
  type WatermarkStep,
  type WmTxn,
} from "@/lib/upfront-watermark";

export type BillingPeriod = {
  /** Null = from inception. Midnight UTC of the chosen day. */
  start: Date | null;
  /** End of day UTC. Never in the future. */
  end: Date;
  /** Set when the raw input could not be honoured (e.g. start after end). The
   *  dates above are then a safe fallback, and the screen should say so. */
  error: string | null;
};

/**
 * Parse `?from=YYYY-MM-DD&to=YYYY-MM-DD`. Lenient in the same way `parseAsOf`
 * is — a bad query string must not 500 the agent page — but it SAYS what it
 * ignored instead of silently computing something else.
 */
export function parsePeriod(
  fromRaw: string | null | undefined,
  toRaw: string | null | undefined,
  now: Date = new Date(),
): BillingPeriod {
  const end = parseAsOf(toRaw, now);
  const f = (fromRaw ?? "").trim();
  if (f === "") return { start: null, end, error: null };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f)) {
    return { start: null, end, error: `Start date "${f}" is not a valid date — computed from inception instead.` };
  }
  const start = new Date(`${f}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime())) {
    return { start: null, end, error: `Start date "${f}" is not a valid date — computed from inception instead.` };
  }
  if (start > end) {
    return {
      start: null,
      end,
      error: `Start ${f} is after end ${end.toISOString().slice(0, 10)} — computed from inception instead.`,
    };
  }
  return { start, end, error: null };
}

export type PeriodTrailRow = {
  investorCode: string;
  investorName: string;
  fundCode: FundCode;
  category: "equity" | "fixed_income";
  /** The part of the billing window this row covers (clamped at sourcing and
   *  split at the 12-month anniversary). */
  windowStart: Date;
  windowEnd: Date;
  /** Calendar days in the window, inclusive. */
  days: number;
  tier: "Y1" | "Y2+";
  ratePa: number;
  /** NAV days inside the window that the average was taken over. 0 means no
   *  NAV was recorded in the window and the row earned nothing. */
  navPoints: number;
  avgUnits: number;
  avgNav: number;
  avgValue: number;
  trail: number;
};

export type PeriodLeg = {
  investorCode: string;
  investorName: string;
  fundCode: string;
  category: "equity" | "fixed_income";
  /** Trades inside the window only. */
  txCount: number;
  inflow: number;
  outflow: number;
  /** Σ BUY−SELL (CIP excluded) from sourcing through END — cumulative. */
  netPrincipalEnd: number;
  /** New money this investor × fund pushed the book to inside the window. */
  newMoney: number;
  upfrontPct: number;
  upfront: number;
  trail: number;
};

export type PeriodResult = {
  agentCode: string;
  agentName: string;
  period: BillingPeriod;
  /** Book peak reached before the window opened (0 when from inception). */
  peakBefore: number;
  /** Book peak reached by the end of the window. */
  peakEnd: number;
  /** Book net principal at the end of the window. */
  netPrincipalEnd: number;
  /** peakEnd − peakBefore, floored at 0 — the money upfront was paid on. */
  newMoney: number;
  upfront: number;
  /** upfront ÷ newMoney; display only. */
  blendedPct: number;
  /** Funds that set a new high in the window but have no term — earned nothing. */
  unratedFunds: string[];
  /** CIP dividend excluded from the replay, through END. */
  cipOffset: number;
  /** Upfront entitlement on the END date; false = a suspension was in force. */
  upfrontEntitledAtEnd: boolean;
  /** Movements that fell inside the window, from the full-history replay. */
  trace: WatermarkStep[];
  /** Replay failed (attribution mismatch) — upfront figures are 0 and this says why. */
  replayError: string | null;
  warnings: FetchWarning[];
  legs: PeriodLeg[];
  trailRows: PeriodTrailRow[];
  termsActive: Term[];
  totals: {
    txCount: number;
    inflow: number;
    outflow: number;
    upfront: number;
    trail: number;
    total: number;
  };
};

const dayUtc = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
/** Inclusive calendar days between two instants, on their UTC dates. */
export function inclusiveDays(from: Date, to: Date): number {
  return Math.floor((dayUtc(to) - dayUtc(from)) / 86400_000) + 1;
}

export async function computeAgentCommissionPeriod(
  prisma: PrismaClient,
  agentId: string,
  period: BillingPeriod,
): Promise<PeriodResult> {
  const { start, end } = period;
  const agent = await prisma.sellingAgent.findUnique({
    where: { id: agentId },
    include: { terms: true, investors: { orderBy: { sourcedOn: "asc" } }, upfrontSuspensions: true },
  });
  if (!agent) throw new Error(`Agent ${agentId} not found`);

  const { termsAll, termsActive } = termsFromAgentRows(agent.terms);
  const upfrontEntitledAtEnd = isUpfrontEntitled(agent.upfrontSuspensions, end);
  const inWindow = (d: Date) => (start === null || d >= start) && d <= end;

  const empty = (): PeriodResult => ({
    agentCode: agent.code,
    agentName: agent.fullName,
    period,
    peakBefore: 0,
    peakEnd: 0,
    netPrincipalEnd: 0,
    newMoney: 0,
    upfront: 0,
    blendedPct: 0,
    unratedFunds: [],
    cipOffset: 0,
    upfrontEntitledAtEnd,
    trace: [],
    replayError: null,
    warnings: [],
    legs: [],
    trailRows: [],
    termsActive,
    totals: { txCount: 0, inflow: 0, outflow: 0, upfront: 0, trail: 0, total: 0 },
  });
  if (agent.investors.length === 0) return empty();

  // ── Portal lookups (same tables, same gating as the as-of preview) ─────
  const investorCodes = Array.from(new Set(agent.investors.map((l) => l.investorCode)));
  const portalInvestors = await prisma.$queryRawUnsafe<
    Array<{ id: string; investorCode: string; name: string | null }>
  >(
    `SELECT id, "investorCode", name FROM public.investors WHERE "investorCode" = ANY($1::text[])`,
    investorCodes,
  );
  const portalFunds = await prisma.$queryRawUnsafe<Array<{ id: string; code: string }>>(
    `SELECT id, code FROM public.funds`,
  );
  const nameByCode = new Map(portalInvestors.map((i) => [i.investorCode, i.name ?? ""]));
  const codeByInvId = new Map(portalInvestors.map((i) => [i.id, i.investorCode]));
  const codeByFundId = new Map(portalFunds.map((f) => [f.id, f.code]));
  if (portalInvestors.length === 0 || portalFunds.length === 0) return empty();

  // Earliest sourcing per (investor, fund). Direct subscriptions earn no
  // trail — but a pair is only "direct" when EVERY link says so, the same rule
  // `fetchAgentInvestorTxns` applies to upfront. A pair with six links
  // (BR0001 ESRF) must not drop out of trail because one of them is flagged.
  const sourcedByPair = new Map<string, Date>();
  const nonDirectPairs = new Set<string>();
  for (const l of agent.investors) {
    const key = `${l.investorCode}|${l.fundCode}`;
    const cur = sourcedByPair.get(key);
    if (!cur || l.sourcedOn < cur) sourcedByPair.set(key, l.sourcedOn);
    if (!l.isDirectSubscription) nonDirectPairs.add(key);
  }
  const directPairs = new Set(
    Array.from(sourcedByPair.keys()).filter((k) => !nonDirectPairs.has(k)),
  );

  // Every executed trade through END — the full history is needed for units
  // held on each NAV day and for the replay; the window only decides which
  // trades COUNT as period inflow.
  const txnRows = await prisma.$queryRawUnsafe<
    Array<{ investorId: string; fundId: string; date: Date; direction: string; units: unknown; amount: unknown }>
  >(
    `SELECT "investorId", "fundId", "orderDate" AS date, direction, units, amount
       FROM public.transactions
      WHERE "investorId" = ANY($1::text[]) AND "fundId" = ANY($2::text[])
        AND status = 'EXECUTED' AND "orderDate" <= $3
      ORDER BY "orderDate" ASC, "createdAt" ASC`,
    portalInvestors.map((i) => i.id),
    portalFunds.map((f) => f.id),
    end,
  );

  type Pair = {
    investorCode: string;
    fundCode: FundCode;
    category: "equity" | "fixed_income";
    sourcedOn: Date;
    direct: boolean;
    txCount: number;
    inflow: number;
    outflow: number;
    buys: Array<{ date: Date; units: number }>;
    sells: Array<{ date: Date; units: number }>;
    trail: number;
  };
  const pairs = new Map<string, Pair>();
  const pairFor = (investorCode: string, fundCode: string): Pair => {
    const key = `${investorCode}|${fundCode}`;
    let p = pairs.get(key);
    if (!p) {
      p = {
        investorCode,
        fundCode: fundCode as FundCode,
        category: categoryForFund(fundCode as FundCode),
        sourcedOn: sourcedByPair.get(key) ?? end,
        direct: directPairs.has(key),
        txCount: 0,
        inflow: 0,
        outflow: 0,
        buys: [],
        sells: [],
        trail: 0,
      };
      pairs.set(key, p);
    }
    return p;
  };

  for (const t of txnRows) {
    const invCode = codeByInvId.get(t.investorId);
    const fundCode = codeByFundId.get(t.fundId);
    if (!invCode || !fundCode) continue;
    const sourcedOn = sourcedByPair.get(`${invCode}|${fundCode}`);
    if (!sourcedOn || t.date < sourcedOn) continue; // not linked, or pre-sourcing
    const p = pairFor(invCode, fundCode);
    const units = Number(t.units);
    const amount = Number(t.amount ?? 0);
    if (t.direction === "BUY") {
      p.buys.push({ date: t.date, units });
      if (inWindow(t.date)) {
        p.txCount += 1;
        p.inflow += amount;
      }
    } else {
      // Redemptions arrive signed negative from the portal — keep magnitudes
      // so they are subtracted exactly once (see the as-of preview).
      p.sells.push({ date: t.date, units: Math.abs(units) });
      if (inWindow(t.date)) {
        p.txCount += 1;
        p.outflow += Math.abs(amount);
      }
    }
  }

  // ── Trail, directly on the window ───────────────────────────────────────
  const trailRows: PeriodTrailRow[] = [];
  const navFrom = start ?? Array.from(sourcedByPair.values()).reduce((a, b) => (b < a ? b : a), end);
  const navRaw = await prisma.$queryRawUnsafe<Array<{ fund_code: string; date: Date; nav: unknown }>>(
    `SELECT f.code AS fund_code, n.date, n.nav
       FROM public.nav_records n
       JOIN public.funds f ON f.id = n."fundId"
      WHERE n.date >= $1 AND n.date <= $2
      ORDER BY n.date ASC`,
    navFrom,
    end,
  );
  const navsByFund = new Map<string, Array<{ date: Date; nav: number }>>();
  for (const r of navRaw) {
    const arr = navsByFund.get(r.fund_code) ?? [];
    arr.push({ date: r.date, nav: Number(r.nav) });
    navsByFund.set(r.fund_code, arr);
  }

  for (const p of pairs.values()) {
    if (p.direct) continue;
    const term = termFor(termsActive, p.category);
    if (!term) continue;
    const windowStart = start !== null && start > p.sourcedOn ? start : p.sourcedOn;
    if (windowStart > end) continue;
    const buys = [...p.buys].sort((a, b) => +a.date - +b.date);
    const sells = [...p.sells].sort((a, b) => +a.date - +b.date);
    const unitsAt = (d: Date): number => {
      let u = 0;
      for (const x of buys) if (x.date <= d) u += x.units;
      for (const x of sells) if (x.date <= d) u -= x.units;
      return Math.max(0, u);
    };
    const navs = navsByFund.get(p.fundCode) ?? [];

    // Split at the 12-month anniversary when it falls inside the window.
    const anniversary = addMonths(p.sourcedOn, 12);
    const parts: Array<{ from: Date; to: Date; tier: "Y1" | "Y2+" }> = [];
    if (anniversary > windowStart && anniversary <= end) {
      parts.push({ from: windowStart, to: new Date(anniversary.getTime() - 1), tier: "Y1" });
      parts.push({ from: anniversary, to: end, tier: "Y2+" });
    } else {
      parts.push({ from: windowStart, to: end, tier: windowStart < anniversary ? "Y1" : "Y2+" });
    }

    for (const part of parts) {
      const ratePa = part.tier === "Y1" ? term.trailY1PctPa : term.trailY2PlusPctPa;
      const days = inclusiveDays(part.from, part.to);
      const pts = navs.filter((n) => n.date >= part.from && n.date <= part.to);
      const values = pts.map((n) => {
        const u = unitsAt(n.date);
        return { u, v: n.nav, val: u * n.nav };
      });
      const avgValue = values.length ? values.reduce((s, x) => s + x.val, 0) / values.length : 0;
      const avgUnits = values.length ? values.reduce((s, x) => s + x.u, 0) / values.length : 0;
      const avgNav = values.length ? values.reduce((s, x) => s + x.v, 0) / values.length : 0;
      const trail = avgValue > 0 ? round2((avgValue * ratePa * days) / 365) : 0;
      p.trail += trail;
      trailRows.push({
        investorCode: p.investorCode,
        investorName: nameByCode.get(p.investorCode) ?? "",
        fundCode: p.fundCode,
        category: p.category,
        windowStart: part.from,
        windowEnd: part.to,
        days,
        tier: part.tier,
        ratePa,
        navPoints: values.length,
        avgUnits,
        avgNav,
        avgValue,
        trail,
      });
    }
  }

  // ── Upfront, historical replay ──────────────────────────────────────────
  // One fetch through END. Replaying only the pre-window movements gives the
  // peak the book had already reached; replaying everything with THAT as the
  // "already paid" level yields exactly the new highs set inside the window.
  const { byInvestor, warnings } = await fetchAgentInvestorTxns(prisma, agentId, end);
  const all: WmTxn[] = flattenToAgentSeries(byInvestor);
  const before = start === null ? [] : all.filter((t) => t.date < start);
  const noRate = () => ({ rate: 0, category: "equity" as const });
  const peakBefore = before.length ? computeCombinedWatermarkUpfront(before, 0, noRate).peak : 0;

  let replayError: string | null = null;
  let res: ReturnType<typeof computeCombinedWatermarkUpfront> | null = null;
  if (all.length > 0) {
    try {
      res = computeCombinedWatermarkUpfront(all, peakBefore, makeRateResolver(termsAll, end));
    } catch (e) {
      replayError = e instanceof Error ? e.message : String(e);
    }
  }

  const netByKey = new Map<string, number>();
  for (const t of all) {
    const key = `${t.investorCode}|${t.fundCode}`;
    netByKey.set(key, (netByKey.get(key) ?? 0) + principalDelta(t));
  }
  const sliceByKey = new Map(
    (res?.slices ?? []).map((s) => [`${s.investorCode}|${s.fundCode}`, s]),
  );
  const rateAtEnd = makeRateResolver(termsAll, end);

  const legKeys = Array.from(new Set([...pairs.keys(), ...netByKey.keys(), ...sliceByKey.keys()])).sort();
  const legs: PeriodLeg[] = legKeys.map((key) => {
    const [investorCode, fundCode] = key.split("|");
    const p = pairs.get(key);
    const s = sliceByKey.get(key);
    const resolved = rateAtEnd(fundCode);
    return {
      investorCode,
      investorName: nameByCode.get(investorCode) ?? "",
      fundCode,
      category: resolved?.category ?? categoryForFund(fundCode as FundCode),
      txCount: p?.txCount ?? 0,
      inflow: round2(p?.inflow ?? 0),
      outflow: round2(p?.outflow ?? 0),
      netPrincipalEnd: round2(netByKey.get(key) ?? 0),
      newMoney: s?.base ?? 0,
      upfrontPct: s?.rate ?? resolved?.rate ?? 0,
      upfront: s?.upfront ?? 0,
      trail: round2(p?.trail ?? 0),
    };
  });

  const totals = legs.reduce(
    (acc, l) => ({
      txCount: acc.txCount + l.txCount,
      inflow: acc.inflow + l.inflow,
      outflow: acc.outflow + l.outflow,
      upfront: acc.upfront + l.upfront,
      trail: acc.trail + l.trail,
    }),
    { txCount: 0, inflow: 0, outflow: 0, upfront: 0, trail: 0 },
  );

  return {
    agentCode: agent.code,
    agentName: agent.fullName,
    period,
    peakBefore: round2(peakBefore),
    peakEnd: round2(res?.peak ?? peakBefore),
    netPrincipalEnd: round2(res?.netPrincipal ?? 0),
    newMoney: res?.increment ?? 0,
    upfront: res?.upfront ?? 0,
    blendedPct: res && res.increment > 0 ? res.upfront / res.increment : 0,
    unratedFunds: res?.unratedFunds ?? [],
    cipOffset: res?.cipOffset ?? 0,
    upfrontEntitledAtEnd,
    trace: (res?.trace ?? []).filter((s) => inWindow(s.date)),
    replayError,
    warnings,
    legs,
    trailRows: trailRows.sort(
      (a, b) =>
        a.investorCode.localeCompare(b.investorCode) ||
        a.fundCode.localeCompare(b.fundCode) ||
        +a.windowStart - +b.windowStart,
    ),
    termsActive,
    totals: {
      txCount: totals.txCount,
      inflow: round2(totals.inflow),
      outflow: round2(totals.outflow),
      upfront: round2(totals.upfront),
      trail: round2(totals.trail),
      total: round2(totals.upfront + totals.trail),
    },
  };
}
