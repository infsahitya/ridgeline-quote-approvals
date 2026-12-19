import { DateTime } from "luxon";
import type { StockLookup } from "./stockClient.js";

export interface LineStock {
  line: number;
  partNumber: string;
  status: "available" | "out_of_stock" | "not_found" | "unavailable";
  /** Independent of status: an old reading of zero is both out of stock and stale. */
  stale: boolean;
  warehouses: Record<string, number> | null;
  totalQuantity: number | null;
  asOf: string | null;
  /** Why the status is "unavailable" */
  reason: string | null;
}

export interface StockFlag {
  code: "stock_unavailable" | "part_not_found" | "out_of_stock" | "stale_stock";
  line: number;
  message: string;
}

export function reviewStock(
  lines: readonly { line: number; part_number: string }[],
  lookups: ReadonlyMap<string, StockLookup>,
  { maxAgeHours, now }: { maxAgeHours: number; now: DateTime },
): { results: LineStock[]; flags: StockFlag[] } {
  const flags: StockFlag[] = [];
  const results = lines.map(({ line, part_number: partNumber }): LineStock => {
    const lookup = lookups.get(partNumber) ?? { outcome: "unavailable", reason: "no stock lookup was made" };
    const flag = (code: StockFlag["code"], message: string) => flags.push({ code, line, message });
    const none = { line, partNumber, stale: false, warehouses: null, totalQuantity: null, asOf: null, reason: null };

    if (lookup.outcome === "unavailable") {
      flag("stock_unavailable", `Stock unavailable for ${partNumber}: ${lookup.reason}`);
      return { ...none, status: "unavailable", reason: lookup.reason };
    }
    if (lookup.outcome === "not_found") {
      flag("part_not_found", `${partNumber} is not in the stock API`);
      return { ...none, status: "not_found" };
    }

    const { warehouses, as_of: asOf } = lookup.reading;
    const totalQuantity = Object.values(warehouses).reduce((a, b) => a + b, 0);
    const ageHours = now.diff(DateTime.fromISO(asOf), "hours").hours;
    const stale = ageHours > maxAgeHours;
    if (totalQuantity === 0) flag("out_of_stock", `${partNumber} is out of stock in all warehouses`);
    if (stale) {
      flag("stale_stock", `Stock reading for ${partNumber} is ${ageHours.toFixed(1)}h old (limit ${maxAgeHours}h)`);
    }
    return {
      ...none,
      status: totalQuantity === 0 ? "out_of_stock" : "available",
      stale,
      warehouses: { ...warehouses },
      totalQuantity,
      asOf,
    };
  });
  return { results, flags };
}
