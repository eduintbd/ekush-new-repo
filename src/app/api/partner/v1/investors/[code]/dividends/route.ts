// GET /v1/investors/{code}/dividends?fundCode=&from=&to=
// Dividends paid to the investor, oldest first. The date range is on the
// payment date.

import { partnerRoute, ok } from "@/lib/partner/http";
import { getPartnerScope, investorInScope } from "@/lib/partner/scope";
import { dateRange, inRange, optionalFundCode } from "@/lib/partner/params";
import { getDividendRows } from "@/lib/portal-statements";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";

export const GET = partnerRoute<{ code: string }>(async (req, ctx, params) => {
  const inv = investorInScope(await getPartnerScope(ctx), params.code);
  const range = dateRange(req);
  const rows = await getDividendRows(inv.investorId, optionalFundCode(req));
  return ok({
    investorCode: inv.investorCode,
    dividends: rows
      .filter((r) => inRange(r.paymentDate, range))
      .map((r) => ({
        fundCode: r.fundCode,
        accountingYear: r.accountingYear,
        paymentDate: r.paymentDate ? new Date(r.paymentDate).toISOString().slice(0, 10) : null,
        units: Number(r.totalUnits),
        dividendPerUnit: Number(r.dividendPerUnit),
        grossDividend: Number(r.grossDividend),
        tax: Number(r.taxAmount),
        netDividend: Number(r.netDividend),
      })),
  });
});
