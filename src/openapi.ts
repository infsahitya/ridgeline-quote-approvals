import { z } from "zod";
import { approveRequestSchema, rejectRequestSchema, reviewRequestSchema } from "./types/api.js";
import { draftFileSchema } from "./types/quote.js";

// Request bodies come from the same Zod schemas that validate them, so the two cannot drift.
const requestBody = (schema: z.ZodType, example: unknown, required = true) => ({
  required,
  content: { "application/json": { schema: z.toJSONSchema(schema, { io: "input" }), example } },
});

const quoteId = { name: "id", in: "path", required: true, schema: { type: "string" }, example: "DQ-24101" };

const errors: Record<number, string> = {
  400: "Invalid request body",
  401: "Missing or unknown X-User-ID",
  403: "Not allowed for this user",
  404: "Quote or flag not found",
  409: "Not allowed in the quote's current state (duplicate, completed, wrong stage, unresolved flags or approver, opposite decision already recorded)",
  422: "Valid shape, but cannot be applied",
};

function operation(summary: string, codes: number[], extra: object = {}) {
  const failures = [401, ...codes].map((code) => [code, { description: errors[code] }]);
  return { summary, responses: { 200: { description: "OK" }, ...Object.fromEntries(failures) }, ...extra };
}

const onQuote = (summary: string, codes: number[], extra: object = {}) =>
  operation(summary, [404, ...codes], { parameters: [quoteId], ...extra });

export const openApiDocument = {
  openapi: "3.1.0",
  info: {
    title: "Ridgeline Quote Approvals",
    version: "0.1.0",
    description:
      "Authenticate with the Authorize button: enter an approver ID from the directory, such as S01 or U04. " +
      "Assessment authentication only. Workflow: needs_specialist -> pending_approval (if management approval " +
      "is required) -> approved -> finalized, or rejected.",
  },
  components: { securitySchemes: { userId: { type: "apiKey", in: "header", name: "X-User-ID" } } },
  security: [{ userId: [] }],
  paths: {
    "/health": { get: { summary: "Service health", security: [], responses: { 200: { description: "OK" } } } },
    "/quotes/process": {
      post: operation("Process draft quotes (quote specialists). Idempotent by draft ID", [400, 403, 422], {
        requestBody: requestBody(draftFileSchema, {
          drafts: [
            {
              draft_id: "DQ-90001",
              rfq_id: "RFQ-9001",
              customer_id: "C1002",
              created_at: "2026-10-12T09:00:00-05:00",
              prepared_by: "S01",
              proposed_discount_pct: 8,
              lines: [
                {
                  line: 1,
                  part_number: "RL104165",
                  description: "Deep groove ball bearing 6205-2RS",
                  quantity: 10,
                  unit: "EA",
                  extraction_confidence: 0.97,
                },
              ],
            },
          ],
        }),
      }),
    },
    "/quotes": { get: operation("List quotes", []) },
    "/quotes/{id}": {
      get: onQuote("Quote with flags, approval requests and finalized snapshot", []),
      patch: {
        summary: "Edit a quote (not implemented)",
        parameters: [quoteId],
        responses: { 401: { description: errors[401] }, 501: { description: "Not implemented" } },
      },
    },
    "/quotes/{id}/audit": { get: onQuote("Audit trail", []) },
    "/quotes/{id}/review": {
      post: onQuote("Record a decision on a review flag (assigned specialist)", [400, 403, 409, 422], {
        requestBody: requestBody(reviewRequestSchema, {
          flagId: "low_extraction_confidence:3",
          decision: "confirm",
          comment: "Checked against the customer's RFQ",
        }),
      }),
    },
    "/quotes/{id}/approve": {
      post: onQuote("Approve the current stage (assigned approver only)", [400, 403, 409], {
        requestBody: requestBody(approveRequestSchema, { comment: "Pricing checked" }, false),
      }),
    },
    "/quotes/{id}/reject": {
      post: onQuote("Reject at the current stage (assigned approver only)", [400, 403, 409], {
        requestBody: requestBody(rejectRequestSchema, { comment: "Discount not justified" }),
      }),
    },
  },
};
