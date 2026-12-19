import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { dataPaths, loadConfig } from "../src/config.js";
import { createApplicationStore } from "../src/repositories/applicationStore.js";
import { ReferenceRepository } from "../src/repositories/referenceRepository.js";
import { seed } from "../src/repositories/seed.js";

const fixture = JSON.parse(readFileSync("data/stock_fixture.json", "utf8"));
const sample = JSON.parse(readFileSync("data/draft_quotes.json", "utf8"));

let tmp: string;
let app: ReturnType<typeof createApp>;
let store: ReturnType<typeof createApplicationStore>;

/** Sends one request and returns the status and parsed body. */
async function call(method: "GET" | "POST" | "PATCH", url: string, user?: string, payload?: object) {
  const req = request(app)[method.toLowerCase() as "get" | "post" | "patch"](url);
  if (user) req.set("x-user-id", user);
  if (payload) req.send(payload);
  const { status, body } = await req;
  return { status, body };
}

beforeEach(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "api-"));
  const dirs = { ...dataPaths(tmp), sourceDir: dataPaths("data").sourceDir };
  seed(dirs);
  store = createApplicationStore(dirs.storeDir);
  const config = loadConfig({ FIXED_NOW: "2026-10-12T09:30:00-05:00" });
  app = createApp({
    ...config,
    store,
    reference: ReferenceRepository.load(dirs.referenceDir),
    stock: {
      ...config.stock,
      fetch: async (url) => {
        const parts = new URL(String(url)).searchParams.get("part_numbers")!.split(",");
        return Response.json({
          items: parts.filter((p) => fixture[p]).map((p) => fixture[p]),
          not_found: parts.filter((p) => !fixture[p]),
        });
      },
    },
  });
  expect((await call("POST", "/quotes/process", "S01", sample)).status).toBe(200);
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const actions = async (id: string) =>
  (await call("GET", `/quotes/${id}/audit`, "S01")).body
    .filter((e: any) => e.actor.type === "human")
    .map((e: any) => [e.actor.id, e.action, e.statusBefore, e.statusAfter]);

describe("quote API", () => {
  it("routes the supplied sample drafts into the required output structure", async () => {
    const { results } = (await call("POST", "/quotes/process", "S01", sample)).body;

    expect(results.map((r: any) => r.draft_id)).toEqual(sample.drafts.map((d: any) => d.draft_id));
    const cents = (n: number | null) => n === null || (typeof n === "number" && Number(n.toFixed(2)) === n);
    for (const r of results) {
      expect(Object.keys(r)).toEqual([
        "draft_id",
        "status",
        "net_total",
        "effective_discount_pct",
        "approver_id",
        "specialist_review_flags",
        "duplicate_of",
      ]);
      expect(["specialist_only", "approver_required", "duplicate"]).toContain(r.status);
      expect(cents(r.net_total) && cents(r.effective_discount_pct)).toBe(true);
      expect(r.approver_id === null).toBe(r.status !== "approver_required");
      for (const flag of r.specialist_review_flags) expect(Object.keys(flag)).toEqual(["line", "reason"]);
    }

    // Worked out from approval_rules.md, independently of the stored output file.
    expect(
      results.map((r: any) => [
        r.draft_id,
        r.status,
        r.net_total,
        r.effective_discount_pct,
        r.approver_id,
        r.specialist_review_flags.map((f: any) => f.line),
      ]),
    ).toEqual([
      ["DQ-24101", "specialist_only", 435.23, 8, null, []],
      ["DQ-24102", "approver_required", 132.46, 18, "U01", []],
      ["DQ-24103", "approver_required", 728.8, 26.22, "U05", [3]],
      ["DQ-24104", "approver_required", 2191, 30, "U05", [1]],
      ["DQ-24105", "specialist_only", 471.2, 5, null, [3]],
      // Only 5% off, but over $25,000: the Central manager is away, so their backup.
      ["DQ-24106", "approver_required", 47652, 5, "U04", []],
      ["DQ-24107", "approver_required", 456.54, 15.38, "U01", [1]],
      ["DQ-24108", "specialist_only", 1517.4, 10, null, [1]],
      ["DQ-24109", "approver_required", 1409.86, 18.36, "U04", [3, 6]],
      ["DQ-24110", "duplicate", null, null, null, []],
    ]);
    expect(results[9].duplicate_of).toBe("DQ-24102");

    // The submitted output must still be what the pipeline produces.
    expect(results).toEqual(JSON.parse(readFileSync("outputs/routing_results.json", "utf8")));
    // Processing alone never signs off or finalizes anything, even a specialist-only quote.
    expect(store.approvalRequests.list().every((r) => r.stage === "specialist" && r.status === "pending")).toBe(true);
    expect(store.finalizedQuotes.list()).toEqual([]);
  });

  it("finalizes a specialist-only quote on the assigned specialist's sign-off (DQ-24101)", async () => {
    expect((await call("POST", "/quotes/DQ-24101/approve", "S02")).status).toBe(403);
    expect((await call("POST", "/quotes/DQ-24101/approve", "U05")).status).toBe(403);
    expect(store.finalizedQuotes.list()).toEqual([]);

    const { status, body } = await call("POST", "/quotes/DQ-24101/approve", "S01", { comment: "ok" });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      status: "finalized",
      finalizedQuote: { netTotal: "435.23", approvals: [{ stage: "specialist", approverId: "S01", comment: "ok" }] },
    });
    expect(await actions("DQ-24101")).toEqual([
      ["S01", "quote.received", null, "received"],
      ["S01", "quote.specialist_signed_off", "needs_specialist", "approved"],
      ["S01", "quote.finalized", "approved", "finalized"],
    ]);

    for (const [route, payload] of [["approve", {}], ["reject", { comment: "no" }]] as const) {
      const repeat = await call("POST", `/quotes/DQ-24101/${route}`, "S01", payload);
      expect(repeat).toMatchObject({ status: 409, body: { error: "quote_completed" } });
    }
  });

  it("activates the backup approver only after specialist sign-off (DQ-24106)", async () => {
    // Nothing for management to approve yet.
    expect((await call("POST", "/quotes/DQ-24106/approve", "U04")).status).toBe(403);
    expect(store.approvalRequests.findById("DQ-24106:management")).toBeUndefined();

    const signed = await call("POST", "/quotes/DQ-24106/approve", "S03");
    expect(signed.body).toMatchObject({ status: "pending_approval", finalizedQuote: null });
    expect(signed.body.approvalRequests[1]).toMatchObject({ stage: "management", approverId: "U04", status: "pending" });

    // U02 is out of office, U05 outranks the backup, S03 has already signed.
    for (const user of ["U02", "U05", "S03"]) {
      expect((await call("POST", "/quotes/DQ-24106/approve", user)).status).toBe(403);
    }
    const approved = await call("POST", "/quotes/DQ-24106/approve", "U04");
    expect(approved.body).toMatchObject({ status: "finalized", finalizedQuote: { netTotal: "47652.00", finalizedBy: "U04" } });
    expect(approved.body.finalizedQuote.approvals.map((a: any) => a.approverId)).toEqual(["S03", "U04"]);
    expect(await actions("DQ-24106")).toEqual([
      ["S01", "quote.received", null, "received"],
      ["S03", "quote.specialist_signed_off", "needs_specialist", "pending_approval"],
      ["S03", "approval_request.created", "pending_approval", "pending_approval"],
      ["U04", "quote.management_approved", "pending_approval", "approved"],
      ["U04", "quote.finalized", "approved", "finalized"],
    ]);
    expect((await call("POST", "/quotes/DQ-24106/approve", "U04")).status).toBe(409);

    // The refused attempts left no trace, and the history carries the clock time and the status changes.
    const trail = (await call("GET", "/quotes/DQ-24106/audit", "S01")).body.filter((e: any) => e.actor.type === "human");
    expect(trail).toHaveLength(5);
    expect(trail.every((e: any) => e.at === "2026-10-12T09:30:00.000-05:00")).toBe(true);
    expect(trail[3].changes).toEqual([
      { field: "approvalRequests.DQ-24106:management.status", before: "pending", after: "approved" },
    ]);
  });

  it("blocks sign-off until every flag is resolved", async () => {
    // DQ-24103 line 3 is not in the stock API.
    const flagId = "part_not_found:3";
    const review = (decision: string, user = "S01") =>
      call("POST", "/quotes/DQ-24103/review", user, { flagId, decision, comment: decision });

    expect(await call("POST", "/quotes/DQ-24103/approve", "S01")).toMatchObject({
      status: 409,
      body: { error: "unresolved_flags" },
    });
    expect((await review("backorder", "S02")).status).toBe(403);
    expect((await review("confirm")).status).toBe(422);
    for (const decision of ["substitute", "remove", "change_price"]) {
      expect((await review(decision)).body.flags[0]).toMatchObject({ resolved: false });
      expect((await call("POST", "/quotes/DQ-24103/approve", "S01")).status).toBe(409);
    }
    expect((await review("backorder")).body.flags[0]).toMatchObject({ resolved: true });
    expect((await call("POST", "/quotes/DQ-24103/approve", "S01")).body.status).toBe("pending_approval");
    expect((await review("remove")).status).toBe(409);
    expect(store.quotes.findById("DQ-24103")!.reviews).toHaveLength(4);
    const reviews = (await call("GET", "/quotes/DQ-24103/audit", "S01")).body.filter(
      (e: any) => e.action === "review.recorded",
    );
    expect(reviews.map((e: any) => [e.reasons[0], e.changes[0].before, e.changes[0].after])).toEqual([
      ["substitute", null, "substitute"],
      ["remove", "substitute", "remove"],
      ["change_price", "remove", "change_price"],
      ["backorder", "change_price", "backorder"],
    ]);
  });

  it("records a rejection and closes the quote", async () => {
    await call("POST", "/quotes/DQ-24106/approve", "S03");
    expect((await call("POST", "/quotes/DQ-24106/reject", "U04", {})).status).toBe(400);
    const rejected = await call("POST", "/quotes/DQ-24106/reject", "U04", { comment: "Too large" });
    expect(rejected.body).toMatchObject({ status: "rejected", finalizedQuote: null });
    expect(rejected.body.approvalRequests[1]).toMatchObject({ status: "rejected", comment: "Too large" });
    expect((await call("POST", "/quotes/DQ-24106/approve", "U04")).status).toBe(409);
  });

  it("refuses duplicates, unknown users, client roles, bad input and editing", async () => {
    expect(await call("POST", "/quotes/DQ-24110/approve", "S02")).toMatchObject({
      status: 409,
      body: { error: "duplicate_quote" },
    });
    expect((await call("GET", "/quotes")).status).toBe(401);
    expect((await call("GET", "/quotes", "X99")).status).toBe(401);
    expect((await call("GET", "/quotes", "U01")).body).toHaveLength(10);
    expect((await call("GET", "/quotes/DQ-00000", "S01")).status).toBe(404);
    expect((await call("GET", "/quotes/DQ-00000/audit", "S01")).status).toBe(404);
    expect((await call("POST", "/quotes/DQ-24101/approve", "S01", { role: "vp_sales" })).status).toBe(400);
    expect((await call("POST", "/quotes/process", "U05", sample)).status).toBe(403);
    expect((await call("POST", "/quotes/process", "S01", { drafts: [{}] })).status).toBe(400);
    expect((await call("PATCH", "/quotes/DQ-24101", "S01", {})).status).toBe(501);
    expect((await call("GET", "/openapi.json")).status).toBe(200);
  });
});
