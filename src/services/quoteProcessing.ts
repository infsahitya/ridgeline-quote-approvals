import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { DateTime } from "luxon";
import type { Clock } from "../config.js";
import type { ApplicationStore } from "../repositories/applicationStore.js";
import type { ReferenceRepository } from "../repositories/referenceRepository.js";
import { draftFileSchema, type AuditEntry, type DraftQuote, type ProcessedQuote, type RoutingResult } from "../types/quote.js";
import { routeQuote } from "./approvalRouting.js";
import { recordAudit } from "./auditService.js";
import { assessQuote, loadBusinessRules } from "./businessRules.js";
import { checkDuplicate } from "./duplicateDetection.js";
import { fetchStock, type StockClientOptions, type StockLookup } from "./stockClient.js";

export interface ProcessingDeps {
  store: ApplicationStore;
  reference: ReferenceRepository;
  rulesFile: string;
  now: Clock;
  stock: StockClientOptions;
}

const SYSTEM = { type: "system", id: "quote-pipeline" } as const;
const iso = (now: Clock) => now().toISO() ?? "";
const millis = (draft: DraftQuote) => DateTime.fromISO(draft.created_at).toMillis();

/** Returns one result per draft, in input order. Throws before storing anything if the input is invalid. */
export async function processDrafts(
  input: unknown,
  deps: ProcessingDeps,
): Promise<{ results: RoutingResult[]; ignoredChanges: string[] }> {
  const { store, reference } = deps;
  const { drafts } = draftFileSchema.parse(input);
  const { duplicateWindowHours } = loadBusinessRules(deps.rulesFile);

  const unprocessed = drafts.filter((d) => !store.quotes.findById(d.draft_id));
  const unknown = unprocessed.filter((d) => !reference.findCustomer(d.customer_id));
  if (unknown.length > 0) {
    throw new Error(`Unknown customer: ${unknown.map((d) => `${d.customer_id} (${d.draft_id})`).join(", ")}`);
  }
  // One batch for all drafts. Duplicates add no calls: their parts are already in it.
  const stockLookups = await fetchStock(
    unprocessed.flatMap((d) => d.lines.map((l) => l.part_number)),
    deps.stock,
  );

  const ignoredChanges: string[] = [];
  // Oldest first, so the original is stored before its duplicate whatever the file order.
  for (const draft of [...drafts].sort((a, b) => millis(a) - millis(b))) {
    let quote = store.quotes.findById(draft.draft_id);
    if (!quote) {
      quote = store.quotes.insert(buildQuote(draft, duplicateWindowHours, stockLookups, deps));
    } else if (!isDeepStrictEqual(draft, quote.draft)) {
      ignoredChanges.push(draft.draft_id);
      recordIgnoredChange(draft, quote, deps);
    }
    // Also runs for stored quotes: it completes a run that stopped after the quote was written.
    recordInitialActions(quote, deps);
  }
  return { results: drafts.map((d) => store.quotes.findById(d.draft_id)!.routingResult), ignoredChanges };
}

function buildQuote(
  draft: DraftQuote,
  windowHours: number,
  stockLookups: ReadonlyMap<string, StockLookup>,
  { store, reference, rulesFile, now }: ProcessingDeps,
): ProcessedQuote {
  // shortcut: created_at stands in for the receipt time, so an original that arrives in a later run than
  // its resubmission is not matched; use a real receipt time once drafts come in through an API.
  const receivedAt = draft.created_at;
  const base = { id: draft.draft_id, draft, receivedAt, updatedAt: iso(now) };

  const duplicate = checkDuplicate(draft, store.quotes.list(), { windowHours, receivedAt });
  if (duplicate.kind === "duplicate") {
    const match = store.quotes.findById(duplicate.originalDraftId);
    return {
      ...base,
      status: "closed_duplicate",
      assessment: null,
      routingResult: {
        draft_id: draft.draft_id,
        status: "duplicate",
        net_total: null,
        effective_discount_pct: null,
        approver_id: null,
        specialist_review_flags: [],
        // A duplicate of a duplicate points at the quote that is really being handled.
        duplicate_of: match?.routingResult.duplicate_of ?? duplicate.originalDraftId,
      },
    };
  }

  const assessment = assessQuote(draft, reference, { rulesFile, now, stockLookups });
  const { totals } = assessment.pricing;
  const routing = routeQuote(
    {
      customerId: draft.customer_id,
      preparedBy: draft.prepared_by,
      totals,
      flags: assessment.flags,
      rules: assessment.rules,
    },
    reference,
    now(),
  );
  const customer = reference.findCustomer(draft.customer_id);
  return {
    ...base,
    status: "needs_specialist",
    // Turns each Decimal into an exact string.
    assessment: JSON.parse(JSON.stringify({ customer, ...assessment, routing })),
    routingResult: {
      draft_id: draft.draft_id,
      // With no totals the tier is unknown: the specialist has to fix the quote first, and a flag says so.
      status: routing.management ? "approver_required" : "specialist_only",
      net_total: totals && totals.netTotal.toDecimalPlaces(2).toNumber(),
      effective_discount_pct: totals && totals.effectiveDiscountPct.toDecimalPlaces(2).toNumber(),
      approver_id: routing.management?.resolvedApproverId ?? null,
      specialist_review_flags: routing.exceptions.map(({ line, message }) => ({ line, reason: message })),
      duplicate_of: null,
    },
  };
}

/** Creates the approval request and audit entries if they are missing. Never touches existing ones. */
function recordInitialActions({ id, routingResult, assessment }: ProcessedQuote, { store, now }: ProcessingDeps) {
  const audit = (action: string, entry: Pick<AuditEntry, "statusBefore" | "statusAfter" | "reasons">) =>
    recordAudit(store.auditLog, { id: `${id}:${action}`, actor: SYSTEM, at: iso(now), action, draftId: id, changes: [], ...entry });

  audit("quote.received", { statusBefore: null, statusAfter: "received", reasons: [] });
  if (routingResult.status === "duplicate") {
    audit("quote.marked_duplicate", {
      statusBefore: "received",
      statusAfter: "closed_duplicate",
      reasons: [`Same RFQ and lines as ${routingResult.duplicate_of}`],
    });
    return;
  }

  const { routing } = assessment as unknown as { routing: ReturnType<typeof routeQuote> };
  audit("quote.routed", {
    statusBefore: "received",
    statusAfter: "needs_specialist",
    reasons: [`Policy ${routing.policyVersion}`, ...routing.reasons, ...routing.exceptions.map((e) => e.message)],
  });
  const requestId = `${id}:specialist`;
  if (!store.approvalRequests.findById(requestId)) {
    store.approvalRequests.insert({
      id: requestId,
      quoteId: id,
      stage: "specialist",
      approverId: routing.specialist.resolvedApproverId,
      status: "pending",
      createdAt: iso(now),
      decidedAt: null,
    });
  }
  audit("approval_request.created", {
    statusBefore: "needs_specialist",
    statusAfter: "needs_specialist",
    reasons: [`Specialist sign-off requested from ${routing.specialist.resolvedApproverId ?? "nobody (unresolved)"}`],
  });
}

function recordIgnoredChange(draft: DraftQuote, stored: ProcessedQuote, { store, now }: ProcessingDeps) {
  const action = "quote.resubmission_ignored";
  const fields = [...new Set([...Object.keys(stored.draft), ...Object.keys(draft)])] as (keyof DraftQuote)[];
  // The content hash records each distinct version once, not once per rerun.
  const hash = createHash("sha256").update(JSON.stringify(draft)).digest("hex").slice(0, 16);
  recordAudit(store.auditLog, {
    id: `${draft.draft_id}:${action}:${hash}`,
    actor: SYSTEM,
    at: iso(now),
    action,
    draftId: draft.draft_id,
    statusBefore: stored.status,
    statusAfter: stored.status,
    reasons: ["Draft ID already processed; the stored quote was kept"],
    changes: fields
      .filter((f) => !isDeepStrictEqual(stored.draft[f], draft[f]))
      .map((field) => ({ field, before: stored.draft[field] ?? null, after: draft[field] ?? null })),
  });
}
