import { z } from "zod";
import { id, isoDate, isoDateTime, money } from "./common.js";

/** CSV has no null: a blank cell means "no value". */
const blankAsNull = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === "" ? null : v), schema.nullable());

export const productSchema = z.strictObject({
  part_number: id,
  description: z.string().min(1),
  category: z.string().min(1),
  unit: z.string().min(1),
  list_price: money,
  status: z.enum(["active", "discontinued"]),
  replaced_by: blankAsNull(id),
  primary_warehouse: z.string().min(1),
});

export const customerSchema = z.strictObject({
  customer_id: id,
  name: z.string().min(1),
  region: z.enum(["West", "Central", "East"]),
  pricing_tier: z.enum(["contract", "standard"]),
});

export const contractPriceSchema = z.strictObject({
  customer_id: id,
  part_number: id,
  contract_price: money,
  valid_from: isoDate,
  valid_to: isoDate,
});

export const approverSchema = z.strictObject({
  approver_id: id,
  name: z.string().min(1),
  role: z.enum(["regional_manager", "sales_operations_director", "vp_sales", "quote_specialist"]),
  region: z.enum(["West", "Central", "East", "ALL"]),
  backup_approver_id: blankAsNull(id),
  out_of_office_from: blankAsNull(isoDate),
  out_of_office_to: blankAsNull(isoDate),
});

/** Kept as exported, including any fields added later. */
export const exportMetadataSchema = z.looseObject({
  source: z.string(),
  exported_at: isoDateTime,
  tables: z.array(z.string()),
  note: z.string().optional(),
});

export type Product = z.infer<typeof productSchema>;
export type Customer = z.infer<typeof customerSchema>;
export type ContractPrice = z.infer<typeof contractPriceSchema>;
export type Approver = z.infer<typeof approverSchema>;
export type ExportMetadata = z.infer<typeof exportMetadataSchema>;

export interface ReferenceData {
  metadata: ExportMetadata;
  products: Product[];
  customers: Customer[];
  contractPrices: ContractPrice[];
  approvers: Approver[];
}
