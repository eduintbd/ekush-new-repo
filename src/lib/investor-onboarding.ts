// Registering a new investor on an agent's behalf.
//
// Writes a PENDING registration to the SHARED portal DB (User + Investor +
// Nominee + BankAccount + Document + REGISTRATION KycRecord) so it lands on the
// portal admin's "Pending KYC" dashboard, tagged with the sourcing agent code.
// Nobody here sets an investor code or triggers the welcome email — the admin
// does that on approval (unchanged portal flow).
//
// Two callers, one set of rows:
//   • POST /api/agent/investors/create      the agent's own Onboard Investor form
//   • POST /api/partner/v1/applications     the agent's system, by API key
// This was the body of the first route; it moved here unchanged when the second
// arrived, so a registration is the same thing whichever door it came through.

import { randomUUID, randomBytes, createHash } from "crypto";
import { hash } from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { uploadKycFile, finalizeKycUpload, KycUploadError } from "@/lib/kyc-upload";
import { mapWithConcurrency } from "@/lib/concurrency";

// (field name → Document.type, on-screen label). Only these files are
// accepted. The label is what a rejection quotes back: "Nominee NID — front:
// File is too large (7.4 MB)". Without it the agent got the reason but not the
// slot, and had to guess which of nine uploads to fix.
export const ONBOARDING_FILE_FIELDS: ReadonlyArray<readonly [string, string, string]> = [
  ["photo", "PHOTO", "Photograph"],
  ["signature", "SIGNATURE", "Signature"],
  ["nidFront", "NID_FRONT", "NID — front"],
  ["nidBack", "NID_BACK", "NID — back"],
  ["tinCert", "TIN_CERT", "e-TIN certificate"],
  ["chequeLeafPhoto", "CHEQUE_LEAF_PHOTO", "Cheque leaf"],
  ["boAcknowledgement", "BO_ACKNOWLEDGEMENT", "BO acknowledgement"],
  ["nomineePhoto", "NOMINEE_PHOTO", "Nominee photo"],
  ["nomineeNidFront", "NOMINEE_NID_FRONT", "Nominee NID — front"],
  ["nomineeNidBack", "NOMINEE_NID_BACK", "Nominee NID — back"],
];

export class OnboardingError extends Error {
  constructor(
    public status: number,
    message: string,
    /** Machine-readable reason, for callers that are programs (partner API). */
    public code?: string,
  ) {
    super(message);
  }
}

export interface OnboardingInput {
  /** Text fields by form name (name, email, phone, nidNumber, …). Missing = blank. */
  fields: Record<string, string | undefined>;
  /** Documents already uploaded to kyc-inbox/, by field name. */
  uploadedRefs?: Record<string, { key: string; name: string }>;
  /** Documents still in the request body (multipart), by field name. */
  files?: Record<string, File>;
  /**
   * A key that is the same for every retry of one submission. Makes the
   * registration idempotent — see below.
   */
  submissionKey?: string;
  /** Recorded in the KYC snapshot. */
  source: "AGENT_CREATED" | "PARTNER_API";
  /** The partner's own id for this application, kept in the snapshot. */
  partnerReference?: string | null;
}

export interface OnboardingResult {
  tempCode: string;
  reference: string;
  /** True when this exact submission had already been saved. */
  replay: boolean;
}

export async function createPendingInvestor(
  agent: { agentId: string; agentCode: string },
  input: OnboardingInput,
): Promise<OnboardingResult> {
  const s = (key: string): string => String(input.fields[key] ?? "").trim();
  const uploadedRefs = input.uploadedRefs ?? {};
  const files = input.files ?? {};

  const name = s("name");
  const email = s("email").toLowerCase();
  if (!name) throw new OnboardingError(400, "Investor name is required.", "name_required");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new OnboardingError(400, "A valid email is required.", "email_invalid");
  }
  // Optional, as on the portal's registration. Spaces and dashes are
  // forgiven; anything that is not then exactly 16 digits is refused, because
  // the BO number is what the CDBL transfer matches on.
  const boId = s("boAccountNo").replace(/[\s-]/g, "");
  if (boId && !/^\d{16}$/.test(boId)) {
    throw new OnboardingError(
      400,
      "BO account no must be exactly 16 digits (or leave it blank and attach the BO acknowledgement).",
      "bo_account_invalid",
    );
  }

  const userId = randomUUID();
  const investorId = randomUUID();
  // Reference number the accountant can trace back to the agent who filled the
  // form, e.g. PENDING-S00001-PNZXP.
  //
  // The "PENDING-" prefix is NOT decoration and must stay first: the portal
  // treats it as the marker for "no real investor code yet" in at least eight
  // places — assigning the real code on approval, locking KYC fields on
  // /profile, suppressing the welcome WhatsApp so it never quotes a
  // placeholder, the pending banner on the investor dashboard, and the xlsx
  // import's code matching. This repo relies on it too (agent-sourced.ts
  // filters `code NOT LIKE 'PENDING-%'`). Embedding the agent code INSIDE the
  // prefix gives the accountant a readable reference without disturbing any of
  // that.
  //
  // Replaced `PENDING-<base36 ts><3 random>`, which was unreadable and said
  // nothing about who submitted it.
  //
  // Deliberately just the agent code plus the shortest discriminator that keeps
  // it unique. A yymmdd segment was tried and dropped: it lengthened the code
  // without telling the accountant anything the "Registered" column does not
  // already show. The trailing group cannot go as well — investors.investorCode
  // is unique, so a second registration by the same agent would collide on a
  // bare PENDING-S00001.
  //
  // The suffix uses a 32-symbol alphabet with the ambiguous glyphs (0/O, 1/I)
  // removed, since this gets read down a phone. Filtering base64 to
  // alphanumerics was tried first and rejected: the filter plus the padding it
  // needed cost enough entropy to collide in a 20k sample.
  const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const encodeRef = (bytes: Uint8Array) =>
    Array.from(bytes.subarray(0, 5))
      .map((b) => ALPHABET[b % ALPHABET.length])
      .join("");
  const newRef = () => `${agent.agentCode}-${encodeRef(randomBytes(5))}`;

  // ── Idempotency ────────────────────────────────────────────────────────
  // The client retries automatically when the connection drops, because a
  // dropped upload is by far the most common way this form fails: agents fill
  // it for several minutes on a phone link, and the socket is often dead by
  // the time they press Submit. A blind retry is dangerous though — if the
  // FIRST attempt actually reached us and only the ANSWER was lost, the
  // retry would register the same investor twice.
  //
  // So the reference is derived from a per-form-fill key the client sends,
  // instead of being random: the same fill always computes the same
  // PENDING-<agent>-<suffix>, and investors."investorCode" is UNIQUE. That
  // makes the unique index itself the idempotency store — no extra table, no
  // migration on the shared portal DB, and the code stays readable down a
  // phone.
  const submissionKey = (input.submissionKey ?? "").trim();
  const derivedRef = submissionKey
    ? `${agent.agentCode}-${encodeRef(
        createHash("sha256").update(`${agent.agentId}:${submissionKey}`).digest(),
      )}`
    : null;

  // Who already owns a reference, if anyone. Used both to spot a replay and
  // to tell a replay apart from a genuine suffix collision.
  async function ownerOf(code: string): Promise<string | null> {
    const rows = await prisma.$queryRawUnsafe<Array<{ email: string }>>(
      `SELECT u.email FROM public.investors i
         JOIN public.users u ON u.id = i."userId"
        WHERE i."investorCode" = $1 LIMIT 1`,
      code,
    );
    return rows[0]?.email?.toLowerCase() ?? null;
  }

  let reference: string;
  const replayOwner = derivedRef ? await ownerOf(`PENDING-${derivedRef}`) : null;
  if (derivedRef && replayOwner === email) {
    // This exact fill already landed. Answer as though it had just succeeded —
    // same reference, so the agent sees one registration and one code.
    return { tempCode: `PENDING-${derivedRef}`, reference: derivedRef, replay: true };
  }

  // ── Already registered? ────────────────────────────────────────────────
  // After the replay check on purpose: a retry of a submission that landed is
  // answered above, not told its own email is taken.
  //
  // This used to be left to the insert, by matching the error text for a
  // unique index on users.email. The portal's schema declares no such index
  // (email is deliberately not unique there), so the match could never fire
  // and the same person could be registered twice. Checked explicitly instead,
  // the way the portal's own /api/auth/register does. Emails are compared
  // case-insensitively because older rows were not lower-cased on the way in.
  const emailTaken = await prisma.$queryRawUnsafe<Array<{ one: number }>>(
    `SELECT 1 AS one FROM public.users
      WHERE lower(email) = $1 AND role = 'INVESTOR' AND status <> 'CLOSED' LIMIT 1`,
    email,
  );
  if (emailTaken.length > 0) {
    throw new OnboardingError(
      409,
      `${email} is already registered on the portal. Use the investor's own email address, or ask the admin to check the existing account.`,
      "email_already_registered",
    );
  }
  // An NID identifies one person, so a second INDIVIDUAL registration under it
  // is the same person again. Institutions are left out: their "NID" field
  // carries a registration number and group companies do share one.
  const nidDigits = s("nidNumber").replace(/[\s-]/g, "");
  const investorType = s("investorType") || "INDIVIDUAL";
  if (nidDigits && investorType === "INDIVIDUAL") {
    const nidTaken = await prisma.$queryRawUnsafe<Array<{ investorCode: string }>>(
      `SELECT i."investorCode" FROM public.investors i
         JOIN public.users u ON u.id = i."userId"
        WHERE regexp_replace(i."nidNumber", '[\\s-]', '', 'g') = $1
          AND i."investorType" = 'INDIVIDUAL'
          AND u.status IN ('PENDING', 'ACTIVE')
        LIMIT 1`,
      nidDigits,
    );
    if (nidTaken.length > 0) {
      throw new OnboardingError(
        409,
        "An investor with this NID number is already registered or awaiting approval. Ask the admin to check the existing account.",
        "nid_already_registered",
      );
    }
  }

  if (derivedRef && replayOwner === null) {
    reference = derivedRef;
  } else {
    // No key (an older cached page), or — at odds of 1 in 33 million — the
    // derived suffix belongs to a different registration. Fall back to the
    // random reference, checking it is free first: file uploads happen below,
    // so an unchecked collision would fail the insert only after the agent had
    // waited through nine uploads, with everything to re-enter.
    reference = newRef();
    for (let attempt = 0; attempt < 5; attempt++) {
      const clash = await prisma.$queryRawUnsafe<Array<{ one: number }>>(
        `SELECT 1 AS one FROM public.investors WHERE "investorCode" = $1 LIMIT 1`,
        `PENDING-${reference}`,
      );
      if (clash.length === 0) break;
      reference = newRef();
    }
  }
  const tempCode = `PENDING-${reference}`;

  // Independent of the uploads, and 60-150ms of CPU on a small function.
  // Started here and awaited after the pool so it overlaps them for free.
  const passwordHashPromise = hash(randomBytes(32).toString("hex"), 10);
  // A bad file makes the scan below throw before this is ever awaited, and
  // Node kills the process on an unhandled rejection. Marking it handled here
  // costs nothing and does not swallow anything: awaiting the same promise
  // further down still throws if it failed.
  passwordHashPromise.catch(() => {});

  // 1. Upload KYC files first (need investorId for the storage key). Any bad
  //    file aborts before we write DB rows (orphan uploads are harmless).
  //
  // Three at a time, not nine. The cost of each upload is mostly a round trip
  // to storage, which overlaps; the sharp re-encode is CPU-bound and does not
  // go faster than the function's vCPU count however many run at once. So the
  // win saturates quickly, and past ~3 the extra width only buys peak memory,
  // libvips contention, and a slower rejection path — a bad file at index 0
  // still has to wait for whatever is already in flight beside it. With
  // limitInputPixels capped in kyc-upload.ts this is a real ceiling, not a
  // hope: 3 × 50 MP × 3 bytes ≈ 450 MB.
  //
  // Set to 1 to reproduce the old strictly-sequential behaviour exactly.
  const KYC_UPLOAD_CONCURRENCY = 3;

  // Only slots that actually carry a file enter the pool, so an empty input can
  // never occupy a result index. Built in ONBOARDING_FILE_FIELDS order — both
  // the failure scan and the `docs` array depend on that ordering.
  // Two shapes, one list. `ref` is a key already uploaded to kyc-inbox/; `file`
  // is a multipart upload still in the request body. Both end up going through
  // the identical magic-byte / size / sharp pipeline — a direct upload is never
  // trusted just because it reached storage first.
  type Queued = {
    field: string;
    docType: string;
    label: string;
    ref: { key: string; name: string } | null;
    file: File | null;
  };
  const queued: Queued[] = ONBOARDING_FILE_FIELDS.flatMap(([field, docType, label]): Queued[] => {
    const ref = uploadedRefs[field];
    if (ref) return [{ field, docType, label, ref, file: null }];
    const f = files[field];
    return f instanceof File && f.size > 0
      ? [{ field, docType, label, ref: null, file: f }]
      : [];
  });

  const settled = await mapWithConcurrency(queued, KYC_UPLOAD_CONCURRENCY, (q) =>
    q.ref
      ? finalizeKycUpload(q.ref.key, {
          investorId,
          docType: q.docType,
          displayName: q.ref.name,
        })
      : uploadKycFile(q.file as File, { investorId, docType: q.docType }),
  );

  // Everything has settled; now answer exactly as the sequential loop did. The
  // first failure by ONBOARDING_FILE_FIELDS POSITION wins, not the first to
  // fail in time, so the caller gets the same slot label and the same HTTP
  // status regardless of which upload happened to lose the race.
  //
  // Do NOT "optimise" this by cancelling dispatch once something fails. If
  // index 5 fails first in time and later items stop being dispatched, index 2
  // may never have run at all, and the scan below would pick that hole ahead of
  // the real failure — wrong label, wrong status.
  const docs: Array<{ type: string; fileName: string; filePath: string; mimeType: string }> = [];
  for (let i = 0; i < settled.length; i++) {
    const r = settled[i];
    const { field, docType, label } = queued[i];
    if (!r.ok) {
      const e = r.error;
      if (e instanceof KycUploadError) {
        throw new OnboardingError(e.status, `${label}: ${e.message}`, "file_rejected");
      }
      console.error(`[investor-onboarding] ${field} upload failed`, e);
      throw new OnboardingError(
        500,
        `${label}: the file could not be uploaded. Try a different photo of the same document.`,
        "file_rejected",
      );
    }
    docs.push({
      type: docType,
      fileName: r.value.displayName,
      filePath: r.value.filePath,
      mimeType: r.value.storedMimeType,
    });
  }

  const passwordHash = await passwordHashPromise;
  const dobRaw = s("dateOfBirth");
  const dob = /^\d{4}-\d{2}-\d{2}$/.test(dobRaw) ? new Date(`${dobRaw}T00:00:00.000Z`) : null;

  const snapshot = {
    source: input.source,
    sourcingAgentCode: agent.agentCode,
    // Kept here as well as in the temp code, because the temp code is
    // overwritten with the real A00xxx the moment the admin approves. The
    // snapshot is permanent, so the reference stays traceable afterwards.
    agentReference: reference,
    ...(input.partnerReference ? { partnerReference: input.partnerReference } : {}),
    permanentAddress: s("permanentAddress") || null,
    applicant: {
      name,
      presentAddress: s("presentAddress") || null,
      permanentAddress: s("permanentAddress") || null,
      nidNumber: s("nidNumber") || null,
      tinNumber: s("tinNumber") || null,
    },
    jointApplicant: null,
    createdByAgent: agent.agentCode,
    createdAt: new Date().toISOString(),
  };

  const bankName = s("bankName");
  const accountNumber = s("accountNumber");
  const nomineeName = s("nomineeName");
  const chequeKey = docs.find((d) => d.type === "CHEQUE_LEAF_PHOTO")?.filePath ?? null;

  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `INSERT INTO public.users (id, email, phone, "passwordHash", role, status, "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, 'INVESTOR', 'PENDING', now(), now())`,
        userId, email, s("phone") || null, passwordHash,
      );
      await tx.$executeRawUnsafe(
        `INSERT INTO public.investors
           (id, "userId", "investorCode", name, "investorType", "nidNumber", "tinNumber",
            "dateOfBirth", address, "fatherName", "motherName", "dividendOption", "boId",
            "createdAt", "updatedAt")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, now(), now())`,
        investorId, userId, tempCode, name,
        investorType,
        s("nidNumber") || null, s("tinNumber") || null, dob,
        s("presentAddress") || null, s("fatherName") || null,
        s("motherName") || null, s("dividendOption") || "CASH", boId || null,
      );

      if (nomineeName) {
        await tx.$executeRawUnsafe(
          `INSERT INTO public.nominees (id, "investorId", name, relationship, "nidNumber", share, "isMinor", "createdAt", "updatedAt")
           VALUES ($1,$2,$3,$4,$5,100,false, now(), now())`,
          randomUUID(), investorId, nomineeName, s("nomineeRelationship") || null, s("nomineeNidNumber") || null,
        );
      }

      if (bankName && accountNumber) {
        await tx.$executeRawUnsafe(
          `INSERT INTO public.bank_accounts
             (id, "investorId", "bankName", "branchName", "accountNumber", "routingNumber",
              "chequeLeafUrl", "isPrimary", status, "createdAt", "updatedAt")
           VALUES ($1,$2,$3,$4,$5,$6,$7,true,'ACTIVE', now(), now())`,
          randomUUID(), investorId, bankName, s("branchName") || null,
          accountNumber, s("routingNumber") || null, chequeKey,
        );
      }

      // One statement, not one per document. Nine separate INSERTs meant nine
      // sequential round trips to Tokyo inside the transaction, which is most
      // of what the transaction cost. Parameters are still bound, never
      // interpolated — only the (…) placeholder groups are built by hand.
      if (docs.length > 0) {
        const values = docs
          .map((_, i) => {
            const p = i * 6;
            return `($${p + 1},$${p + 2},$${p + 3},$${p + 4},$${p + 5},$${p + 6}, now())`;
          })
          .join(", ");
        await tx.$executeRawUnsafe(
          `INSERT INTO public.documents (id, "investorId", type, "fileName", "filePath", "mimeType", "createdAt")
           VALUES ${values}`,
          ...docs.flatMap((d) => [randomUUID(), investorId, d.type, d.fileName, d.filePath, d.mimeType]),
        );
      }

      await tx.$executeRawUnsafe(
        `INSERT INTO public.kyc_records (id, "investorId", type, status, "documentUrl", "createdAt", "updatedAt")
         VALUES ($1,$2,'REGISTRATION','PENDING',$3, now(), now())`,
        randomUUID(), investorId, JSON.stringify(snapshot),
      );
    });
  } catch (e) {
    // Two retries can be in flight at once — the client gave up on the first
    // and sent a second while the first was still writing. Both pass the
    // pre-check above, and the unique index on "investorCode" then rejects
    // whichever commits last. That is the idempotency guard doing its job, not
    // a failure: re-read the row and answer with the reference that won.
    if (derivedRef && (await ownerOf(tempCode)) === email) {
      return { tempCode, reference: derivedRef, replay: true };
    }
    const message = e instanceof Error ? e.message : "";
    // Kept in case a deployment does carry a unique index on users.email.
    if (/users_email_key|users_email_unique/i.test(message)) {
      throw new OnboardingError(
        409,
        `${email} is already registered on the portal. Use the investor's own email address, or ask the admin to check the existing account.`,
        "email_already_registered",
      );
    }
    console.error("[investor-onboarding] save failed", e);
    throw new OnboardingError(500, message || "Could not save the registration.");
  }

  return { tempCode, reference, replay: false };
}
