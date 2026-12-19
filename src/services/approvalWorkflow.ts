import { Decimal } from "decimal.js";
import type { z } from "zod";
import { BUSINESS_TIME_ZONE } from "../config.js";
import { AppError } from "../errors.js";
import type { approveRequestSchema, rejectRequestSchema, reviewRequestSchema } from "../types/api.js";
import type { ApprovalRequest, AuditEntry, ProcessedQuote, ReviewDecision, WorkflowStatus } from "../types/quote.js";
import type { Approver } from "../types/reference.js";
import { resolveApprover, type Routing } from "./approvalRouting.js";
import { recordAudit } from "./auditService.js";
import { processDrafts, type ProcessingDeps } from "./quoteProcessing.js";

// shortcut: one decision writes several JSON files. The quote status is written last, so a crash part way
// can be retried, but it is not a transaction; move to a database before running more than one process.

const TRANSITIONS: Record<WorkflowStatus, readonly WorkflowStatus[]> = {
  received: ["needs_specialist", "closed_duplicate"],
  needs_specialist: ["pending_approval", "approved", "rejected"],
  pending_approval: ["approved", "rejected"],
  approved: ["finalized"],
  rejected: [],
  finalized: [],
  closed_duplicate: [],
};

/** The statuses that wait for a person, and whose turn each one is. */
const STAGE_OF: Partial<Record<WorkflowStatus, ApprovalRequest["stage"]>> = {
  needs_specialist: "specialist",
  pending_approval: "management",
};

type FlagCode = Routing["exceptions"][number]["code"];

/** Which decisions close each kind of flag. An empty list can only be fixed by editing, or rejected. */
const RESOLVED_BY: Record<FlagCode, readonly ReviewDecision[]> = {
  low_extraction_confidence: ["confirm"],
  expired_contract: ["confirm"],
  stale_reference_export: ["confirm"],
  stale_stock: ["confirm"],
  stock_unavailable: ["confirm", "backorder"],
  out_of_stock: ["backorder"],
  part_not_found: ["backorder"],
  missing_price: [],
  approval_tier_undetermined: [],
  unresolved_approver: [],
};

/** The parts of the stored assessment used here. Amounts are exact decimal strings. */
interface StoredAssessment {
  routing: Routing;
  pricing: {
    lines: { line: number; partNumber: string; quantity: number; unitPrice: string; netAmount: string }[];
    totals: { netTotal: string; listTotal: string };
  };
}

const stored = (quote: ProcessedQuote) => quote.assessment as unknown as StoredAssessment | null;

export function flagsOf(quote: ProcessedQuote) {
  return (stored(quote)?.routing.exceptions ?? []).map(({ code, line, message }) => {
    const id = `${code}:${line ?? "quote"}`;
    const review = quote.reviews.findLast((r) => r.flagId === id) ?? null;
    return { id, code, line, message, resolved: review?.resolved ?? false, review };
  });
}

function findQuote(quoteId: string, { store }: ProcessingDeps): ProcessedQuote {
  const quote = store.quotes.findById(quoteId);
  if (!quote) throw new AppError(404, "quote_not_found", `No quote ${quoteId}`);
  return quote;
}

export function listQuotes({ store }: ProcessingDeps) {
  return store.quotes.list().map(({ id, status, draft, routingResult, updatedAt }) => ({
    id,
    status,
    rfqId: draft.rfq_id,
    customerId: draft.customer_id,
    routingResult,
    updatedAt,
  }));
}

export function getQuote(quoteId: string, deps: ProcessingDeps) {
  const quote = findQuote(quoteId, deps);
  return {
    ...quote,
    flags: flagsOf(quote),
    approvalRequests: deps.store.approvalRequests.list().filter((r) => r.quoteId === quoteId),
    finalizedQuote: deps.store.finalizedQuotes.findById(quoteId) ?? null,
  };
}

export function getAuditTrail(quoteId: string, deps: ProcessingDeps) {
  findQuote(quoteId, deps);
  return deps.store.auditLog.list().filter((e) => e.draftId === quoteId);
}

export function submitDrafts(input: unknown, user: Approver, deps: ProcessingDeps) {
  if (user.role !== "quote_specialist") {
    throw new AppError(403, "forbidden", "Only a quote specialist can submit drafts");
  }
  return processDrafts(input, deps);
}

/** The gate for every decision: the quote is waiting at a stage, and this user is the one assigned to it. */
function openStage(quoteId: string, user: Approver, deps: ProcessingDeps, only?: ApprovalRequest["stage"]) {
  const quote = findQuote(quoteId, deps);
  if (quote.status === "closed_duplicate") {
    const original = quote.routingResult.duplicate_of;
    throw new AppError(409, "duplicate_quote", `${quoteId} is a duplicate of ${original} and cannot be decided`);
  }
  const stage = STAGE_OF[quote.status];
  if (!stage) throw new AppError(409, "quote_completed", `${quoteId} is already ${quote.status}`);
  if (only && stage !== only) throw new AppError(409, "wrong_stage", `${quoteId} is past the ${only} stage`);
  const request = deps.store.approvalRequests.findById(`${quoteId}:${stage}`);
  if (!request) throw new Error(`Missing ${stage} request for ${quoteId}`);
  const roleFits = (user.role === "quote_specialist") === (stage === "specialist");
  if (!roleFits || request.approverId !== user.approver_id) {
    const assignee = request.approverId ?? "nobody (unresolved)";
    throw new AppError(403, "not_assigned", `The ${stage} stage of ${quoteId} is assigned to ${assignee}`);
  }
  return { quote, stage, request };
}

const timestamp = ({ now }: ProcessingDeps) => now().toISO() ?? "";

function moveTo(quote: ProcessedQuote, status: WorkflowStatus, deps: ProcessingDeps): ProcessedQuote {
  if (!TRANSITIONS[quote.status].includes(status)) throw new Error(`Illegal transition: ${quote.status} -> ${status}`);
  return { ...quote, status, updatedAt: timestamp(deps) };
}

function audit(
  deps: ProcessingDeps,
  user: Approver,
  quoteId: string,
  entry: Pick<AuditEntry, "action" | "statusBefore" | "statusAfter" | "reasons" | "changes"> & { id?: string },
) {
  const actor = { type: "human" as const, id: user.approver_id };
  recordAudit(deps.store.auditLog, { actor, at: timestamp(deps), draftId: quoteId, ...entry });
}

const requestChange = (request: ApprovalRequest, after: ApprovalRequest["status"]) => [
  { field: `approvalRequests.${request.id}.status`, before: request.status, after },
];

export function reviewFlag(
  quoteId: string,
  { flagId, decision, comment }: z.infer<typeof reviewRequestSchema>,
  user: Approver,
  deps: ProcessingDeps,
) {
  const { quote } = openStage(quoteId, user, deps, "specialist");
  const flag = flagsOf(quote).find((f) => f.id === flagId);
  if (!flag) throw new AppError(404, "flag_not_found", `${quoteId} has no flag ${flagId}`);

  const resolved = RESOLVED_BY[flag.code].includes(decision);
  if (!resolved && (decision === "confirm" || decision === "backorder")) {
    throw new AppError(422, "decision_not_allowed", `"${decision}" cannot resolve ${flag.code}`, {
      resolvedBy: RESOLVED_BY[flag.code],
    });
  }
  const review = { flagId, decision, comment, resolved, reviewerId: user.approver_id, at: timestamp(deps) };
  audit(deps, user, quoteId, {
    action: "review.recorded",
    statusBefore: quote.status,
    statusAfter: quote.status,
    reasons: [comment],
    changes: [{ field: `reviews.${flagId}`, before: flag.review?.decision ?? null, after: decision }],
  });
  deps.store.quotes.replace({ ...quote, reviews: [...quote.reviews, review], updatedAt: review.at });
  return getQuote(quoteId, deps);
}

/** Who signs after the specialist, checked again against today's out-of-office dates. null: nobody has to. */
function managementApprover(quote: ProcessedQuote, deps: ProcessingDeps): string | null {
  const planned = stored(quote)?.routing.management;
  if (!planned) return null;
  const original = planned.originalApproverId ? deps.reference.findApprover(planned.originalApproverId) : undefined;
  const today = deps.now().setZone(BUSINESS_TIME_ZONE).toISODate() ?? "";
  const { resolvedApproverId, unresolvedReason } = resolveApprover(planned.requiredRole, original, deps.reference, today);
  if (!resolvedApproverId) throw new AppError(409, "unresolved_approver", unresolvedReason ?? "No approver");
  return resolvedApproverId;
}

export function approveQuote(
  quoteId: string,
  { comment }: z.infer<typeof approveRequestSchema>,
  user: Approver,
  deps: ProcessingDeps,
) {
  const { quote, stage, request } = openStage(quoteId, user, deps);
  const open = flagsOf(quote).filter((f) => !f.resolved);
  if (open.length > 0) {
    throw new AppError(409, "unresolved_flags", "Resolve every review flag before approving", { flags: open });
  }
  // Only the specialist's sign-off can hand the quote on. Resolved before anything is written.
  const nextApprover = stage === "specialist" ? managementApprover(quote, deps) : null;
  const requests = deps.store.approvalRequests;

  requests.replace({ ...request, status: "approved", decidedAt: timestamp(deps), ...(comment && { comment }) });
  const next = moveTo(quote, nextApprover ? "pending_approval" : "approved", deps);
  const action = stage === "specialist" ? "quote.specialist_signed_off" : "quote.management_approved";
  audit(deps, user, quoteId, {
    id: `${quoteId}:${action}`,
    action,
    statusBefore: quote.status,
    statusAfter: next.status,
    reasons: comment ? [comment] : [],
    changes: requestChange(request, "approved"),
  });

  if (nextApprover) {
    const requestId = `${quoteId}:management`;
    if (!requests.findById(requestId)) {
      requests.insert({
        id: requestId,
        quoteId,
        stage: "management",
        approverId: nextApprover,
        status: "pending",
        createdAt: timestamp(deps),
        decidedAt: null,
      });
    }
    audit(deps, user, quoteId, {
      id: `${requestId}:created`,
      action: "approval_request.created",
      statusBefore: next.status,
      statusAfter: next.status,
      reasons: [`Management approval requested from ${nextApprover}`],
      changes: [],
    });
    deps.store.quotes.replace(next);
  } else {
    finalize(next, user, deps);
  }
  return getQuote(quoteId, deps);
}

/** Snapshots an approved quote, after checking that every required approval really is recorded. */
function finalize(approved: ProcessedQuote, user: Approver, deps: ProcessingDeps) {
  const { routing, pricing } = stored(approved)!;
  const approvals = (routing.management ? ["specialist", "management"] : ["specialist"]).map((stage) => {
    const request = deps.store.approvalRequests.findById(`${approved.id}:${stage}`);
    if (request?.status !== "approved") throw new Error(`${approved.id}: ${stage} approval is not recorded`);
    return request;
  });
  const finalized = moveTo(approved, "finalized", deps);
  const money = (amount: string) => new Decimal(amount).toFixed(2);

  if (!deps.store.finalizedQuotes.findById(approved.id)) {
    deps.store.finalizedQuotes.insert({
      id: approved.id,
      quoteId: approved.id,
      rfqId: approved.draft.rfq_id,
      customerId: approved.draft.customer_id,
      policyVersion: routing.policyVersion,
      finalizedBy: user.approver_id,
      finalizedAt: finalized.updatedAt,
      effectiveDiscountPct: approved.routingResult.effective_discount_pct!,
      netTotal: money(pricing.totals.netTotal),
      listTotal: money(pricing.totals.listTotal),
      lines: pricing.lines.map((l) => ({
        line: l.line,
        partNumber: l.partNumber,
        quantity: l.quantity,
        unitPrice: money(l.unitPrice),
        netAmount: money(l.netAmount),
      })),
      approvals,
      reviews: approved.reviews,
    });
  }
  audit(deps, user, approved.id, {
    id: `${approved.id}:quote.finalized`,
    action: "quote.finalized",
    statusBefore: approved.status,
    statusAfter: finalized.status,
    reasons: ["All required approvals are recorded"],
    changes: [],
  });
  deps.store.quotes.replace(finalized);
}

export function rejectQuote(
  quoteId: string,
  { comment }: z.infer<typeof rejectRequestSchema>,
  user: Approver,
  deps: ProcessingDeps,
) {
  const { quote, request } = openStage(quoteId, user, deps);
  const rejected = moveTo(quote, "rejected", deps);
  deps.store.approvalRequests.replace({ ...request, status: "rejected", decidedAt: rejected.updatedAt, comment });
  audit(deps, user, quoteId, {
    id: `${quoteId}:quote.rejected`,
    action: "quote.rejected",
    statusBefore: quote.status,
    statusAfter: rejected.status,
    reasons: [comment],
    changes: requestChange(request, "rejected"),
  });
  deps.store.quotes.replace(rejected);
  return getQuote(quoteId, deps);
}
