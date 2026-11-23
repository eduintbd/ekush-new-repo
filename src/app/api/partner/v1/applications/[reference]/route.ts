// GET /v1/applications/{reference} — where one application stands.
// PENDING until the office approves it; ACTIVE with the investor code after.
// Only applications this agent submitted are visible.

import { partnerRoute, ok, PartnerError } from "@/lib/partner/http";
import { getApplication } from "@/lib/partner/reads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";

export const GET = partnerRoute<{ reference: string }>(async (_req, ctx, params) => {
  const reference = String(params.reference ?? "").trim().toUpperCase();
  const application = /^[A-Z0-9-]{3,40}$/.test(reference) ? await getApplication(ctx.agentCode, reference) : null;
  if (!application) throw new PartnerError(404, "application_not_found", "Application not found.");
  return ok({ application });
});
