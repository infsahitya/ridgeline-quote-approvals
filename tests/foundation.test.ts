import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "../src/app.js";
import { dataPaths, loadConfig } from "../src/config.js";
import { createApplicationStore } from "../src/repositories/applicationStore.js";
import { ReferenceRepository } from "../src/repositories/referenceRepository.js";
import { seed } from "../src/repositories/seed.js";
import { draftQuoteSchema, type AuditEntry } from "../src/types/quote.js";

let tmp: string;
let dirs: ReturnType<typeof dataPaths>;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "ridgeline-"));
  dirs = dataPaths(tmp);
  cpSync("data/reporting_db", dirs.sourceDir, { recursive: true });
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const snapshot = (dir: string) =>
  Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(path.join(dir, f), "utf8")]));

const entry: AuditEntry = {
  id: "A1",
  actor: { type: "human", id: "S01" },
  at: "2026-10-12T09:30:00-05:00",
  action: "quote.received",
  draftId: "Q1",
  statusBefore: null,
  statusAfter: "received",
  reasons: [],
  changes: [],
};

describe("seed", () => {
  it("is idempotent, keeps application data and leaves the source alone", () => {
    const source = snapshot(dirs.sourceDir);
    expect(seed(dirs).storeFilesCreated).toBe(4);
    const reference = snapshot(dirs.referenceDir);
    createApplicationStore(dirs.storeDir).auditLog.insert(entry);

    expect(seed(dirs).storeFilesCreated).toBe(0);
    expect(snapshot(dirs.referenceDir)).toEqual(reference);
    expect(snapshot(dirs.sourceDir)).toEqual(source);
    expect(createApplicationStore(dirs.storeDir).auditLog.list()).toEqual([entry]);
    expect(reference["export_metadata.json"]).toBe(source["export_metadata.json"]);
  });

  it("writes nothing when the export is invalid", () => {
    seed(dirs);
    const before = snapshot(dirs.referenceDir);
    const file = path.join(dirs.sourceDir, "contract_prices.csv");
    writeFileSync(file, `${readFileSync(file, "utf8").trimEnd()}\nC9999,RL104165,1.00,2026-01-01,2026-12-31\n`);
    expect(() => seed(dirs)).toThrow(/C9999/);
    expect(snapshot(dirs.referenceDir)).toEqual(before);
  });
});

describe("data access", () => {
  it("looks up reference data", () => {
    seed(dirs);
    const repo = ReferenceRepository.load(dirs.referenceDir);
    expect(repo.findProduct("RL104165")?.list_price).toBe("9.30");
    expect(repo.findContractPrice("C1001", "RL177397")?.contract_price).toBe("7.18");
    expect(repo.findContractPrice("C1001", "nope")).toBeUndefined();
    expect(repo.findApprover("U05")?.backup_approver_id).toBeNull();
    expect(Object.isFrozen(repo.findCustomer("C1001"))).toBe(true);
  });

  it("rejects duplicate ids and does not overwrite a corrupt store file", () => {
    seed(dirs);
    const { auditLog } = createApplicationStore(dirs.storeDir);
    auditLog.insert(entry);
    expect(() => auditLog.insert(entry)).toThrow(/Duplicate/);
    const file = path.join(dirs.storeDir, "audit_log.json");
    writeFileSync(file, "{broken");
    expect(() => auditLog.insert({ ...entry, id: "A2" })).toThrow();
    expect(readFileSync(file, "utf8")).toBe("{broken");
  });

  it("accepts every sample draft", () => {
    const sample = JSON.parse(readFileSync("data/draft_quotes.json", "utf8"));
    expect(z.array(draftQuoteSchema).parse(sample.drafts)).toHaveLength(10);
  });
});

describe("GET /health", () => {
  it("reports the loaded export", async () => {
    seed(dirs);
    const { now } = loadConfig({ FIXED_NOW: "2026-10-12T09:30:00-05:00" });
    const server = createApp({
      ...loadConfig({}),
      now,
      reference: ReferenceRepository.load(dirs.referenceDir),
      store: createApplicationStore(dirs.storeDir),
    }).listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: "ok", referenceData: { ageHours: 31.5 } });
    } finally {
      server.close();
    }
  });
});
