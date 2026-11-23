// GET /v1/orders/{id}/bo-form — the pre-filled BO Units Withdrawal form (CDBL
// Form 14) for a sell of units held in a BO account, as a PDF. The investor
// prints and signs it; the signed copy goes back with POST
// /orders/{id}/signed-form. Same document as the agent screen's
// api/agent/sell/bo-form, dated with the order's own date.

import { partnerRoute, PartnerError } from "@/lib/partner/http";
import { getPartnerScope } from "@/lib/partner/scope";
import { pathId } from "@/lib/partner/params";
import { prisma } from "@/lib/prisma";
import { getBoWithdrawalData } from "@/lib/bo-withdrawal";
import { boWithdrawalFileName, renderBoWithdrawalForm } from "@/lib/bo-withdrawal-pdf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";
export const maxDuration = 60;

export const GET = partnerRoute<{ id: string }>(async (_req, ctx, params) => {
  const orderId = pathId(params.id, "Order");
  const scope = await getPartnerScope(ctx);
  const r = (
    await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `SELECT o."investorId", i."investorCode", f.code AS "fundCode", o."createdAt",
              COALESCE(b.units, o.units, o."estUnits") AS units
         FROM public.orders o
         JOIN public.bo_withdrawal_requests b ON b."orderId" = o.id
         JOIN public.investors i ON i.id = o."investorId"
         JOIN public.funds f ON f.id = o."fundId"
        WHERE o.id = $1 LIMIT 1`,
      orderId,
    )
  )[0];
  if (!r || !scope.allowed.has(String(r.investorCode))) {
    throw new PartnerError(
      404,
      "bo_form_not_found",
      "No BO withdrawal form exists for this order. Only a sell of units held in a BO account has one.",
    );
  }

  const result = await getBoWithdrawalData({
    investorId: String(r.investorId),
    fundCode: String(r.fundCode),
    units: Number(r.units),
    orderDate: r.createdAt as Date,
  });
  if (!result.ok) throw new PartnerError(409, "bo_form_unavailable", result.message, { reason: result.reason });

  const bytes = await renderBoWithdrawalForm(result.data);

  // Same stamp the portal sets, so /admin/bo-withdrawals shows the form was pulled.
  await prisma
    .$executeRawUnsafe(
      `UPDATE public.bo_withdrawal_requests SET "formGeneratedAt" = now()
        WHERE "orderId" = $1 AND "formGeneratedAt" IS NULL`,
      orderId,
    )
    .catch(() => {});

  return new Response(bytes as unknown as BodyInit, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${boWithdrawalFileName(result.data)}"`,
      "Cache-Control": "private, no-store",
    },
  });
});
