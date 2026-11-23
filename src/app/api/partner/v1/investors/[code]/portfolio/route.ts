// GET /v1/investors/{code}/portfolio — what the investor holds, fund by fund,
// priced at the latest NAV. The same figures the investor sees in the Ekush
// portal: both read the same holdings.

import { partnerRoute, ok } from "@/lib/partner/http";
import { getPartnerScope, investorInScope } from "@/lib/partner/scope";
import { getPortfolio } from "@/lib/partner/reads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";

export const GET = partnerRoute<{ code: string }>(async (_req, ctx, params) => {
  const inv = investorInScope(await getPartnerScope(ctx), params.code);
  const funds = await getPortfolio(inv.investorId);
  const sum = (pick: (f: (typeof funds)[number]) => number) => funds.reduce((t, f) => t + pick(f), 0);
  return ok({
    investorCode: inv.investorCode,
    name: inv.name,
    asOf: new Date().toISOString(),
    totals: {
      costValue: sum((f) => f.costValue),
      marketValue: sum((f) => f.marketValue),
      unrealizedGain: sum((f) => f.unrealizedGain),
      realizedGain: sum((f) => f.realizedGain),
      dividendsReceived: sum((f) => f.dividendsReceived),
    },
    funds,
  });
});
