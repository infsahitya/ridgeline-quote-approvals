import express from "express";
import swaggerUi from "swagger-ui-express";
import { AppError } from "./errors.js";
import { errorHandler, notFound } from "./middleware/errors.js";
import { openApiDocument } from "./openapi.js";
import { healthRouter } from "./routes/health.js";
import { quotesRouter } from "./routes/quotes.js";
import type { ProcessingDeps } from "./services/quoteProcessing.js";

export function createApp(deps: ProcessingDeps) {
  const app = express();
  app.disable("x-powered-by");
  // Otherwise a body sent without the JSON content type is dropped, and an approval loses its comment.
  app.use((req, _res, next) => {
    if (Number(req.get("content-length")) > 0 && !req.is("application/json")) {
      throw new AppError(415, "unsupported_media_type", "Send the body as application/json");
    }
    next();
  });
  app.use(express.json());
  app.use(healthRouter(deps.reference, deps.now));
  app.get("/openapi.json", (_req, res) => {
    res.json(openApiDocument);
  });
  app.use("/docs", swaggerUi.serve, swaggerUi.setup(openApiDocument));
  app.use(quotesRouter(deps));
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
