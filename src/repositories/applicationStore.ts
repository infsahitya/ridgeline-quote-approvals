import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  approvalRequestSchema,
  auditEntrySchema,
  finalizedQuoteSchema,
  processedQuoteSchema,
} from "../types/quote.js";
import { readJson, toJson, writeFileAtomic } from "./jsonFile.js";

// shortcut: whole-file read/rewrite with synchronous I/O. That is race-free within ONE process only;
// move to a database before running more than one instance or when files grow large.
export class JsonCollection<T extends { id: string }> {
  readonly #file: string;
  readonly #schema: z.ZodType<T>;

  constructor(file: string, schema: z.ZodType<T>) {
    this.#file = file;
    this.#schema = schema;
  }

  /** Creates an empty file only if none exists. Never touches existing data. */
  init(): boolean {
    try {
      writeFileSync(this.#file, toJson([]), { flag: "wx" });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  }

  list(): T[] {
    return readJson(this.#file, z.array(this.#schema));
  }

  findById(id: string): T | undefined {
    return this.list().find((item) => item.id === id);
  }

  insert(item: T): T {
    const items = this.list();
    const valid = this.#schema.parse(item);
    if (items.some((i) => i.id === valid.id)) throw new Error(`Duplicate id: ${valid.id}`);
    writeFileAtomic(this.#file, toJson([...items, valid]));
    return valid;
  }

  replace(item: T): T {
    const items = this.list();
    const valid = this.#schema.parse(item);
    const index = items.findIndex((i) => i.id === valid.id);
    if (index === -1) throw new Error(`Not found: ${valid.id}`);
    items[index] = valid;
    writeFileAtomic(this.#file, toJson(items));
    return valid;
  }
}

export function createApplicationStore(dir: string) {
  const collection = <T extends { id: string }>(name: string, schema: z.ZodType<T>) =>
    new JsonCollection(path.join(dir, name), schema);

  const quotes = collection("quotes.json", processedQuoteSchema);
  const approvalRequests = collection("approval_requests.json", approvalRequestSchema);
  const auditLog = collection("audit_log.json", auditEntrySchema);
  const finalizedQuotes = collection("finalized_quotes.json", finalizedQuoteSchema);

  return {
    quotes,
    approvalRequests,
    // The audit trail and finalized quotes are append-only: no replace.
    auditLog: pickAppendOnly(auditLog),
    finalizedQuotes: pickAppendOnly(finalizedQuotes),
    /** Returns the number of files it had to create. */
    init(): number {
      mkdirSync(dir, { recursive: true });
      return [quotes, approvalRequests, auditLog, finalizedQuotes].filter((c) => c.init()).length;
    },
  };
}

function pickAppendOnly<T extends { id: string }>(c: JsonCollection<T>) {
  return {
    list: () => c.list(),
    findById: (id: string) => c.findById(id),
    insert: (item: T) => c.insert(item),
  };
}

export type ApplicationStore = ReturnType<typeof createApplicationStore>;
