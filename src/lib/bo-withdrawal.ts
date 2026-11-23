// BO Units Withdrawal — CDBL Bye Laws Form 14 "Transfer Request Form".
//
// A copy of apps/portal/src/lib/bo-withdrawal.ts for the agent Sell Fund flow
// (lib/agent-sell.ts), so a sale an agent raises follows the investor's own
// sell rules exactly. Keep the two in step: the fixed per-fund blocks, the BO
// ID rules and the failure reasons below are transcribed, not reinvented.
//
// The only real difference is data access. The portal reads through its Prisma
// models; this repo has none for the portal's schema, so the two lookups are
// raw SQL against public.*, like lib/agent-purchase.ts.

import { prisma } from "@/lib/prisma";
import { accountHolderName } from "@/lib/account-name";

// ─── Per-fund fixed blocks (from the official templates in public/forms/cdbl) ──

export type FundCdblDetail = {
  isin: string;
  companyName: string;
  transfereeDpName: string;
  transfereeDpId: string;
  transfereeAccountHolder: string;
  transfereeBoId: string;
  secApprovalDate: string; // DDMMYYYY
};

export const FUND_CDBL_DETAILS: Record<string, FundCdblDetail> = {
  EFUF: {
    isin: "BD4047EFUF03",
    companyName: "EKUSH FIRST UNIT FUND",
    transfereeDpName: "BRAC BANK LIMITED",
    transfereeDpId: "46200",
    transfereeAccountHolder: "EKUSH FIRST UNIT FUND-REPURCHASE",
    transfereeBoId: "1604620068943148",
    secApprovalDate: "04112021",
  },
  EGF: {
    isin: "BD4066EGF002",
    companyName: "EKUSH GROWTH FUND",
    transfereeDpName: "BRAC BANK LIMITED",
    transfereeDpId: "46200",
    transfereeAccountHolder: "EKUSH GROWTH FUND-REPURCHASE",
    transfereeBoId: "1604620075079701",
    secApprovalDate: "04112021",
  },
  ESRF: {
    isin: "BD4077ESRF06",
    companyName: "EKUSH STABLE RETURN FUND",
    transfereeDpName: "BRAC BANK LIMITED",
    transfereeDpId: "46200",
    transfereeAccountHolder: "EKUSH STABLE RF-REPURCHASE",
    transfereeBoId: "1604620075871375",
    secApprovalDate: "18072022",
  },
};

export const REASON_FOR_TRANSFER = "SURRENDER OF UNITS";

export function isBoWithdrawalFund(fundCode: string): boolean {
  return fundCode in FUND_CDBL_DETAILS;
}

// ─── BO ID helpers ───────────────────────────────────────────────

export function normalizeBoId(boId: string | null | undefined): string {
  return (boId ?? "").replace(/\D/g, "");
}

// 16 digits, 1 + 7 + 7 + 1; the DP's 5-digit id sits at characters 3-7.
export function deriveDpId(boId: string | null | undefined): string | null {
  const digits = normalizeBoId(boId);
  if (digits.length !== 16) return null;
  return digits.slice(3, 8);
}

export function splitBoId(boId: string): [string, string, string, string] {
  const d = normalizeBoId(boId);
  return [d.slice(0, 1), d.slice(1, 8), d.slice(8, 15), d.slice(15, 16)];
}

export function abbreviateForComb(name: string): string {
  return (name || "")
    .toUpperCase()
    .replace(/\bLIMITED\b/g, "LTD.")
    .replace(/\bCOMPANY\b/g, "CO.")
    .replace(/\bAND\b/g, "&")
    .replace(/\bPRIVATE\b/g, "PVT.")
    .replace(/\bCORPORATION\b/g, "CORP.")
    .replace(/\s+/g, " ")
    .trim();
}

// DDMMYYYY, as every date box on the form expects.
export function formatCdblDate(d: Date): string {
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  return `${dd}${mm}${d.getFullYear()}`;
}

// ─── Data resolution ─────────────────────────────────────────────

export type BoWithdrawalData = {
  investorCode: string;
  accountHolderName: string;
  boId: string;
  dpId: string;
  dpName: string;
  units: number;
  fundCode: string;
  fund: FundCdblDetail;
  reasonForTransfer: string;
  orderDate: Date;
};

export type BoWithdrawalFailure =
  | "NO_BO_ID"
  | "UNSUPPORTED_FUND"
  | "INVALID_BO_ID"
  | "UNKNOWN_DP"
  | "NOT_FOUND";

export type BoWithdrawalResult =
  | { ok: true; data: BoWithdrawalData }
  | { ok: false; reason: BoWithdrawalFailure; message: string };

// Worded for the agent, who is acting for the investor — otherwise the same
// outcomes as the portal's BO_WITHDRAWAL_MESSAGES.
export const BO_WITHDRAWAL_MESSAGES: Record<BoWithdrawalFailure, string> = {
  NO_BO_ID: "No BO account on file — no withdrawal form is required.",
  UNSUPPORTED_FUND: "This fund does not require a BO units withdrawal form.",
  INVALID_BO_ID:
    "The investor's BO ID is not a valid 16-digit CDBL account number. Ask the office to correct it before placing this sell order.",
  UNKNOWN_DP:
    "The investor's depository participant (broker) can't be identified from their BO ID. Ask the office to verify their BO account details before placing this sell order.",
  NOT_FOUND: "Investor or fund record not found.",
};

function fail(reason: BoWithdrawalFailure): BoWithdrawalResult {
  return { ok: false, reason, message: BO_WITHDRAWAL_MESSAGES[reason] };
}

type InvestorBoRow = {
  investorCode: string;
  name: string;
  jointApplicantName: string | null;
  boId: string | null;
};

async function loadInvestorBo(investorId: string): Promise<InvestorBoRow | null> {
  const rows = await prisma.$queryRawUnsafe<InvestorBoRow[]>(
    `SELECT "investorCode", name, "jointApplicantName", "boId"
       FROM public.investors WHERE id = $1 LIMIT 1`,
    investorId,
  );
  return rows[0] ?? null;
}

async function loadDpName(dpId: string): Promise<string | null> {
  const rows = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT name FROM public.depository_participants WHERE "dpId" = $1 LIMIT 1`,
    dpId,
  );
  return rows[0]?.name ?? null;
}

/** Everything the CDBL form needs for one (investor, fund, units) — portal getBoWithdrawalData. */
export async function getBoWithdrawalData(args: {
  investorId: string;
  fundCode: string;
  units: number;
  orderDate: Date;
}): Promise<BoWithdrawalResult> {
  const { investorId, fundCode, units, orderDate } = args;

  const fund = FUND_CDBL_DETAILS[fundCode];
  if (!fund) return fail("UNSUPPORTED_FUND");

  const investor = await loadInvestorBo(investorId);
  if (!investor) return fail("NOT_FOUND");

  const boId = normalizeBoId(investor.boId);
  if (!boId) return fail("NO_BO_ID");

  const dpId = deriveDpId(boId);
  if (!dpId) return fail("INVALID_BO_ID");

  const dpName = await loadDpName(dpId);
  if (!dpName) return fail("UNKNOWN_DP");

  return {
    ok: true,
    data: {
      investorCode: investor.investorCode,
      accountHolderName: accountHolderName(investor).toUpperCase(),
      boId,
      dpId,
      dpName: dpName.toUpperCase(),
      units,
      fundCode,
      fund,
      reasonForTransfer: REASON_FOR_TRANSFER,
      orderDate,
    },
  };
}

export type BoContext = {
  hasBoId: boolean;
  boId: string | null;
  dpId: string | null;
  dpName: string | null;
  /** False when a BO ID is present but unusable — that must BLOCK the sale. */
  dpKnown: boolean;
  reason: BoWithdrawalFailure | null;
  message: string | null;
};

/** Does this investor need the BO withdrawal flow at all? — portal getBoContext. */
export async function getBoContext(investorId: string): Promise<BoContext> {
  const investor = await loadInvestorBo(investorId);
  const boId = normalizeBoId(investor?.boId);
  if (!boId) {
    return { hasBoId: false, boId: null, dpId: null, dpName: null, dpKnown: false, reason: null, message: null };
  }
  const dpId = deriveDpId(boId);
  if (!dpId) {
    return {
      hasBoId: true, boId, dpId: null, dpName: null, dpKnown: false,
      reason: "INVALID_BO_ID", message: BO_WITHDRAWAL_MESSAGES.INVALID_BO_ID,
    };
  }
  const dpName = await loadDpName(dpId);
  if (!dpName) {
    return {
      hasBoId: true, boId, dpId, dpName: null, dpKnown: false,
      reason: "UNKNOWN_DP", message: BO_WITHDRAWAL_MESSAGES.UNKNOWN_DP,
    };
  }
  return { hasBoId: true, boId, dpId, dpName, dpKnown: true, reason: null, message: null };
}
