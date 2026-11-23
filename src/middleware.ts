// Route-level auth: refresh Supabase session, then enforce portal-by-role.
//
//   Public:                 /  /login  /agent/login  + Next.js internals
//   Staff portal:           everything else under root
//   Agent portal:           /agent/* (except /agent/login)
//
// We do NOT load the Profile here (avoid Prisma/edge-runtime conflict). The
// Supabase user has user_metadata.xsystem_role set at sign-in time by the
// role-aware sign-in action in src/app/login/actions.ts. The full profile
// check happens in src/lib/auth.ts requireStaff/requireAgent helpers.
//
// We use `xsystem_role` rather than the conventional `role` field so this
// app can co-tenant Supabase auth.users with ekush-web — which already
// uses `user_metadata.role` for its own SUPER_ADMIN/INVESTOR taxonomy.

import { NextResponse, type NextRequest } from "next/server";
import { updateSupabaseSession } from "@/lib/supabase/middleware";

const STAFF_ROLES = new Set(["admin", "checker", "accountant", "auditor"]);

function isPublic(pathname: string): boolean {
  return (
    pathname === "/" ||
    pathname === "/login" ||
    pathname === "/agent/login" ||
    // Pre-auth agent pages: the user is NOT signed in yet. set-password
    // establishes the session client-side from the recovery link's URL hash,
    // so the middleware must NOT bounce it (a server redirect would strip the
    // hash before the client can read it).
    pathname === "/agent/set-password" ||
    pathname === "/agent/forgot-password" ||
    // The auth-outage page. Public by necessity: during an outage nobody can
    // be identified, and it must render for a direct visit too.
    pathname === "/service-unavailable" ||
    pathname.startsWith("/_next") ||
    pathname.startsWith("/api/health") ||
    // Cron routes carry no Supabase session — Vercel Cron calls them with
    // `Authorization: Bearer $CRON_SECRET`. Without this they were redirected
    // to /login (307) before the handler ever ran, which is why NO scheduled
    // job had ever executed: no trail, no upfront, no investor linking. They
    // are not unprotected — every one of them gates on authoriseCron(), which
    // fails closed when CRON_SECRET is unset.
    pathname.startsWith("/api/cron/") ||
    // The partner API (api.ekushwml.com) is called by an agent's own server
    // with `Authorization: Bearer <key>` and no Supabase session, exactly like
    // cron. Not unprotected: every route there is wrapped in partnerRoute()
    // (src/lib/partner/http.ts), which fails closed when PARTNER_API_ENABLED
    // is unset and refuses any request without a valid, unrevoked key.
    pathname.startsWith(PARTNER_PREFIX)
  );
}

// Requests that never carry or need a session: skip the auth call entirely.
function needsNoSession(pathname: string): boolean {
  return (
    pathname === "/service-unavailable" ||
    pathname.startsWith("/api/health") ||
    pathname.startsWith("/api/cron/") ||
    pathname.startsWith(PARTNER_PREFIX)
  );
}

const PARTNER_PREFIX = "/api/partner/";

// The public name for the partner API. It points at this same deployment, so
// without the check below every staff and agent screen would also answer on
// it. On that host ONLY the partner API exists: `/v1/...` is served from
// `/api/partner/v1/...`, and anything else is a 404 — no login page, no
// dashboard, nothing that tells a caller an ERP lives here.
function isPartnerHost(req: NextRequest): boolean {
  const host = (req.headers.get("host") ?? "").toLowerCase().split(":")[0];
  const configured = (process.env.PARTNER_API_HOST ?? "api.ekushwml.com").toLowerCase();
  return host !== "" && host === configured;
}

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  if (isPartnerHost(req)) {
    if (pathname.startsWith(PARTNER_PREFIX)) return NextResponse.next();
    if (pathname === "/v1" || pathname.startsWith("/v1/")) {
      const url = req.nextUrl.clone();
      url.pathname = `/api/partner${pathname}`;
      return NextResponse.rewrite(url);
    }
    return NextResponse.json(
      { ok: false, error: { code: "not_found", message: "Not found." } },
      { status: 404 },
    );
  }

  if (needsNoSession(pathname)) return NextResponse.next();

  const { res, user, authUnavailable } = await updateSupabaseSession(req);

  // Auth service unreachable (2026-08-28 GoTrue outage). We cannot tell a
  // valid session from an expired one, so redirecting to a login page would
  // both lie ("your session ended") and send the user at a sign-in that
  // can't work either. Answer honestly and fast instead — public pages are
  // unaffected, so /, /login and /agent/login still render.
  if (authUnavailable && !isPublic(pathname)) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json(
        { error: "auth_unavailable" },
        { status: 503, headers: { "Retry-After": "60" } },
      );
    }
    return keepCookies(
      NextResponse.rewrite(new URL("/service-unavailable", req.url), {
        status: 503,
        headers: { "Retry-After": "60", "Cache-Control": "no-store" },
      }),
      res,
    );
  }

  if (isPublic(pathname)) return res;

  // Unauthenticated. API routes get a 401 — redirecting them to a login PAGE
  // hands a `fetch` or a download link a chunk of HTML with a 200-ish status,
  // which surfaces as a corrupt file rather than "you are signed out".
  if (!user) {
    if (pathname.startsWith("/api/")) {
      return keepCookies(NextResponse.json({ error: "unauthorized" }, { status: 401 }), res);
    }
    const loginUrl = req.nextUrl.clone();
    loginUrl.pathname = pathname.startsWith("/agent") ? "/agent/login" : "/login";
    loginUrl.searchParams.set("next", pathname);
    return keepCookies(NextResponse.redirect(loginUrl), res);
  }

  // Authenticated — gate by role from user_metadata.xsystem_role. Profile
  // lookup happens in server components via src/lib/auth.ts (avoids Prisma
  // at edge). We deliberately ignore user_metadata.role to avoid colliding
  // with ekush-web, which writes that field for its own purposes.
  const role = (user.user_metadata?.xsystem_role as string | undefined) ?? null;
  // `/api/agent/*` is agent territory too. Without it a signed-in agent's own
  // API calls fell through to the staff branch below and were redirected to
  // /agent with the query string intact — so every statement PDF, the
  // commission workbook and the create-investor POST came back as the
  // dashboard's HTML instead of a file. That is the
  // "/agent?code=A00005&type=portfolio&fundCode=EFUF" the agent was landing on.
  const onAgentRoute = pathname.startsWith("/agent") || pathname.startsWith("/api/agent");
  // /account/* (MFA management) is reachable by any authenticated role.
  const onSharedRoute = pathname.startsWith("/account");

  if (onSharedRoute) return res;

  const isApi = pathname.startsWith("/api/");
  /** Wrong role: APIs get a status, pages get sent somewhere useful. */
  const deny = (to: string) => {
    if (isApi) return keepCookies(NextResponse.json({ error: "forbidden" }, { status: 403 }), res);
    const url = req.nextUrl.clone();
    url.pathname = to;
    return keepCookies(NextResponse.redirect(url), res);
  };

  // An UNSET role is let through to the page, where requireAgent checks the
  // Profile role — the authoritative one. xsystem_role is only stamped by the
  // password sign-in, so a session from any other door (the set-password
  // link) has none, and bouncing it to "/" read to the agent as being thrown
  // out (BR0000, Sep 2026). A staff user who lands here with no stamp is still
  // refused by requireAgent.
  if (onAgentRoute && role !== null && role !== "selling_agent") return deny("/");
  if (!onAgentRoute && role === "selling_agent") return deny("/agent");
  // Staff route, role is staff or unset (legacy): allow. Page-level
  // requireStaff/requireRole gives the strict check.
  if (!onAgentRoute && role !== null && !STAFF_ROLES.has(role)) return deny("/");

  return res;
}

// A session refresh inside updateSupabaseSession rotates the refresh token and
// writes the new cookies onto `res`. A response built from scratch here would
// drop them, and the browser would keep the already-spent token — the next
// request then fails as "signed out". Copy them across.
function keepCookies<T extends NextResponse>(out: T, from: NextResponse): T {
  for (const c of from.cookies.getAll()) out.cookies.set(c);
  return out;
}

export const config = {
  matcher: [
    // All routes except Next.js internals + static assets
    "/((?!_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|woff2?|css|js|map|txt)$).*)",
  ],
};
