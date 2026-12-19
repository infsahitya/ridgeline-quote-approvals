import { Router } from "express";
import type { Clock } from "../config.js";
import type { ReferenceRepository } from "../repositories/referenceRepository.js";
import { getHealth } from "../services/healthService.js";

export function healthRouter(reference: ReferenceRepository, now: Clock): Router {
  return Router().get("/health", (_req, res) => {
    res.json(getHealth(reference, now));
  });
}
