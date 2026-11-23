// Whole-unit rule for orders — same as the portal's lib/utils roundUnits and
// its sell route. Pure, so the Sell Fund screen and lib/agent-sell.ts share it.

// 6448.57 -> 6449. With a max, rounding up can never ask for more than is held
// (100.6 -> 100, not 101).
export function roundUnits(units: number, max?: number): number {
  const n = Number(units);
  if (!Number.isFinite(n)) return 0;
  const rounded = Math.round(n);
  if (max != null && rounded > max + 1e-6) return Math.floor(max + 1e-6);
  return rounded;
}

/** Whole units to place for a request against a sellable balance. */
export function unitsForRequest(requested: number, sellable: number): number {
  return roundUnits(requested, requested > sellable + 0.5 ? undefined : sellable);
}
