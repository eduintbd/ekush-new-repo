// POST /v1/uploads — get a signed upload URL for each file a later call will
// reference. Body: { "files": [{ "name": "nid-front.jpg" }, …] } (1 to 12).
//
// For each file the caller PUTs the raw bytes to `uploadUrl` (with a
// Content-Type header) and then quotes `key` in the call that uses it. Nothing
// is trusted on arrival: the file is checked and cleaned when it is used. See
// lib/partner/uploads.ts.

import { partnerRoute, readJson, ok, PartnerError } from "@/lib/partner/http";
import { createUploadSlot } from "@/lib/partner/uploads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";

const MAX_FILES = 12;

export const POST = partnerRoute(async (req) => {
  const body = await readJson(req);
  const files = Array.isArray(body.files) ? body.files : null;
  if (!files || files.length === 0 || files.length > MAX_FILES) {
    throw new PartnerError(
      400,
      "invalid_request",
      `Send "files": an array of 1 to ${MAX_FILES} objects, each with a "name".`,
      { field: "files" },
    );
  }
  const uploads = [];
  for (const f of files) {
    const name = f && typeof f === "object" ? (f as { name?: unknown }).name : undefined;
    const slot = await createUploadSlot(name);
    uploads.push({ name: typeof name === "string" ? name : "file", ...slot });
  }
  return ok({ uploads });
});
