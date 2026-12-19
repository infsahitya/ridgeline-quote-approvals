import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { createApplicationStore } from "../src/repositories/applicationStore.js";
import { toJson, writeFileAtomic } from "../src/repositories/jsonFile.js";
import { ReferenceRepository } from "../src/repositories/referenceRepository.js";
import { processDrafts } from "../src/services/quoteProcessing.js";

const config = loadConfig();
const store = createApplicationStore(config.storeDir);
store.init();
const { results, ignoredChanges } = await processDrafts(
  JSON.parse(readFileSync(path.join(config.dataDir, "draft_quotes.json"), "utf8")),
  { ...config, store, reference: ReferenceRepository.load(config.referenceDir) },
);

const output = path.resolve("outputs/routing_results.json");
mkdirSync(path.dirname(output), { recursive: true });
writeFileAtomic(output, toJson(results));

console.table(
  results.map((r) => ({
    draft: r.draft_id,
    status: r.status,
    net: r.net_total?.toFixed(2) ?? "-",
    "discount %": r.effective_discount_pct?.toFixed(2) ?? "-",
    approver: r.approver_id ?? "-",
    flags: r.specialist_review_flags.length,
    "duplicate of": r.duplicate_of ?? "-",
  })),
);
for (const r of results) {
  for (const f of r.specialist_review_flags) console.log(`${r.draft_id} line ${f.line ?? "-"}: ${f.reason}`);
}
for (const id of ignoredChanges) {
  console.warn(`WARNING ${id}: already processed, and the content now differs. The stored quote was kept (see audit log).`);
}
console.log(`Wrote ${output}`);
