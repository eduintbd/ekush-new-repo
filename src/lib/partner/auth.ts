// Partner API keys.
//
// A key is `ekp_` + 43 url-safe characters (32 random bytes). Only its SHA-256
// is stored, so the table is useless to anyone who reads it and the key can be
// shown exactly once, at creation. Lookup is by the hash, which is unique.
//
// A key is good only while it is not revoked AND its agent is `approved`.
// Suspending or terminating the agent in /admin/agents therefore switches
// their system off at once, with no separate step to remember.

import { createHash, randomBytes } from "crypto";
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";

export interface PartnerContext {
  keyId: string;
  agentId: string;
  agentCode: string;
  agentName: string;
}

const KEY_PREFIX = "ekp_";

export function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** A new key and what to store for it. The plain key leaves here once. */
export function generatePartnerKey(): { key: string; keyPrefix: string; keyHash: string } {
  const key = KEY_PREFIX + randomBytes(32).toString("base64url");
  return { key, keyPrefix: key.slice(0, 10), keyHash: hashKey(key) };
}

export function requestIp(req: NextRequest): string | null {
  const fwd = req.headers.get("x-forwarded-for");
  const ip = (fwd ? fwd.split(",")[0] : req.headers.get("x-real-ip")) ?? "";
  return ip.trim().slice(0, 64) || null;
}

function unauthorized(message: string): Response {
  return Response.json(
    { ok: false, error: { code: "unauthorized", message } },
    { status: 401, headers: { "WWW-Authenticate": "Bearer" } },
  );
}

// How many bad keys one address may try per minute before it is told to stop.
const BAD_KEY_LIMIT = 20;

export async function authenticatePartner(req: NextRequest): Promise<PartnerContext | Response> {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  const supplied = match?.[1] ?? "";
  if (!supplied.startsWith(KEY_PREFIX) || supplied.length > 200) {
    return unauthorized("Send your API key as: Authorization: Bearer <key>");
  }

  const row = await prisma.partnerApiKey.findUnique({
    where: { keyHash: hashKey(supplied) },
    select: {
      id: true,
      revokedAt: true,
      lastUsedAt: true,
      agent: { select: { id: true, code: true, fullName: true, status: true } },
    },
  });

  if (!row || row.revokedAt) {
    // Guessing is hopeless against 256 bits, but a caller hammering us with
    // junk should still be slowed down.
    const ip = requestIp(req);
    if (ip) {
      const recent = await prisma.partnerApiLog.count({
        where: { ip, status: 401, at: { gte: new Date(Date.now() - 60_000) } },
      });
      if (recent >= BAD_KEY_LIMIT) {
        return Response.json(
          { ok: false, error: { code: "rate_limited", message: "Too many failed attempts." } },
          { status: 429, headers: { "Retry-After": "60" } },
        );
      }
    }
    return unauthorized("This API key is not valid.");
  }
  if (row.agent.status !== "approved") {
    return Response.json(
      { ok: false, error: { code: "agent_inactive", message: "This agent account is not active." } },
      { status: 403 },
    );
  }

  // Once a minute is plenty for "last used", and saves a write per request.
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000) {
    await prisma.partnerApiKey
      .update({ where: { id: row.id }, data: { lastUsedAt: new Date() } })
      .catch(() => {});
  }

  return {
    keyId: row.id,
    agentId: row.agent.id,
    agentCode: row.agent.code,
    agentName: row.agent.fullName,
  };
}
