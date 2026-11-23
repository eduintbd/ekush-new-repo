// Idempotency for partner calls that create something.
//
// A partner's server retries when it does not hear back, and it cannot tell
// "the request never arrived" from "the answer was lost". Without this, the
// second case places the same buy order twice.
//
// Every creating call therefore carries an Idempotency-Key header. The first
// request with a key claims a row in xsystem.partner_requests (unique on agent
// + key); a repeat finds that row and is answered from it.
//
// The row's id is also handed to the handler as `requestId`, and the handler
// uses it AS THE ID of what it creates (the order, the SIP plan). That closes
// the one hole a status column cannot: if we crash after the order is written
// but before this row is marked done, the retry sees an order already sitting
// under its own request id and returns it instead of writing another.

import { createHash } from "crypto";
import type { NextRequest } from "next/server";
import { Prisma } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";
import type { PartnerContext } from "@/lib/partner/auth";
import { PartnerError } from "@/lib/partner/http";

export type PartnerRequestKind = "ACCOUNT" | "BUY" | "SELL" | "SIP" | "BANK";

export interface IdempotentResult {
  status: number;
  body: Record<string, unknown>;
  resourceId?: string | null;
  investorCode?: string | null;
  partnerReference?: string | null;
}

// A request still marked in_progress after this long is taken to have died
// (the function was killed mid-flight) and may be claimed by a retry.
const STALE_AFTER_MS = 120_000;

function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stable(obj[k])}`)
    .join(",")}}`;
}

export function idempotencyKeyOf(req: NextRequest): string {
  const key = (req.headers.get("idempotency-key") ?? "").trim();
  if (!/^[\w.:\-]{8,200}$/.test(key)) {
    throw new PartnerError(
      400,
      "idempotency_key_required",
      "Send an Idempotency-Key header: 8 to 200 letters, digits, '.', ':', '_' or '-'. Use a new value for each new request and the same value when retrying one.",
    );
  }
  return key;
}

function replay(row: { statusCode: number | null; response: Prisma.JsonValue | null }): Response {
  return Response.json(row.response ?? { ok: true }, {
    status: row.statusCode ?? 200,
    headers: { "Idempotent-Replay": "true" },
  });
}

const IN_PROGRESS = new PartnerError(
  409,
  "request_in_progress",
  "A request with this Idempotency-Key is still being processed. Retry in a few seconds.",
);

export async function withIdempotency(
  req: NextRequest,
  ctx: PartnerContext,
  kind: PartnerRequestKind,
  body: unknown,
  run: (requestId: string) => Promise<IdempotentResult>,
): Promise<Response> {
  const idempotencyKey = idempotencyKeyOf(req);
  const requestHash = createHash("sha256").update(`${kind}\n${stable(body)}`).digest("hex");

  let requestId: string;
  try {
    const created = await prisma.partnerRequest.create({
      data: { keyId: ctx.keyId, agentId: ctx.agentId, kind, idempotencyKey, requestHash },
      select: { id: true },
    });
    requestId = created.id;
  } catch (e) {
    if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) throw e;
    const existing = await prisma.partnerRequest.findUnique({
      where: { agentId_idempotencyKey: { agentId: ctx.agentId, idempotencyKey } },
    });
    if (!existing) throw e;
    if (existing.requestHash !== requestHash) {
      throw new PartnerError(
        422,
        "idempotency_key_reused",
        "This Idempotency-Key was already used for a different request. Use a new key for a new request.",
      );
    }
    if (existing.state === "done") return replay(existing);
    if (existing.state === "in_progress" && Date.now() - existing.updatedAt.getTime() < STALE_AFTER_MS) {
      throw IN_PROGRESS;
    }
    // Failed earlier, or died mid-flight: this retry takes it over. The
    // updatedAt match makes the takeover single-winner if two retries race.
    const claimed = await prisma.partnerRequest.updateMany({
      where: { id: existing.id, state: existing.state, updatedAt: existing.updatedAt },
      data: { state: "in_progress", keyId: ctx.keyId },
    });
    if (claimed.count !== 1) throw IN_PROGRESS;
    requestId = existing.id;
  }

  let result: IdempotentResult;
  try {
    result = await run(requestId);
  } catch (e) {
    await prisma.partnerRequest
      .update({ where: { id: requestId }, data: { state: "failed" } })
      .catch(() => {});
    throw e;
  }

  const succeeded = result.status < 400;
  await prisma.partnerRequest.update({
    where: { id: requestId },
    data: {
      state: succeeded ? "done" : "failed",
      statusCode: result.status,
      response: succeeded ? (result.body as Prisma.InputJsonValue) : Prisma.JsonNull,
      resourceId: result.resourceId ?? null,
      investorCode: result.investorCode ?? null,
      partnerReference: result.partnerReference ?? null,
    },
  });
  return Response.json(result.body, { status: result.status });
}
