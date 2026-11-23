// GET /v1/investors/{code}/statements/{type}?fundCode=&from=&to=
// A statement as a PDF. type = portfolio | transactions | dividends.
//
// The same documents the agent downloads from /agent/statements
// (api/agent/statements): the branded one-page-per-fund portfolio statement,
// and the transaction and dividend tables. from/to apply to the two tables.

import { partnerRoute, pdf, PartnerError } from "@/lib/partner/http";
import { getPartnerScope, investorInScope } from "@/lib/partner/scope";
import { dateRange, inRange, optionalFundCode } from "@/lib/partner/params";
import { getInvestorProfileByCode } from "@/lib/portal-investor";
import { getTransactionRows, getDividendRows, getInvestmentUpdateRows } from "@/lib/portal-statements";
import { transactionsPdf, dividendsPdf } from "@/lib/agent-pdf";
import { investmentUpdatePdf, getPortfolioBannerDataUrl, statementDateStr } from "@/lib/investment-update-pdf";
import { accountHolderName } from "@/lib/account-name";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";

export const GET = partnerRoute<{ code: string; type: string }>(async (req, ctx, params) => {
  const scoped = investorInScope(await getPartnerScope(ctx), params.code);
  const type = String(params.type ?? "").trim().toLowerCase();
  if (!["portfolio", "transactions", "dividends"].includes(type)) {
    throw new PartnerError(404, "not_found", "Statement type must be portfolio, transactions or dividends.");
  }
  const fundCode = optionalFundCode(req);
  const range = dateRange(req);

  const investor = await getInvestorProfileByCode(scoped.investorCode);
  if (!investor) throw new PartnerError(404, "investor_not_found", "Investor not found.");
  const inv = {
    name: investor.name,
    investorCode: investor.investorCode,
    jointApplicantName: investor.jointApplicantName,
  };

  let bytes: Uint8Array;
  let label: string;
  if (type === "transactions") {
    const rows = (await getTransactionRows(investor.id, fundCode)).filter((r) => inRange(r.orderDate, range));
    bytes = transactionsPdf(inv, rows, fundCode);
    label = "Transactions";
  } else if (type === "dividends") {
    const rows = (await getDividendRows(investor.id, fundCode)).filter((r) => inRange(r.paymentDate, range));
    bytes = dividendsPdf(inv, rows, fundCode);
    label = "Dividends";
  } else {
    const rows = await getInvestmentUpdateRows(investor.id, fundCode);
    if (rows.length === 0) {
      throw new PartnerError(404, "no_holdings", "This investor has no holdings to put on a statement.");
    }
    const banner = getPortfolioBannerDataUrl() ?? undefined;
    const dateStr = statementDateStr();
    bytes = investmentUpdatePdf(
      inv,
      rows.map((r) => ({
        investorName: accountHolderName(inv),
        investorCode: inv.investorCode,
        fundName: r.fundName,
        fundCode: r.fundCode,
        totalUnits: Number(r.totalUnits),
        avgCost: Number(r.avgCost),
        costValue: Number(r.costValue),
        marketValue: Number(r.marketValue),
        realizedGain: Number(r.realizedGain),
        dividendTotal: Number(r.dividendTotal),
        nav: Number(r.nav),
        entryLoad: Number(r.entryLoad),
        exitLoad: Number(r.exitLoad),
        dateStr,
        bannerPngDataUrl: banner,
      })),
    );
    label = "Statement";
  }

  return pdf(bytes, `${label}-${inv.investorCode}${fundCode ? "-" + fundCode : ""}.pdf`);
});
