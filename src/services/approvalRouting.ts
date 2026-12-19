import type { DateTime } from "luxon";
import { BUSINESS_TIME_ZONE } from "../config.js";
import type { ReferenceRepository } from "../repositories/referenceRepository.js";
import type { Approver } from "../types/reference.js";
import { requiredApproverRole, type ApproverRole, type BusinessRules, type ReviewFlag } from "./businessRules.js";
import type { Totals } from "./pricingService.js";

export type ApproverSource = Pick<ReferenceRepository, "findCustomer" | "findApprover" | "listApprovers">;

const AUTHORITY: Record<Approver["role"], number> = {
  quote_specialist: 0,
  regional_manager: 1,
  sales_operations_director: 2,
  vp_sales: 3,
};

export interface Assignment {
  requiredRole: ApproverRole;
  originalApproverId: string | null;
  /** null when unresolved: nobody is substituted. */
  resolvedApproverId: string | null;
  /** Everyone looked at, in order, starting with the original approver. */
  chain: string[];
  unresolvedReason: string | null;
}

export interface RoutingFlag {
  code: "approval_tier_undetermined" | "unresolved_approver";
  line: null;
  message: string;
}

export interface Routing {
  policyVersion: string;
  routedAt: string;
  /** null when the quote has no totals. */
  requiredRole: ApproverRole | null;
  reasons: string[];
  specialist: Assignment;
  /** null when specialist sign-off is enough, or the tier is undetermined. Never active before the specialist signs. */
  management: (Assignment & { status: "awaiting_specialist" }) | null;
  exceptions: (ReviewFlag | RoutingFlag)[];
}

function isOutOfOffice({ out_of_office_from: from, out_of_office_to: to }: Approver, today: string) {
  return (from !== null || to !== null) && (from === null || from <= today) && (to === null || today <= to);
}

/** Follows out-of-office backups. Also used when a management request is activated. */
export function resolveApprover(
  requiredRole: ApproverRole,
  original: Approver | undefined,
  source: ApproverSource,
  today: string,
): Assignment {
  const chain: string[] = [];
  const done = (resolvedApproverId: string | null, unresolvedReason: string | null): Assignment => ({
    requiredRole,
    originalApproverId: original?.approver_id ?? null,
    resolvedApproverId,
    chain,
    unresolvedReason,
  });
  if (!original) return done(null, `No single ${requiredRole} found in the reporting data`);

  let current = original;
  for (;;) {
    if (chain.includes(current.approver_id)) {
      return done(null, `Backup loop: ${[...chain, current.approver_id].join(" -> ")}`);
    }
    chain.push(current.approver_id);
    if (AUTHORITY[current.role] < AUTHORITY[requiredRole]) {
      return done(null, `${current.approver_id} (${current.role}) lacks ${requiredRole} authority`);
    }
    if (!isOutOfOffice(current, today)) return done(current.approver_id, null);
    const backup = current.backup_approver_id ? source.findApprover(current.backup_approver_id) : undefined;
    if (!backup) return done(null, `${current.approver_id} is out of office and has no backup`);
    current = backup;
  }
}

const only = <T>(rows: T[]) => (rows.length === 1 ? rows[0] : undefined);

export function routeQuote(
  quote: {
    customerId: string;
    preparedBy: string;
    totals: Totals | null;
    flags: readonly ReviewFlag[];
    rules: BusinessRules;
  },
  source: ApproverSource,
  now: DateTime,
): Routing {
  const customer = source.findCustomer(quote.customerId);
  if (!customer) throw new Error(`Unknown customer: ${quote.customerId}`);
  const today = now.setZone(BUSINESS_TIME_ZONE).toISODate();
  if (!today) throw new Error("Invalid routing time");

  const { rules, totals } = quote;
  const limits = rules.approval;
  const requiredRole = totals && requiredApproverRole(totals, rules);
  const reasons: string[] = [];
  if (totals) {
    const discount = totals.effectiveDiscountPct;
    const shown = `Effective discount ${discount.toFixed(4)}%`;
    if (discount.gt(limits.regionalManagerMaxDiscountPct)) {
      reasons.push(`${shown} is over ${limits.regionalManagerMaxDiscountPct}%`);
    } else if (discount.gt(limits.specialistMaxDiscountPct)) {
      reasons.push(`${shown} is over ${limits.specialistMaxDiscountPct}%`);
    }
    if (totals.netTotal.gte(limits.specialistNetTotalBelow)) {
      reasons.push(`Net total ${totals.netTotal.toFixed(2)} is at least ${limits.specialistNetTotalBelow}`);
    }
    if (reasons.length === 0) reasons.push("Discount and net total are within specialist limits");
  } else {
    reasons.push("Approval tier cannot be determined: the quote has no totals");
  }

  // The preparer is the assigned specialist.
  const preparer = source.findApprover(quote.preparedBy);
  const specialist = resolveApprover(
    "quote_specialist",
    preparer?.role === "quote_specialist" ? preparer : undefined,
    source,
    today,
  );

  let management: Routing["management"] = null;
  if (requiredRole && requiredRole !== "quote_specialist") {
    const holders = source
      .listApprovers()
      .filter((a) => a.role === requiredRole && (requiredRole === "vp_sales" || a.region === customer.region));
    management = { ...resolveApprover(requiredRole, only(holders), source, today), status: "awaiting_specialist" };
  }

  const exceptions: Routing["exceptions"] = [...quote.flags];
  if (!totals) exceptions.push({ code: "approval_tier_undetermined", line: null, message: reasons[0]! });
  for (const a of [specialist, management]) {
    if (a?.unresolvedReason) {
      exceptions.push({ code: "unresolved_approver", line: null, message: a.unresolvedReason });
    }
  }

  return {
    policyVersion: rules.version,
    routedAt: now.toISO() ?? "",
    requiredRole,
    reasons,
    specialist,
    management,
    exceptions,
  };
}
