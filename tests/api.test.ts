import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { dataPaths, loadConfig } from "../src/config.js";
import { createApplicationStore } from "../src/repositories/applicationStore.js";
import { ReferenceRepository } from "../src/repositories/referenceRepository.js";
import { seed } from "../src/repositories/seed.js";

const fixture = JSON.parse(readFileSync("data/stock_fixture.json", "utf8"));
const sample = JSON.parse(readFileSync("data/draft_quotes.json", "utf8"));

let tmp: string;
let server: Server;
let store: ReturnType<typeof createApplicationStore>;

/** Sends one request and returns the status and parsed body. */
async function call(method: string, url: string, user?: string, payload?: unknown) {
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: { ...(user && { "x-user-id": user }), ...(payload !== undefined && { "content-type": "application/json" }) },
    ...(payload !== undefined && { body: JSON.stringify(payload) }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

beforeEach(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "api-"));
  const dirs = { ...dataPaths(tmp), sourceDir: dataPaths("data").sourceDir };
  seed(dirs);
  store = createApplicationStore(dirs.storeDir);
  const config = loadConfig({ FIXED_NOW: "2026-10-12T09:30:00-05:00" });
  server = createApp({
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
  }).listen(0);
  expect((await call("POST", "/quotes/process", "S01", sample)).status).toBe(200);
});
afterEach(() => {
  server.close();
  rmSync(tmp, { recursive: true, force: true });
});

const actions = async (id: string) =>
  (await call("GET", `/quotes/${id}/audit`, "S01")).body
    .filter((e: any) => e.actor.type === "human")
    .map((e: any) => [e.actor.id, e.action, e.statusBefore, e.statusAfter]);

describe("quote API", () => {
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
      ["S03", "quote.specialist_signed_off", "needs_specialist", "pending_approval"],
      ["S03", "approval_request.created", "pending_approval", "pending_approval"],
      ["U04", "quote.management_approved", "pending_approval", "approved"],
      ["U04", "quote.finalized", "approved", "finalized"],
    ]);
    expect((await call("POST", "/quotes/DQ-24106/approve", "U04")).status).toBe(409);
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
