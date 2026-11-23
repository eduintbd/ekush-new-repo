// GET /v1/investors/{code}/transactions?fundCode=&from=&to=
// Executed transactions (settled buys and sells), oldest first. Orders still
// awaiting approval are not here — see /investors/{code}/orders.

import { partnerRoute, ok } from "@/lib/partner/http";
import { getPartnerScope, investorInScope } from "@/lib/partner/scope";
import { dateRange, inRange, optionalFundCode } from "@/lib/partner/params";
import { getTransactionRows } from "@/lib/portal-statements";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";

export const GET = partnerRoute<{ code: string }>(async (req, ctx, params) => {
  const inv = investorInScope(await getPartnerScope(ctx), params.code);
  const range = dateRange(req);
  const rows = await getTransactionRows(inv.investorId, optionalFundCode(req));
  return ok({
    investorCode: inv.investorCode,
    transactions: rows
      .filter((r) => inRange(r.orderDate, range))
      .map((r) => ({
        date: r.orderDate ? new Date(r.orderDate).toISOString().slice(0, 10) : null,
        fundCode: r.fundCode,
        direction: r.direction,
        channel: r.channel,
        units: Number(r.units),
        nav: Number(r.nav),
        amount: Number(r.amount),
        unitsAfter: Number(r.cumulativeUnits),
      })),
  });
});
