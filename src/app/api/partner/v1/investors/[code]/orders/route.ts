// GET /v1/investors/{code}/orders — the investor's buy and sell orders, newest
// first, whoever placed them (so a balance that looks short can be explained by
// an order the investor placed themselves). `placedViaApi` marks this agent's.

import { partnerRoute, ok } from "@/lib/partner/http";
import { getPartnerScope, investorInScope } from "@/lib/partner/scope";
import { listOrders } from "@/lib/partner/reads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";

export const GET = partnerRoute<{ code: string }>(async (_req, ctx, params) => {
  const inv = investorInScope(await getPartnerScope(ctx), params.code);
  return ok({ investorCode: inv.investorCode, orders: await listOrders(ctx.agentId, inv.investorId) });
});
