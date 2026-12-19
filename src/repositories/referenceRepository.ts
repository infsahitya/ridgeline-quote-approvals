import path from "node:path";
import { z } from "zod";
import type { Approver, ContractPrice, Customer, ExportMetadata, Product, ReferenceData } from "../types/reference.js";
import { readJson } from "./jsonFile.js";
import { METADATA_FILE, contractKey, indexBy, parseReferenceData } from "./referenceData.js";

/** Read-only, in-memory view of the seeded reporting export. Restart to pick up a new seed. */
export class ReferenceRepository {
  readonly #products: Map<string, Readonly<Product>>;
  readonly #customers: Map<string, Readonly<Customer>>;
  readonly #contractPrices: Map<string, Readonly<ContractPrice>>;
  readonly #approvers: Map<string, Readonly<Approver>>;
  readonly metadata: Readonly<ExportMetadata>;

  constructor(data: ReferenceData) {
    const freeze = <T extends object>(rows: T[]) => rows.map((r) => Object.freeze({ ...r }));
    this.metadata = Object.freeze({ ...data.metadata });
    this.#products = indexBy(freeze(data.products), (p) => p.part_number, "part_number");
    this.#customers = indexBy(freeze(data.customers), (c) => c.customer_id, "customer_id");
    this.#approvers = indexBy(freeze(data.approvers), (a) => a.approver_id, "approver_id");
    this.#contractPrices = indexBy(
      freeze(data.contractPrices),
      (c) => contractKey(c.customer_id, c.part_number),
      "contract price",
    );
  }

  static load(dir: string): ReferenceRepository {
    const read = (file: string) => readJson(path.join(dir, file), z.unknown());
    return new ReferenceRepository(parseReferenceData(read(METADATA_FILE), (table) => read(table.json)));
  }

  findProduct(partNumber: string) {
    return this.#products.get(partNumber);
  }

  findCustomer(customerId: string) {
    return this.#customers.get(customerId);
  }

  /** Returns the contract row even if expired: validity is a pricing rule, not a data concern. */
  findContractPrice(customerId: string, partNumber: string) {
    return this.#contractPrices.get(contractKey(customerId, partNumber));
  }

  findApprover(approverId: string) {
    return this.#approvers.get(approverId);
  }

  listApprovers() {
    return [...this.#approvers.values()];
  }

  counts() {
    return {
      products: this.#products.size,
      customers: this.#customers.size,
      contractPrices: this.#contractPrices.size,
      approvers: this.#approvers.size,
    };
  }
}
