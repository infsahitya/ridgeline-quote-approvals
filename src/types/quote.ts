import { z } from "zod";
import { id, isoDateTime, money } from "./common.js";

export const draftLineSchema = z.strictObject({
  line: z.number().int().positive(),
  part_number: id,
  description: z.string(),
  quantity: z.number().int().positive(),
  unit: z.string().min(1),
  extraction_confidence: z.number().min(0).max(1),
});

/** A draft quote as produced by the extraction team (data/draft_quotes.json). */
export const draftQuoteSchema = z.strictObject({
  draft_id: id,
  rfq_id: id,
  customer_id: id,
  created_at: isoDateTime,
  prepared_by: id,
  proposed_discount_pct: z.number().min(0).max(100),
  lines: z
    .array(draftLineSchema)
    .min(1)
    .refine((lines) => new Set(lines.map((l) => l.line)).size === lines.length, "line numbers must be unique"),
  note: z.string().optional(),
});

/** The whole input file. */
export const draftFileSchema = z.object({ drafts: z.array(draftQuoteSchema) });

/** One entry of outputs/routing_results.json. These statuses are the external contract, not the workflow state. */
export const routingResultSchema = z.strictObject({
  draft_id: id,
  status: z.enum(["specialist_only", "approver_required", "duplicate"]),
  net_total: z.number().nullable(),
  effective_discount_pct: z.number().nullable(),
  approver_id: id.nullable(),
  specialist_review_flags: z.array(z.strictObject({ line: z.number().int().positive().nullable(), reason: z.string() })),
  duplicate_of: id.nullable(),
});

/** Internal workflow state. */
export const workflowStatusSchema = z.enum([
  "received",
  "needs_specialist",
  "pending_approval",
  "approved",
  "rejected",
  "finalized",
  "closed_duplicate",
]);

/** confirm and backorder can resolve a flag; the rest need quote editing, so they leave it open. */
export const reviewDecisionSchema = z.enum(["confirm", "backorder", "substitute", "remove", "change_price"]);

export const reviewSchema = z.strictObject({
  flagId: z.string().min(1),
  decision: reviewDecisionSchema,
  comment: z.string().min(1),
  resolved: z.boolean(),
  reviewerId: id,
  at: isoDateTime,
});

export const processedQuoteSchema = z.strictObject({
  /** The draft ID, which is what makes reprocessing idempotent. */
  id,
  draft: draftQuoteSchema,
  status: workflowStatusSchema,
  routingResult: routingResultSchema,
  /** Pricing, stock and routing as calculated, at full precision (amounts are strings). null for a duplicate. */
  assessment: z.json(),
  /** Every specialist decision in order; the latest one per flag counts. */
  reviews: z.array(reviewSchema).default([]),
  receivedAt: isoDateTime,
  updatedAt: isoDateTime,
});

export const approvalRequestSchema = z.strictObject({
  id,
  quoteId: id,
  stage: z.enum(["specialist", "management"]),
  /** null when nobody could be resolved. */
  approverId: id.nullable(),
  status: z.enum(["pending", "approved", "rejected"]),
  createdAt: isoDateTime,
  decidedAt: isoDateTime.nullable(),
  comment: z.string().optional(),
});

export const auditEntrySchema = z.strictObject({
  id,
  actor: z.strictObject({ type: z.enum(["system", "human"]), id }),
  at: isoDateTime,
  action: z.string().min(1),
  draftId: id,
  statusBefore: workflowStatusSchema.nullable(),
  statusAfter: workflowStatusSchema,
  reasons: z.array(z.string()),
  changes: z.array(z.strictObject({ field: z.string().min(1), before: z.json(), after: z.json() })),
});

export const finalizedQuoteSchema = z.strictObject({
  id,
  quoteId: id,
  rfqId: id,
  customerId: id,
  policyVersion: z.string().min(1),
  finalizedBy: id,
  finalizedAt: isoDateTime,
  effectiveDiscountPct: z.number(),
  netTotal: money,
  listTotal: money,
  lines: z.array(
    z.strictObject({
      line: z.number().int().positive(),
      partNumber: id,
      quantity: z.number().int().positive(),
      unitPrice: money,
      netAmount: money,
    }),
  ),
  approvals: z.array(approvalRequestSchema),
  reviews: z.array(reviewSchema),
});

export type DraftQuote = z.infer<typeof draftQuoteSchema>;
export type RoutingResult = z.infer<typeof routingResultSchema>;
export type ProcessedQuote = z.infer<typeof processedQuoteSchema>;
export type ReviewDecision = z.infer<typeof reviewDecisionSchema>;
export type WorkflowStatus = z.infer<typeof workflowStatusSchema>;
export type ApprovalRequest = z.infer<typeof approvalRequestSchema>;
export type AuditEntry = z.infer<typeof auditEntrySchema>;
export type FinalizedQuote = z.infer<typeof finalizedQuoteSchema>;
