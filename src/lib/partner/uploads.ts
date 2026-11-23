// File handling for partner calls.
//
// Files never travel inside an API request: Vercel caps a request body at
// 4.5 MB and a KYC set is up to ten images. Instead the partner asks for one
// signed upload URL per file (POST /uploads), PUTs the bytes straight to the
// private kyc-documents bucket, and then quotes the returned `key` in the call
// that uses the file.
//
// A key is only ever a pointer into `kyc-inbox/`. Nothing is trusted because
// it reached storage: finalizeKycUpload() reads each file back, checks its
// magic bytes and size, re-encodes images through sharp, files the clean copy
// under the investor and deletes the raw upload. This is the same path the
// agent screens use (api/agent/kyc/upload-url).

import { randomUUID } from "crypto";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { finalizeKycUpload, type KycUploadOptions, type KycUploadResult } from "@/lib/kyc-upload";
import { PartnerError } from "@/lib/partner/http";

const BUCKET = "kyc-documents";

export interface UploadSlot {
  key: string;
  uploadUrl: string;
  method: "PUT";
}

/** Mint a one-time signed upload URL under kyc-inbox/. */
export async function createUploadSlot(rawName: unknown): Promise<UploadSlot> {
  // The name feeds the extension denylist and the label staff see; it never
  // decides what the file is. Anything path-like is flattened.
  const safe =
    String(rawName ?? "file")
      .replace(/[^\w.\-]/g, "_")
      .slice(0, 80) || "file";

  const admin = createSupabaseAdminClient();
  if (!admin) throw new PartnerError(500, "storage_unavailable", "File storage is not configured.");

  const path = `kyc-inbox/${randomUUID()}/${safe}`;
  const { data, error } = await admin.storage.from(BUCKET).createSignedUploadUrl(path);
  if (error || !data?.signedUrl) {
    console.error("[partner-api] signed upload url failed", error);
    throw new PartnerError(500, "storage_unavailable", "Could not authorise the upload. Try again.");
  }
  return { key: data.path, uploadUrl: data.signedUrl, method: "PUT" };
}

export interface FileRef {
  key: string;
  name: string;
}

/** Read `{ key, name }` out of a request body field, or null when absent. */
export function fileRefOf(value: unknown): FileRef | null {
  if (!value || typeof value !== "object") return null;
  const v = value as { key?: unknown; name?: unknown };
  if (typeof v.key !== "string" || !v.key.startsWith("kyc-inbox/")) return null;
  return { key: v.key, name: typeof v.name === "string" && v.name.trim() ? v.name.trim() : "document" };
}

export function requireFileRef(value: unknown, field: string, label: string): FileRef {
  const ref = fileRefOf(value);
  if (!ref) {
    throw new PartnerError(
      400,
      "file_required",
      `${label} is required. Upload it with POST /uploads first, then send documents.${field} = { "key": "<key from /uploads>", "name": "<file name>" }.`,
      { field: `documents.${field}` },
    );
  }
  return ref;
}

/** Validate, clean and file one uploaded document; errors name the slot. */
export async function finalizeRef(
  ref: FileRef,
  label: string,
  opts: KycUploadOptions,
): Promise<KycUploadResult> {
  try {
    return await finalizeKycUpload(ref.key, { ...opts, displayName: ref.name });
  } catch (e) {
    const status = e instanceof Error ? (e as { status?: number }).status : undefined;
    if (typeof status === "number") {
      throw new PartnerError(status, "file_rejected", `${label}: ${(e as Error).message}`);
    }
    console.error(`[partner-api] ${label} could not be processed`, e);
    throw new PartnerError(500, "file_rejected", `${label}: the file could not be processed. Send a clear JPEG, PNG or PDF.`);
  }
}
