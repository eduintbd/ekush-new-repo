// GET /api/admin/agents/[id]/commissions/period-excel?from=YYYY-MM-DD&to=YYYY-MM-DD
// The billing-period workbook for one agent — the figures the "Billing
// period" block on /admin/agents/[id] shows for START → END. Admin, checker
// or accountant.

import { type NextRequest, NextResponse } from "next/server";
import { requireRole } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { computeAgentCommissionPeriod, parsePeriod } from "@/lib/agent-commission-period";
import { buildAgentPeriodWorkbook } from "@/lib/agent-commission-period-workbook";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  await requireRole(["admin", "checker", "accountant"]);
  const { id } = await params;

  // Same parser as the page, so the file carries exactly the period on screen
  // — including the same fallback when the dates could not be honoured.
  const period = parsePeriod(req.nextUrl.searchParams.get("from"), req.nextUrl.searchParams.get("to"));
  const result = await computeAgentCommissionPeriod(prisma, id, period);
  const buf = await buildAgentPeriodWorkbook(result);
  const start = period.start ? period.start.toISOString().slice(0, 10) : "inception";
  const filename = `agent-commissions-${result.agentCode}-period-${start}-to-${period.end.toISOString().slice(0, 10)}.xlsx`;

  return new NextResponse(new Uint8Array(buf), {
    status: 200,
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}
