// POST /v1/sips/{id}/signed-ddi — attach the DDI form the investor signed.
// Body: { documents: { signedDdi: {key,name} } }
//
// Filed against the investor as a document of type SIP_DDI_SIGNED, named with
// the plan, so the office finds it on the investor's page in the portal admin
// when it reviews the SIP. The agent screen has no slot for this — there the
// signed paper is handed over — so this is the API's way of delivering it.
// Sending it again adds a newer copy; nothing is overwritten.

import { partnerRoute, readJson, ok, PartnerError } from "@/lib/partner/http";
import { getPartnerScope } from "@/lib/partner/scope";
import { documentsOf, pathId } from "@/lib/partner/params";
import { finalizeRef, requireFileRef } from "@/lib/partner/uploads";
import { getSip } from "@/lib/partner/reads";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";
export const maxDuration = 60;

const DOC_TYPE = "SIP_DDI_SIGNED";
const CLOSED = new Set(["CANCELLED", "REJECTED", "COMPLETED", "CLOSED"]);

export const POST = partnerRoute<{ id: string }>(async (req, ctx, params) => {
  const id = pathId(params.id, "SIP plan");
  const body = await readJson(req);
  const ref = requireFileRef(documentsOf(body).signedDdi, "signedDdi", "The signed DDI form");

  const [sip, scope] = await Promise.all([getSip(ctx.agentId, id), getPartnerScope(ctx)]);
  const inv = sip ? scope.byCode.get(sip.investorCode) : undefined;
  if (!sip || !inv) throw new PartnerError(404, "sip_not_found", "SIP plan not found.");
  if (CLOSED.has(sip.status) || sip.approvalStatus === "REJECTED") {
    throw new PartnerError(409, "sip_closed", "This SIP plan is closed, so a form can no longer be attached to it.");
  }

  const up = await finalizeRef(ref, "Signed DDI form", {
    investorId: inv.investorId,
    docType: DOC_TYPE,
    pdfAllowedKinds: new Set([DOC_TYPE]),
  });
  await prisma.$executeRawUnsafe(
    `INSERT INTO public.documents
       (id, "investorId", type, "fileName", "filePath", "mimeType", "createdAt")
     VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, now())`,
    inv.investorId,
    DOC_TYPE,
    `Signed DDI - SIP ${sip.fundCode} ${sip.sipPlanId} - ${up.displayName} [Sales agent ${ctx.agentCode}]`.slice(0, 250),
    up.filePath,
    up.storedMimeType,
  );

  return ok({
    sipPlanId: sip.sipPlanId,
    message: "Signed DDI form received. The Ekush office will review it with the SIP request.",
  });
});
