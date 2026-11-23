// GET /v1/orders/{id} — where one buy or sell order stands.
// PENDING → APPROVED → SETTLED, or REJECTED with the office's reason.
// Visible when the order belongs to one of this agent's investors.

import { partnerRoute, ok, PartnerError } from "@/lib/partner/http";
import { getPartnerScope } from "@/lib/partner/scope";
import { pathId } from "@/lib/partner/params";
import { getOrder } from "@/lib/partner/reads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";

export const GET = partnerRoute<{ id: string }>(async (_req, ctx, params) => {
  const id = pathId(params.id, "Order");
  const [order, scope] = await Promise.all([getOrder(ctx.agentId, id), getPartnerScope(ctx)]);
  // Same answer whether it does not exist or belongs to someone else's investor.
  if (!order || !scope.allowed.has(order.investorCode)) {
    throw new PartnerError(404, "order_not_found", "Order not found.");
  }
  return ok({ order });
});
