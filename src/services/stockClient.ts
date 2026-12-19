import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { id, isoDateTime } from "../types/common.js";

export const STOCK_BATCH_SIZE = 50;
/** A server-requested wait longer than this is not waited out: the parts are reported unavailable instead. */
const MAX_WAIT_MS = 10_000;

const readingSchema = z.object({
  part_number: id,
  // No warehouses at all is a broken response, not zero stock.
  warehouses: z
    .record(z.string(), z.number().int().nonnegative())
    .refine((w) => Object.keys(w).length > 0, "no warehouses"),
  as_of: isoDateTime,
});
const batchSchema = z.object({ items: z.array(readingSchema), not_found: z.array(id) });

export type StockReading = z.infer<typeof readingSchema>;

export type StockLookup =
  | { outcome: "found"; reading: StockReading }
  | { outcome: "not_found" }
  | { outcome: "unavailable"; reason: string };

export interface StockClientOptions {
  baseUrl: string;
  timeoutMs: number;
  maxAttempts: number;
  backoffMs: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<unknown>;
}

type Batch = z.infer<typeof batchSchema>;
type BatchResult = { ok: true; batch: Batch } | { ok: false; reason: string };

async function fetchBatch(parts: string[], options: StockClientOptions): Promise<BatchResult> {
  const { baseUrl, timeoutMs, maxAttempts, backoffMs, fetch: send = fetch, sleep = delay } = options;
  const url = new URL("v1/stock", baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  url.searchParams.set("part_numbers", parts.join(","));

  for (let attempt = 1; ; attempt++) {
    let reason: string;
    let retryAfterMs = 0;
    try {
      // The signal covers reading the body as well as waiting for the headers.
      const response = await send(url, { signal: AbortSignal.timeout(timeoutMs) });
      const body = await response.text();
      if (response.ok) {
        try {
          return { ok: true, batch: batchSchema.parse(JSON.parse(body)) };
        } catch {
          return { ok: false, reason: "invalid response from stock API" };
        }
      }
      reason = `HTTP ${response.status}`;
      if (response.status < 500 && response.status !== 429) return { ok: false, reason };
      try {
        const seconds = Number(JSON.parse(body).retry_after_seconds);
        if (seconds > 0) retryAfterMs = seconds * 1000;
      } catch {
        // An error page without JSON just gets the normal backoff.
      }
    } catch (error) {
      reason = (error as Error).name === "TimeoutError" ? `timed out after ${timeoutMs} ms` : "network error";
    }

    const waitMs = Math.max(backoffMs * 2 ** (attempt - 1), retryAfterMs);
    if (attempt >= maxAttempts || waitMs > MAX_WAIT_MS) {
      return { ok: false, reason: `${reason} after ${attempt} attempt(s)` };
    }
    await sleep(waitMs);
  }
}

/** One lookup per unique part number. API failures are returned, never thrown. */
export async function fetchStock(
  partNumbers: readonly string[],
  options: StockClientOptions,
): Promise<Map<string, StockLookup>> {
  const unique = [...new Set(partNumbers)];
  const lookups = new Map<string, StockLookup>();
  for (let i = 0; i < unique.length; i += STOCK_BATCH_SIZE) {
    const chunk = unique.slice(i, i + STOCK_BATCH_SIZE);
    const result = await fetchBatch(chunk, options);
    for (const part of chunk) {
      if (!result.ok) {
        lookups.set(part, { outcome: "unavailable", reason: result.reason });
        continue;
      }
      const reading = result.batch.items.find((item) => item.part_number === part);
      lookups.set(
        part,
        reading
          ? { outcome: "found", reading }
          : result.batch.not_found.includes(part)
            ? { outcome: "not_found" }
            : { outcome: "unavailable", reason: "part missing from stock API response" },
      );
    }
  }
  return lookups;
}
