// POST /api/agent/investors/create — a sales agent onboards a new investor.
// Writes a PENDING registration to the SHARED portal DB so it lands on the
// portal admin's "Pending KYC" dashboard, tagged with the sourcing agent code.
// The work is in lib/investor-onboarding.ts, shared with the partner API; this
// route only reads the agent's session and the two body shapes the form sends.

import type { NextRequest } from "next/server";
import { getAgentScope } from "@/lib/agent-scope";
import {
  createPendingInvestor,
  OnboardingError,
  ONBOARDING_FILE_FIELDS,
} from "@/lib/investor-onboarding";

export const runtime = "nodejs";
export const maxDuration = 60;
// Supabase — both the Postgres pooler and the storage bucket — lives in
// ap-northeast-1. This route makes on the order of twenty sequential round
// trips to it, so running the function anywhere else pays that distance twenty
// times over: from the default US East it was roughly five seconds of the ten
// this request used to take. hnd1 is Vercel's Tokyo region, next door to the
// database. It is also closer to the agents in Bangladesh than US East was, so
// the client leg gets shorter too.
export const preferredRegion = "hnd1";

export async function POST(req: NextRequest) {
  const scope = await getAgentScope();
  if (!scope.agentId) {
    return Response.json({ ok: false, error: "Your account is not linked to an agent record." }, { status: 403 });
  }

  // Storage keys for documents the browser uploaded directly, by form field.
  // Empty when the caller posted multipart, in which case the files ride in
  // the body as before.
  const uploadedRefs: Record<string, { key: string; name: string }> = {};
  const files: Record<string, File> = {};
  const fields: Record<string, string> = {};

  // The form uploads each document straight to storage and posts JSON carrying
  // only the keys, so this body is a couple of kilobytes instead of nine files.
  // multipart is still accepted: a page left open from before the change, or
  // any other caller, keeps working unchanged.
  const contentType = req.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return Response.json({ ok: false, error: "Invalid submission." }, { status: 400 });
    }
    for (const [k, v] of Object.entries(body)) {
      if (typeof v === "string") fields[k] = v;
    }
    const docs = body.documents;
    if (docs && typeof docs === "object") {
      for (const [field, ref] of Object.entries(docs as Record<string, unknown>)) {
        const r = ref as { key?: unknown; name?: unknown };
        if (typeof r?.key === "string") {
          uploadedRefs[field] = { key: r.key, name: typeof r.name === "string" ? r.name : "document" };
        }
      }
    }
  } else {
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      return Response.json({ ok: false, error: "Invalid form submission." }, { status: 400 });
    }
    form.forEach((v, k) => {
      if (typeof v === "string") fields[k] = v;
    });
    for (const [field] of ONBOARDING_FILE_FIELDS) {
      const f = form.get(field);
      if (f instanceof File && f.size > 0) files[field] = f;
    }
  }

  try {
    const result = await createPendingInvestor(
      { agentId: scope.agentId, agentCode: scope.agentCode },
      { fields, uploadedRefs, files, submissionKey: fields.submissionKey, source: "AGENT_CREATED" },
    );
    return Response.json({
      ok: true,
      tempCode: result.tempCode,
      reference: result.reference,
      agentCode: scope.agentCode,
      ...(result.replay ? { replay: true } : {}),
    });
  } catch (e) {
    if (e instanceof OnboardingError) {
      return Response.json({ ok: false, error: e.message }, { status: e.status });
    }
    console.error("[agent/investors/create] failed", e);
    return Response.json({ ok: false, error: "Could not save the registration." }, { status: 500 });
  }
}
