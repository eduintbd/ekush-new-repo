// Agent-raised SELL (redemption) orders.
//
// A selling agent may redeem units on behalf of an investor they sourced. This
// is the sell-side twin of lib/agent-purchase.ts, and it follows the investor's
// own sell flow in the portal step for step:
//
//   apps/portal/src/app/api/transactions/sell/route.ts        -> createAgentSell
//   apps/portal/src/app/api/transactions/sell/[id]/dp40       -> uploadAgentDp40
//   apps/portal/src/app/api/transactions/sell/[id]/cancel     -> cancelAgentSell
//   apps/portal/src/lib/unit-holds.ts (getActiveHolds)        -> getHeldUnitsByFund
//
// So, exactly as for an investor:
//   • No BO ID  -> Order PENDING + ApprovalQueue row: it lands straight on the
//                  portal admin's approvals queue (the dashboard).
//   • BO ID     -> Order AWAITING_DP40 + BoWithdrawalRequest, and NO queue row:
//                  it lands on /admin/bo-withdrawals, and reaches the approvals
//                  queue only once the broker's DP-40 is uploaded — by this
//                  agent here, or by the investor from their own portal login.
//   • A BO ID that is present but unusable BLOCKS the sale.
//   • Whole units only, never more than the investor can sell.
//
// Nothing here emails or WhatsApps anybody. The rows written are the same ones
// the portal writes, and the portal only messages the investor when an admin
// approves the order (api/admin/approvals). The investor gets an in-portal
// notification only, as they do for their own sells.
//
// Written by raw SQL into public.* like agent-purchase.ts (this repo has no
// Prisma models for the portal schema); columns are camelCase and MUST stay
// quoted. makerId is the INVESTOR's portal user, for the same maker-checker
// reason given in agent-purchase.ts; the agent is named in the queue note.
//
// Which agent placed an order is recorded by where the client's written
// authorisation is filed: agent-sell/<orderId>/<investorId>/<file>. That is how
// the cancel below knows the order is this agent's own.

import { randomUUID } from "crypto";
import type { PrismaClient } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";
import { listPurchaseInvestors } from "@/lib/agent-purchase";
import { getBoContext, getBoWithdrawalData, type BoContext } from "@/lib/bo-withdrawal";
import { unitsForRequest } from "@/lib/units";

// The client a $transaction callback receives (same as lib/prisma.ts TxClient).
// The main client satisfies it too, so reads run inside a transaction when one
// is passed and on the pool otherwise.
type Db = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];

// Same epsilon as the portal's unit-holds.ts.
const UNIT_EPSILON = 0.0001;

export class SellValidationError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const fmtUnits = (n: number) => n.toLocaleString("en-IN", { maximumFractionDigits: 4 });

// ─── Holds (port of portal getActiveHolds) ────────────────────────

/**
 * Units held against a BO sale the accountant has marked sold but the fund
 * workbook has not caught up with, per fundId. Same rule as the portal: a hold
 * applies while the holding still shows more than (baseline - units).
 */
export async function getHeldUnitsByFund(investorId: string, db: Db = prisma): Promise<Map<string, number>> {
  const rows = await db.$queryRawUnsafe<
    Array<{ fundId: string; units: unknown; holdBaselineUnits: unknown; currentUnits: unknown }>
  >(
    `SELECT b."fundId", b.units, b."holdBaselineUnits", h."totalCurrentUnits" AS "currentUnits"
       FROM public.bo_withdrawal_requests b
       JOIN public.orders o ON o.id = b."orderId"
       LEFT JOIN public.fund_holdings h ON h."investorId" = b."investorId" AND h."fundId" = b."fundId"
      WHERE b."investorId" = $1
        AND b."markedSoldAt" IS NOT NULL
        AND o."settledTransactionId" IS NULL
        AND o.status NOT IN ('CANCELLED', 'REJECTED')`,
    investorId,
  );
  const held = new Map<string, number>();
  for (const r of rows) {
    if (r.currentUnits == null || r.holdBaselineUnits == null) continue;
    const units = Number(r.units);
    if (!(Number(r.currentUnits) > Number(r.holdBaselineUnits) - units + UNIT_EPSILON)) continue;
    held.set(r.fundId, (held.get(r.fundId) ?? 0) + units);
  }
  return held;
}

// ─── Picker data ──────────────────────────────────────────────────

export type SellHolding = {
  fundId: string;
  fundCode: string;
  fundName: string;
  currentUnits: number;
  heldUnits: number;
  /** What can be sold now: sellable (or current, when the workbook's sellable is empty) minus holds. */
  sellableUnits: number;
  nav: number;
  avgCost: number;
};

export type SellInvestorOption = {
  investorCode: string;
  investorId: string;
  userId: string | null;
  name: string;
  email: string | null;
  via: "linked" | "onboarded";
  holdings: SellHolding[];
  bo: BoContext;
};

async function latestNav(fundId: string, db: Db = prisma): Promise<number | null> {
  const r = await db.$queryRawUnsafe<Array<{ nav: unknown }>>(
    `SELECT nav FROM public.nav_records WHERE "fundId" = $1 ORDER BY date DESC LIMIT 1`,
    fundId,
  );
  return r[0]?.nav != null ? Number(r[0].nav) : null;
}

/**
 * The agent's investors who hold units they could sell, each with their per-fund
 * position and BO status. Same investor set as Buy Fund (listPurchaseInvestors).
 */
export async function listSellInvestors(args: {
  agentCode: string;
  linkedCodes: string[];
}): Promise<SellInvestorOption[]> {
  const base = await listPurchaseInvestors(args);
  if (base.length === 0) return [];

  const rows = await prisma.$queryRawUnsafe<
    Array<{
      investorId: string;
      fundId: string;
      code: string;
      name: string;
      currentNav: unknown;
      totalCurrentUnits: unknown;
      totalSellableUnits: unknown;
      avgCost: unknown;
    }>
  >(
    `SELECT h."investorId", h."fundId", f.code, f.name, f."currentNav",
            h."totalCurrentUnits", h."totalSellableUnits", h."avgCost"
       FROM public.fund_holdings h
       JOIN public.funds f ON f.id = h."fundId"
      WHERE h."investorId" = ANY($1::text[])
        AND h."totalCurrentUnits" > 0
      ORDER BY f.code ASC`,
    base.map((b) => b.investorId),
  );

  const navByFund = new Map<string, number>();
  for (const fundId of Array.from(new Set(rows.map((r) => r.fundId)))) {
    const n = await latestNav(fundId);
    const fallback = Number(rows.find((r) => r.fundId === fundId)?.currentNav ?? 0);
    navByFund.set(fundId, n ?? fallback);
  }

  const out: SellInvestorOption[] = [];
  for (const inv of base) {
    const mine = rows.filter((r) => r.investorId === inv.investorId);
    if (mine.length === 0) continue;
    const held = await getHeldUnitsByFund(inv.investorId);
    const holdings = mine.map((r) => {
      const reported = Number(r.totalSellableUnits);
      const current = Number(r.totalCurrentUnits);
      const heldUnits = held.get(r.fundId) ?? 0;
      return {
        fundId: r.fundId,
        fundCode: r.code,
        fundName: r.name,
        currentUnits: current,
        heldUnits,
        sellableUnits: Math.max(0, (reported > 0 ? reported : current) - heldUnits),
        nav: navByFund.get(r.fundId) ?? 0,
        avgCost: Number(r.avgCost) || 0,
      };
    });
    out.push({ ...inv, holdings, bo: await getBoContext(inv.investorId) });
  }
  return out;
}

// ─── Place the order (port of the portal sell route) ──────────────

export type CreateSellInput = {
  /** Pre-generated so the authorisation can be filed under it before the insert. */
  orderId: string;
  investorCode: string;
  fundCode: string;
  units: number;
  agentCode: string;
  /** The client's written authorisation to sell (kyc-documents key under agent-sell/<orderId>/). */
  instruction: { filePath: string; fileName: string; mimeType: string };
};

export type CreateSellResult = {
  orderId: string;
  status: "PENDING" | "AWAITING_DP40";
  investorCode: string;
  fundCode: string;
  fundName: string;
  units: number;
  nav: number;
  estimatedAmount: number;
  requiresBoWithdrawal: boolean;
  boWithdrawal: { dpName: string; dpId: string; boId: string } | null;
};

export function newSellOrderId(): string {
  return randomUUID();
}

export async function createAgentSell(
  input: CreateSellInput,
  allowedCodes: Set<string>,
  db?: Db,
): Promise<CreateSellResult> {
  const { investorCode, fundCode, agentCode } = input;
  if (!allowedCodes.has(investorCode)) {
    throw new SellValidationError(403, `${investorCode} is not one of your investors.`);
  }
  if (!fundCode || !Number.isFinite(input.units) || input.units <= 0) {
    throw new SellValidationError(400, "Fund and positive units required");
  }
  if (!input.instruction?.filePath) {
    throw new SellValidationError(400, "The client's written authorisation to sell is required.");
  }
  const read: Db = db ?? prisma;

  const inv = (
    await read.$queryRawUnsafe<Array<{ id: string; userId: string | null }>>(
      `SELECT id, "userId" FROM public.investors WHERE "investorCode" = $1 LIMIT 1`,
      investorCode,
    )
  )[0];
  if (!inv) throw new SellValidationError(404, `Investor ${investorCode} not found.`);
  if (!inv.userId) {
    throw new SellValidationError(
      409,
      `${investorCode} has no portal login yet, so the order has nobody to attribute it to. Ask the office to complete their account first.`,
    );
  }

  const f = (
    await read.$queryRawUnsafe<Array<{ id: string; code: string; name: string; currentNav: unknown }>>(
      `SELECT id, code, name, "currentNav" FROM public.funds WHERE code = $1 LIMIT 1`,
      fundCode,
    )
  )[0];
  if (!f) throw new SellValidationError(404, "Fund not found");

  const holding = (
    await read.$queryRawUnsafe<Array<{ totalCurrentUnits: unknown; totalSellableUnits: unknown }>>(
      `SELECT "totalCurrentUnits", "totalSellableUnits" FROM public.fund_holdings
        WHERE "investorId" = $1 AND "fundId" = $2 LIMIT 1`,
      inv.id,
      f.id,
    )
  )[0];
  if (!holding) throw new SellValidationError(400, "No holdings in this fund");

  // Sellable: the workbook's sellable column, falling back to the current
  // balance when it is empty, less units held against a sale awaiting DP-40.
  const reportedSellable = Number(holding.totalSellableUnits);
  const currentUnits = Number(holding.totalCurrentUnits);
  const heldUnits = (await getHeldUnitsByFund(inv.id, read)).get(f.id) ?? 0;
  const baseSellable = reportedSellable > 0 ? reportedSellable : currentUnits;
  const sellableUnits = Math.max(0, baseSellable - heldUnits);
  const units = unitsForRequest(input.units, sellableUnits);
  if (units <= 0 || units > sellableUnits + 1e-6) {
    const avail = Math.floor(sellableUnits + 1e-6).toLocaleString("en-IN");
    throw new SellValidationError(
      400,
      heldUnits > 0
        ? `Insufficient sellable units. Available: ${avail} (${Math.round(heldUnits).toLocaleString("en-IN")} units are held against a sale awaiting its DP-40 report).`
        : `Insufficient sellable units. Available: ${avail}`,
    );
  }

  const nav = (await latestNav(f.id, read)) ?? Number(f.currentNav);
  if (!(nav > 0)) throw new SellValidationError(400, `No NAV is published for ${f.code} yet.`);
  const estAmount = units * nav;
  const orderDate = new Date();

  // NO_BO_ID / UNSUPPORTED_FUND are the ordinary non-demat path; any other
  // failure means a BO account we can't act on, which must block.
  const bo = await getBoWithdrawalData({ investorId: inv.id, fundCode: f.code, units, orderDate });
  if (!bo.ok && bo.reason !== "NO_BO_ID" && bo.reason !== "UNSUPPORTED_FUND") {
    throw new SellValidationError(400, bo.message);
  }
  const requiresBoWithdrawal = bo.ok;
  const status = requiresBoWithdrawal ? "AWAITING_DP40" : "PENDING";

  const notifyMessage = requiresBoWithdrawal
    ? `A sell order for ${fmtUnits(units)} units of ${f.code} was placed by your relationship manager (${agentCode}) but is NOT yet executed. The signed BO Units Withdrawal form goes to your broker, then their DP-40 report must be uploaded to proceed.`
    : `A sell order for ${fmtUnits(units)} units of ${f.code} was submitted by your relationship manager (${agentCode}) and is awaiting approval.`;

  const write = async (tx: Db) => {
    await tx.$executeRawUnsafe(
      `INSERT INTO public.orders
         (id, "investorId", "fundId", channel, direction, units, "estNav", "estUnits",
          "estAmount", "makerId", status, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, 'LS', 'SELL', $4, $5, $4, $6, $7, $8, $9, $9)`,
      input.orderId, inv.id, f.id, units, nav, estAmount, inv.userId, status, orderDate,
    );

    if (bo.ok) {
      await tx.$executeRawUnsafe(
        `INSERT INTO public.bo_withdrawal_requests
           (id, "orderId", "investorId", "fundId", "boId", "dpId", "dpName", units,
            "effectiveSellDate", "createdAt", "updatedAt")
         VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, $7, $8, now(), now())`,
        input.orderId, inv.id, f.id, bo.data.boId, bo.data.dpId, bo.data.dpName, units, orderDate,
      );
    } else {
      // Non-demat only: this row is what puts the order in front of the admin.
      await tx.$executeRawUnsafe(
        `INSERT INTO public.approval_queue
           (id, "entityType", "entityId", "makerId", status, notes, "createdAt", "updatedAt")
         VALUES (gen_random_uuid()::text, 'ORDER', $1, $2, 'PENDING', $3, now(), now())`,
        input.orderId,
        inv.userId,
        `SELL ${f.code} - ${fmtUnits(units)} units @ NAV ${nav.toFixed(4)} = BDT ${estAmount.toFixed(2)} [Sales agent ${agentCode}] - client's written authorisation attached to the investor's documents`,
      );
    }

    await tx.$executeRawUnsafe(
      `INSERT INTO public.notifications
         (id, "userId", type, title, message, "isRead", link, "createdAt")
       VALUES (gen_random_uuid()::text, $1, 'TRANSACTION', $2, $3, false, '/transactions', now())`,
      inv.userId,
      requiresBoWithdrawal ? "Sell Order Placed — DP-40 Required" : "Sell Order Placed",
      notifyMessage,
    );

    await tx.$executeRawUnsafe(
      `INSERT INTO public.documents
         (id, "investorId", type, "fileName", "filePath", "mimeType", "createdAt")
       VALUES (gen_random_uuid()::text, $1, 'AGENT_SELL_INSTRUCTION', $2, $3, $4, now())`,
      inv.id, input.instruction.fileName, input.instruction.filePath, input.instruction.mimeType,
    );
  };

  if (db) await write(db);
  else await prisma.$transaction(write);

  return {
    orderId: input.orderId,
    status,
    investorCode,
    fundCode: f.code,
    fundName: f.name,
    units,
    nav,
    estimatedAmount: estAmount,
    requiresBoWithdrawal,
    boWithdrawal: bo.ok ? { dpName: bo.data.dpName, dpId: bo.data.dpId, boId: bo.data.boId } : null,
  };
}

// ─── Open BO sells, DP-40 upload and cancel ──────────────────────

export type OpenBoSell = {
  orderId: string;
  investorCode: string;
  investorName: string;
  fundCode: string;
  fundName: string;
  units: number;
  estNav: number;
  estAmount: number;
  createdAt: Date;
  dpName: string;
  dpId: string;
  boId: string;
  markedSoldAt: Date | null;
  placedByAgent: boolean;
};

/** AWAITING_DP40 sells for this agent's investors — whoever placed them. */
export async function listOpenBoSells(investorCodes: string[]): Promise<OpenBoSell[]> {
  if (investorCodes.length === 0) return [];
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `SELECT o.id AS "orderId", i."investorCode", i.name AS "investorName", f.code AS "fundCode",
            f.name AS "fundName", COALESCE(b.units, o.units, o."estUnits") AS units, o."estNav",
            o."estAmount", o."createdAt", b."dpName", b."dpId", b."boId", b."markedSoldAt",
            EXISTS (SELECT 1 FROM public.documents d
                     WHERE d.type = 'AGENT_SELL_INSTRUCTION'
                       AND d."filePath" LIKE 'agent-sell/' || o.id || '/%') AS "placedByAgent"
       FROM public.orders o
       JOIN public.bo_withdrawal_requests b ON b."orderId" = o.id
       JOIN public.investors i ON i.id = o."investorId"
       JOIN public.funds f ON f.id = o."fundId"
      WHERE o.direction = 'SELL' AND o.status = 'AWAITING_DP40'
        AND i."investorCode" = ANY($1::text[])
      ORDER BY o."createdAt" DESC`,
    investorCodes,
  );
  return rows.map((r) => ({
    orderId: String(r.orderId),
    investorCode: String(r.investorCode),
    investorName: String(r.investorName ?? ""),
    fundCode: String(r.fundCode),
    fundName: String(r.fundName),
    units: Number(r.units),
    estNav: Number(r.estNav),
    estAmount: Number(r.estAmount),
    createdAt: r.createdAt as Date,
    dpName: String(r.dpName),
    dpId: String(r.dpId),
    boId: String(r.boId),
    markedSoldAt: (r.markedSoldAt as Date | null) ?? null,
    placedByAgent: Boolean(r.placedByAgent),
  }));
}

type OrderForAction = {
  id: string;
  investorCode: string;
  investorId: string;
  userId: string | null;
  status: string;
  units: number;
  estNav: number;
  estAmount: number;
  fundCode: string;
  boId: string | null;
  markedSoldAt: Date | null;
};

async function loadOrderForAction(orderId: string, db: Db): Promise<OrderForAction | null> {
  const r = (
    await db.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `SELECT o.id, i."investorCode", o."investorId", i."userId", o.status,
              COALESCE(o.units, o."estUnits") AS units, o."estNav", o."estAmount", f.code AS "fundCode",
              b.id AS "boId", b."markedSoldAt"
         FROM public.orders o
         JOIN public.investors i ON i.id = o."investorId"
         JOIN public.funds f ON f.id = o."fundId"
         LEFT JOIN public.bo_withdrawal_requests b ON b."orderId" = o.id
        WHERE o.id = $1 AND o.direction = 'SELL'
        LIMIT 1`,
      orderId,
    )
  )[0];
  if (!r) return null;
  return {
    id: String(r.id),
    investorCode: String(r.investorCode),
    investorId: String(r.investorId),
    userId: (r.userId as string | null) ?? null,
    status: String(r.status),
    units: Number(r.units),
    estNav: Number(r.estNav),
    estAmount: Number(r.estAmount),
    fundCode: String(r.fundCode),
    boId: (r.boId as string | null) ?? null,
    markedSoldAt: (r.markedSoldAt as Date | null) ?? null,
  };
}

/** Ownership + state checks shared by the DP-40 upload and the cancel. */
export async function checkOpenBoSell(
  orderId: string,
  allowedCodes: Set<string>,
  db: Db = prisma,
): Promise<OrderForAction> {
  const order = await loadOrderForAction(orderId, db);
  if (!order || !order.boId) throw new SellValidationError(404, "Withdrawal request not found");
  if (!allowedCodes.has(order.investorCode)) {
    throw new SellValidationError(403, `${order.investorCode} is not one of your investors.`);
  }
  if (order.status !== "AWAITING_DP40") {
    throw new SellValidationError(400, "This order is no longer awaiting a DP-40 report.");
  }
  if (!order.userId) throw new SellValidationError(409, "The investor has no portal login.");
  return order;
}

/**
 * Attach the broker's DP-40 and move the order onto the approvals queue — port
 * of the portal's dp40 route. The status flip is conditional so an agent and an
 * investor uploading at the same moment can only move it once.
 */
export async function uploadAgentDp40(
  args: {
    orderId: string;
    agentCode: string;
    file: { filePath: string; fileName: string; mimeType: string };
  },
  allowedCodes: Set<string>,
  db?: Db,
): Promise<void> {
  const write = async (tx: Db) => {
    const order = await checkOpenBoSell(args.orderId, allowedCodes, tx);
    const moved = await tx.$executeRawUnsafe(
      `UPDATE public.orders SET status = 'PENDING', "updatedAt" = now()
        WHERE id = $1 AND status = 'AWAITING_DP40'`,
      order.id,
    );
    if (moved !== 1) throw new SellValidationError(409, "This order is no longer awaiting a DP-40 report.");

    await tx.$executeRawUnsafe(
      `UPDATE public.bo_withdrawal_requests
          SET "dp40FilePath" = $2, "dp40FileName" = $3, "dp40MimeType" = $4,
              "dp40UploadedAt" = now(), "updatedAt" = now()
        WHERE id = $1`,
      order.boId, args.file.filePath, args.file.fileName, args.file.mimeType,
    );

    await tx.$executeRawUnsafe(
      `INSERT INTO public.approval_queue
         (id, "entityType", "entityId", "makerId", status, notes, "createdAt", "updatedAt")
       VALUES (gen_random_uuid()::text, 'ORDER', $1, $2, 'PENDING', $3, now(), now())`,
      order.id,
      order.userId,
      `SELL ${order.fundCode} - ${fmtUnits(order.units)} units @ NAV ${order.estNav.toFixed(4)} = BDT ${order.estAmount.toFixed(2)} (DP-40 attached) [Sales agent ${args.agentCode}]`,
    );

    await tx.$executeRawUnsafe(
      `INSERT INTO public.notifications
         (id, "userId", type, title, message, "isRead", link, "createdAt")
       VALUES (gen_random_uuid()::text, $1, 'TRANSACTION', $2, $3, false, '/transactions', now())`,
      order.userId,
      "DP-40 Report Received",
      `We have received the DP-40 report for your ${order.fundCode} sell order. It is now awaiting settlement.`,
    );
  };
  if (db) await write(db);
  else await prisma.$transaction(write);
}

/**
 * Cancel a BO sell still awaiting its DP-40 — port of the portal's cancel
 * route. Only orders this agent placed (authorisation filed under
 * agent-sell/<orderId>/); an investor's own order is theirs to cancel.
 */
export async function cancelAgentSell(
  args: { orderId: string; agentCode: string },
  allowedCodes: Set<string>,
  db?: Db,
): Promise<{ wasMarkedSold: boolean }> {
  let wasMarkedSold = false;
  const write = async (tx: Db) => {
    const order = await checkOpenBoSell(args.orderId, allowedCodes, tx);
    const mine = await tx.$queryRawUnsafe<Array<{ n: unknown }>>(
      `SELECT count(*) AS n FROM public.documents
        WHERE type = 'AGENT_SELL_INSTRUCTION' AND "filePath" LIKE $1`,
      `agent-sell/${order.id}/%`,
    );
    if (!(Number(mine[0]?.n) > 0)) {
      throw new SellValidationError(
        403,
        "The investor placed this order themselves, so only they or the office can cancel it.",
      );
    }
    wasMarkedSold = !!order.markedSoldAt;

    const moved = await tx.$executeRawUnsafe(
      `UPDATE public.orders SET status = 'CANCELLED', "updatedAt" = now()
        WHERE id = $1 AND status = 'AWAITING_DP40'`,
      order.id,
    );
    if (moved !== 1) throw new SellValidationError(409, "This order is no longer awaiting a DP-40 report.");

    // Clear the mark-sold snapshot so any hold stops and the units reappear.
    await tx.$executeRawUnsafe(
      `UPDATE public.bo_withdrawal_requests
          SET "markedSoldAt" = NULL, "markedSoldBy" = NULL, "holdBaselineUnits" = NULL, "updatedAt" = now()
        WHERE id = $1`,
      order.boId,
    );

    await tx.$executeRawUnsafe(
      `INSERT INTO public.notifications
         (id, "userId", type, title, message, "isRead", link, "createdAt")
       VALUES (gen_random_uuid()::text, $1, 'TRANSACTION', $2, $3, false, '/transactions', now())`,
      order.userId,
      "Sell Order Cancelled",
      `Your ${order.fundCode} sell order for ${fmtUnits(order.units)} units has been cancelled by your relationship manager (${args.agentCode}). Do not send the BO Units Withdrawal form to your broker — and if you already have, contact us so we can stop the transfer.`,
    );
  };
  if (db) await write(db);
  else await prisma.$transaction(write);
  return { wasMarkedSold };
}
