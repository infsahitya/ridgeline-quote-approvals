import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "csv-parse/sync";
import { createApplicationStore } from "./applicationStore.js";
import { toJson, writeFileAtomic } from "./jsonFile.js";
import { METADATA_FILE, parseReferenceData, referenceTables } from "./referenceData.js";

export interface SeedDirs {
  sourceDir: string;
  referenceDir: string;
  storeDir: string;
}

/**
 * Regenerates reference JSON from the reporting export and creates any missing store files.
 * Only reads the source. Output depends only on the source, so reruns are byte-identical.
 */
export function seed({ sourceDir, referenceDir, storeDir }: SeedDirs) {
  const metadata = readFileSync(path.join(sourceDir, METADATA_FILE));
  // Everything is validated before anything is written.
  const data = parseReferenceData(JSON.parse(metadata.toString("utf8")), (table) =>
    parse(readFileSync(path.join(sourceDir, table.csv)), {
      bom: true,
      columns: true,
      skip_empty_lines: true,
    }),
  );

  mkdirSync(referenceDir, { recursive: true });
  const counts: Record<string, number> = {};
  for (const key of Object.keys(referenceTables) as (keyof typeof referenceTables)[]) {
    writeFileAtomic(path.join(referenceDir, referenceTables[key].json), toJson(data[key]));
    counts[key] = data[key].length;
  }
  // Copied byte for byte so the export metadata is preserved exactly.
  writeFileAtomic(path.join(referenceDir, METADATA_FILE), metadata);

  return { counts, exportedAt: data.metadata.exported_at, storeFilesCreated: createApplicationStore(storeDir).init() };
}
