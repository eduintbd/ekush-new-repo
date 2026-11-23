// GET /v1/investors/{code}/sips — the investor's SIP plans, newest first.

import { partnerRoute, ok } from "@/lib/partner/http";
import { getPartnerScope, investorInScope } from "@/lib/partner/scope";
import { listSips } from "@/lib/partner/reads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";

export const GET = partnerRoute<{ code: string }>(async (_req, ctx, params) => {
  const inv = investorInScope(await getPartnerScope(ctx), params.code);
  return ok({ investorCode: inv.investorCode, sips: await listSips(ctx.agentId, inv.investorId) });
});
