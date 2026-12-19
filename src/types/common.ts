import { DateTime } from "luxon";
import { z } from "zod";

export const id = z.string().min(1);

/** ISO 8601 timestamp with an explicit offset. */
export const isoDateTime = z.iso.datetime({ offset: true });

/** Calendar date, YYYY-MM-DD. */
export const isoDate = z.string().refine((v) => DateTime.fromFormat(v, "yyyy-MM-dd").isValid, {
  message: "expected a valid YYYY-MM-DD date",
});

/** Money stays a decimal string at rest; do arithmetic with decimal.js, never with numbers. */
export const money = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/, "expected a non-negative amount with at most 2 decimal places");
