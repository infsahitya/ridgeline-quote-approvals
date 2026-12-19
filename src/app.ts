import express from "express";
import type { Clock } from "./config.js";
import { errorHandler, notFound } from "./middleware/errors.js";
import type { ReferenceRepository } from "./repositories/referenceRepository.js";
import { healthRouter } from "./routes/health.js";

export function createApp({ reference, now }: { reference: ReferenceRepository; now: Clock }) {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json());
  app.use(healthRouter(reference, now));
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
