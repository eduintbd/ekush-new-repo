// Small parsers for partner request input. Each either returns a clean value
// or throws a PartnerError naming the field, so every route refuses bad input
// the same way.

import type { NextRequest } from "next/server";
import { PartnerError } from "@/lib/partner/http";

export function optionalFundCode(req: NextRequest): string | undefined {
  const v = (req.nextUrl.searchParams.get("fundCode") ?? "").trim().toUpperCase();
  if (!v) return undefined;
  if (!/^[A-Z0-9]{2,12}$/.test(v)) {
    throw new PartnerError(400, "invalid_request", "fundCode is not a valid fund code.", { field: "fundCode" });
  }
  return v;
}

/** `from` / `to` as YYYY-MM-DD, inclusive. Either may be omitted. */
export function dateRange(req: NextRequest): { from: Date | null; to: Date | null } {
  const read = (name: string, endOfDay: boolean): Date | null => {
    const raw = (req.nextUrl.searchParams.get(name) ?? "").trim();
    if (!raw) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      throw new PartnerError(400, "invalid_request", `${name} must be a date as YYYY-MM-DD.`, { field: name });
    }
    const d = new Date(`${raw}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`);
    if (Number.isNaN(d.getTime())) {
      throw new PartnerError(400, "invalid_request", `${name} is not a real date.`, { field: name });
    }
    return d;
  };
  const from = read("from", false);
  const to = read("to", true);
  if (from && to && from > to) {
    throw new PartnerError(400, "invalid_request", "from must not be after to.", { field: "from" });
  }
  return { from, to };
}

export function inRange(value: Date | null | undefined, range: { from: Date | null; to: Date | null }): boolean {
  if (!range.from && !range.to) return true;
  if (!value) return false;
  const t = new Date(value).getTime();
  if (range.from && t < range.from.getTime()) return false;
  if (range.to && t > range.to.getTime()) return false;
  return true;
}

export function str(body: Record<string, unknown>, key: string): string {
  const v = body[key];
  return typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
}

export function positiveNumber(body: Record<string, unknown>, key: string, label: string): number {
  const v = body[key];
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) {
    throw new PartnerError(400, "invalid_request", `${label} must be a number greater than zero.`, { field: key });
  }
  return n;
}

export function documentsOf(body: Record<string, unknown>): Record<string, unknown> {
  const d = body.documents;
  return d && typeof d === "object" && !Array.isArray(d) ? (d as Record<string, unknown>) : {};
}

/** An id from the URL: letters, digits, dash and underscore only. */
export function pathId(raw: unknown, what: string): string {
  const v = String(raw ?? "").trim();
  if (!/^[\w-]{1,80}$/.test(v)) {
    throw new PartnerError(404, "not_found", `${what} not found.`);
  }
  return v;
}
