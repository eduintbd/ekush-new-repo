// GET /v1/tax-certificates/{id} — the official tax certificate as a PDF.
//
// The same certificate the agent prints from /agent/tax-certificate, drawn as
// a PDF (lib/tax-certificate-pdf.ts) because a program has no browser to print
// from. The id comes from GET /investors/{code}/tax-certificates.

import { partnerRoute, pdf, PartnerError } from "@/lib/partner/http";
import { getPartnerScope } from "@/lib/partner/scope";
import { pathId } from "@/lib/partner/params";
import { getTaxCertById } from "@/lib/portal-statements";
import { taxCertificatePdf } from "@/lib/tax-certificate-pdf";
import { accountHolderName } from "@/lib/account-name";
import { getIncomeYear } from "@/lib/tax-cert-income-year";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";

export const GET = partnerRoute<{ id: string }>(async (_req, ctx, params) => {
  const id = pathId(params.id, "Tax certificate");
  const [cert, scope] = await Promise.all([getTaxCertById(id), getPartnerScope(ctx)]);
  // Same answer whether it does not exist or belongs to someone else's investor.
  if (!cert || !scope.allowed.has(cert.investorCode)) {
    throw new PartnerError(404, "not_found", "Tax certificate not found.");
  }

  const periodEnd = cert.periodEnd ? new Date(cert.periodEnd) : null;
  const bytes = taxCertificatePdf({
    investorName: accountHolderName({ name: cert.investorName, jointApplicantName: cert.jointApplicantName }),
    investorCode: cert.investorCode,
    investorTitle: cert.investorTitle,
    investorType: cert.investorType,
    nidNumber: cert.nidNumber,
    tinNumber: cert.tinNumber,
    fundCode: cert.fundCode,
    fundName: cert.fundName,
    periodStart: cert.periodStart ? new Date(cert.periodStart) : null,
    periodEnd,
    beginningCostValue: Number(cert.beginningCostValue),
    endingCostValue: Number(cert.endingCostValue),
    beginningMarketValue: Number(cert.beginningMarketValue),
    endingMarketValue: Number(cert.endingMarketValue),
    beginningUnrealizedGain: Number(cert.beginningUnrealizedGain),
    endingUnrealizedGain: Number(cert.endingUnrealizedGain),
    totalRealizedGain: Number(cert.totalRealizedGain),
    totalAdditionAtCost: Number(cert.totalAdditionAtCost),
    totalRedemptionAtCost: Number(cert.totalRedemptionAtCost),
    netInvestment: Number(cert.netInvestment),
    totalGrossDividend: Number(cert.totalGrossDividend),
    totalTax: Number(cert.totalTax),
    totalNetDividend: Number(cert.totalNetDividend),
    chalanNumber: cert.chalanNumber ?? null,
    chalanDate: cert.chalanDate ?? null,
    dividendMethod: cert.dividendMethod ?? null,
  });

  const year = getIncomeYear(periodEnd).replace(/\s+/g, "");
  return pdf(bytes, `TaxCertificate-${cert.investorCode}-${cert.fundCode}-${year}.pdf`);
});
