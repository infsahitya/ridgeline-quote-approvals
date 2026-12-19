import { Decimal } from "decimal.js";
import type { DateTime } from "luxon";
import { BUSINESS_TIME_ZONE } from "../config.js";
import type { ReferenceRepository } from "../repositories/referenceRepository.js";
import type { DraftQuote } from "../types/quote.js";

export type PriceSource = Pick<ReferenceRepository, "findCustomer" | "findProduct" | "findContractPrice">;

// Own instance so nothing else in the process can change the precision of a price.
const Money = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

export interface ContractCheck {
  price: string;
  validFrom: string;
  validTo: string;
  status: "valid" | "expired" | "not_yet_valid";
}

export interface PricedLine {
  priced: true;
  line: number;
  partNumber: string;
  quantity: number;
  contract: ContractCheck | null;
  priceSource: "contract" | "list";
  listPrice: Decimal;
  unitPrice: Decimal;
  listAmount: Decimal;
  /** quantity x selected price, before the proposed discount */
  grossAmount: Decimal;
  discountAmount: Decimal;
  netAmount: Decimal;
}

export interface UnpricedLine {
  priced: false;
  line: number;
  partNumber: string;
  quantity: number;
  reason: "product_not_found" | "unit_mismatch" | "list_price_not_positive";
}

export interface Totals {
  listTotal: Decimal;
  grossTotal: Decimal;
  discountTotal: Decimal;
  netTotal: Decimal;
  effectiveDiscountPct: Decimal;
}

export interface QuotePricing {
  draftId: string;
  customerId: string;
  pricingDate: string;
  proposedDiscountPct: Decimal;
  lines: (PricedLine | UnpricedLine)[];
  /** null when any line has no price: a partial total would understate the quote. */
  totals: Totals | null;
}

const unitOf = (unit: string) => unit.trim().toUpperCase();
const sum = (values: Decimal[]) => values.reduce((a, b) => a.plus(b), new Money(0));

/** Pure pricing: reads reference data, never writes it, and rounds nothing. */
export function priceQuote(draft: DraftQuote, source: PriceSource, now: DateTime): QuotePricing {
  // Without the customer there is no way to tell whether a contract applies.
  if (!source.findCustomer(draft.customer_id)) throw new Error(`Unknown customer: ${draft.customer_id}`);
  const pricingDate = now.setZone(BUSINESS_TIME_ZONE).toISODate();
  if (!pricingDate) throw new Error("Invalid pricing time");
  const discountRate = new Money(draft.proposed_discount_pct).div(100);

  const lines = draft.lines.map((l): PricedLine | UnpricedLine => {
    const base = { line: l.line, partNumber: l.part_number, quantity: l.quantity };
    const product = source.findProduct(l.part_number);
    if (!product) return { ...base, priced: false, reason: "product_not_found" };
    // Prices are per catalogue unit: 20 EA of a part sold by the box is not 20 boxes.
    if (unitOf(l.unit) !== unitOf(product.unit)) return { ...base, priced: false, reason: "unit_mismatch" };
    const listPrice = new Money(product.list_price);
    if (!listPrice.gt(0)) return { ...base, priced: false, reason: "list_price_not_positive" };

    const row = source.findContractPrice(draft.customer_id, l.part_number);
    // ISO dates compare correctly as strings; both ends are inclusive.
    const contract: ContractCheck | null = row
      ? {
          price: row.contract_price,
          validFrom: row.valid_from,
          validTo: row.valid_to,
          status: pricingDate < row.valid_from ? "not_yet_valid" : pricingDate > row.valid_to ? "expired" : "valid",
        }
      : null;
    const useContract = contract?.status === "valid";
    const unitPrice = useContract ? new Money(contract.price) : listPrice;
    const grossAmount = unitPrice.times(l.quantity);
    const discountAmount = grossAmount.times(discountRate);
    return {
      ...base,
      priced: true,
      contract,
      priceSource: useContract ? "contract" : "list",
      listPrice,
      unitPrice,
      listAmount: listPrice.times(l.quantity),
      grossAmount,
      discountAmount,
      netAmount: grossAmount.minus(discountAmount),
    };
  });

  const priced = lines.filter((l) => l.priced);
  let totals: Totals | null = null;
  if (priced.length === lines.length) {
    const listTotal = sum(priced.map((l) => l.listAmount));
    const netTotal = sum(priced.map((l) => l.netAmount));
    totals = {
      listTotal,
      grossTotal: sum(priced.map((l) => l.grossAmount)),
      discountTotal: sum(priced.map((l) => l.discountAmount)),
      netTotal,
      effectiveDiscountPct: new Money(1).minus(netTotal.div(listTotal)).times(100),
    };
  }

  return {
    draftId: draft.draft_id,
    customerId: draft.customer_id,
    pricingDate,
    proposedDiscountPct: new Money(draft.proposed_discount_pct),
    lines,
    totals,
  };
}
