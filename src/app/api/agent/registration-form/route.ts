// GET /api/agent/registration-form?code=A00005[&print=1]
// The investor's Registration Form (same layout as the portal admin's
// Registration Form Preview) as an HTML page, for the agent's Statements →
// Registration Form tab. print=1 opens the browser's print dialog so the agent
// can Save as PDF. Agent-scoped: refuses codes not linked to this agent.
import type { NextRequest } from "next/server";
import { getAgentScope } from "@/lib/agent-scope";
import { buildRegistrationFormHtml } from "@/lib/registration-form-html";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";

export async function GET(req: NextRequest) {
  const scope = await getAgentScope();
  const { searchParams } = new URL(req.url);
  const code = (searchParams.get("code") ?? "").trim();
  if (!code || !scope.codeSet.has(code)) {
    return new Response("Not authorized for this investor.", { status: 403 });
  }

  const html = await buildRegistrationFormHtml(code, { print: searchParams.get("print") === "1" });
  if (!html) return new Response("Investor not found.", { status: 404 });

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      // Personal data with signed image links: never cache, and only this
      // site may frame it (the Statements tab).
      "Cache-Control": "private, no-store",
      "X-Frame-Options": "SAMEORIGIN",
      "Content-Security-Policy": "frame-ancestors 'self'",
    },
  });
}
