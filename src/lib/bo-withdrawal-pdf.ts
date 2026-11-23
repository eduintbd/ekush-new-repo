import fs from "fs";
import path from "path";
import { PDFDocument, StandardFonts, type PDFFont, type PDFTextField } from "pdf-lib";
import {
  abbreviateForComb,
  formatCdblDate,
  splitBoId,
  type BoWithdrawalData,
} from "@/lib/bo-withdrawal";

// Fills the official CDBL Bye Laws Form 14 "Transfer Request Form".
//
// Copied from apps/portal/src/lib/bo-withdrawal-pdf.ts, with the same three
// templates in public/forms/cdbl/, so the form an agent downloads for a client
// is byte-for-byte the one the investor gets from the portal. Keep in step.
//
// We fill the real templates in public/forms/cdbl/ rather than redrawing the
// form, because page 2 is the signature page that the investor signs and the
// broker stamps — it has to be verbatim. jsPDF and the Puppeteer HTML→PDF path
// (lib/html-to-pdf.ts) both build documents from scratch and cannot fill an
// existing AcroForm, hence pdf-lib.
//
// Templates are read from public/ with fs at request time — the same idiom
// lib/pdf-assets.ts uses for the logo PNGs, and public/ is bundled by Vercel.

// ─── AcroForm field names ────────────────────────────────────────
//
// Identical across all three templates, and mostly verbatim from the original
// CDBL form's tab order — which is why the BO ID continuation boxes are called
// "undefined", "undefined_2" and so on. Do not rename these; they are what the
// PDFs actually contain.
const F = {
  applicationNo: "Application No",
  date: "Date1_af_date",
  isin: "ISIN",
  companyName: "Name of Company",
  // Transferor — the investor
  dpName: "Name of DP",
  dpId: "DP ID",
  accountHolder: "Name of Account Holder",
  boId1: "BO ID",
  boId2: "undefined",
  boId3: "undefined_2",
  boId4: "undefined_3",
  quantity: "Quantity to be transferred",
  // Transferee — the fund's repurchase account
  transfereeDpName: "Name of DP_2",
  transfereeDpId: "DP ID_2",
  transfereeAccountHolder: "Name of Account Holder_2",
  transfereeBoId1: "BO ID_2",
  transfereeBoId2: "undefined_4",
  transfereeBoId3: "undefined_5",
  transfereeBoId4: "undefined_6",
  reason: "Reason for Transfer",
  secApprovalDate: "Securities and Exchange Commission SEC Approval Date",
} as const;

// Cache the template bytes per process — a cold start reads each file once.
const templateCache = new Map<string, Buffer>();

function loadTemplate(fundCode: string): Buffer {
  const cached = templateCache.get(fundCode);
  if (cached) return cached;

  const abs = path.join(process.cwd(), "public", "forms", "cdbl", `${fundCode}.pdf`);
  const bytes = fs.readFileSync(abs);
  templateCache.set(fundCode, bytes);
  return bytes;
}

// Set a comb field, dropping the comb only when the text genuinely will not fit.
//
// "Name of Account Holder" and "Name of DP" are 32-character combs, but 19
// investors with a BO ID and 136 of the 559 DPs have longer names. Truncating a
// legal name on a transfer request risks the broker rejecting the form, so we
// abbreviate first and, if that is still not enough, turn the comb off for that
// one field and let pdf-lib render the full name shrink-to-fit inside the same
// rectangle. Short names keep the official boxed look.
function setCombText(field: PDFTextField, value: string) {
  const max = field.getMaxLength();
  if (max !== undefined && value.length > max) {
    // Order matters: setText() throws if the value exceeds maxLength, so the
    // cap has to come off first.
    field.removeMaxLength();
    field.disableCombing();
    // Font size 0 means "auto" in a PDF default-appearance string, and pdf-lib's
    // appearance provider honours it by shrinking the text to fit the widget
    // rectangle. Without this the field keeps its 12pt size and the overflow is
    // silently CLIPPED mid-word — a 66-character fund name rendered as
    // "...CONTRIBUTORY PROVIDENT FU", which a broker would be right to reject.
    field.setFontSize(0);
  }
  field.setText(value);
}

function setIfPresent(
  getField: (name: string) => PDFTextField | null,
  name: string,
  value: string,
) {
  const field = getField(name);
  if (field) setCombText(field, value);
}

// Render one filled BO Units Withdrawal form.
//
// The transferee block and the security identifiers are already baked into the
// templates; we write them anyway so a re-issued template can never silently
// change where an investor's units are sent.
export async function renderBoWithdrawalForm(data: BoWithdrawalData): Promise<Buffer> {
  const pdfDoc = await PDFDocument.load(loadTemplate(data.fundCode));
  const form = pdfDoc.getForm();

  // The template's comb fields are Courier-Bold; embedding it here means the
  // appearance streams we regenerate below match the blank form exactly.
  const font: PDFFont = await pdfDoc.embedFont(StandardFonts.CourierBold);

  // Tolerate a re-issued template that has dropped or renamed a field rather
  // than 500-ing the download: fill what exists, leave the rest blank.
  const getField = (name: string): PDFTextField | null => {
    try {
      return form.getTextField(name);
    } catch {
      return null;
    }
  };

  const [b1, b2, b3, b4] = splitBoId(data.boId);
  const [t1, t2, t3, t4] = splitBoId(data.fund.transfereeBoId);

  // "Application No" is deliberately left blank — the broker assigns it.
  setIfPresent(getField, F.date, formatCdblDate(data.orderDate));
  setIfPresent(getField, F.isin, data.fund.isin);
  setIfPresent(getField, F.companyName, data.fund.companyName);

  // Transferor — the investor surrendering the units.
  setIfPresent(getField, F.dpName, abbreviateForComb(data.dpName));
  setIfPresent(getField, F.dpId, data.dpId);
  setIfPresent(getField, F.accountHolder, abbreviateForComb(data.accountHolderName));
  setIfPresent(getField, F.boId1, b1);
  setIfPresent(getField, F.boId2, b2);
  setIfPresent(getField, F.boId3, b3);
  setIfPresent(getField, F.boId4, b4);
  // The quantity box is 10 comb cells. Units carry 4 decimals internally, but
  // CDBL transfers whole units — and the workbook books sales in whole units
  // too, so round rather than printing "499.9997" into a 10-cell box.
  setIfPresent(getField, F.quantity, String(Math.round(data.units)));

  // Transferee — the fund's repurchase BO account.
  setIfPresent(getField, F.transfereeDpName, data.fund.transfereeDpName);
  setIfPresent(getField, F.transfereeDpId, data.fund.transfereeDpId);
  setIfPresent(getField, F.transfereeAccountHolder, data.fund.transfereeAccountHolder);
  setIfPresent(getField, F.transfereeBoId1, t1);
  setIfPresent(getField, F.transfereeBoId2, t2);
  setIfPresent(getField, F.transfereeBoId3, t3);
  setIfPresent(getField, F.transfereeBoId4, t4);

  setIfPresent(getField, F.reason, data.reasonForTransfer);
  setIfPresent(getField, F.secApprovalDate, data.fund.secApprovalDate);

  // Regenerate appearances with the embedded font, then flatten so what the
  // investor prints is final and the broker receives a non-editable document.
  // Page 2 (the signature page) carries only empty fields, so flattening leaves
  // it visually untouched.
  form.updateFieldAppearances(font);
  form.flatten();

  return Buffer.from(await pdfDoc.save());
}

// Consistent download filename across the wizard step, the awaiting banner and
// the admin re-download.
export function boWithdrawalFileName(data: BoWithdrawalData): string {
  return `BO_Withdrawal_${data.investorCode}_${data.fundCode}_${formatCdblDate(data.orderDate)}.pdf`;
}
