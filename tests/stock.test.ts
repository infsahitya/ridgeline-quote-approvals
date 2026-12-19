import { DateTime } from "luxon";
import { describe, expect, it } from "vitest";
import { fetchStock, type StockClientOptions } from "../src/services/stockClient.js";
import { reviewStock } from "../src/services/stockReview.js";

const reading = (part_number: string, quantity = 1, as_of = "2026-10-12T08:00:00-05:00") => ({
  part_number,
  warehouses: { DAL: quantity, PHX: 0 },
  as_of,
});

/** Each step is one HTTP attempt: a response, or an error to throw. The last step repeats. */
function stub(...steps: (Response | Error | ((parts: string[]) => Response))[]) {
  const requested: string[][] = [];
  const waits: number[] = [];
  const options: StockClientOptions = {
    baseUrl: "http://stock.test",
    timeoutMs: 2000,
    maxAttempts: 3,
    backoffMs: 500,
    sleep: async (ms) => void waits.push(ms),
    fetch: async (input) => {
      const parts = new URL(String(input)).searchParams.get("part_numbers")!.split(",");
      requested.push(parts);
      const step = steps[Math.min(requested.length, steps.length) - 1]!;
      if (step instanceof Error) throw step;
      return typeof step === "function" ? step(parts) : step.clone();
    },
  };
  return { options, requested, waits };
}

const ok = (parts: string[]) => Response.json({ items: parts.map((p) => reading(p)), not_found: [] });
const down = (body: object = {}) => Response.json(body, { status: 503 });

describe("fetchStock", () => {
  it("de-duplicates and batches by 50", async () => {
    const parts = Array.from({ length: 101 }, (_, i) => `P${i}`);
    const { options, requested } = stub(ok);
    const lookups = await fetchStock([...parts, ...parts], options);
    expect(requested.map((r) => r.length)).toEqual([50, 50, 1]);
    expect(lookups.size).toBe(101);
  });

  it("backs off exponentially, honours retry_after_seconds, then succeeds", async () => {
    const after = stub(down({ retry_after_seconds: 2 }), new Error("reset"), ok);
    expect((await fetchStock(["A"], after.options)).get("A")?.outcome).toBe("found");
    expect(after.waits).toEqual([2000, 1000]);
  });

  it("reports unavailable, not zero, when attempts run out", async () => {
    const { options, requested, waits } = stub(new DOMException("slow", "TimeoutError"));
    expect((await fetchStock(["A"], options)).get("A")).toEqual({
      outcome: "unavailable",
      reason: "timed out after 2000 ms after 3 attempt(s)",
    });
    expect([requested.length, waits]).toEqual([3, [500, 1000]]);
  });

  it.each([
    ["a client error", new Response("{}", { status: 400 })],
    ["a long retry_after", down({ retry_after_seconds: 3600 })],
    ["an unreadable body", new Response("<html>")],
    ["empty warehouses", Response.json({ items: [{ ...reading("A"), warehouses: {} }], not_found: [] })],
  ])("does not retry %s", async (_, response) => {
    const { options, requested } = stub(response);
    expect((await fetchStock(["A"], options)).get("A")?.outcome).toBe("unavailable");
    expect(requested).toHaveLength(1);
  });

  it("keeps a failed batch from affecting the others", async () => {
    const parts = Array.from({ length: 51 }, (_, i) => `P${i}`);
    const { options } = stub(down(), down(), down(), ok);
    const lookups = await fetchStock(parts, options);
    expect(lookups.get("P0")?.outcome).toBe("unavailable");
    expect(lookups.get("P50")?.outcome).toBe("found");
  });
});

describe("reviewStock", () => {
  it("tells the stock states apart and keeps warehouse detail", async () => {
    const { options } = stub(
      Response.json({
        items: [reading("ok", 4, "2026-10-11T09:30:00-05:00"), reading("zero", 0, "2026-10-11T09:29:00-05:00")],
        not_found: ["gone"],
      }),
    );
    const names = ["ok", "zero", "gone", "silent"];
    const { results, flags } = reviewStock(
      names.map((part_number, i) => ({ line: i + 1, part_number })),
      await fetchStock(names, options),
      { maxAgeHours: 24, now: DateTime.fromISO("2026-10-12T09:30:00-05:00") },
    );
    expect(results.map((r) => [r.status, r.stale, r.totalQuantity])).toEqual([
      ["available", false, 4],
      ["out_of_stock", true, 0],
      ["not_found", false, null],
      ["unavailable", false, null],
    ]);
    expect(results[0]).toMatchObject({ warehouses: { DAL: 4, PHX: 0 }, asOf: "2026-10-11T09:30:00-05:00" });
    expect(flags.map((f) => [f.line, f.code])).toEqual([
      [2, "out_of_stock"],
      [2, "stale_stock"],
      [3, "part_not_found"],
      [4, "stock_unavailable"],
    ]);
  });
});
