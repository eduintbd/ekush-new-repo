// How an agent is named on the portal's approval queue.
//
// An agent has no row in public.users, so an order they raise cannot carry
// them as its maker. Instead the queue note ends with this tag, and the
// portal's Approvals card reads it back to show who the request came through
// (apps/portal .../api/admin/approvals/route.ts parses `[Sales agent …]`).
//
// The name is included because the people approving know agents by name, not
// by code: "[Sales agent F00000 - Fintra Securities]". Keep the leading
// "[Sales agent <code>" exactly — the code is the first token after it.

export function agentTag(agentCode: string, agentName?: string | null): string {
  // Brackets would end the tag early; anything else is display text.
  const name = (agentName ?? "").replace(/[\[\]\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  return name ? `[Sales agent ${agentCode} - ${name}]` : `[Sales agent ${agentCode}]`;
}
