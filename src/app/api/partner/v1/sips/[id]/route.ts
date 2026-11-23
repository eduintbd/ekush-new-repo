// GET /v1/sips/{id} — where one SIP plan stands: PENDING_APPROVAL until the
// office decides, then ACTIVE, or rejected with the office's reason.
// Visible when the plan belongs to one of this agent's investors.

import { partnerRoute, ok, PartnerError } from "@/lib/partner/http";
import { getPartnerScope } from "@/lib/partner/scope";
import { pathId } from "@/lib/partner/params";
import { getSip } from "@/lib/partner/reads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";

export const GET = partnerRoute<{ id: string }>(async (_req, ctx, params) => {
  const id = pathId(params.id, "SIP plan");
  const [sip, scope] = await Promise.all([getSip(ctx.agentId, id), getPartnerScope(ctx)]);
  if (!sip || !scope.allowed.has(sip.investorCode)) {
    throw new PartnerError(404, "sip_not_found", "SIP plan not found.");
  }
  return ok({ sip });
});
