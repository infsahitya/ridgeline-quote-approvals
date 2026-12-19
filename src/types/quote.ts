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
  lines: z.array(draftLineSchema).min(1),
  note: z.string().optional(),
});

// The application record shapes below are provisional: the pricing and approval work will extend them.

export const processedQuoteSchema = z.strictObject({
  id,
  draft: draftQuoteSchema,
  status: z.enum(["received", "needs_specialist", "pending_approval", "approved", "rejected", "finalized"]),
  receivedAt: isoDateTime,
  updatedAt: isoDateTime,
});

export const approvalRequestSchema = z.strictObject({
  id,
  quoteId: id,
  approverId: id,
  status: z.enum(["pending", "approved", "rejected"]),
  createdAt: isoDateTime,
  decidedAt: isoDateTime.nullable(),
});

export const auditEntrySchema = z.strictObject({
  id,
  actorId: id,
  action: z.string().min(1),
  entityType: z.enum(["quote", "approval_request", "finalized_quote"]),
  entityId: id,
  at: isoDateTime,
  changes: z.array(z.strictObject({ field: z.string().min(1), before: z.json(), after: z.json() })),
});

export const finalizedQuoteSchema = z.strictObject({
  id,
  quoteId: id,
  finalizedBy: id,
  finalizedAt: isoDateTime,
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
});

export type DraftQuote = z.infer<typeof draftQuoteSchema>;
export type ProcessedQuote = z.infer<typeof processedQuoteSchema>;
export type ApprovalRequest = z.infer<typeof approvalRequestSchema>;
export type AuditEntry = z.infer<typeof auditEntrySchema>;
export type FinalizedQuote = z.infer<typeof finalizedQuoteSchema>;
