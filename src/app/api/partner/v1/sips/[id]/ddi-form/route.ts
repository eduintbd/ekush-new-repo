// GET /v1/sips/{id}/ddi-form — the auto-debit (DDI) form for a SIP plan, as a
// PDF, pre-filled with the plan, the investor's bank account and the fund's
// collection account. The investor signs it; the signed copy goes back with
// POST /sips/{id}/signed-ddi.
//
// The same form the agent prints from /agent/forms/ddi, drawn as a PDF
// (lib/ddi-form-pdf.ts) because a program has no browser to print from.

import { partnerRoute, pdf, PartnerError } from "@/lib/partner/http";
import { getPartnerScope } from "@/lib/partner/scope";
import { pathId } from "@/lib/partner/params";
import { getDdiFormDataForPlan } from "@/lib/ddi-form-data";
import { ddiFormPdf } from "@/lib/ddi-form-pdf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";
export const maxDuration = 60;

export const GET = partnerRoute<{ id: string }>(async (_req, ctx, params) => {
  const id = pathId(params.id, "SIP plan");
  const [data, scope] = await Promise.all([getDdiFormDataForPlan(id), getPartnerScope(ctx)]);
  if (!data || !scope.allowed.has(data.investorCode)) {
    throw new PartnerError(404, "sip_not_found", "SIP plan not found.");
  }
  return pdf(ddiFormPdf(data), `DDI-${data.investorCode}-${data.fundCode}.pdf`);
});
