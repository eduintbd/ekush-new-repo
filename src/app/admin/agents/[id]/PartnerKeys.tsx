"use client";

// The "API access" block on an agent's admin page: the agent's partner API
// keys, with create and revoke. A new key is shown once, here, straight from
// the action's result — it is never stored and cannot be shown again.

import { useState } from "react";
import { useFormState, useFormStatus } from "react-dom";
import { createPartnerKey, revokePartnerKey, type CreateKeyState } from "./partner-key-actions";

export type PartnerKeyRow = {
  id: string;
  label: string;
  keyPrefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

const when = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";

export function PartnerKeys({
  agentId,
  agentApproved,
  canManage,
  apiEnabled,
  apiHost,
  keys,
}: {
  agentId: string;
  agentApproved: boolean;
  canManage: boolean;
  apiEnabled: boolean;
  apiHost: string;
  keys: PartnerKeyRow[];
}) {
  const [state, formAction] = useFormState<CreateKeyState, FormData>(createPartnerKey, { phase: "idle" });
  const [copied, setCopied] = useState(false);
  const active = keys.filter((k) => !k.revokedAt);

  return (
    <div className="space-y-4 text-sm">
      <p className="text-xs text-zinc-500">
        A key lets this agent&apos;s own system open accounts, place buy, sell and SIP requests, and read
        portfolios and tax certificates for this agent&apos;s investors, through{" "}
        <code className="font-mono">https://{apiHost}/v1</code>. Everything it submits still waits for approval
        in the portal. Give a key only to the agent&apos;s technical contact, over a private channel.
        Suspending the agent, or revoking the key here, stops it at once.
      </p>

      {!apiEnabled && (
        <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200">
          The partner API is switched off on this deployment (<code className="font-mono">PARTNER_API_ENABLED</code>{" "}
          is not <code className="font-mono">true</code>). Keys can be created, but every call is refused until
          it is switched on.
        </p>
      )}

      {state.phase === "created" && (
        <div className="space-y-2 rounded-md border border-emerald-300 bg-emerald-50 p-3 dark:border-emerald-900 dark:bg-emerald-950">
          <p className="text-xs font-medium text-emerald-900 dark:text-emerald-200">
            Key created for &ldquo;{state.label}&rdquo;. Copy it now — it is not stored and cannot be shown again.
          </p>
          <code className="block break-all rounded bg-white px-2 py-1.5 font-mono text-xs text-zinc-900 dark:bg-zinc-900 dark:text-zinc-100">
            {state.key}
          </code>
          <button
            type="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(state.key);
                setCopied(true);
              } catch {
                setCopied(false);
              }
            }}
            className="rounded-md border border-emerald-400 px-3 py-1 text-xs font-medium text-emerald-900 dark:border-emerald-800 dark:text-emerald-200"
          >
            {copied ? "Copied" : "Copy key"}
          </button>
        </div>
      )}
      {state.phase === "error" && (
        <p role="alert" className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
          {state.error}
        </p>
      )}

      {keys.length === 0 ? (
        <p className="text-xs text-zinc-500">No API keys yet.</p>
      ) : (
        <table className="w-full text-left text-xs">
          <thead className="text-[10px] uppercase tracking-wider text-zinc-500">
            <tr>
              <th className="py-1 pr-3 font-medium">Label</th>
              <th className="py-1 pr-3 font-medium">Key starts</th>
              <th className="py-1 pr-3 font-medium">Created</th>
              <th className="py-1 pr-3 font-medium">Last used</th>
              <th className="py-1 pr-3 font-medium">Status</th>
              <th className="py-1 font-medium" />
            </tr>
          </thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k.id} className="border-t border-zinc-100 dark:border-zinc-800">
                <td className="py-1.5 pr-3">{k.label}</td>
                <td className="py-1.5 pr-3 font-mono">{k.keyPrefix}…</td>
                <td className="py-1.5 pr-3">{when(k.createdAt)}</td>
                <td className="py-1.5 pr-3">{k.lastUsedAt ? when(k.lastUsedAt) : "Never"}</td>
                <td className="py-1.5 pr-3">
                  {k.revokedAt ? (
                    <span className="text-zinc-500">Revoked {when(k.revokedAt)}</span>
                  ) : (
                    <span className="text-emerald-700 dark:text-emerald-400">Active</span>
                  )}
                </td>
                <td className="py-1.5 text-right">
                  {canManage && !k.revokedAt && (
                    <form
                      action={revokePartnerKey}
                      onSubmit={(e) => {
                        if (!window.confirm(`Revoke the key "${k.label}"? The system using it stops working at once.`)) {
                          e.preventDefault();
                        }
                      }}
                    >
                      <input type="hidden" name="agentId" value={agentId} />
                      <input type="hidden" name="keyId" value={k.id} />
                      <button type="submit" className="text-red-700 hover:underline dark:text-red-400">
                        Revoke
                      </button>
                    </form>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {canManage ? (
        agentApproved ? (
          <form action={formAction} className="flex flex-wrap items-end gap-2" onSubmit={() => setCopied(false)}>
            <input type="hidden" name="agentId" value={agentId} />
            <label className="min-w-[220px] flex-1 text-xs">
              <span className="mb-1 block text-zinc-600 dark:text-zinc-400">Label for a new key</span>
              <input
                name="label"
                required
                maxLength={80}
                placeholder="e.g. Client app — production"
                className="w-full rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-950"
              />
            </label>
            <CreateButton />
            {active.length > 0 && (
              <span className="basis-full text-[10px] text-zinc-500">
                {active.length} active key{active.length === 1 ? "" : "s"}. To replace a key, create the new one,
                have the agent switch to it, then revoke the old one.
              </span>
            )}
          </form>
        ) : (
          <p className="text-xs text-zinc-500">Approve the agent before creating an API key.</p>
        )
      ) : (
        <p className="text-xs text-zinc-500">Only an admin can create or revoke API keys.</p>
      )}
    </div>
  );
}

function CreateButton() {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      className="rounded-md bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-60 dark:bg-zinc-100 dark:text-zinc-900"
    >
      {pending ? "Creating…" : "Create API key"}
    </button>
  );
}
