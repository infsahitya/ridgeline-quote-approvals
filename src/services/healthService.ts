import { DateTime } from "luxon";
import type { Clock } from "../config.js";
import type { ReferenceRepository } from "../repositories/referenceRepository.js";

export function getHealth(reference: ReferenceRepository, now: Clock) {
  const current = now();
  const exportedAt = reference.metadata.exported_at;
  return {
    status: "ok" as const,
    time: current.toISO(),
    referenceData: {
      exportedAt,
      ageHours: Number(current.diff(DateTime.fromISO(exportedAt), "hours").hours.toFixed(1)),
      counts: reference.counts(),
    },
  };
}
