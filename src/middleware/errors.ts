import type { ErrorRequestHandler, RequestHandler } from "express";
import { AppError } from "../errors.js";

export const notFound: RequestHandler = (_req, res) => {
  res.status(404).json({ error: "not_found" });
};

export const errorHandler: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof AppError) {
    res.status(error.status).json({ error: error.code, message: error.message, details: error.details });
    return;
  }
  // Body-parser errors carry a 4xx status; anything else is ours and is not described to the client.
  const status: unknown = error?.status;
  if (typeof status === "number" && status >= 400 && status < 500) {
    res.status(status).json({ error: "bad_request" });
    return;
  }
  console.error(error);
  res.status(500).json({ error: "internal_error" });
};
