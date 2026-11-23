// POST /api/agent/sell/[orderId]/signed-form
// The agent attaches the investor's signed BO Units Withdrawal form (CDBL
// Form 14) to a BO sell of one of their investors. Ekush sends it to the
// broker and CDBL. Port of the portal's
// api/transactions/sell/[orderId]/signed-form — an attachment, not a gate: the
// order is already on the approvals queue and its status does not change. The
// investor can attach the same form from their own portal login; the latest
// upload is the one staff see.

import { NextResponse } from "next/server";
import { getAgentScope } from "@/lib/agent-scope";
import { finalizeKycUpload, uploadKycFile, KycUploadError } from "@/lib/kyc-upload";
import { listPurchaseInvestors } from "@/lib/agent-purchase";
import {
  attachAgentSignedForm,
  checkSignedFormTarget,
  SellValidationError,
  SIGNED_FORM_UPLOAD,
} from "@/lib/agent-sell";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(
  req: Request,
  { params }: { params: { orderId: string } },
): Promise<NextResponse> {
  const scope = await getAgentScope();
  if (!scope.agentId) {
    return NextResponse.json({ error: "Not linked to an agent record." }, { status: 403 });
  }

  const allowed = await listPurchaseInvestors({ agentCode: scope.agentCode, linkedCodes: scope.codes });
  const allowedCodes = new Set(allowed.map((a) => a.investorCode));

  // Check before uploading anything.
  let investorId: string;
  try {
    investorId = (await checkSignedFormTarget(params.orderId, allowedCodes)).investorId;
  } catch (err) {
    if (err instanceof SellValidationError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    }
    throw err;
  }

  // JSON with a storage key, or the file itself — see the sell route.
  type Ref = { key: string; name: string };
  let file: File | null = null;
  let fileRef: Ref | null = null;
  if ((req.headers.get("content-type") ?? "").includes("application/json")) {
    const body = (await req.json().catch(() => ({}))) as { documents?: { signedForm?: Ref } };
    fileRef = body.documents?.signedForm ?? null;
  } else {
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      return NextResponse.json({ error: "Invalid form submission." }, { status: 400 });
    }
    const f = form.get("signedForm");
    file = f instanceof File && f.size > 0 ? f : null;
  }
  if (!file && !fileRef) {
    return NextResponse.json(
      { ok: false, error: "Signed BO Units Withdrawal form required" },
      { status: 400 },
    );
  }

  let up: { filePath: string; fileName: string; mimeType: string };
  try {
    const opts = { investorId, ...SIGNED_FORM_UPLOAD };
    const r = fileRef
      ? await finalizeKycUpload(fileRef.key, { ...opts, displayName: fileRef.name })
      : await uploadKycFile(file as File, opts);
    up = { filePath: r.filePath, fileName: r.displayName, mimeType: r.storedMimeType };
  } catch (e) {
    if (e instanceof KycUploadError) {
      return NextResponse.json({ ok: false, error: e.message }, { status: e.status });
    }
    console.error("[agent-sell signed-form] upload failed", e);
    return NextResponse.json({ ok: false, error: "The signed form could not be uploaded." }, { status: 500 });
  }

  try {
    await attachAgentSignedForm({ orderId: params.orderId, file: up }, allowedCodes);
  } catch (err) {
    if (err instanceof SellValidationError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    }
    console.error("[agent-sell signed-form] failed", err);
    return NextResponse.json(
      { ok: false, error: "Could not record the signed form. Please try again." },
      { status: 500 },
    );
  }

  return NextResponse.json({
    ok: true,
    message: "Signed form received. Ekush will send it to the broker and CDBL and arrange the BO units withdrawal.",
  });
}
