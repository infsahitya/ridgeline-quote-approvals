import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dataPaths, loadConfig } from "../src/config.js";
import { createApplicationStore } from "../src/repositories/applicationStore.js";
import { ReferenceRepository } from "../src/repositories/referenceRepository.js";
import { seed } from "../src/repositories/seed.js";
import { approveQuote, rejectQuote } from "../src/services/approvalWorkflow.js";
import { processDrafts, type ProcessingDeps } from "../src/services/quoteProcessing.js";

const fixture = JSON.parse(readFileSync("data/stock_fixture.json", "utf8"));
const sample = () => JSON.parse(readFileSync("data/draft_quotes.json", "utf8"));

let tmp: string;
let deps: ProcessingDeps;
let calls: number;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "processing-"));
  const dirs = { ...dataPaths(tmp), sourceDir: dataPaths("data").sourceDir };
  seed(dirs);
  calls = 0;
  const config = loadConfig({ FIXED_NOW: "2026-10-12T09:30:00-05:00" });
  deps = {
    ...config,
    store: createApplicationStore(dirs.storeDir),
    reference: ReferenceRepository.load(dirs.referenceDir),
    stock: {
      ...config.stock,
      fetch: async (url) => {
        calls++;
        const parts = new URL(String(url)).searchParams.get("part_numbers")!.split(",");
        return Response.json({
          items: parts.filter((p) => fixture[p]).map((p) => fixture[p]),
          not_found: parts.filter((p) => !fixture[p]),
        });
      },
    },
  };
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const storeFiles = () => {
  const dir = path.join(tmp, "store");
  return Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(path.join(dir, f), "utf8")]));
};

describe("processDrafts", () => {
  it("routes the sample in input order with one stock call and one request per non-duplicate", async () => {
    const { results } = await processDrafts(sample(), deps);
    expect(results.map((r) => [r.draft_id, r.status, r.approver_id])).toEqual([
      ["DQ-24101", "specialist_only", null],
      ["DQ-24102", "approver_required", "U01"],
      ["DQ-24103", "approver_required", "U05"],
      ["DQ-24104", "approver_required", "U05"],
      ["DQ-24105", "specialist_only", null],
      ["DQ-24106", "approver_required", "U04"],
      ["DQ-24107", "approver_required", "U01"],
      ["DQ-24108", "specialist_only", null],
      ["DQ-24109", "approver_required", "U04"],
      ["DQ-24110", "duplicate", null],
    ]);
    expect(results[2]).toMatchObject({ net_total: 728.8, effective_discount_pct: 26.22 });
    expect(results[9]).toMatchObject({ net_total: null, specialist_review_flags: [], duplicate_of: "DQ-24102" });
    expect(calls).toBe(1);

    const requests = deps.store.approvalRequests.list();
    expect(requests).toHaveLength(9);
    expect(requests.some((r) => r.quoteId === "DQ-24110")).toBe(false);
    const trail = deps.store.auditLog.list().filter((e) => e.draftId === "DQ-24110");
    expect(trail.map((e) => [e.action, e.statusBefore, e.statusAfter])).toEqual([
      ["quote.received", null, "received"],
      ["quote.marked_duplicate", "received", "closed_duplicate"],
    ]);
  });

  it("still routes every quote when the stock API stays down, and never reports zero stock", async () => {
    deps.stock.fetch = async () => {
      calls++;
      return Response.json({ error: "service_unavailable", retry_after_seconds: 2 }, { status: 503 });
    };
    deps.stock.sleep = async () => {};
    const { results } = await processDrafts(sample(), deps);

    expect(calls).toBe(3);
    expect(results.map((r) => r.approver_id)).toEqual([null, "U01", "U05", "U05", null, "U04", "U01", null, "U04", null]);
    for (const r of results.filter((r) => r.status !== "duplicate")) {
      const lines = sample().drafts.find((d: any) => d.draft_id === r.draft_id).lines.length;
      const stockFlags = r.specialist_review_flags.filter((f) => f.reason.includes("HTTP 503 after 3 attempt(s)"));
      expect(stockFlags).toHaveLength(lines);
    }
    expect(JSON.stringify(results)).not.toContain("out of stock");
  });

  it("changes nothing on a rerun, including human decisions", async () => {
    const first = await processDrafts(sample(), deps);
    const { quotes, approvalRequests } = deps.store;
    quotes.replace({ ...quotes.findById("DQ-24101")!, status: "approved" });
    approvalRequests.replace({ ...approvalRequests.findById("DQ-24101:specialist")!, status: "approved", decidedAt: "2026-10-12T10:00:00-05:00" });
    const before = storeFiles();
    expect(await processDrafts(sample(), deps)).toEqual(first);
    expect(storeFiles()).toEqual(before);
    expect(calls).toBe(1);
  });

  it("keeps the stored quote when a known draft ID changes, and audits the change once", async () => {
    const first = await processDrafts(sample(), deps);
    const changed = sample();
    changed.drafts[0].proposed_discount_pct = 40;
    await processDrafts(changed, deps);
    const second = await processDrafts(changed, deps);
    expect(second).toEqual({ results: first.results, ignoredChanges: ["DQ-24101"] });
    const entries = deps.store.auditLog.list().filter((e) => e.action === "quote.resubmission_ignored");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.changes).toEqual([{ field: "proposed_discount_pct", before: 8, after: 40 }]);
  });

  it("completes a run that stopped after the quotes were written", async () => {
    await processDrafts(sample(), deps);
    const complete = storeFiles();
    for (const f of ["approval_requests.json", "audit_log.json"]) writeFileSync(path.join(tmp, "store", f), "[]");
    await processDrafts(sample(), deps);
    expect(storeFiles()).toEqual(complete);
  });

  it("finds the original even when the duplicate comes first in the file", async () => {
    const input = sample();
    input.drafts.reverse();
    const { results } = await processDrafts(input, deps);
    expect(results[0]).toMatchObject({ draft_id: "DQ-24110", status: "duplicate", duplicate_of: "DQ-24102" });
  });

  it("stores nothing when any draft is invalid or has an unknown customer", async () => {
    const before = storeFiles();
    const invalid = sample();
    invalid.drafts[9].lines[0].quantity = 0;
    await expect(processDrafts(invalid, deps)).rejects.toThrow();
    const unknown = sample();
    unknown.drafts[9].customer_id = "C9999";
    await expect(processDrafts(unknown, deps)).rejects.toThrow(/C9999 \(DQ-24110\)/);
    expect(storeFiles()).toEqual(before);
  });
});

describe("decisions on stored quotes", () => {
  const user = (id: string) => deps.reference.findApprover(id)!;
  const only = (id: string, edit: (draft: any) => void = () => {}) => {
    const drafts = sample().drafts.filter((d: any) => d.draft_id === id);
    edit(drafts[0]);
    return { drafts };
  };
  /** Makes the next quote write fail, as a full disk would, after the decision itself was stored. */
  const failNextQuoteWrite = () => {
    const { quotes } = deps.store;
    const replace = quotes.replace;
    quotes.replace = () => {
      quotes.replace = replace;
      throw new Error("disk full");
    };
  };

  it("lets any specialist, and nobody else, take a quote that has no assignable specialist", async () => {
    await processDrafts(only("DQ-24101", (d) => (d.prepared_by = "S99")), deps);
    expect(() => approveQuote("DQ-24101", {}, user("U05"), deps)).toThrow(/assigned to nobody/);
    const quote = approveQuote("DQ-24101", {}, user("S02"), deps);
    expect(quote).toMatchObject({ status: "finalized", finalizedQuote: { approvals: [{ approverId: "S02" }] } });
    const signed = deps.store.auditLog.list().find((e) => e.action === "quote.specialist_signed_off")!;
    expect(signed.changes).toContainEqual({ field: "approvalRequests.DQ-24101:specialist.approverId", before: null, after: "S02" });
  });

  it("holds a quote while its VP is away without a backup, then routes it when they return", async () => {
    const file = path.join(tmp, "reference", "approvers.json");
    const approvers = JSON.parse(readFileSync(file, "utf8"));
    Object.assign(approvers.find((a: any) => a.approver_id === "U05"), { out_of_office_from: "2026-10-12", out_of_office_to: "2026-10-12" });
    writeFileSync(file, JSON.stringify(approvers));
    deps.reference = ReferenceRepository.load(path.dirname(file));
    const { results } = await processDrafts(only("DQ-24102", (d) => (d.proposed_discount_pct = 30)), deps);
    expect(results[0]).toMatchObject({ status: "approver_required", approver_id: null });

    expect(() => approveQuote("DQ-24102", {}, user("S02"), deps)).toThrow(/U05 is out of office/);
    expect(deps.store.approvalRequests.list()).toMatchObject([{ stage: "specialist", status: "pending" }]);

    deps.now = loadConfig({ FIXED_NOW: "2026-10-13T09:30:00-05:00" }).now;
    const quote = approveQuote("DQ-24102", {}, user("S02"), deps);
    expect(quote.status).toBe("pending_approval");
    expect(quote.approvalRequests[1]).toMatchObject({ stage: "management", approverId: "U05", status: "pending" });
  });

  it("never turns a recorded rejection into an approval after a failed write", async () => {
    await processDrafts(only("DQ-24106"), deps);
    approveQuote("DQ-24106", {}, user("S03"), deps);
    failNextQuoteWrite();
    expect(() => rejectQuote("DQ-24106", { comment: "too big" }, user("U04"), deps)).toThrow("disk full");

    expect(() => approveQuote("DQ-24106", {}, user("U04"), deps)).toThrow(/already rejected/);
    const quote = rejectQuote("DQ-24106", { comment: "again" }, user("U04"), deps);
    expect(quote).toMatchObject({ status: "rejected", finalizedQuote: null });
    expect(quote.approvalRequests[1]).toMatchObject({ status: "rejected", comment: "too big" });
    expect(deps.store.auditLog.list().filter((e) => e.action === "quote.rejected")).toHaveLength(1);
  });

  it("never rejects a quote whose approval and snapshot were already recorded", async () => {
    await processDrafts(only("DQ-24101"), deps);
    failNextQuoteWrite();
    expect(() => approveQuote("DQ-24101", { comment: "first" }, user("S01"), deps)).toThrow("disk full");

    expect(() => rejectQuote("DQ-24101", { comment: "no" }, user("S01"), deps)).toThrow(/already approved/);
    const quote = approveQuote("DQ-24101", {}, user("S01"), deps);
    expect(quote).toMatchObject({ status: "finalized", approvalRequests: [{ status: "approved", comment: "first" }] });
    expect(deps.store.finalizedQuotes.list()).toHaveLength(1);
  });
});
