# Ridgeline Quote Approvals

Prices Ridgeline's draft quotes, checks stock, routes each quote to the right approver and records every decision. All data is fictional.

**Working today:** contract and list pricing, stock checks with retries, duplicate detection, approval routing with backups, specialist review, approve and reject, finalized snapshots, an audit trail, a REST API with Swagger UI.

**Not built:** real authentication, a database, quote editing, notifications, escalation, monitoring, an approver UI, and sending quotes to customers. See [Production](#production).

## Repository

<https://github.com/infsahitya/ridgeline-quote-approvals>

| Path | Contents |
|---|---|
| `src/services/` | Business logic, independent of Express |
| `src/routes/`, `src/middleware/` | HTTP layer |
| `src/repositories/` | Reference data lookups and JSON storage |
| `config/business_rules.json` | Approval thresholds and limits |
| `data/` | Sample drafts, reporting export and mock stock API |
| `approval_rules.md`, `stock_api.md` | Ridgeline's policy and the stock API spec |
| `outputs/routing_results.json` | Routing result for the ten sample drafts |
| `tests/` | Vitest and Supertest tests |

## How to Run

Needs Node 22.9 or later, and Python 3.9 or later for the mock stock API. Run everything from the project root.

**1. Set up**

```sh
npm install
cp .env.example .env
npm run seed
```

`seed` converts `data/reporting_db/` into read-only JSON in `data/reference/` and creates any missing files in `data/store/`. It never resets existing application data. `.env.example` pins the clock to 12 October 2026, 09:30 Central, as the sample data requires.

**2. Start the stock API** (in its own terminal)

```sh
MOCK_FAILURE_RATE=0 python3 data/mock_stock_api.py
```

**3. Process the drafts**

```sh
npm run process:drafts
```

This stores the quotes and writes `outputs/routing_results.json`. Start the stock API first: a draft is processed once, so "stock unavailable" flags from an outage are kept. To start over, delete `data/store/` and run `npm run seed`.

`npm run price -- DQ-24103 DQ-24107` prints the line-by-line calculation without storing anything.

**4. Start the service**

```sh
npm run dev
```

The API listens on `http://localhost:3000`, with Swagger UI at `/docs` and a health check at `/health`. For the compiled build, use `npm run build && npm start`. Run `process:drafts` while the service is stopped, because the JSON store supports only one writing process.

**Test**

```sh
npm test
npm run typecheck
npm run build
```

Tests use an injected clock, temporary storage and mocked stock responses, so no server is needed.

**Example requests**

`/quotes` requests need an `X-User-ID` from `approvers.csv`. Decisions are permanent.

```sh
B=http://localhost:3000
J='content-type: application/json'

curl -s -X POST $B/quotes/process -H 'X-User-ID: S01' -H "$J" -d @data/draft_quotes.json
curl -s $B/quotes -H 'X-User-ID: S01'
```

Specialist only (DQ-24101):

```sh
curl -s -X POST $B/quotes/DQ-24101/approve -H 'X-User-ID: S01' -H "$J" -d '{"comment":"Pricing checked"}'
```

Management backup (DQ-24106: U02 is out of office, so U04 approves after the specialist):

```sh
curl -s -X POST $B/quotes/DQ-24106/approve -H 'X-User-ID: S03' -H "$J" -d '{"comment":"Lines verified"}'
curl -s -X POST $B/quotes/DQ-24106/approve -H 'X-User-ID: U04' -H "$J" -d '{"comment":"Approved as backup"}'
curl -s $B/quotes/DQ-24106/audit -H 'X-User-ID: U04'
```

Review flag, then VP approval (DQ-24103: one part is not in the stock API):

```sh
curl -s -X POST $B/quotes/DQ-24103/review -H 'X-User-ID: S01' -H "$J" -d '{"flagId":"part_not_found:3","decision":"backorder","comment":"Customer accepts backorder"}'
curl -s -X POST $B/quotes/DQ-24103/approve -H 'X-User-ID: S01'
curl -s -X POST $B/quotes/DQ-24103/approve -H 'X-User-ID: U05'
```

Rejection, and editing (not implemented, returns 501):

```sh
curl -s -X POST $B/quotes/DQ-24102/reject -H 'X-User-ID: S02' -H "$J" -d '{"comment":"Customer withdrew the RFQ"}'
curl -s -X PATCH $B/quotes/DQ-24105 -H 'X-User-ID: S02'
```

| Endpoint | Who |
|---|---|
| `POST /quotes/process` | Any quote specialist |
| `GET /quotes`, `/quotes/:id`, `/quotes/:id/audit` | Anyone in the approver directory |
| `POST /quotes/:id/review` | The assigned specialist, or any specialist if none could be assigned |
| `POST /quotes/:id/approve`, `/reject` | Whoever is assigned to the current stage |
| `PATCH /quotes/:id` | Returns 501 |

## Approach

**Contract pricing.** A customer's contract price applies when today (America/Chicago) falls within its validity dates, both ends included. Otherwise the list price applies, and an expired contract is flagged for the specialist. The proposed discount is applied on top. Calculations use `decimal.js` and are rounded only for output. If any line has no price, the quote gets no totals; a missing price is never treated as zero.

**Effective discount** is `(1 - net total / list total) * 100`, so contract savings count toward the approval limits. DQ-24107 proposes 12% but is 15.38% effective and needs a regional manager. DQ-24103 proposes 22% but is 26.22% effective and needs the VP.

**Configurable routing.** The highest condition wins:

| Condition | Approval after specialist sign-off |
|---|---|
| Effective discount over 25% | VP of Sales |
| Over 15%, or net total of $25,000 or more | Customer's regional manager |
| Otherwise | None |

The limits, freshness windows, confidence threshold (0.85) and duplicate window (24h) are in `config/business_rules.json`, which is validated and re-read for every quote. Change its `version` with any value. Each quote keeps the version it was routed under. A new kind of condition or role still needs code.

**Specialist sign-off** is required on every quote. The preparer is the assigned specialist. Review flags (low extraction confidence, expired contract, stale data, stock problems) must be resolved first, and only then is the management request created. `confirm` or `backorder` can resolve a flag, depending on its type. `substitute`, `remove` and `change_price` are recorded but leave it open until editing exists. Missing prices, including a draft unit that differs from the catalogue unit, can only lead to rejection.

Assumption to confirm with Ridgeline: the policy says a specialist gives "final approval" on every quote. Here the specialist signs before management, and the last required approval finalizes the quote with no further specialist step.

**Backup assignment.** Approvers come from the reporting data. An out-of-office approver is replaced by their backup, following the chain. A loop, a missing backup or a backup with too little authority leaves the quote unresolved and flagged; authority is never lowered. The management approver is checked again when the specialist signs, and sign-off is refused while there is still none. If no specialist can be assigned, any quote specialist may take the quote, and the audit log records who did.

**Auditability.** Each system and human action records actor, time, action, draft, status before and after, reasons and changed fields. The application only appends to the audit log. Quotes also keep the line-by-line pricing, stock readings with timestamps, the original and resolved approver, and the policy version. Refused requests are not audited.

**Duplicates** have the same `rfq_id` and the same parts, quantities and units, in any order, received within the window. They get no approval request.

**Output.** The external statuses (`specialist_only`, `approver_required`, `duplicate`) are separate from internal workflow statuses. `line` is `null` for a flag about the whole quote.

```
needs_specialist --sign-off--> pending_approval --approve--> approved -> finalized
needs_specialist --sign-off (no management needed)-------> approved -> finalized
needs_specialist or pending_approval --reject--> rejected
```

## Reliability

**Stock API.** One batch request per 50 unique parts, a 2-second timeout, three attempts with exponential backoff, and `retry_after_seconds` respected up to 10 seconds. Available, zero stock, part not found, stale and unavailable are reported separately. An outage never becomes zero stock: processing continues and the quote is flagged for the specialist.

**Fail closed.** Drafts, reference data, rules and stored records are schema-validated. An invalid draft or unknown customer stops the whole batch before anything is stored.

**Repeat safety.** A draft ID is processed once. Reruns add no approval requests and overwrite no decisions. Changed content under a known ID is ignored, audited and, on the command line, warned about.

**Current limits**

- `X-User-ID` is assessment authentication only: anyone who can reach the server can claim any identity.
- Each JSON file is replaced atomically, but one decision writes several files without a transaction. Use a single process.
- "Append-only" is enforced by the application, not by the storage. Anyone with file access can edit it.
- Prices, stock and flags are fixed at processing time and not rechecked at approval.
- Pending requests are never reassigned or escalated, and nobody is notified.

**Assessment stubs and production equivalents**

| Assessment stub | Production equivalent (proposed) |
|---|---|
| `X-User-ID` header | Corporate SSO (OIDC); identity mapped to the approver directory |
| JSON files in `data/store/` | Application-owned PostgreSQL |
| CSV export loaded by `npm run seed` | Scheduled sync using a read-only reporting account |
| `mock_stock_api.py` | Ridgeline IT's stock API, with authentication |
| `draft_quotes.json` and CLI | Extraction pipeline publishing to a durable queue |
| `config/business_rules.json` | Versioned policies with an approval step |
| Audit JSON file | Insert-only table plus immutable archive |
| `FIXED_NOW` | Real clock |
| `PATCH` returning 501 | Versioned quote editing |
| Stored approval request only | Notifications, reminders and escalation |

## Production

Everything in this section is proposed. None of it is built.

```mermaid
flowchart LR
  subgraph onprem["Ridgeline on-premises"]
    SAP[("SAP")]
    RPT[("Reporting export, read-only")]
    SAP -->|existing nightly export| RPT
  end
  STOCK["Stock API"]
  EXT["Existing extraction pipeline"]
  USERS["Specialists, managers, policy owners"]
  SSO["Corporate SSO"]

  subgraph app["Quote approval application"]
    SYNC["Reference sync"]
    QUEUE[["Durable ingestion queue and dead-letter queue"]]
    WORKER["Processing worker"]
    API["Approval API"]
    subgraph db["Application-owned PostgreSQL"]
      DATA[("Quotes, approvals, reference snapshot")]
      POLICY[("Versioned approval configuration")]
      AUDIT[("Audit log, insert-only")]
      OUTBOX[("Notification outbox")]
    end
    NOTIFY["Notification worker"]
  end

  ARCHIVE[("Immutable audit archive")]
  MON["Monitoring and failure recovery"]

  RPT -->|read only| SYNC
  SYNC --> DATA
  EXT --> QUEUE
  QUEUE --> WORKER
  STOCK -->|read only| WORKER
  POLICY --> WORKER
  WORKER --> DATA
  WORKER --> AUDIT
  WORKER --> OUTBOX
  USERS --> SSO
  SSO -->|identity token| API
  API <--> DATA
  API <--> POLICY
  API --> AUDIT
  API --> OUTBOX
  OUTBOX --> NOTIFY
  NOTIFY --> USERS
  AUDIT --> ARCHIVE
  app -.->|metrics and logs| MON
  MON -.->|alerts and replay| QUEUE
```

**No write path to SAP or the reporting database.** The application gets no SAP credentials or network route. Only the reference sync reaches the reporting database, using a `SELECT`-only account. It writes to our PostgreSQL only.

**No lost quotes, no duplicate approvals**

- The queue message is acknowledged only after the database commits. A crash causes redelivery, not loss.
- Quote, approval request, audit entry and outbox row commit in one transaction. Stock calls happen before it, so no locks are held during HTTP calls.
- Unique constraints on `(draft_id, version)` and `(quote_version, stage)` make redelivery harmless.
- Different draft IDs for the same RFQ take a transaction-level advisory lock on the duplicate fingerprint before checking the window.
- A decision updates a request only `WHERE status = 'pending'` and only for the current quote version. The second of two concurrent approvals gets 409. An idempotency key makes a client retry return the first result.
- Failed messages go to the dead-letter queue for correction and replay. A daily reconciliation compares extraction output with stored drafts. Point-in-time recovery backs up the database.

**Quote editing.** An edit (quantity, substitution, removal or price) would create a new quote version and never overwrite the old one. It records before and after values, editor and reason, recalculates pricing and inventory, invalidates all previous approvals and reroutes the quote, starting again with specialist sign-off. A manual price change is itself a flagged change that a person must approve.

**Policy changes without a release.** Authorized business users would edit thresholds in an admin screen: draft, validate, preview against recent quotes, approval by a second person, then publish with an effective date. Published versions are immutable, and rollback publishes an earlier one again. Quotes in flight keep their version unless deliberately rerouted.

**Monitoring.** Alert levels are starting points to agree with Ridgeline.

| Measure | Definition | Alert when |
|---|---|---|
| Draft-to-approval time | Received to finalized, median and 90th percentile | 90th percentile over 1 business day |
| Management waiting time | Management request created to decided | Over 4 business hours |
| Pending queue age | Oldest queue message and oldest pending approval | Message over 5 min; approval over 1 business day |
| Stock failures | Lookups unavailable after retries | Over 5% in 15 min |
| Reporting freshness | Hours since `exported_at` | Over 26h (policy limit is 36h) |
| Approval exceptions | Unresolved approvers, dead-lettered drafts, refused decisions | Any unresolved or dead-lettered; a spike in refusals |

**Two-week roadmap.** Assumes two engineers, and that Ridgeline IT provides SSO registration, read-only reporting access and stock API access in the first days.

| Days | Priority | Done when |
|---|---|---|
| 1–3 | Transactional persistence: PostgreSQL, constraints, queue intake, reference sync | Concurrency and crash-recovery tests pass |
| 4 | Corporate SSO | `X-User-ID` is removed |
| 5–7 | Quote editing and versions | An edit recalculates, voids approvals and reroutes |
| 8 | Notifications through the outbox | Each new assignment notifies its approver |
| 9 | Escalation: reminders, backup reassignment | An overdue request moves without lowering authority |
| 10 | Monitoring, dead-letter replay, release rehearsal | Alerts fire in a test, and a restore is proven |

Not in these two weeks: an approver web UI, the policy admin screen and any SAP integration. Without a UI, approvers cannot reasonably use this day to day, so it should be planned next or assigned to an existing front end.
