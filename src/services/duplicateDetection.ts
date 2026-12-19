import { DateTime } from "luxon";
import type { DraftQuote } from "../types/quote.js";

export interface ReceivedDraft {
  draft: DraftQuote;
  receivedAt: string;
}

export type DuplicateCheck =
  | { kind: "new" }
  /** Same draft_id seen before. contentChanged means it must not be silently ignored. */
  | { kind: "reprocessed"; originalDraftId: string; contentChanged: boolean }
  | { kind: "duplicate"; originalDraftId: string; originalReceivedAt: string };

/** Order-independent. Repeated lines are kept, so two identical lines differ from one. */
function fingerprint({ rfq_id, lines }: DraftQuote): string {
  const commercial = lines
    .map((l) => JSON.stringify([l.part_number.trim().toUpperCase(), l.quantity, l.unit.trim().toUpperCase()]))
    .sort();
  return JSON.stringify([rfq_id, commercial]);
}

export function checkDuplicate(
  draft: DraftQuote,
  history: readonly ReceivedDraft[],
  { windowHours, receivedAt }: { windowHours: number; receivedAt: string },
): DuplicateCheck {
  const key = fingerprint(draft);
  // Reprocessing is about identity, so the time window does not apply.
  const same = history.filter((h) => h.draft.draft_id === draft.draft_id);
  if (same.length > 0) {
    return {
      kind: "reprocessed",
      originalDraftId: draft.draft_id,
      contentChanged: same.every((h) => fingerprint(h.draft) !== key),
    };
  }

  const at = (iso: string) => DateTime.fromISO(iso).toMillis();
  const now = at(receivedAt);
  const earliest = now - windowHours * 3_600_000;
  const original = history
    .filter((h) => at(h.receivedAt) >= earliest && at(h.receivedAt) <= now && fingerprint(h.draft) === key)
    .sort((a, b) => at(a.receivedAt) - at(b.receivedAt))[0];
  return original
    ? { kind: "duplicate", originalDraftId: original.draft.draft_id, originalReceivedAt: original.receivedAt }
    : { kind: "new" };
}
