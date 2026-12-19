import type { RequestHandler } from "express";
import { AppError } from "../errors.js";
import type { ReferenceRepository } from "../repositories/referenceRepository.js";

/**
 * Assessment authentication only: X-User-ID is trusted as the identity. The role always comes from the
 * approver directory, never from the client.
 */
export function authenticate(reference: ReferenceRepository): RequestHandler {
  return (req, res, next) => {
    const user = reference.findApprover(req.get("x-user-id") ?? "");
    if (!user) throw new AppError(401, "unauthenticated", "Send a known user in the X-User-ID header");
    res.locals.user = user;
    next();
  };
}
