// Everything the Auto Debit Instruction (DDI) form prints, loaded for one saved
// SIP plan — the data half of the PDF version of /agent/forms/ddi.
//
// The HTML page (src/app/agent/forms/ddi/page.tsx) is the source of truth for
// the queries and date rules here; this file repeats its `?sipPlanId=` path so
// an API route can hand the same document out as a real PDF
// (src/lib/ddi-form-pdf.ts) instead of relying on the browser's print dialog.
//
// NO AUTHORISATION HAPPENS HERE. getDdiFormDataForPlan() loads whatever plan id
// it is given. The caller MUST check that the returned `investorCode` belongs
// to whoever is asking before sending a byte of it anywhere.

import { prisma } from "@/lib/prisma";
import { addYearsKeepingDay, alignToDebitDay, debitDayLabel } from "@/lib/sip-dates";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";

export type FundBank = {
  name: string;
  accountNo: string;
  bankName: string;
  branch: string;
  routing: string;
};

// The funds' collection accounts, printed in the "filled by office" table.
//
// COPY — src/app/agent/forms/ddi/page.tsx holds its own FUND_BANK and the two
// MUST stay in step: the HTML form and the PDF are the same mandate, and an
// account number that differs between them sends an investor's money to the
// wrong place. Change one, change the other.
export const FUND_BANK: Record<string, FundBank> = {
  EFUF: { name: "EKUSH FIRST UNIT FUND", accountNo: "1513205101231001", bankName: "BRAC BANK LIMITED", branch: "R K MISSION ROAD", routing: "060272531" },
  EGF: { name: "EKUSH GROWTH FUND", accountNo: "1513205101212001", bankName: "BRAC BANK LIMITED", branch: "R K MISSION ROAD", routing: "060272531" },
  ESRF: { name: "EKUSH STABLE RETURN FUND", accountNo: "2055604070001", bankName: "BRAC BANK LIMITED", branch: "GRAPHICS BUILDING", routing: "060272531" },
};

export type DdiFormData = {
  sipPlanId: string;
  /** sip_plans.status as stored (ACTIVE, PENDING_APPROVAL, PAUSED, ...). Not printed. */
  planStatus: string;

  /** Principal applicant's name. */
  investorName: string;
  /** Second holder, when the account is joint. Printed under the second signature line. */
  jointApplicantName: string | null;
  /** "PRINCIPAL & JOINT" for joint accounts, else the principal's name — what
   *  the form prints as both the investor name and the bank account name. */
  accountHolderName: string;
  /** The caller's authorisation check hangs on this. */
  investorCode: string;

  fundCode: string;
  /** Fund name as printed (the collection account's name). */
  fundName: string;

  /** Monthly debit amount in BDT. */
  amount: number;
  debitDay: number;
  /** "5th day of each month", with the short-month caveat for 29-31. */
  debitDayLabel: string;
  /** When the plan was created; printed in the "Date of Application" boxes. */
  applicationDate: Date;
  startDate: Date;
  endDate: Date;
  tenureYears: number;

  /** The investor's account to be debited. Empty strings when the plan has no
   *  bank account attached — the form then prints blank cells, as the page does. */
  investorBank: {
    accountName: string;
    accountNumber: string;
    bankName: string;
    branchName: string;
    routingNumber: string;
  };
  /** The fund's collection account. */
  fundBank: FundBank;

  /** The investor's stored signature: raw PNG/JPEG bytes (what
   *  getDdiFormDataForPlan returns) or a data URL. null when there is none or
   *  it could not be fetched — the form then leaves the ruled line blank. */
  signature: Uint8Array | string | null;
};

const SIGNATURE_BUCKET = "kyc-documents";

function isPng(b: Uint8Array): boolean {
  return b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
}
function isJpeg(b: Uint8Array): boolean {
  return b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}

/**
 * The stored signature as bytes jsPDF can embed (PNG or JPEG), or null.
 *
 * Never throws: a missing signature is not a reason to fail the form, it just
 * falls back to the blank line the investor signs by hand — the same rule the
 * HTML page applies when it cannot sign a URL.
 */
async function loadSignatureBytes(storageKey: string | null): Promise<Uint8Array | null> {
  // Only bucket keys. A legacy full URL or app path is not fetched: the page
  // cannot show those either, and this must not turn into a server-side fetch
  // of whatever string happens to be in the column.
  if (!storageKey || storageKey.startsWith("http") || storageKey.startsWith("/")) return null;
  try {
    const admin = createSupabaseAdminClient();
    if (!admin) return null; // service-role env vars unset
    const { data, error } = await admin.storage.from(SIGNATURE_BUCKET).download(storageKey);
    if (error || !data) return null;
    const bytes = new Uint8Array(await data.arrayBuffer());
    if (bytes.length === 0) return null;
    if (isPng(bytes)) return bytes;

    // Anything else (WebP uploads, phone JPEGs carrying an EXIF rotation) is
    // re-encoded: jsPDF's standard build embeds only PNG and JPEG, and ignores
    // EXIF orientation, so a sideways signature would print sideways.
    try {
      const sharp = (await import("sharp")).default;
      const out = await sharp(bytes)
        .rotate()
        .flatten({ background: "#ffffff" })
        .jpeg({ quality: 88 })
        .toBuffer();
      return new Uint8Array(out);
    } catch {
      return isJpeg(bytes) ? bytes : null;
    }
  } catch {
    return null;
  }
}

/**
 * Load a saved SIP plan as the DDI form prints it. Returns null when no plan
 * has that id.
 *
 * Does NOT check who is asking — see the note at the top of this file.
 */
export async function getDdiFormDataForPlan(sipPlanId: string): Promise<DdiFormData | null> {
  if (!sipPlanId) return null;

  // Same query as the page's ?sipPlanId= branch, plus the plan's status.
  const rows = await prisma.$queryRawUnsafe<
    Array<{
      sipPlanId: string; status: string;
      investorId: string; investorCode: string; name: string; jointApplicantName: string | null;
      signatureUrl: string | null; fundCode: string; amount: unknown; debitDay: number;
      startDate: Date; endDate: Date | null; createdAt: Date;
      accountNumber: string | null; bankName: string | null; branchName: string | null; routingNumber: string | null;
    }>
  >(
    `SELECT s.id AS "sipPlanId", s.status::text AS status,
            i.id AS "investorId", i."investorCode", i.name, i."jointApplicantName", i."signatureUrl",
            f.code AS "fundCode", s.amount, s."debitDay", s."startDate", s."endDate", s."createdAt",
            b."accountNumber", b."bankName", b."branchName", b."routingNumber"
       FROM public.sip_plans s
       JOIN public.investors i ON i.id = s."investorId"
       JOIN public.funds f ON f.id = s."fundId"
       LEFT JOIN public.bank_accounts b ON b.id = s."bankAccountId"
      WHERE s.id = $1
      LIMIT 1`,
    sipPlanId,
  );
  const r = rows[0];
  if (!r) return null;

  const amount = Number(r.amount);
  const debitDay = Number(r.debitDay);
  const applicationDate = new Date(r.createdAt);
  const savedStart = new Date(r.startDate);
  const savedEnd = r.endDate ? new Date(r.endDate) : null;
  // Whole calendar years between the saved dates, 5 when the plan is open-ended
  // — the page's rule. Read in UTC, as everything in sip-dates.ts is.
  const tenureYears = savedEnd ? savedEnd.getUTCFullYear() - savedStart.getUTCFullYear() : 5;

  // Same fallback as the page: an unknown fund code prints EFUF's account.
  const fundBank = FUND_BANK[r.fundCode] ?? FUND_BANK.EFUF;
  const startDate = alignToDebitDay(savedStart, debitDay);
  const endDate = savedEnd ?? addYearsKeepingDay(startDate, tenureYears, debitDay);

  // Same rule as lib/account-name.ts.
  const joint = r.jointApplicantName?.trim() || null;
  const holder = joint ? `${r.name} & ${joint}` : r.name;

  const signature = await loadSignatureBytes(r.signatureUrl);

  return {
    sipPlanId: r.sipPlanId,
    planStatus: r.status,
    investorName: r.name,
    jointApplicantName: r.jointApplicantName,
    accountHolderName: holder,
    investorCode: r.investorCode,
    fundCode: r.fundCode,
    fundName: fundBank.name,
    amount,
    debitDay,
    debitDayLabel: debitDayLabel(debitDay),
    applicationDate,
    startDate,
    endDate,
    tenureYears,
    investorBank: {
      accountName: holder,
      accountNumber: r.accountNumber ?? "",
      bankName: r.accountNumber ? r.bankName ?? "" : "",
      branchName: r.accountNumber ? r.branchName ?? "" : "",
      routingNumber: r.accountNumber ? r.routingNumber ?? "" : "",
    },
    fundBank,
    signature,
  };
}
