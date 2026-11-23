// POST /v1/orders/buy — a lump-sum purchase for one of the agent's investors.
//
// Writes exactly what the agent's Buy Fund screen writes (lib/agent-purchase.ts
// createAgentPurchase): a PENDING order, its approval-queue row tagged with the
// agent, the investor's notification and the instruction document. It appears
// on portal.ekushwml.com's Approvals list and is approved there as always.
//
// Body: { investorCode, fundCode, amount, partnerReference?,
//         documents: { paymentSlip: {key,name}, instruction: {key,name} } }
//
// Both files are mandatory, as on the screen: the payment slip is the office's
// proof the money reached the fund's account, and the instruction is the
// agent's authority to act for the investor.

import { partnerRoute, readJson, PartnerError } from "@/lib/partner/http";
import { withIdempotency } from "@/lib/partner/idempotency";
import { getPartnerScope, investorInScope } from "@/lib/partner/scope";
import { documentsOf, positiveNumber, str } from "@/lib/partner/params";
import { finalizeRef, requireFileRef } from "@/lib/partner/uploads";
import { getOrder } from "@/lib/partner/reads";
import { createAgentPurchase } from "@/lib/agent-purchase";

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
  const amount = positiveNumber(body, "amount", "amount");
  if (Math.round(amount * 100) !== amount * 100 && Math.abs(Math.round(amount * 100) - amount * 100) > 1e-6) {
    throw new PartnerError(400, "validation_failed", "amount can have at most 2 decimal places.", { field: "amount" });
  }
  const docs = documentsOf(body);
  const slipRef = requireFileRef(docs.paymentSlip, "paymentSlip", "The payment slip");
  const instructionRef = requireFileRef(docs.instruction, "instruction", "The investor's instruction to purchase");
  const partnerReference = str(body, "partnerReference").slice(0, 100) || null;

  return withIdempotency(req, ctx, "BUY", body, async (requestId) => {
    const answer = (order: { orderId: string; fundCode: string; fundName: string; amount: number; nav: number; estUnits: number }) => ({
      status: 201,
      body: {
        ok: true,
        orderId: order.orderId,
        status: "PENDING",
        investorCode: inv.investorCode,
        fundCode: order.fundCode,
        fundName: order.fundName,
        amount: order.amount,
        nav: order.nav,
        estimatedUnits: order.estUnits,
        partnerReference,
        message: "Buy order received. It is awaiting approval by the Ekush office; check GET /orders/{orderId}.",
      },
      resourceId: order.orderId,
      investorCode: inv.investorCode,
      partnerReference,
    });

    // The order is created under this request's own id. If an earlier attempt
    // wrote it and died before answering, it is already there: return it
    // rather than place a second one.
    const existing = await getOrder(ctx.agentId, requestId);
    if (existing) {
      return answer({
        orderId: existing.orderId,
        fundCode: existing.fundCode,
        fundName: existing.fundName,
        amount: existing.amount ?? amount,
        nav: existing.nav ?? 0,
        estUnits: existing.estimatedUnits ?? 0,
      });
    }

    const slip = await finalizeRef(slipRef, "Payment slip", {
      investorId: inv.investorId,
      docType: "PAYMENT_SLIP",
      pathPrefix: "payment-slips",
    });
    const instruction = await finalizeRef(instructionRef, "Instruction", {
      investorId: inv.investorId,
      docType: "AGENT_PURCHASE_INSTRUCTION",
      // Filed under the order id, so the portal's approval card can open the
      // instruction that belongs to this order.
      pathPrefix: `agent-buy/${requestId}`,
    });

    const result = await createAgentPurchase(
      {
        orderId: requestId,
        investorCode: inv.investorCode,
        fundCode,
        amount,
        agentCode: ctx.agentCode,
        agentName: ctx.agentName,
        paymentSlipPath: slip.filePath,
        instruction: {
          filePath: instruction.filePath,
          fileName: instruction.displayName,
          mimeType: instruction.storedMimeType,
        },
      },
      scope.allowed,
    );
    return answer(result);
  });
});
