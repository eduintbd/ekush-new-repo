// GET /v1/investors/{code}/tax-certificates — the investor's tax certificates
// for the latest income year, one per fund they had a position or activity in.
// Download each from GET /tax-certificates/{id}.
//
// Same rule as the investor's own portal and the agent's Statements screen:
// only the latest income year is offered, and a certificate with no activity
// is never shown (lib/tax-cert-income-year.ts).

import { partnerRoute, ok } from "@/lib/partner/http";
import { getPartnerScope, investorInScope } from "@/lib/partner/scope";
import { getTaxCertsFull } from "@/lib/portal-statements";
import { certHasActivity, getIncomeYear, latestIncomeYearCerts } from "@/lib/tax-cert-income-year";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";

const day = (d: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : null);

export const GET = partnerRoute<{ code: string }>(async (_req, ctx, params) => {
  const inv = investorInScope(await getPartnerScope(ctx), params.code);
  const certs = latestIncomeYearCerts(await getTaxCertsFull(inv.investorId)).filter((c) =>
    certHasActivity(c as unknown as Record<string, unknown>),
  );
  return ok({
    investorCode: inv.investorCode,
    taxCertificates: certs.map((c) => ({
      taxCertificateId: c.id,
      fundCode: c.fundCode,
      fundName: c.fundName,
      incomeYear: getIncomeYear(c.periodEnd ? new Date(c.periodEnd) : null),
      periodStart: day(c.periodStart),
      periodEnd: day(c.periodEnd),
      netInvestment: Number(c.netInvestment),
      grossDividend: Number(c.totalGrossDividend),
      taxDeducted: Number(c.totalTax),
      netDividend: Number(c.totalNetDividend),
    })),
  });
});
