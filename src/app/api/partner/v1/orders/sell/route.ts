// POST /v1/orders/sell — a redemption for one of the agent's investors.
//
// Writes exactly what the agent's Sell Fund screen writes (lib/agent-sell.ts
// createAgentSell): a PENDING order on the portal's Approvals list, tagged with
// the agent. Whole units only, never more than the investor can sell.
//
// Body: { investorCode, fundCode, units, agreedNav?, partnerReference?,
//         documents: { instruction: {key,name} } }
//
// When the units sit in a BO account (portfolio.requiresBoWithdrawal), the
// sale is priced at the moment the investor agrees to it, so `agreedNav` — the
// NAV the investor was shown and accepted — is required and must still be the
// current NAV. The investor then signs the BO Units Withdrawal form
// (GET /orders/{id}/bo-form) and it is attached with POST
// /orders/{id}/signed-form.

import { partnerRoute, readJson, PartnerError } from "@/lib/partner/http";
import { withIdempotency } from "@/lib/partner/idempotency";
import { getPartnerScope, investorInScope } from "@/lib/partner/scope";
import { documentsOf, positiveNumber, str } from "@/lib/partner/params";
import { finalizeRef, requireFileRef } from "@/lib/partner/uploads";
import { getOrder } from "@/lib/partner/reads";
import { createAgentSell, type CreateSellInput } from "@/lib/agent-sell";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";
export const maxDuration = 60;

export const POST = partnerRoute(async (req, ctx) => {
  const body = await readJson(req);
  const scope = await getPartnerScope(ctx);
  // Ownership before anything is uploaded or written.
  const inv = investorInScope(scope, body.investorCode);
  const fundCode = str(body, "fundCode").toUpperCase();
  if (!fundCode) throw new PartnerError(400, "validation_failed", "fundCode is required.", { field: "fundCode" });
  const units = positiveNumber(body, "units", "units");
  const agreedNav =
    body.agreedNav == null || body.agreedNav === "" ? null : positiveNumber(body, "agreedNav", "agreedNav");
  const instructionRef = requireFileRef(
    documentsOf(body).instruction,
    "instruction",
    "The investor's instruction to sell",
  );
  const partnerReference = str(body, "partnerReference").slice(0, 100) || null;

  return withIdempotency(req, ctx, "SELL", body, async (requestId) => {
    const answer = (o: {
      orderId: string;
      fundCode: string;
      fundName: string;
      units: number;
      nav: number;
      estimatedAmount: number;
      requiresBoWithdrawal: boolean;
      boWithdrawal: { dpName: string; dpId: string; boId: string } | null;
    }) => ({
      status: 201,
      body: {
        ok: true,
        orderId: o.orderId,
        status: "PENDING",
        investorCode: inv.investorCode,
        fundCode: o.fundCode,
        fundName: o.fundName,
        units: o.units,
        nav: o.nav,
        estimatedAmount: o.estimatedAmount,
        requiresBoWithdrawal: o.requiresBoWithdrawal,
        boWithdrawal: o.boWithdrawal,
        partnerReference,
        message: o.requiresBoWithdrawal
          ? "Sell order received and awaiting approval. Have the investor print and sign the BO Units Withdrawal form (GET /orders/{orderId}/bo-form) and attach it with POST /orders/{orderId}/signed-form."
          : "Sell order received. It is awaiting approval by the Ekush office; check GET /orders/{orderId}.",
      },
      resourceId: o.orderId,
      investorCode: inv.investorCode,
      partnerReference,
    });

    // The order is created under this request's own id; see the buy route.
    const existing = await getOrder(ctx.agentId, requestId);
    if (existing) {
      return answer({
        orderId: existing.orderId,
        fundCode: existing.fundCode,
        fundName: existing.fundName,
        units: existing.units ?? units,
        nav: existing.nav ?? 0,
        estimatedAmount: existing.estimatedAmount ?? 0,
        requiresBoWithdrawal: !!existing.boWithdrawal,
        boWithdrawal: existing.boWithdrawal
          ? { dpName: existing.boWithdrawal.dpName, dpId: existing.boWithdrawal.dpId, boId: existing.boWithdrawal.boId }
          : null,
      });
    }

    const input: CreateSellInput = {
      orderId: requestId,
      investorCode: inv.investorCode,
      fundCode,
      units,
      agentCode: ctx.agentCode,
      agentName: ctx.agentName,
      instruction: { filePath: "", fileName: "", mimeType: "" },
      agreedNav,
      requirePriceAgreement: true,
    };

    // Every check first, writing nothing. An order that is going to be refused
    // (not enough units, the NAV moved) must be refused before the uploaded
    // instruction is consumed, so the caller can retry with the same file.
    await createAgentSell({ ...input, validateOnly: true }, scope.allowed);

    // Filed under the order id, as the agent screen does.
    const up = await finalizeRef(instructionRef, "Instruction", {
      investorId: inv.investorId,
      docType: "AGENT_SELL_INSTRUCTION",
      pathPrefix: `agent-sell/${requestId}`,
    });

    const result = await createAgentSell(
      { ...input, instruction: { filePath: up.filePath, fileName: up.displayName, mimeType: up.storedMimeType } },
      scope.allowed,
    );
    return answer(result);
  });
});
