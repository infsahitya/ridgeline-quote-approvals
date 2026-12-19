import { randomUUID } from "node:crypto";
import type { ApplicationStore } from "../repositories/applicationStore.js";
import type { AuditEntry } from "../types/quote.js";

/**
 * Appends one system or human action. Entries are never changed or removed.
 * Pass a fixed id for an action that must be recorded only once, however often it is retried.
 */
export function recordAudit(
  log: ApplicationStore["auditLog"],
  { id = randomUUID(), ...entry }: Omit<AuditEntry, "id"> & { id?: string },
): AuditEntry {
  return log.findById(id) ?? log.insert({ id, ...entry });
}
