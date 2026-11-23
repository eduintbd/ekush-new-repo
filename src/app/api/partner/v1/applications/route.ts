// /v1/applications
//
// POST  open a new investor account. Writes the same PENDING registration the
//       agent's Onboard Investor form writes (lib/investor-onboarding.ts), so
//       it appears on the portal's "Pending KYC / New Registrations" card with
//       this agent under "Sourced by". Nothing is approved here: the office
//       reviews the documents and assigns the investor code as always.
// GET   every application this agent has submitted, newest first.
//
// The API is stricter than the form on purpose. A person filling the form can
// be rung up and asked for the missing NID; a program cannot, so what the
// office needs to approve an account is required up front.

import { z } from "zod";
import { partnerRoute, readJson, ok, PartnerError } from "@/lib/partner/http";
import { idempotencyKeyOf, withIdempotency } from "@/lib/partner/idempotency";
import { fileRefOf, type FileRef } from "@/lib/partner/uploads";
import { documentsOf } from "@/lib/partner/params";
import { createPendingInvestor, ONBOARDING_FILE_FIELDS } from "@/lib/investor-onboarding";
import { listApplications } from "@/lib/partner/reads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";
export const maxDuration = 60;

const text = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => v || "");

const ApplicationSchema = z.object({
  partnerReference: optionalText(100),
  name: text(150),
  email: z.string().trim().toLowerCase().max(200).regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, "must be a valid email address"),
  phone: z
    .string()
    .trim()
    .regex(/^\+?[0-9][0-9\s-]{7,18}$/, "must be a phone number, digits with an optional leading +"),
  nidNumber: z
    .string()
    .trim()
    .regex(/^[0-9][0-9\s-]{8,19}$/, "must be the NID number, digits only"),
  dateOfBirth: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be a date as YYYY-MM-DD")
    .refine((v) => {
      const d = new Date(`${v}T00:00:00.000Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v && d.getTime() < Date.now();
    }, "must be a real date in the past"),
  tinNumber: optionalText(30),
  fatherName: optionalText(150),
  motherName: optionalText(150),
  presentAddress: optionalText(500),
  permanentAddress: optionalText(500),
  dividendOption: z.enum(["CASH", "CIP"]).optional().default("CASH"),
  boAccountNo: optionalText(30),
  bank: z
    .object({
      bankName: text(150),
      branchName: optionalText(150),
      accountNumber: text(40),
      routingNumber: optionalText(20),
    })
    .optional()
    .nullable(),
  nominee: z
    .object({
      name: text(150),
      relationship: optionalText(60),
      nidNumber: optionalText(30),
    })
    .optional()
    .nullable(),
});

// Documents the office cannot approve an account without.
const REQUIRED_DOCS: ReadonlyArray<readonly [string, string]> = [
  ["nidFront", "NID front"],
  ["nidBack", "NID back"],
  ["photo", "Photograph"],
  ["signature", "Signature"],
];

export const POST = partnerRoute(async (req, ctx) => {
  const body = await readJson(req);

  // v1 opens accounts for individuals only. An institution's account needs
  // papers this API has no slots for; those still go through the office.
  const type = typeof body.investorType === "string" ? body.investorType.trim().toUpperCase() : "";
  if (type && type !== "INDIVIDUAL") {
    throw new PartnerError(
      400,
      "investor_type_not_supported",
      "Only INDIVIDUAL accounts can be opened through the API. Send other account types to the Ekush office.",
      { field: "investorType" },
    );
  }

  const parsed = ApplicationSchema.safeParse(body);
  const fields: Array<{ field: string; message: string }> = parsed.success
    ? []
    : parsed.error.issues.map((i) => ({ field: i.path.join(".") || "(body)", message: i.message }));

  const docs = documentsOf(body);
  const uploadedRefs: Record<string, FileRef> = {};
  for (const [field] of ONBOARDING_FILE_FIELDS) {
    const ref = fileRefOf(docs[field]);
    if (ref) uploadedRefs[field] = ref;
  }
  for (const [field, label] of REQUIRED_DOCS) {
    if (!uploadedRefs[field]) {
      fields.push({
        field: `documents.${field}`,
        message: `${label} is required: upload it with POST /uploads and send { "key", "name" } here`,
      });
    }
  }

  if (!parsed.success || fields.length > 0) {
    throw new PartnerError(400, "validation_failed", "The application is incomplete or has invalid fields.", {
      fields,
    });
  }
  const a = parsed.data;
  const partnerReference = a.partnerReference || null;

  return withIdempotency(req, ctx, "ACCOUNT", body, async () => {
    const result = await createPendingInvestor(
      { agentId: ctx.agentId, agentCode: ctx.agentCode },
      {
        fields: {
          name: a.name,
          email: a.email,
          phone: a.phone,
          investorType: "INDIVIDUAL",
          dateOfBirth: a.dateOfBirth,
          nidNumber: a.nidNumber,
          tinNumber: a.tinNumber,
          fatherName: a.fatherName,
          motherName: a.motherName,
          presentAddress: a.presentAddress,
          permanentAddress: a.permanentAddress,
          dividendOption: a.dividendOption,
          boAccountNo: a.boAccountNo,
          bankName: a.bank?.bankName ?? "",
          branchName: a.bank?.branchName ?? "",
          accountNumber: a.bank?.accountNumber ?? "",
          routingNumber: a.bank?.routingNumber ?? "",
          nomineeName: a.nominee?.name ?? "",
          nomineeRelationship: a.nominee?.relationship ?? "",
          nomineeNidNumber: a.nominee?.nidNumber ?? "",
        },
        uploadedRefs,
        // The same key drives the registration's own duplicate guard, so even
        // a retry that outlives the idempotency row lands on the same record.
        submissionKey: idempotencyKeyOf(req),
        source: "PARTNER_API",
        partnerReference,
      },
    );
    return {
      status: result.replay ? 200 : 201,
      body: {
        ok: true,
        reference: result.reference,
        status: "PENDING",
        partnerReference,
        message:
          "Application received. The Ekush office reviews the documents and assigns the investor code; check GET /applications/{reference} for the result.",
      },
      resourceId: result.reference,
      partnerReference,
    };
  });
});

export const GET = partnerRoute(async (_req, ctx) => {
  return ok({ applications: await listApplications(ctx.agentCode) });
});
