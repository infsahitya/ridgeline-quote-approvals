import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DateTime } from "luxon";
import { afterAll, describe, expect, it } from "vitest";
import { assessQuote, loadBusinessRules, type AssessmentSource } from "../src/services/businessRules.js";
import { priceQuote } from "../src/services/pricingService.js";
import type { DraftQuote } from "../src/types/quote.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "rules-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const now = () => DateTime.fromISO("2026-10-12T09:30:00-05:00", { setZone: true });
const rulesFile = "config/business_rules.json";

function source({ list = "100.00", contract = null as null | [string, string], exportedAt = "2026-10-11T02:00:00-05:00" } = {}): AssessmentSource {
  return {
    metadata: { source: "test", exported_at: exportedAt, tables: [] },
    findCustomer: () => ({ customer_id: "C1", name: "Test", region: "West", pricing_tier: "contract" }),
    findProduct: (part) =>
      part === "missing"
        ? undefined
        : { part_number: part, description: "p", category: "c", unit: "EA", list_price: list, status: "active", replaced_by: null, primary_warehouse: "DAL" },
    findContractPrice: (_, part) =>
      contract && part !== "LIST" ? { customer_id: "C1", part_number: part, contract_price: "80.00", valid_from: contract[0], valid_to: contract[1] } : undefined,
  };
}

const draft = (discount: number, quantity = 1, part = "P1"): DraftQuote => ({
  draft_id: "D1",
  rfq_id: "R1",
  customer_id: "C1",
  created_at: "2026-10-12T08:00:00-05:00",
  prepared_by: "S01",
  proposed_discount_pct: discount,
  lines: [{ line: 1, part_number: part, description: "p", quantity, unit: "EA", extraction_confidence: 0.85 }],
});

const stockLookups = new Map(
  ["P1", "missing"].map((part_number) => [
    part_number,
    { outcome: "found" as const, reading: { part_number, warehouses: { DAL: 1 }, as_of: "2026-10-12T08:00:00-05:00" } },
  ]),
);
const assess = (d: DraftQuote, s = source()) => assessQuote(d, s, { rulesFile, now, stockLookups });

describe("pricing", () => {
  it.each([
    [["2026-10-12", "2026-12-31"], "contract", "valid"],
    [["2026-01-01", "2026-10-12"], "contract", "valid"],
    [["2026-01-01", "2026-10-11"], "list", "expired"],
    [["2026-10-13", "2026-12-31"], "list", "not_yet_valid"],
  ] as const)("contract %j uses %s price", (dates, priceSource, status) => {
    const result = assess(draft(0), source({ contract: [...dates] }));
    expect(result.pricing.lines[0]).toMatchObject({ priceSource, contract: { status } });
    expect(result.flags.map((f) => f.code)).toEqual(status === "expired" ? ["expired_contract"] : []);
  });

  it("measures effective discount against list and keeps precision", () => {
    const { totals } = priceQuote(draft(22, 3), source({ list: "0.07", contract: null }), now());
    expect(totals?.netTotal.toString()).toBe("0.1638");
    const contract = priceQuote(draft(10), source({ contract: ["2026-01-01", "2026-12-31"] }), now());
    expect(contract.totals?.effectiveDiscountPct.toString()).toBe("28");
  });

  it("discounts the contract price and measures the whole quote against list", () => {
    const quote = draft(10, 2);
    quote.lines.push({ ...quote.lines[0]!, line: 2, part_number: "LIST", quantity: 1 });
    const { lines, totals } = priceQuote(quote, source({ contract: ["2026-01-01", "2026-12-31"] }), now());

    // 2 x contract 80, less 10%: the discount is taken after the contract price, not off list.
    const first = lines[0]!;
    if (!first.priced) throw new Error("expected a priced line");
    expect([first.grossAmount, first.discountAmount, first.netAmount].map(String)).toEqual(["160", "16", "144"]);
    // net 144 + 90 against list 200 + 100. Not 10% (the proposed rate), nor 19% (the mean of 28% and 10%).
    expect([totals!.listTotal, totals!.netTotal, totals!.effectiveDiscountPct].map(String)).toEqual(["300", "234", "22"]);
  });

  it("flags extraction confidence only below the threshold", () => {
    const at = (extraction_confidence: number) => {
      const quote = draft(0);
      quote.lines[0]!.extraction_confidence = extraction_confidence;
      return assess(quote).flags.map((f) => f.code);
    };
    expect(at(0.85)).toEqual([]);
    expect(at(0.8499)).toEqual(["low_extraction_confidence"]);
  });

  it("never prices a line whose unit differs from the catalogue unit", () => {
    const quote = draft(0);
    quote.lines[0]!.unit = "BX";
    const result = assess(quote);
    expect(result.pricing.totals).toBeNull();
    expect(result.flags.map((f) => f.message)).toEqual(["No price for P1: unit_mismatch"]);
    quote.lines[0]!.unit = "ea ";
    expect(assess(quote).pricing.totals?.netTotal.toString()).toBe("100");
  });

  it("never prices a missing product at zero", () => {
    const result = assess(draft(0, 1, "missing"));
    expect(result.pricing.totals).toBeNull();
    expect(result.requiredApprover).toBeNull();
    expect(result.flags.map((f) => f.code)).toEqual(["missing_price"]);
    expect(assess(draft(0), source({ list: "0.00" })).pricing.totals).toBeNull();
  });
});

describe("business rules", () => {
  it.each([
    [15, 1, "quote_specialist"],
    [15.01, 1, "regional_manager"],
    [25, 1, "regional_manager"],
    [25.01, 1, "vp_sales"],
    [0, 249, "quote_specialist"],
    [0, 250, "regional_manager"],
  ])("discount %d%% on %d units needs %s", (discount, qty, role) => {
    expect(assess(draft(discount, qty)).requiredApprover).toBe(role);
  });

  it("flags a stale export only past the limit", () => {
    expect(assess(draft(0), source({ exportedAt: "2026-10-10T21:30:00-05:00" })).flags).toEqual([]);
    const stale = assess(draft(0), source({ exportedAt: "2026-10-10T21:29:00-05:00" }));
    expect(stale.flags[0]?.code).toBe("stale_reference_export");
  });

  it("applies an edited file on the next call and rejects an invalid one", () => {
    const file = path.join(tmp, "rules.json");
    const rules = JSON.parse(readFileSync(rulesFile, "utf8"));
    const run = () => assessQuote(draft(12), source(), { rulesFile: file, now, stockLookups }).requiredApprover;
    writeFileSync(file, JSON.stringify(rules));
    expect(run()).toBe("quote_specialist");
    rules.approval.specialistMaxDiscountPct = 10;
    writeFileSync(file, JSON.stringify(rules));
    expect(run()).toBe("regional_manager");
    rules.approval.specialistMaxDiscountPct = 30;
    writeFileSync(file, JSON.stringify(rules));
    expect(() => loadBusinessRules(file)).toThrow(/must not exceed/);
    expect(run).toThrow(/Invalid business rules/);
  });
});
