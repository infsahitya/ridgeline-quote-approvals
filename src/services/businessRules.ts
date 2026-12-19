import { readFileSync } from "node:fs";
import { DateTime } from "luxon";
import { z } from "zod";
import type { Clock } from "../config.js";
import type { ReferenceRepository } from "../repositories/referenceRepository.js";
import type { DraftQuote } from "../types/quote.js";
import { priceQuote, type PriceSource, type QuotePricing, type Totals } from "./pricingService.js";
import type { StockLookup } from "./stockClient.js";
import { reviewStock, type LineStock, type StockFlag } from "./stockReview.js";

const pct = z.number().min(0).max(100);
const hours = z.number().positive();

export const businessRulesSchema = z
  .strictObject({
    version: z.string().min(1),
    approval: z.strictObject({
      specialistMaxDiscountPct: pct,
      specialistNetTotalBelow: z.number().positive(),
      regionalManagerMaxDiscountPct: pct,
    }),
    freshness: z.strictObject({ stockMaxAgeHours: hours, exportMaxAgeHours: hours }),
    extractionConfidenceMin: z.number().min(0).max(1),
    duplicateWindowHours: hours,
  })
  .refine((r) => r.approval.specialistMaxDiscountPct <= r.approval.regionalManagerMaxDiscountPct, {
    message: "specialistMaxDiscountPct must not exceed regionalManagerMaxDiscountPct",
  });

export type BusinessRules = z.infer<typeof businessRulesSchema>;

/** Read on every call, so an edited file applies to the next quote. Invalid rules throw: there are no defaults. */
export function loadBusinessRules(file: string): BusinessRules {
  try {
    return businessRulesSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch (cause) {
    throw new Error(`Invalid business rules file ${file}: ${(cause as Error).message}`, { cause });
  }
}

export type ApproverRole = "quote_specialist" | "regional_manager" | "vp_sales";

export function requiredApproverRole({ netTotal, effectiveDiscountPct }: Totals, rules: BusinessRules): ApproverRole {
  const limits = rules.approval;
  if (effectiveDiscountPct.gt(limits.regionalManagerMaxDiscountPct)) return "vp_sales";
  if (effectiveDiscountPct.gt(limits.specialistMaxDiscountPct) || netTotal.gte(limits.specialistNetTotalBelow)) {
    return "regional_manager";
  }
  return "quote_specialist";
}

export interface ReviewFlag {
  code: "low_extraction_confidence" | "missing_price" | "expired_contract" | "stale_reference_export" | StockFlag["code"];
  line: number | null;
  message: string;
}

export interface QuoteAssessment {
  rulesVersion: string;
  assessedAt: string;
  exportedAt: string;
  pricing: QuotePricing;
  stock: LineStock[];
  flags: ReviewFlag[];
  /** null when the quote cannot be totalled. A specialist signs off every quote regardless. */
  requiredApprover: ApproverRole | null;
}

export type AssessmentSource = PriceSource & Pick<ReferenceRepository, "metadata">;

// shortcut: duplicate detection and out-of-office routing are not evaluated here;
// add them with the quote processing flow.
export function assessQuote(
  draft: DraftQuote,
  reference: AssessmentSource,
  { rulesFile, now, stockLookups }: { rulesFile: string; now: Clock; stockLookups: ReadonlyMap<string, StockLookup> },
): QuoteAssessment {
  const rules = loadBusinessRules(rulesFile);
  const current = now();
  const pricing = priceQuote(draft, reference, current);
  const flags: ReviewFlag[] = [];

  const exportedAt = reference.metadata.exported_at;
  const ageHours = current.diff(DateTime.fromISO(exportedAt), "hours").hours;
  if (ageHours > rules.freshness.exportMaxAgeHours) {
    flags.push({
      code: "stale_reference_export",
      line: null,
      message: `Reporting export is ${ageHours.toFixed(1)}h old (limit ${rules.freshness.exportMaxAgeHours}h); confirm prices`,
    });
  }
  for (const line of draft.lines) {
    if (line.extraction_confidence < rules.extractionConfidenceMin) {
      flags.push({
        code: "low_extraction_confidence",
        line: line.line,
        message: `Extraction confidence ${line.extraction_confidence} is below ${rules.extractionConfidenceMin}`,
      });
    }
  }
  for (const line of pricing.lines) {
    if (!line.priced) {
      flags.push({ code: "missing_price", line: line.line, message: `No price for ${line.partNumber}: ${line.reason}` });
    } else if (line.contract?.status === "expired") {
      flags.push({
        code: "expired_contract",
        line: line.line,
        message: `Contract for ${line.partNumber} expired ${line.contract.validTo}; list price used`,
      });
    }
  }

  const stock = reviewStock(draft.lines, stockLookups, { maxAgeHours: rules.freshness.stockMaxAgeHours, now: current });
  flags.push(...stock.flags);

  return {
    rulesVersion: rules.version,
    assessedAt: current.toISO() ?? "",
    exportedAt,
    pricing,
    stock: stock.results,
    flags,
    requiredApprover: pricing.totals && requiredApproverRole(pricing.totals, rules),
  };
}
