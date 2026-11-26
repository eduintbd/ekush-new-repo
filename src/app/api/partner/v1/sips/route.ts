// POST /v1/sips — start a monthly SIP for one of the agent's investors.
//
// Writes exactly what the agent's Start SIP screen writes (lib/agent-sip.ts
// createAgentSip): a plan at PENDING_APPROVAL and its approval-queue row
// tagged with the agent. No money moves here. It appears on the portal's
// Approvals list as a SIP_PLAN card and is approved there.
//
// Body: { investorCode, fundCode, amount, tenureYears, debitDay,
//         bankAccountId, termsAccepted: true, allowDuplicate?, partnerReference? }
//
// Three rules the screen leaves to the browser are enforced here, because a
// program has no browser: the bank account must be one the office has
// approved, the investor must have accepted the SIP terms, and a second open
// plan in the same fund is refused unless allowDuplicate is sent.
//
// Unlike the agent's Start SIP screen, this does NOT wait for the investor's
// first purchase to settle. The screen lists only commission-linked investors,
// and that link is created by a nightly job once a first BUY has executed —
// so an investor whose first order was still awaiting approval could not be
// given a SIP (Fintra, F0005, 2026-11-26). The office approves the bank
// account before any mandate is sent, and that is the real gate; the
// commission link follows on its own when the SIP's first debit executes.
//
// The investor then signs the DDI form (GET /sips/{id}/ddi-form) and it is
// attached with POST /sips/{id}/signed-ddi.

import { partnerRoute, readJson, PartnerError } from "@/lib/partner/http";
import { withIdempotency } from "@/lib/partner/idempotency";
import { getPartnerScope, investorInScope } from "@/lib/partner/scope";
import { positiveNumber, str } from "@/lib/partner/params";
import { getSip } from "@/lib/partner/reads";
import { createAgentSip } from "@/lib/agent-sip";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";

export const POST = partnerRoute(async (req, ctx) => {
  const body = await readJson(req);
  const scope = await getPartnerScope(ctx);
  const inv = investorInScope(scope, body.investorCode);
  const fundCode = str(body, "fundCode").toUpperCase();
  if (!fundCode) throw new PartnerError(400, "validation_failed", "fundCode is required.", { field: "fundCode" });
  const amount = positiveNumber(body, "amount", "amount");
  const tenureYears = positiveNumber(body, "tenureYears", "tenureYears");
  const debitDay = positiveNumber(body, "debitDay", "debitDay");
  if (!Number.isInteger(tenureYears) || !Number.isInteger(debitDay)) {
    throw new PartnerError(400, "validation_failed", "tenureYears and debitDay must be whole numbers.");
  }
  const bankAccountId = str(body, "bankAccountId");
  if (!bankAccountId) {
    throw new PartnerError(
      400,
      "validation_failed",
      "bankAccountId is required: an approved account from GET /investors/{code}/bank-accounts.",
      { field: "bankAccountId" },
    );
  }
  if (body.termsAccepted !== true) {
    throw new PartnerError(
      400,
      "terms_not_accepted",
      "The investor must accept the SIP terms. Send termsAccepted: true once they have.",
      { field: "termsAccepted" },
    );
  }
  const partnerReference = str(body, "partnerReference").slice(0, 100) || null;

  return withIdempotency(req, ctx, "SIP", body, async (requestId) => {
    const answer = (p: { sipPlanId: string; startDate: string | null; endDate: string | null; debitDay: number }) => ({
      status: 201,
      body: {
        ok: true,
        sipPlanId: p.sipPlanId,
        status: "PENDING_APPROVAL",
        investorCode: inv.investorCode,
        fundCode,
        amount,
        debitDay: p.debitDay,
        startDate: p.startDate,
        endDate: p.endDate,
        partnerReference,
        message:
          "SIP request received and awaiting approval. Have the investor sign the DDI form (GET /sips/{sipPlanId}/ddi-form) and attach it with POST /sips/{sipPlanId}/signed-ddi.",
      },
      resourceId: p.sipPlanId,
      investorCode: inv.investorCode,
      partnerReference,
    });

    // The plan is created under this request's own id; see the buy route.
    const existing = await getSip(ctx.agentId, requestId);
    if (existing) {
      return answer({
        sipPlanId: existing.sipPlanId,
        startDate: existing.startDate,
        endDate: existing.endDate,
        debitDay: existing.debitDay,
      });
    }

    const result = await createAgentSip(
      {
        sipPlanId: requestId,
        investorCode: inv.investorCode,
        fundCode,
        amount,
        tenure: tenureYears,
        debitDay,
        bankAccountId,
        agentCode: ctx.agentCode,
        agentName: ctx.agentName,
        requireActiveBank: true,
        refuseDuplicate: body.allowDuplicate !== true,
        termsAcceptedAt: new Date(),
      },
      scope.allowed,
    );
    return answer({
      sipPlanId: result.sipPlanId,
      startDate: result.startDate.toISOString().slice(0, 10),
      endDate: result.endDate.toISOString().slice(0, 10),
      debitDay: result.debitDay,
    });
  });
});
