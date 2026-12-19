import { z } from "zod";
import {
  approverSchema,
  contractPriceSchema,
  customerSchema,
  exportMetadataSchema,
  productSchema,
  type ReferenceData,
} from "../types/reference.js";

export const referenceTables = {
  products: { csv: "products.csv", json: "products.json", schema: productSchema },
  customers: { csv: "customers.csv", json: "customers.json", schema: customerSchema },
  contractPrices: { csv: "contract_prices.csv", json: "contract_prices.json", schema: contractPriceSchema },
  approvers: { csv: "approvers.csv", json: "approvers.json", schema: approverSchema },
} as const;

export const METADATA_FILE = "export_metadata.json";

export const contractKey = (customerId: string, partNumber: string) => `${customerId}|${partNumber}`;

/** Builds a lookup map and rejects duplicate keys. */
export function indexBy<T>(rows: readonly T[], key: (row: T) => string, label: string): Map<string, T> {
  const map = new Map<string, T>();
  for (const row of rows) {
    const k = key(row);
    if (map.has(k)) throw new Error(`Duplicate ${label}: ${k}`);
    map.set(k, row);
  }
  return map;
}

/** Cross-table checks. Throws on the first broken key or reference. */
export function checkIntegrity(data: ReferenceData): void {
  const products = indexBy(data.products, (p) => p.part_number, "part_number");
  const customers = indexBy(data.customers, (c) => c.customer_id, "customer_id");
  const approvers = indexBy(data.approvers, (a) => a.approver_id, "approver_id");
  indexBy(data.contractPrices, (c) => contractKey(c.customer_id, c.part_number), "contract price");

  const need = (map: Map<string, unknown>, key: string | null, label: string) => {
    if (key !== null && !map.has(key)) throw new Error(`Unknown ${label}: ${key}`);
  };
  for (const c of data.contractPrices) {
    need(customers, c.customer_id, "customer in contract_prices");
    need(products, c.part_number, "part in contract_prices");
  }
  for (const p of data.products) need(products, p.replaced_by, "replaced_by part");
  for (const a of data.approvers) need(approvers, a.backup_approver_id, "backup approver");
}

/** Parses and checks every table. `read` supplies the raw value for a table. */
export function parseReferenceData(
  metadata: unknown,
  read: (table: (typeof referenceTables)[keyof typeof referenceTables]) => unknown,
): ReferenceData {
  const parse = <T>(table: (typeof referenceTables)[keyof typeof referenceTables], schema: z.ZodType<T>): T[] => {
    const result = z.array(schema).safeParse(read(table));
    if (!result.success) throw new Error(`Invalid ${table.csv}: ${z.prettifyError(result.error)}`);
    return result.data;
  };
  const data: ReferenceData = {
    metadata: exportMetadataSchema.parse(metadata),
    products: parse(referenceTables.products, productSchema),
    customers: parse(referenceTables.customers, customerSchema),
    contractPrices: parse(referenceTables.contractPrices, contractPriceSchema),
    approvers: parse(referenceTables.approvers, approverSchema),
  };
  checkIntegrity(data);
  return data;
}
