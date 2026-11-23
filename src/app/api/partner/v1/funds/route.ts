// GET /v1/funds — the funds on offer, each with its latest published NAV.

import { partnerRoute, ok } from "@/lib/partner/http";
import { listFunds } from "@/lib/partner/reads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";

export const GET = partnerRoute(async () => ok({ funds: await listFunds() }));
