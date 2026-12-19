import { Decimal } from "decimal.js";
import { DateTime } from "luxon";
import { describe, expect, it } from "vitest";
import { routeQuote, type ApproverSource } from "../src/services/approvalRouting.js";
import { loadBusinessRules } from "../src/services/businessRules.js";
import { checkDuplicate } from "../src/services/duplicateDetection.js";
import type { DraftQuote } from "../src/types/quote.js";
import type { Approver } from "../src/types/reference.js";

const rules = loadBusinessRules("config/business_rules.json");
const now = DateTime.fromISO("2026-10-12T09:30:00-05:00", { setZone: true });

const person = (approver_id: string, role: Approver["role"], extra: Partial<Approver> = {}): Approver => ({
  approver_id,
  name: approver_id,
  role,
  region: "ALL",
  backup_approver_id: null,
  out_of_office_from: null,
  out_of_office_to: null,
  ...extra,
});
const away = { out_of_office_from: "2026-10-12", out_of_office_to: "2026-10-12" };

function route(approvers: Approver[], discount = "20", net = "100") {
  const source: ApproverSource = {
    findCustomer: () => ({ customer_id: "C1", name: "Test", region: "West", pricing_tier: "contract" }),
    findApprover: (id) => approvers.find((a) => a.approver_id === id),
    listApprovers: () => approvers,
  };
  const value = new Decimal(net);
  const totals = {
    listTotal: value,
    grossTotal: value,
    discountTotal: new Decimal(0),
    netTotal: value,
    effectiveDiscountPct: new Decimal(discount),
  };
  return routeQuote({ customerId: "C1", preparedBy: "S1", totals, flags: [], rules }, source, now);
}

const specialist = person("S1", "quote_specialist");
const manager = (extra: Partial<Approver> = {}) => person("M", "regional_manager", { region: "West", ...extra });
const vp = person("V", "vp_sales");

describe("approval routing", () => {
  it.each([
    ["15", "24999.99", "quote_specialist"],
    ["15.0001", "100", "regional_manager"],
    ["0", "25000", "regional_manager"],
    ["25", "100", "regional_manager"],
    ["25.0001", "100000", "vp_sales"],
  ])("discount %s net %s needs %s", (discount, net, role) => {
    expect(route([specialist, manager(), vp], discount, net).requiredRole).toBe(role);
  });

  it("follows the backup and keeps the original", () => {
    const director = person("D", "sales_operations_director");
    const result = route([specialist, manager({ ...away, backup_approver_id: "D" }), director]);
    expect(result.management).toMatchObject({
      originalApproverId: "M",
      resolvedApproverId: "D",
      chain: ["M", "D"],
      status: "awaiting_specialist",
    });
  });

  it("picks the manager for the customer's region", () => {
    const east = person("E", "regional_manager", { region: "East" });
    expect(route([specialist, east, manager()]).management?.resolvedApproverId).toBe("M");
  });

  it.each([
    ["starts tomorrow", "2026-10-13", "2026-10-16", "M"],
    ["ended yesterday", "2026-10-09", "2026-10-11", "M"],
    ["starts today", "2026-10-12", "2026-10-16", "D"],
    ["ends today", "2026-10-09", "2026-10-12", "D"],
  ])("out of office that %s (%s to %s) routes to %s", (_, out_of_office_from, out_of_office_to, expected) => {
    const away = manager({ out_of_office_from, out_of_office_to, backup_approver_id: "D" });
    const result = route([specialist, away, person("D", "sales_operations_director")]);
    expect(result.management?.resolvedApproverId).toBe(expected);
  });

  it.each([
    ["a loop", [manager({ ...away, backup_approver_id: "D" }), person("D", "sales_operations_director", { ...away, backup_approver_id: "M" })]],
    ["no backup", [manager(away)]],
    ["a lower-authority backup", [manager({ ...away, backup_approver_id: "S1" })]],
    ["no manager for the region", []],
  ])("leaves %s unresolved", (_, approvers) => {
    const result = route([specialist, ...approvers]);
    expect(result.requiredRole).toBe("regional_manager");
    expect(result.management?.resolvedApproverId).toBeNull();
    expect(result.exceptions.map((e) => e.code)).toEqual(["unresolved_approver"]);
  });
});

const draft = (draft_id: string, lines: [string, number, string][]): DraftQuote => ({
  draft_id,
  rfq_id: "R1",
  customer_id: "C1",
  created_at: now.toISO()!,
  prepared_by: "S1",
  proposed_discount_pct: 0,
  lines: lines.map(([part_number, quantity, unit], i) => ({
    line: i + 1,
    part_number,
    description: "p",
    quantity,
    unit,
    extraction_confidence: 1,
  })),
});

describe("duplicate detection", () => {
  const lines: [string, number, string][] = [["A", 1, "EA"], ["B", 2, "BX"]];
  const history = [{ draft: draft("D1", lines), receivedAt: "2026-10-11T09:30:00-05:00" }];
  const check = (d: DraftQuote, receivedAt = now.toISO()!) =>
    checkDuplicate(d, history, { windowHours: 24, receivedAt }).kind;

  it("ignores line order and includes the 24h boundary", () => {
    expect(check(draft("D2", [["b ", 2, "bx"], ["A", 1, "EA"]]))).toBe("duplicate");
    expect(check(draft("D2", lines), "2026-10-12T09:30:01-05:00")).toBe("new");
  });

  it.each([
    [[["A", 1, "EA"]]],
    [[["A", 9, "EA"], ["B", 2, "BX"]]],
    [[["A", 1, "PK"], ["B", 2, "BX"]]],
  ] as [[string, number, string][]][])("treats %j as new", (other) => {
    expect(check(draft("D2", other))).toBe("new");
  });

  it("reports the same draft ID as reprocessing, with any content change", () => {
    const options = { windowHours: 24, receivedAt: "2026-10-20T00:00:00-05:00" };
    expect(checkDuplicate(draft("D1", lines), history, options)).toMatchObject({ kind: "reprocessed", contentChanged: false });
    expect(checkDuplicate(draft("D1", [["A", 5, "EA"]]), history, options)).toMatchObject({ contentChanged: true });
  });
});
