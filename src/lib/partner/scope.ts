// Which investors a partner key may act on — the session-free twin of
// getAgentScope() (lib/agent-scope.ts), built from the key's agent instead of
// a browser login.
//
// Two sets, because the agent screens use two:
//
//   allowed  commission-linked investors PLUS investors this agent onboarded,
//            both restricted to ACTIVE users holding a real (non-PENDING)
//            code. Same rule as Buy Fund and Sell (listPurchaseInvestors).
//            Used for buy, sell, portfolio, statements and tax certificates.
//
//   linked   xsystem.agent_investors links only, intersected with `allowed`.
//            Same rule as Start SIP: a link exists only once the investor has
//            a completed first purchase.
//
// Never built from lib/ekush-web/client.ts fetchInvestorsForAgent: that one
// returns SAMPLE investors for an agent with no links, which is fine on a demo
// dashboard and would be a data leak here.

import { prisma } from "@/lib/prisma";
import { listPurchaseInvestors, type PurchaseInvestorOption } from "@/lib/agent-purchase";
import type { PartnerContext } from "@/lib/partner/auth";
import { PartnerError } from "@/lib/partner/http";

export interface PartnerScope {
  investors: PurchaseInvestorOption[];
  allowed: Set<string>;
  linked: Set<string>;
  byCode: Map<string, PurchaseInvestorOption>;
}

export async function getPartnerScope(ctx: PartnerContext): Promise<PartnerScope> {
  const links = await prisma.agentInvestor.findMany({
    where: { agentId: ctx.agentId },
    select: { investorCode: true },
  });
  const linkedCodes = Array.from(new Set(links.map((l) => l.investorCode)));
  const investors = await listPurchaseInvestors({ agentCode: ctx.agentCode, linkedCodes });
  const allowed = new Set(investors.map((i) => i.investorCode));
  return {
    investors,
    allowed,
    linked: new Set(linkedCodes.filter((c) => allowed.has(c))),
    byCode: new Map(investors.map((i) => [i.investorCode, i])),
  };
}

export function normaliseCode(raw: unknown): string {
  let s = String(raw ?? "");
  try {
    s = decodeURIComponent(s);
  } catch {
    // A malformed escape is just a code that will not match anything.
  }
  return s.trim().toUpperCase();
}

/**
 * The investor for a code, or a 404.
 *
 * 404 rather than 403 on purpose: "not yours" and "does not exist" get the
 * same answer, so a key cannot be used to find out which investor codes exist.
 */
export function investorInScope(scope: PartnerScope, rawCode: unknown): PurchaseInvestorOption {
  const code = normaliseCode(rawCode);
  const inv = scope.byCode.get(code);
  if (!inv) {
    throw new PartnerError(
      404,
      "investor_not_found",
      `No active investor ${code || "(blank)"} is registered under this agent.`,
    );
  }
  return inv;
}
