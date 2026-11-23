// POST /v1/orders/{id}/signed-form — attach the investor's signed BO Units
// Withdrawal form to a BO sell. Ekush sends it to the broker and CDBL.
// Body: { documents: { signedForm: {key,name} } }
//
// An attachment, not a gate: the order is already on the Approvals list and
// its status does not change. Sending it again replaces the earlier copy while
// the order is open, so no Idempotency-Key is needed.

import { partnerRoute, readJson, ok } from "@/lib/partner/http";
import { getPartnerScope } from "@/lib/partner/scope";
import { documentsOf, pathId } from "@/lib/partner/params";
import { finalizeRef, requireFileRef } from "@/lib/partner/uploads";
import { attachAgentSignedForm, checkSignedFormTarget, SIGNED_FORM_UPLOAD } from "@/lib/agent-sell";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";
export const maxDuration = 60;

export const POST = partnerRoute<{ id: string }>(async (req, ctx, params) => {
  const orderId = pathId(params.id, "Order");
  const body = await readJson(req);
  const ref = requireFileRef(documentsOf(body).signedForm, "signedForm", "The signed BO Units Withdrawal form");
  const scope = await getPartnerScope(ctx);

  // Ownership and state before the file is touched.
  const target = await checkSignedFormTarget(orderId, scope.allowed);
  const up = await finalizeRef(ref, "Signed form", { investorId: target.investorId, ...SIGNED_FORM_UPLOAD });
  const { uploadedAt } = await attachAgentSignedForm(
    { orderId, file: { filePath: up.filePath, fileName: up.displayName, mimeType: up.storedMimeType } },
    scope.allowed,
  );

  return ok({
    orderId,
    signedFormUploadedAt: uploadedAt.toISOString(),
    message: "Signed form received. Ekush will send it to the broker and CDBL and arrange the BO units withdrawal.",
  });
});
