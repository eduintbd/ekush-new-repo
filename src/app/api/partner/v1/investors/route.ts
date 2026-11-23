// GET /v1/investors — the active investors this agent may act for: those the
// agent onboarded and those linked to the agent for commission.

import { partnerRoute, ok } from "@/lib/partner/http";
import { getPartnerScope } from "@/lib/partner/scope";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";

export const GET = partnerRoute(async (_req, ctx) => {
  const scope = await getPartnerScope(ctx);
  return ok({
    investors: scope.investors.map((i) => ({
      investorCode: i.investorCode,
      name: i.name,
      // A SIP needs a commission link, which exists once the investor has a
      // completed first purchase.
      sipEligible: scope.linked.has(i.investorCode),
    })),
  });
});
