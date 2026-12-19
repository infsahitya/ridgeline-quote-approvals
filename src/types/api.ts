import { z } from "zod";
import { reviewDecisionSchema } from "./quote.js";

const comment = z.string().trim().min(1).max(2000);

// Strict, so a client-supplied role or approver ID is rejected rather than silently ignored.
export const reviewRequestSchema = z.strictObject({ flagId: z.string().min(1), decision: reviewDecisionSchema, comment });
export const approveRequestSchema = z.strictObject({ comment: comment.optional() });
export const rejectRequestSchema = z.strictObject({ comment });
