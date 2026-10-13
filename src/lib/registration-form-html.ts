// The investor's Registration Form as a printable HTML document — the same
// pages, labels and Terms & Conditions as the portal's
// components/auth/registration-form-preview.tsx (read-only here), built from
// the shared public.* tables with the same field fall-backs as the portal's
// lib/registration-form.ts buildRegistrationData(). The agent's Statements →
// Registration Form tab shows it in a frame; "Download PDF" opens it with
// print=1 so the browser's Save as PDF produces the file, exactly as the
// portal's own Print / PDF button does.
//
// Callers must gate the investor code by agent scope first.

import {
  getInvestorProfileByCode,
  getBankAccounts,
  getNominees,
  getDocuments,
  getRegistrationSnapshot,
} from "@/lib/portal-investor";
import { accountHolderName } from "@/lib/account-name";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";

const KYC_BUCKET = "kyc-documents";
/** Signed image links outlive a long look at the form plus the print dialog. */
const SIGNED_TTL_SECONDS = 60 * 60;

const esc = (v: unknown): string =>
  String(v ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
  );

type Snap = {
  applicant?: Record<string, string | null | undefined>;
  jointApplicant?: Record<string, string | null | undefined> | null;
  nominee?: Record<string, string | null | undefined>;
};

/** Stored document value → something an <img> can load. KYC files sit in a
 *  private bucket as bare keys, so those become short-lived signed URLs;
 *  legacy absolute URLs pass through. */
async function imageUrl(filePath: string | null | undefined): Promise<string | null> {
  if (!filePath) return null;
  if (/^https?:\/\//i.test(filePath)) return filePath;
  if (filePath.startsWith("/")) return null; // portal-relative API path: not reachable from here
  const admin = createSupabaseAdminClient();
  if (!admin) return null;
  const { data } = await admin.storage.from(KYC_BUCKET).createSignedUrl(filePath, SIGNED_TTL_SECONDS);
  return data?.signedUrl ?? null;
}

export async function buildRegistrationFormHtml(
  code: string,
  opts: { print: boolean },
): Promise<string | null> {
  const investor = await getInvestorProfileByCode(code);
  if (!investor) return null;
  const [banks, nominees, docs, snapRaw] = await Promise.all([
    getBankAccounts(investor.id),
    getNominees(investor.id),
    getDocuments(investor.id),
    getRegistrationSnapshot(investor.id),
  ]);
  const snap = (snapRaw ?? {}) as Snap;
  const bank = banks.find((b) => b.isPrimary) ?? null;
  const nominee = nominees[0] ?? null;
  // getDocuments is newest first, so this picks the latest of each type.
  const doc = (type: string) => docs.find((d) => d.type === type)?.filePath ?? null;
  const [photo, signature, jointPhoto, jointSignature, nomineePhoto, nomineeSignature] = await Promise.all(
    ["PHOTO", "SIGNATURE", "JOINT_PHOTO", "JOINT_SIGNATURE", "NOMINEE_PHOTO", "NOMINEE_SIGNATURE"].map((t) =>
      imageUrl(doc(t)),
    ),
  );

  const a = snap.applicant ?? {};
  const j = snap.jointApplicant ?? {};
  const n = snap.nominee ?? {};
  const applicant = {
    nidNumber: investor.nidNumber || a.nidNumber || "",
    fatherName: investor.fatherName || a.fatherName || "",
    motherName: investor.motherName || a.motherName || "",
    presentAddress: investor.address || a.presentAddress || "",
    permanentAddress: a.permanentAddress || "",
  };
  const joint = {
    name: investor.jointApplicantName || j.name || "",
    nidNumber: j.nidNumber || "",
    fatherName: j.fatherName || "",
    motherName: j.motherName || "",
    presentAddress: j.presentAddress || "",
    permanentAddress: j.permanentAddress || "",
  };
  const nom = {
    name: nominee?.name || n.name || "",
    nidNumber: nominee?.nidNumber || n.nidNumber || "",
    fatherName: n.fatherName || "",
    motherName: n.motherName || "",
    presentAddress: n.presentAddress || "",
    permanentAddress: n.permanentAddress || "",
    relationship: nominee?.relationship || n.relationship || "",
  };
  const hasJoint = Boolean(joint.name.trim());
  const accountName = accountHolderName({ name: investor.name, jointApplicantName: joint.name });
  const isCIP = investor.dividendOption === "CIP";
  const tin = investor.tinNumber || a.tinNumber || "";

  // Today's date in Bangladesh, as the portal's preview stamps it.
  const today = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dhaka", day: "2-digit", month: "2-digit", year: "numeric",
  }).format(new Date()); // dd/mm/yyyy
  const digits = today.replace(/\//g, "").split("");

  const field = (label: string, value: string) =>
    `<div class="row"><div class="reg-label">${label}</div><div class="reg-field">${esc(value) || "&nbsp;"}</div></div>`;
  const imgBox = (url: string | null, alt: string, empty: string, fit: "cover" | "contain") =>
    `<div class="reg-box pic">${url ? `<img src="${esc(url)}" alt="${esc(alt)}" style="object-fit:${fit}">` : `<p>${empty}</p>`}</div>`;
  const tick = (on: boolean) => `<span class="reg-box tick">${on ? "&#10003;" : ""}</span>`;
  const sigBlock = (title: string, url: string | null, h: string) =>
    `<div class="reg-box sigblock"><p class="sbt">${title}</p>` +
    `<div class="sbr"><span class="reg-label" style="min-width:22mm">Signature</span>` +
    `<div class="reg-box sbimg" style="height:${h}">${url ? `<img src="${esc(url)}" alt="Signature">` : ""}</div></div>` +
    `<div class="sbr"><span class="reg-label" style="min-width:22mm">Date:</span><span style="font-weight:600">${today}</span></div></div>`;

  const page1 =
    `<div class="reg-page"><div class="pg">` +
    `<div class="hdr"><img src="/logo.png" alt="Ekush" style="height:40px">` +
    `<div style="text-align:right"><p style="font-size:10pt;font-weight:700;margin:0">Ekush Wealth Management Limited</p>` +
    `<p style="font-size:8.5pt;color:#555;margin:0">www.ekushwml.com</p></div></div>` +
    `<div class="reg-section-title">PRINCIPAL APPLICANT&rsquo;S INFORMATION</div>` +
    `<div class="top"><div style="flex:1"><p class="reg-label" style="margin:0">DATE</p>` +
    `<div class="dt">${digits.map((c) => `<div class="reg-box d">${c}</div>`).join("")}</div>` +
    `<div class="dl">${"DDMMYYYY".split("").map((c) => `<div>${c}</div>`).join("")}</div></div>` +
    `<div class="pics">${imgBox(photo, "Photo", "Passport Size<br>Photograph", "cover")}${imgBox(signature, "Signature", "Signature", "contain")}</div></div>` +
    `<div class="reg-sub-title">PERSONAL INFORMATION</div>` +
    field("Name (in BLOCK LETTER)", investor.name.toUpperCase()) +
    field("Father&rsquo;s / Husband&rsquo;s Name", applicant.fatherName) +
    field("Mother&rsquo;s Name", applicant.motherName) +
    field("NID / Passport Number", applicant.nidNumber) +
    `<div class="reg-sub-title mt">CONTACT INFORMATION</div>` +
    field("Contact Number/s", investor.phone ?? "") +
    field("Email Address", investor.email ?? "") +
    field("Present Address", applicant.presentAddress) +
    field("Permanent Address", applicant.permanentAddress) +
    `<div class="reg-sub-title mt">FINANCIAL AND INVESTMENT-RELATED INFORMATION</div>` +
    field("Investor&rsquo;s Bank Account&rsquo;s Name", accountName) +
    field("Account Number", bank?.accountNumber ?? "") +
    field("Bank Name", bank?.bankName ?? "") +
    field("Branch Name", bank?.branchName ?? "") +
    `<div class="div"><span class="reg-label">Dividend Option:</span>` +
    `<span>${tick(!isCIP)} Cash</span><span>${tick(isCIP)} CIP (Cumulative Investment Plan)</span></div>` +
    field("BO Account Number", investor.boId ?? "") +
    field("TAX Identification Number (TIN)", tin) +
    `</div></div>`;

  const personPage = (heading: string, p: typeof joint, pic: string | null, sig: string | null, extra = "") =>
    `<div class="reg-page"><div class="pg">` +
    `<div class="reg-section-title">${heading}</div>` +
    `<div class="pics" style="justify-content:flex-end;margin:3mm 0">${imgBox(pic, "Photo", "Passport Size<br>Photograph", "cover")}${imgBox(sig, "Signature", "Signature", "contain")}</div>` +
    `<div class="reg-sub-title">PERSONAL INFORMATION</div>` +
    field("Name (in BLOCK LETTER)", (p.name || "").toUpperCase()) +
    field("Father&rsquo;s / Husband&rsquo;s Name", p.fatherName) +
    field("Mother&rsquo;s Name", p.motherName) +
    field("NID / Passport Number", p.nidNumber) +
    `<div class="reg-sub-title mt">CONTACT INFORMATION</div>` +
    field("Present Address", p.presentAddress) +
    field("Permanent Address", p.permanentAddress) +
    extra +
    `</div></div>`;

  const jointPage = hasJoint
    ? personPage("JOINT APPLICANT&rsquo;S INFORMATION", joint, jointPhoto, jointSignature)
    : "";
  const nomineePage = personPage(
    "NOMINEE&rsquo;S INFORMATION",
    nom,
    nomineePhoto,
    nomineeSignature,
    `<div class="reg-sub-title mt">RELATIONSHIP</div>` +
      `<div style="margin:2mm 0">The nominee is the <span class="rel">${esc(nom.relationship) || "&nbsp;"}</span> of the Principal Applicant.</div>`,
  );

  const li = (t: string) => `<li>${t}</li>`;
  const termsPage =
    `<div class="reg-page" style="padding:11mm 15mm"><div class="terms">` +
    `<div style="text-align:center;margin-bottom:3mm"><p style="font-size:13pt;font-weight:700;margin:0">INVESTOR&rsquo;S REGISTRATION FORM</p>` +
    `<p style="font-size:10pt;font-weight:600;margin:0">Asset Manager: Ekush Wealth Management Limited</p>` +
    `<p style="font-size:9pt;font-style:italic;margin:0">(Please Fill up the form using only BLOCK LETTERS)</p></div>` +
    `<div class="reg-section-title">TERMS AND CONDITIONS (T&amp;C)</div>` +
    `<ol>` +
    li("The Units of Ekush Wealth Management Limited (EWML) managed funds may be bought through EWML and authorized selling agents appointed by EWML from time to time. Surrender of Units is allowed only through EWML.") +
    li("Application may be made by an individual (both residence and non-resident), a corporation or company (both local and foreign), a trust or a society (registered in or outside of Bangladesh) and not by a minor or unsound mind.") +
    li("Joint application is acceptable by two persons. Registration and Unit allocation will be in favor of Principal Applicant while dividend and other benefits, if any, will be addressed to the bank account of Principal Applicant or Joint Applicant mentioned in the application form. In case of the death of any of the joint holders, only the survivor shall be recognized as having any title of the Units. On death of both the joint holders, the Units will bestow upon the nominee.") +
    li("The Units may be transferred by way of inheritance/gift and/or by specific operation of the law. In case of transfer the fund will charge a nominal fee as decided by the asset manager from time to time except in the case of transfer by way of inheritance.") +
    li("Dividend may be delivered in cash or by way of Units under Cumulative Investment Plan (CIP) as the application mentioned in the application form.") +
    li("All payments in connection with or arising out of transactions in the Units hereby applied for shall be in BDT.") +
    `</ol><p class="reg-sub-title" style="margin-top:6px">SIP Specific T&amp;C</p><ol start="7">` +
    li("Minimum instalment amount of the individual investor is BDT 1,000.00. For institutional investor, minimum instalment amount is BDT 10,000.00.") +
    li("Instalment amount will be debited on the 5th, 15th and 25th day of each month. Investor will choose a date as per their convenience. If the day is a weekend/ holiday, instalment amount will be debited on the next working day.") +
    li("After the maturity, the investor may- a) continue the instalment amount for another tenure b) keep the matured amount as non-SIP investment c) transfer the matured amount to the designated bank account of the investor.") +
    li("For auto renewal option, the investor must submit another &ldquo;Auto debit Instruction Form&rdquo; having validity for another specific period.") +
    li("There will no minimum lot size of units under SIP. Any remaining fraction amount will be converted when it sums up to one unit.") +
    li("In case of return of a DDI (Direct Debit Instruction) by the investor&rsquo;s bank, the investor must either a) submit a cheque of the same amount within 5 (five) working days after getting notification from EWML or EWML may send the DDI again with the consent of the investor.") +
    li("After clearance/encashment of DDI (Direct Debit Instruction), the units will be allocated in favor of the principal applicant with a denomination of the number of units proportionate to the prevailing purchase price of the week. The units will be delivered to the unit holder&rsquo;s BO A/C in demat form after each five instalments.") +
    li("Surrender/partial surrender IS NOT ALLOWED until the instalment tenor ends.") +
    `</ol><p class="reg-sub-title" style="margin-top:6px">Non-SIP Specific T&amp;C</p><ol start="15">` +
    li("Minimum purchase amount is BDT. 5,000.00 for individual investors and BDT. 50,000.00 for institutional Investors.") +
    li("Application for purchase of units should be accompanied by an A/C Payee Cheque/Pay Order/Bank Draft in favor of the relevant fund&rsquo;s name.") +
    li("After clearance/encashment of cheque/draft/pay order, the applicant will be allocated units of the relevant fund against every purchase with a denomination of number of units s/he applies for. The units will also be delivered to the unit holder&rsquo;s BO A/C in demat form.") +
    li("Surrender/partial surrender is allowed. However, in order to surrender/partially surrender, the investor will have to surrender the relevant fund&rsquo;s unit from her/his BO A/C to the relevant fund&rsquo;s repurchase account before asking for the surrender value.") +
    `</ol>` +
    sigBlock("Principal Applicant&rsquo;s / Signatory I", signature, "14mm") +
    (hasJoint ? sigBlock("Joint Applicant&rsquo;s / Signatory II", jointSignature, "18mm") : "") +
    `</div></div>`;

  const css = `
    @page { size: A4; margin: 0; }
    html, body { margin: 0; background: #e9e9ec; }
    body { font-family: Arial, Helvetica, sans-serif; color: #000; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .reg-page { width: 210mm; min-height: 297mm; padding: 15mm; box-sizing: border-box; margin: 0 auto 6mm; background: #fff; box-shadow: 0 2px 12px rgba(0,0,0,.25); }
    .pg { font-size: 10pt; line-height: 1.4; }
    .hdr { display: flex; align-items: center; justify-content: space-between; margin-bottom: 3mm; }
    .reg-box { border: 1px solid #333; box-sizing: border-box; }
    .reg-field { border-bottom: 1px solid #333; min-height: 18px; padding: 2px 4px; white-space: pre-wrap; }
    .reg-section-title { background: #333; color: #fff; padding: 6px 10px; font-weight: 700; font-size: 12pt; letter-spacing: .5px; text-align: center; }
    .reg-sub-title { background: #e5e5e5; padding: 4px 10px; font-weight: 700; font-size: 10.5pt; margin: 0; }
    .reg-sub-title.mt { margin-top: 3mm; }
    .reg-label { font-weight: 600; font-size: 9.5pt; }
    .row { display: grid; grid-template-columns: 40% 60%; margin: 1mm 0; }
    .row .reg-label { padding: 2px 0; }
    .top { display: flex; gap: 3mm; margin: 3mm 0; }
    .dt, .dl { display: flex; gap: 4px; margin-top: 4px; }
    .dt .d { width: 22px; height: 26px; display: flex; align-items: center; justify-content: center; font-weight: 700; }
    .dl div { width: 22px; text-align: center; font-size: 8pt; color: #555; }
    .pics { display: flex; gap: 3mm; }
    .pic { width: 32mm; height: 38mm; display: flex; align-items: center; justify-content: center; text-align: center; padding: 2px; overflow: hidden; }
    .pic img { max-width: 100%; max-height: 100%; }
    .pic p { font-size: 8pt; color: #777; margin: 0; }
    .div { display: flex; align-items: center; gap: 6mm; margin: 2mm 0; }
    .div span { display: inline-flex; align-items: center; gap: 4px; }
    .tick { width: 14px; height: 14px; display: inline-flex; align-items: center; justify-content: center; font-weight: 700; font-size: 10px; }
    .rel { display: inline-block; min-width: 120px; border-bottom: 1px solid #333; padding: 0 8px; font-weight: 600; }
    .terms { font-size: 8.3pt; line-height: 1.22; }
    .terms ol { padding-left: 18px; margin: 6px 0 0; }
    .terms li { margin-bottom: 2px; }
    .sigblock { margin-top: 8px; padding: 8px 14px; width: 95mm; }
    .sigblock .sbt { font-weight: 700; text-decoration: underline; margin: 0 0 8px; }
    .sbr { display: flex; align-items: center; gap: 10px; margin-bottom: 6px; }
    .sbimg { flex: 1; display: flex; align-items: center; justify-content: center; padding: 2px; }
    .sbimg img { max-width: 100%; max-height: 100%; object-fit: contain; }
    @media print {
      html, body { background: #fff; }
      .reg-page { box-shadow: none; margin: 0; page-break-after: always; break-after: page; }
      .reg-page:last-child { page-break-after: auto; break-after: auto; }
    }`;

  // print=1: wait for the photo and signature, then open the print dialog
  // (Save as PDF). The file name the dialog suggests comes from <title>.
  const printScript = opts.print
    ? `<script>window.addEventListener("load",function(){setTimeout(function(){window.print()},300)});</script>`
    : "";

  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>Registration Form ${esc(investor.investorCode)} ${esc(investor.name)}</title>` +
    `<style>${css}</style></head><body>` +
    page1 + jointPage + nomineePage + termsPage +
    printScript +
    `</body></html>`
  );
}
