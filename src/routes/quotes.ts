import { Router, type Request } from "express";
import { z } from "zod";
import { AppError } from "../errors.js";
import { authenticate } from "../middleware/auth.js";
import {
  approveQuote,
  getAuditTrail,
  getQuote,
  listQuotes,
  rejectQuote,
  reviewFlag,
  submitDrafts,
} from "../services/approvalWorkflow.js";
import type { ProcessingDeps } from "../services/quoteProcessing.js";
import { approveRequestSchema, rejectRequestSchema, reviewRequestSchema } from "../types/api.js";
import { draftFileSchema } from "../types/quote.js";

function body<T>(req: Request, schema: z.ZodType<T>): T {
  const result = schema.safeParse(req.body ?? {});
  if (!result.success) {
    throw new AppError(400, "validation_failed", "Invalid request body", z.flattenError(result.error));
  }
  return result.data;
}

export function quotesRouter(deps: ProcessingDeps): Router {
  const router = Router();
  router.use("/quotes", authenticate(deps.reference));

  router.post("/quotes/process", async (req, res) => {
    res.json(await submitDrafts(body(req, draftFileSchema), res.locals.user, deps));
  });
  router.get("/quotes", (_req, res) => {
    res.json(listQuotes(deps));
  });
  router.get("/quotes/:id", (req, res) => {
    res.json(getQuote(req.params.id, deps));
  });
  router.get("/quotes/:id/audit", (req, res) => {
    res.json(getAuditTrail(req.params.id, deps));
  });
  router.post("/quotes/:id/review", (req, res) => {
    res.json(reviewFlag(req.params.id, body(req, reviewRequestSchema), res.locals.user, deps));
  });
  router.post("/quotes/:id/approve", (req, res) => {
    res.json(approveQuote(req.params.id, body(req, approveRequestSchema), res.locals.user, deps));
  });
  router.post("/quotes/:id/reject", (req, res) => {
    res.json(rejectQuote(req.params.id, body(req, rejectRequestSchema), res.locals.user, deps));
  });
  router.patch("/quotes/:id", () => {
    throw new AppError(501, "not_implemented", "Quote editing and recalculation are not supported yet");
  });
  return router;
}
