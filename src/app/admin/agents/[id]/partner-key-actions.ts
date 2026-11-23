"use server";

// Partner API keys for one agent — create and revoke. Admin only: a key lets
// the holder open accounts and place orders for that agent's investors, so it
// is handled like a password to the agent's account.
//
// The key is returned to the page ONCE, as the action's result, and never
// stored (only its SHA-256 is). It deliberately does not travel in a redirect
// URL the way this page's other confirmations do: a URL ends up in browser
// history and access logs.

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { requireRole } from "@/lib/auth";
import { generatePartnerKey } from "@/lib/partner/auth";

export type CreateKeyState =
  | { phase: "idle" }
  | { phase: "error"; error: string }
  | { phase: "created"; key: string; label: string };

const MAX_ACTIVE_KEYS = 5;

export async function createPartnerKey(_prev: CreateKeyState, formData: FormData): Promise<CreateKeyState> {
  const me = await requireRole(["admin"]);
  const agentId = String(formData.get("agentId") ?? "");
  const label = String(formData.get("label") ?? "").trim().slice(0, 80);
  if (!label) return { phase: "error", error: "Give the key a label, for example the system it is for." };

  const agent = await prisma.sellingAgent.findUnique({
    where: { id: agentId },
    select: { id: true, code: true, status: true },
  });
  if (!agent) return { phase: "error", error: "Agent not found." };
  if (agent.status !== "approved") {
    return { phase: "error", error: "Only an approved agent can be given an API key." };
  }
  const active = await prisma.partnerApiKey.count({ where: { agentId, revokedAt: null } });
  if (active >= MAX_ACTIVE_KEYS) {
    return { phase: "error", error: `This agent already has ${MAX_ACTIVE_KEYS} active keys. Revoke one first.` };
  }

  const { key, keyPrefix, keyHash } = generatePartnerKey();
  const row = await prisma.partnerApiKey.create({
    data: { agentId, label, keyPrefix, keyHash, createdBy: me.id },
    select: { id: true },
  });
  await prisma.auditLog
    .create({
      data: {
        actor: me.id,
        action: "partner_key.create",
        targetTable: "partner_api_keys",
        targetId: row.id,
        after: { agentCode: agent.code, label, keyPrefix },
      },
    })
    .catch((e) => console.warn("[partner-key] audit write failed", e));

  revalidatePath(`/admin/agents/${agentId}`);
  return { phase: "created", key, label };
}

export async function revokePartnerKey(formData: FormData): Promise<void> {
  const me = await requireRole(["admin"]);
  const agentId = String(formData.get("agentId") ?? "");
  const keyId = String(formData.get("keyId") ?? "");
  // Scoped to the agent in the form so an id from another agent's page cannot
  // be revoked from here.
  const done = await prisma.partnerApiKey.updateMany({
    where: { id: keyId, agentId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (done.count === 1) {
    await prisma.auditLog
      .create({
        data: {
          actor: me.id,
          action: "partner_key.revoke",
          targetTable: "partner_api_keys",
          targetId: keyId,
        },
      })
      .catch((e) => console.warn("[partner-key] audit write failed", e));
  }
  revalidatePath(`/admin/agents/${agentId}`);
}
