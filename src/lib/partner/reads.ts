// Read-side queries for the partner API: what an agent's system needs to show
// its investors the state of things — applications, orders, SIP plans, funds
// and holdings. Raw SQL into the portal's public.* tables, like the agent libs
// (this repo has no Prisma models for the portal schema); camelCase columns
// MUST stay quoted.
//
// Nothing here checks scope. Every caller resolves the investor through
// getPartnerScope() first and passes an id it has already been allowed to see,
// or compares the returned investorCode against the scope before answering.

import { prisma } from "@/lib/prisma";
import { getBoContext, isBoWithdrawalFund } from "@/lib/bo-withdrawal";
import { getHeldUnitsByFund, getReservedUnitsByFund } from "@/lib/agent-sell";
import { getInvestmentUpdateRows } from "@/lib/portal-statements";

const iso = (d: unknown): string | null => (d instanceof Date ? d.toISOString() : d ? String(d) : null);
const day = (d: unknown): string | null => (d instanceof Date ? d.toISOString().slice(0, 10) : null);
const num = (v: unknown): number | null => (v == null ? null : Number(v));

// ─── Applications ────────────────────────────────────────────────

export interface ApplicationView {
  reference: string;
  partnerReference: string | null;
  /** PENDING | ACTIVE | SUSPENDED | CLOSED */
  status: string;
  /** The real investor code, once the office has approved the account. */
  investorCode: string | null;
  name: string;
  submittedAt: string | null;
}

function applicationView(r: Record<string, unknown>): ApplicationView {
  const code = String(r.investorCode ?? "");
  const hasRealCode = code !== "" && !code.startsWith("PENDING-");
  const userStatus = String(r.status ?? "PENDING");
  return {
    reference: String(r.reference ?? ""),
    partnerReference: (r.partnerReference as string | null) ?? null,
    // ACTIVE only once BOTH are true: the portal treats a PENDING- code as
    // "not yet an investor" whatever the user row says.
    status: userStatus === "ACTIVE" && !hasRealCode ? "PENDING" : userStatus,
    investorCode: hasRealCode ? code : null,
    name: String(r.name ?? ""),
    submittedAt: iso(r.createdAt),
  };
}

// A MATERIALIZED CTE filters to JSON-object snapshots BEFORE the ->> cast, so a
// stray non-JSON REGISTRATION row can never fail the whole query (same guard
// as lib/agent-sourced.ts).
const APPLICATIONS_SQL = `
  WITH s AS MATERIALIZED (
    SELECT i."investorCode" AS "investorCode", i.name AS name, u.status AS status,
           i."createdAt" AS "createdAt", k."documentUrl" AS snap
      FROM public.kyc_records k
      JOIN public.investors i ON i.id = k."investorId"
      JOIN public.users u ON u.id = i."userId"
     WHERE k.type = 'REGISTRATION' AND k."documentUrl" LIKE '{%'
  )
  SELECT "investorCode", name, status, "createdAt",
         (snap::jsonb ->> 'agentReference') AS reference,
         (snap::jsonb ->> 'partnerReference') AS "partnerReference"
    FROM s
   WHERE (snap::jsonb ->> 'sourcingAgentCode') = $1`;

export async function getApplication(agentCode: string, reference: string): Promise<ApplicationView | null> {
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `${APPLICATIONS_SQL} AND (snap::jsonb ->> 'agentReference') = $2 LIMIT 1`,
    agentCode,
    reference,
  );
  return rows[0] ? applicationView(rows[0]) : null;
}

export async function listApplications(agentCode: string, limit = 200): Promise<ApplicationView[]> {
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `${APPLICATIONS_SQL} AND (snap::jsonb ->> 'agentReference') IS NOT NULL
      ORDER BY "createdAt" DESC LIMIT ${Math.max(1, Math.min(500, Math.trunc(limit)))}`,
    agentCode,
  );
  return rows.map(applicationView);
}

// ─── Funds ───────────────────────────────────────────────────────

export interface FundView {
  code: string;
  name: string;
  /** Latest published NAV per unit, from public.nav_records. Null if none. */
  nav: number | null;
  navDate: string | null;
  minSipAmount: number;
  /** Units of this fund can sit in a BO account, so a sell may need Form 14. */
  boFund: boolean;
}

export async function listFunds(): Promise<FundView[]> {
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `SELECT f.code, f.name, f."minSipAmount", n.nav, n.date
       FROM public.funds f
       LEFT JOIN LATERAL (
         SELECT r.nav, r.date FROM public.nav_records r
          WHERE r."fundId" = f.id ORDER BY r.date DESC LIMIT 1
       ) n ON TRUE
      ORDER BY f.code ASC`,
  );
  return rows.map((r) => {
    const min = Number(r.minSipAmount ?? 0);
    return {
      code: String(r.code),
      name: String(r.name),
      nav: num(r.nav),
      navDate: day(r.date),
      // Same floor the SIP screen applies: the fund's own, else 1,000.
      minSipAmount: min > 0 ? min : 1000,
      boFund: isBoWithdrawalFund(String(r.code)),
    };
  });
}

// ─── Portfolio ───────────────────────────────────────────────────

export interface PortfolioFund {
  fundCode: string;
  fundName: string;
  /** Units owned, less units the accountant has already marked sold. */
  units: number;
  /** Whole units that can be put into a new sell order right now. */
  sellableUnits: number;
  /** Units already in open sell orders. Still owned, not sellable again. */
  unitsInOpenSellOrders: number;
  averageCost: number;
  costValue: number;
  nav: number;
  marketValue: number;
  unrealizedGain: number;
  realizedGain: number;
  dividendsReceived: number;
  /** A sell of this fund needs the investor's signed BO withdrawal form. */
  requiresBoWithdrawal: boolean;
}

export async function getPortfolio(investorId: string): Promise<PortfolioFund[]> {
  const [rows, fundIds, sellable, held, reserved, bo] = await Promise.all([
    getInvestmentUpdateRows(investorId),
    prisma.$queryRawUnsafe<Array<{ id: string; code: string }>>(`SELECT id, code FROM public.funds`),
    prisma.$queryRawUnsafe<Array<{ fundId: string; totalSellableUnits: unknown; totalCurrentUnits: unknown }>>(
      `SELECT "fundId", "totalSellableUnits", "totalCurrentUnits"
         FROM public.fund_holdings WHERE "investorId" = $1`,
      investorId,
    ),
    getHeldUnitsByFund(investorId),
    getReservedUnitsByFund(investorId),
    getBoContext(investorId),
  ]);
  const idByCode = new Map(fundIds.map((f) => [f.code, f.id]));
  const holdingByFund = new Map(sellable.map((h) => [h.fundId, h]));

  return rows
    .map((r) => {
      const fundId = idByCode.get(r.fundCode) ?? "";
      const total = Number(r.totalUnits) || 0;
      const heldUnits = held.get(fundId) ?? 0;
      const reservedUnits = reserved.get(fundId) ?? 0;
      // Same presentation as the investor's own portal: units marked sold drop
      // out of the balance at once and the value is re-priced off the same NAV.
      const units = Math.max(0, total - heldUnits);
      const nav = Number(r.nav) || 0;
      const h = holdingByFund.get(fundId);
      const reported = Number(h?.totalSellableUnits ?? 0);
      const base = reported > 0 ? reported : Number(h?.totalCurrentUnits ?? total);
      const costValue = Number(r.costValue) || 0;
      const marketValue = units * nav;
      return {
        fundCode: r.fundCode,
        fundName: r.fundName,
        units,
        sellableUnits: Math.floor(Math.max(0, base - heldUnits - reservedUnits) + 1e-6),
        unitsInOpenSellOrders: reservedUnits,
        averageCost: Number(r.avgCost) || 0,
        costValue,
        nav,
        marketValue,
        unrealizedGain: marketValue - costValue,
        realizedGain: Number(r.realizedGain) || 0,
        dividendsReceived: Number(r.dividendTotal) || 0,
        requiresBoWithdrawal: bo.hasBoId && isBoWithdrawalFund(r.fundCode),
      };
    })
    .filter((f) => f.units > 0 || f.unitsInOpenSellOrders > 0);
}

// ─── Orders ──────────────────────────────────────────────────────

export interface OrderView {
  orderId: string;
  /** BUY | SELL */
  direction: string;
  /** PENDING | APPROVED | SETTLED | REJECTED | CANCELLED (AWAITING_DP40 on orders from before 2026-11) */
  status: string;
  investorCode: string;
  fundCode: string;
  fundName: string;
  amount: number | null;
  units: number | null;
  nav: number | null;
  estimatedUnits: number | null;
  estimatedAmount: number | null;
  /** The office's reason, when status is REJECTED. */
  rejectionReason: string | null;
  createdAt: string | null;
  settledAt: string | null;
  /** Present on a SELL of units held in a BO account. */
  boWithdrawal: {
    dpName: string;
    dpId: string;
    boId: string;
    priceAgreedAt: string | null;
    signedFormUploadedAt: string | null;
  } | null;
  /** True when this order was placed through this agent's API key. */
  placedViaApi: boolean;
  partnerReference: string | null;
}

const ORDER_SQL = `
  SELECT o.id, o.direction, o.status, i."investorCode", f.code AS "fundCode", f.name AS "fundName",
         o.amount, o.units, o."estNav", o."estUnits", o."estAmount", o."checkerNotes",
         o."createdAt", o."settledAt",
         b."dpName", b."dpId", b."boId", b."priceAgreedAt", b."signedFormUploadedAt"
    FROM public.orders o
    JOIN public.investors i ON i.id = o."investorId"
    JOIN public.funds f ON f.id = o."fundId"
    LEFT JOIN public.bo_withdrawal_requests b ON b."orderId" = o.id`;

function orderView(r: Record<string, unknown>, api: Map<string, string | null>): OrderView {
  const id = String(r.id);
  const status = String(r.status);
  return {
    orderId: id,
    direction: String(r.direction),
    status,
    investorCode: String(r.investorCode),
    fundCode: String(r.fundCode),
    fundName: String(r.fundName),
    amount: num(r.amount),
    units: num(r.units),
    nav: num(r.estNav),
    estimatedUnits: num(r.estUnits),
    estimatedAmount: num(r.estAmount),
    rejectionReason: status === "REJECTED" ? ((r.checkerNotes as string | null) ?? null) : null,
    createdAt: iso(r.createdAt),
    settledAt: iso(r.settledAt),
    boWithdrawal: r.boId
      ? {
          dpName: String(r.dpName ?? ""),
          dpId: String(r.dpId ?? ""),
          boId: String(r.boId),
          priceAgreedAt: iso(r.priceAgreedAt),
          signedFormUploadedAt: iso(r.signedFormUploadedAt),
        }
      : null,
    placedViaApi: api.has(id),
    partnerReference: api.get(id) ?? null,
  };
}

/** Which of these ids this agent created through the API, with the partner's own reference. */
async function apiOrigins(agentId: string, ids: string[], kinds: string[]): Promise<Map<string, string | null>> {
  if (ids.length === 0) return new Map();
  const rows = await prisma.partnerRequest.findMany({
    where: { agentId, kind: { in: kinds }, state: "done", resourceId: { in: ids } },
    select: { resourceId: true, partnerReference: true },
  });
  return new Map(rows.map((r) => [r.resourceId as string, r.partnerReference]));
}

export async function getOrder(agentId: string, orderId: string): Promise<OrderView | null> {
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `${ORDER_SQL} WHERE o.id = $1 LIMIT 1`,
    orderId,
  );
  if (!rows[0]) return null;
  return orderView(rows[0], await apiOrigins(agentId, [orderId], ["BUY", "SELL"]));
}

export async function listOrders(agentId: string, investorId: string, limit = 100): Promise<OrderView[]> {
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `${ORDER_SQL} WHERE o."investorId" = $1
      ORDER BY o."createdAt" DESC LIMIT ${Math.max(1, Math.min(500, Math.trunc(limit)))}`,
    investorId,
  );
  const api = await apiOrigins(agentId, rows.map((r) => String(r.id)), ["BUY", "SELL"]);
  return rows.map((r) => orderView(r, api));
}

// ─── SIP plans ───────────────────────────────────────────────────

export interface SipView {
  sipPlanId: string;
  /** PENDING_APPROVAL | ACTIVE | PAUSED | … as the portal records it. */
  status: string;
  investorCode: string;
  fundCode: string;
  fundName: string;
  amount: number;
  frequency: string;
  debitDay: number;
  startDate: string | null;
  endDate: string | null;
  bankAccountId: string | null;
  /** PENDING | APPROVED | REJECTED — the office's decision on the request. */
  approvalStatus: string | null;
  /** The office's reason, when the request was rejected. */
  rejectionReason: string | null;
  createdAt: string | null;
  placedViaApi: boolean;
  partnerReference: string | null;
}

const SIP_SQL = `
  SELECT s.id, s.status::text AS status, i."investorCode", f.code AS "fundCode", f.name AS "fundName",
         s.amount, s.frequency, s."debitDay", s."startDate", s."endDate", s."bankAccountId", s."createdAt",
         q.status AS "approvalStatus", q.notes AS "approvalNotes"
    FROM public.sip_plans s
    JOIN public.investors i ON i.id = s."investorId"
    JOIN public.funds f ON f.id = s."fundId"
    LEFT JOIN LATERAL (
      SELECT a.status, a.notes FROM public.approval_queue a
       WHERE a."entityType" = 'SIP_PLAN' AND a."entityId" = s.id
       ORDER BY a."createdAt" DESC LIMIT 1
    ) q ON TRUE`;

function sipView(r: Record<string, unknown>, api: Map<string, string | null>): SipView {
  const id = String(r.id);
  const approvalStatus = (r.approvalStatus as string | null) ?? null;
  return {
    sipPlanId: id,
    status: String(r.status),
    investorCode: String(r.investorCode),
    fundCode: String(r.fundCode),
    fundName: String(r.fundName),
    amount: Number(r.amount),
    frequency: String(r.frequency ?? "MONTHLY"),
    debitDay: Number(r.debitDay),
    startDate: day(r.startDate),
    endDate: day(r.endDate),
    bankAccountId: (r.bankAccountId as string | null) ?? null,
    approvalStatus,
    // The checker's note replaces the queue note on a decision, so it is only
    // a reason once the request has actually been rejected.
    // The portal carries the "[Sales agent …]" tag over onto that note; it is
    // attribution, not part of the reason.
    rejectionReason:
      approvalStatus === "REJECTED"
        ? String(r.approvalNotes ?? "").replace(/\s*\[Sales agent [^\]]*\]\s*/g, " ").trim() || null
        : null,
    createdAt: iso(r.createdAt),
    placedViaApi: api.has(id),
    partnerReference: api.get(id) ?? null,
  };
}

export async function getSip(agentId: string, sipPlanId: string): Promise<SipView | null> {
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `${SIP_SQL} WHERE s.id = $1 LIMIT 1`,
    sipPlanId,
  );
  if (!rows[0]) return null;
  return sipView(rows[0], await apiOrigins(agentId, [sipPlanId], ["SIP"]));
}

export async function listSips(agentId: string, investorId: string): Promise<SipView[]> {
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `${SIP_SQL} WHERE s."investorId" = $1 ORDER BY s."createdAt" DESC LIMIT 200`,
    investorId,
  );
  const api = await apiOrigins(agentId, rows.map((r) => String(r.id)), ["SIP"]);
  return rows.map((r) => sipView(r, api));
}
