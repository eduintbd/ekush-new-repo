// /v1/investors/{code}/bank-accounts
//
// GET   the investor's bank accounts and whether each is approved.
// POST  add one. It goes to the office as PENDING_APPROVAL, and a SIP can
//       debit it only once approved. Same rules as the agent's Start SIP
//       screen (lib/agent-sip.ts addInvestorBank): an NID scan is mandatory so
//       the office can match the account name, at most two accounts, and only
//       one awaiting approval at a time.

import { partnerRoute, readJson, ok, PartnerError } from "@/lib/partner/http";
import { withIdempotency } from "@/lib/partner/idempotency";
import { getPartnerScope, investorInScope } from "@/lib/partner/scope";
import { documentsOf, str } from "@/lib/partner/params";
import { fileRefOf, finalizeRef, requireFileRef } from "@/lib/partner/uploads";
import { getBankAccounts } from "@/lib/portal-investor";
import { addInvestorBank } from "@/lib/agent-sip";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "hnd1";
export const maxDuration = 60;

export const GET = partnerRoute<{ code: string }>(async (_req, ctx, params) => {
  const inv = investorInScope(await getPartnerScope(ctx), params.code);
  const accounts = await getBankAccounts(inv.investorId);
  return ok({
    investorCode: inv.investorCode,
    bankAccounts: accounts.map((b) => ({
      bankAccountId: b.id,
      bankName: b.bankName,
      branchName: b.branchName,
      accountNumber: b.accountNumber,
      routingNumber: b.routingNumber,
      isPrimary: b.isPrimary,
      // ACTIVE | PENDING_APPROVAL | REJECTED
      status: b.status,
    })),
  });
});

export const POST = partnerRoute<{ code: string }>(async (req, ctx, params) => {
  const body = await readJson(req);
  const scope = await getPartnerScope(ctx);
  const inv = investorInScope(scope, params.code);
  if (!scope.linked.has(inv.investorCode)) {
    throw new PartnerError(
      409,
      "investor_not_sip_eligible",
      `${inv.investorCode} has no completed purchase through this agent yet. A bank account for SIP can be added after the first purchase is completed.`,
    );
  }

  const bankName = str(body, "bankName");
  const accountNumber = str(body, "accountNumber");
  if (!bankName || !accountNumber) {
    throw new PartnerError(400, "validation_failed", "bankName and accountNumber are required.");
  }
  const docs = documentsOf(body);
  const nidRef = requireFileRef(docs.nidImage, "nidImage", "The investor's NID scan");
  const chequeRef = fileRefOf(docs.chequeLeaf);

  return withIdempotency(req, ctx, "BANK", { code: inv.investorCode, body }, async () => {
    // Uploads before the insert — a rejected file aborts with nothing written.
    const nid = await finalizeRef(nidRef, "NID scan", { investorId: inv.investorId, docType: "NID_FRONT" });
    const cheque = chequeRef
      ? await finalizeRef(chequeRef, "Cheque leaf", { investorId: inv.investorId, docType: "CHEQUE_LEAF_PHOTO" })
      : null;

    const { bankAccountId } = await addInvestorBank(
      {
        investorCode: inv.investorCode,
        bankName,
        accountNumber,
        branchName: str(body, "branchName") || null,
        routingNumber: str(body, "routingNumber") || null,
        nidImageUrl: nid.filePath,
        chequeLeafUrl: cheque?.filePath ?? null,
        agentCode: ctx.agentCode,
      },
      scope.linked,
    );
    return {
      status: 201,
      body: {
        ok: true,
        bankAccountId,
        status: "PENDING_APPROVAL",
        message: "Bank account submitted. The Ekush office must approve it before a SIP can debit it.",
      },
      resourceId: bankAccountId,
      investorCode: inv.investorCode,
    };
  });
});
