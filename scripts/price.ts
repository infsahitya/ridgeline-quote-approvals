import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { loadConfig } from "../src/config.js";
import { ReferenceRepository } from "../src/repositories/referenceRepository.js";
import { assessQuote } from "../src/services/businessRules.js";
import { fetchStock } from "../src/services/stockClient.js";
import { draftQuoteSchema } from "../src/types/quote.js";

const config = loadConfig();
const reference = ReferenceRepository.load(config.referenceDir);
const { drafts } = z
  .object({ drafts: z.array(draftQuoteSchema) })
  .parse(JSON.parse(readFileSync(path.join(config.dataDir, "draft_quotes.json"), "utf8")));

const ids = process.argv.slice(2);
const selected = (ids.length ? ids : drafts.map((d) => d.draft_id)).map((id) => {
  const draft = drafts.find((d) => d.draft_id === id);
  if (!draft) throw new Error(`Unknown draft: ${id}`);
  return draft;
});
const stockLookups = await fetchStock(
  selected.flatMap((d) => d.lines.map((l) => l.part_number)),
  config.stock,
);
for (const draft of selected) {
  const id = draft.draft_id;
  const { pricing, stock, flags, requiredApprover, rulesVersion, assessedAt } = assessQuote(draft, reference, {
    ...config,
    stockLookups,
  });

  console.log(`\n${id}  ${pricing.customerId}  discount ${pricing.proposedDiscountPct}%  rules ${rulesVersion}  at ${assessedAt}`);
  console.table(
    pricing.lines.map((l) =>
      l.priced
        ? {
            line: l.line,
            part: l.partNumber,
            qty: l.quantity,
            list: l.listPrice.toFixed(2),
            unit: l.unitPrice.toFixed(2),
            source: l.priceSource,
            contract: l.contract ? `${l.contract.status} to ${l.contract.validTo}` : "none",
            listAmt: l.listAmount.toFixed(2),
            gross: l.grossAmount.toFixed(2),
            discount: l.discountAmount.toFixed(4),
            net: l.netAmount.toFixed(4),
          }
        : { line: l.line, part: l.partNumber, qty: l.quantity, source: l.reason },
    ),
  );
  const t = pricing.totals;
  console.log(
    t
      ? `list ${t.listTotal.toFixed(2)} | gross ${t.grossTotal.toFixed(2)} | discount ${t.discountTotal.toFixed(2)} | net ${t.netTotal.toFixed(2)} (exact ${t.netTotal}) | effective ${t.effectiveDiscountPct.toFixed(2)}% (exact ${t.effectiveDiscountPct})`
      : "Totals unavailable: unpriced lines",
  );
  console.table(
    stock.map((s) => ({
      line: s.line,
      part: s.partNumber,
      stock: s.status,
      stale: s.stale,
      ...s.warehouses,
      asOf: s.asOf ?? "-",
    })),
  );
  console.log(`approver: ${requiredApprover ?? "undetermined"}; flags: ${flags.map((f) => f.message).join("; ") || "none"}`);
}
