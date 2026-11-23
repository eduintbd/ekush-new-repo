// Request plumbing shared by every /api/partner/v1 route: the off switch, key
// authentication, the per-key rate limit, the request log, and one place that
// turns the libs' validation errors into JSON a machine can act on.
//
// These routes are reached with no browser session at all (middleware lets
// /api/partner/* through), so NOTHING here may be skipped: a route that does
// not go through partnerRoute() is an unauthenticated route.

import type { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { authenticatePartner, requestIp, type PartnerContext } from "@/lib/partner/auth";

export class PartnerError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function ok(data: Record<string, unknown>, status = 200, headers?: Record<string, string>): Response {
  return Response.json({ ok: true, ...data }, { status, headers });
}

export function fail(
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
  headers?: Record<string, string>,
): Response {
  return Response.json({ ok: false, error: { code, message, ...extra } }, { status, headers });
}

export function pdf(bytes: Uint8Array, filename: string): Response {
  return new Response(Buffer.from(bytes), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${filename.replace(/[^\w.\-]/g, "_")}"`,
      "Cache-Control": "private, no-store",
    },
  });
}

/** Parse a JSON object body, or refuse. Arrays and scalars are not requests. */
export async function readJson(req: NextRequest): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new PartnerError(400, "invalid_json", "The request body must be JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new PartnerError(400, "invalid_json", "The request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

const RATE_WINDOW_MS = 60_000;

function ratePerMinute(): number {
  const n = Number(process.env.PARTNER_API_RATE_PER_MIN);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 120;
}

type Handler<P> = (req: NextRequest, ctx: PartnerContext, params: P) => Promise<Response>;

// The libs behind the agent screens throw small error classes that carry an
// HTTP status and a message already written for a person. Anything with that
// shape is a refusal, not a crash.
function asRefusal(
  e: unknown,
): { status: number; message: string; code?: string; extra?: Record<string, unknown> } | null {
  if (e instanceof Error && typeof (e as { status?: unknown }).status === "number") {
    const r = e as unknown as { status: number; code?: unknown; extra?: unknown };
    if (r.status >= 400 && r.status < 500) {
      return {
        status: r.status,
        message: e.message,
        code: typeof r.code === "string" ? r.code : undefined,
        extra: r.extra && typeof r.extra === "object" ? (r.extra as Record<string, unknown>) : undefined,
      };
    }
  }
  return null;
}

const CODE_BY_STATUS: Record<number, string> = {
  400: "invalid_request",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "file_too_large",
  415: "unsupported_file",
};

export function partnerRoute<P = Record<string, string>>(handler: Handler<P>) {
  return async (req: NextRequest, route: { params: P }): Promise<Response> => {
    let ctx: PartnerContext | null = null;
    let res: Response;
    try {
      if (process.env.PARTNER_API_ENABLED !== "true") {
        // Unset means off. Fail closed and say so, rather than half-working.
        res = fail(503, "api_disabled", "The partner API is not enabled.");
      } else {
        const auth = await authenticatePartner(req);
        if (auth instanceof Response) {
          res = auth;
        } else {
          ctx = auth;
          const used = await prisma.partnerApiLog.count({
            where: { keyId: ctx.keyId, at: { gte: new Date(Date.now() - RATE_WINDOW_MS) } },
          });
          res =
            used >= ratePerMinute()
              ? fail(429, "rate_limited", "Too many requests. Slow down and retry.", undefined, {
                  "Retry-After": "30",
                })
              : await handler(req, ctx, (route?.params ?? {}) as P);
        }
      }
    } catch (e) {
      if (e instanceof PartnerError) {
        res = fail(e.status, e.code, e.message, e.extra);
      } else {
        const refusal = asRefusal(e);
        if (refusal) {
          res = fail(
            refusal.status,
            refusal.code ?? CODE_BY_STATUS[refusal.status] ?? "request_refused",
            refusal.message,
            refusal.extra,
          );
        } else {
          console.error(`[partner-api] ${req.method} ${req.nextUrl.pathname} failed`, e);
          res = fail(500, "server_error", "Something went wrong on our side. The request was not completed.");
        }
      }
    }

    // Nothing is logged while the API is switched off: the log table may not
    // exist yet on a deployment that has never enabled it.
    if (process.env.PARTNER_API_ENABLED !== "true") return res;

    // Best-effort: a failed log write must never turn a good answer into a 500.
    try {
      await prisma.partnerApiLog.create({
        data: {
          keyId: ctx?.keyId ?? null,
          agentId: ctx?.agentId ?? null,
          method: req.method,
          path: req.nextUrl.pathname.slice(0, 300),
          status: res.status,
          ip: requestIp(req),
        },
      });
    } catch (e) {
      console.warn("[partner-api] request log failed", e);
    }
    return res;
  };
}
