# Data pack: FDE Challenge (Application/Platform): Ridgeline Quote Approvals

All data is fictional.

| File | What it is |
|---|---|
| `draft_quotes.json` | 10 draft quotes produced by the extraction team |
| `approval_rules.md` | Ridgeline's current approval policy. Implement it as configurable rules |
| `reporting_db/` | Read-only nightly export: `products.csv`, `customers.csv`, `contract_prices.csv`, `approvers.csv`, `export_metadata.json`. Load it into any database you like, or read the CSVs directly |
| `stock_api.md` | Stock API spec |
| `mock_stock_api.py` + `stock_fixture.json` | Local mock of the stock API (Python standard library only) |

Your service must not write to SAP or to the reporting database.

## Running the service

Needs Node 22.9 or later.

```sh
npm install
cp .env.example .env
npm run seed        # data/reporting_db -> data/reference, creates data/store
npm run dev         # API on http://localhost:3000, Swagger UI at /docs
MOCK_FAILURE_RATE=0 python3 data/mock_stock_api.py   # in another terminal
npm run price -- DQ-24103 DQ-24107   # pricing, stock and routing breakdown (no ids = all drafts)
npm run process:drafts               # full pipeline -> outputs/routing_results.json
npm run typecheck && npm test
```

- `data/reference/` is generated from the export and is read-only to the service.
- `data/store/` holds application data. Seeding creates missing files and never resets existing ones.
- `config/business_rules.json` holds the approval thresholds, freshness limits, confidence threshold and duplicate window. It is re-read for every quote; change `version` when you change a value. 
- `npm run price` only prints; it stores nothing.
- `npm run process:drafts` runs `quoteProcessing.ts`: it stores each quote, one specialist approval request and the audit entries. The preparer is taken as the quote's specialist. The management approver is kept in the stored routing; their request is due only after the specialist signs.
- A draft ID is processed once. Reruns report the stored result and change nothing, so **start the stock API before the first run**: "stock unavailable" flags are kept too. A known draft ID with different content is not applied; it is recorded in the audit log and printed as a warning.
- An invalid draft, or an unknown customer, stops the run before anything is stored.
- Internal workflow statuses (`needs_specialist`, `closed_duplicate`, ...) are separate from the three statuses in the output file.

## Approval API

Swagger UI is at `http://localhost:3000/docs` (raw spec: `/openapi.json`). Use **Authorize** to set `X-User-ID`.

Every `/quotes` request needs `X-User-ID` with an ID from `approvers.csv`; the role comes from that directory. This is **assessment authentication only**: anyone who can reach the server can claim any ID.

| Endpoint | Who |
|---|---|
| `POST /quotes/process` (body shaped like `data/draft_quotes.json`) | any quote specialist |
| `GET /quotes`, `GET /quotes/:id`, `GET /quotes/:id/audit` | anyone in the directory |
| `POST /quotes/:id/review` `{flagId, decision, comment}` | the assigned specialist |
| `POST /quotes/:id/approve` `{comment?}`, `/reject` `{comment}` | whoever is assigned to the current stage |
| `PATCH /quotes/:id` | returns 501 |

```
needs_specialist --sign-off--> pending_approval --management approval--> approved -> finalized
                 \--sign-off (no management needed)-------------------> approved -> finalized
needs_specialist or pending_approval --reject--> rejected
```

- The last required approval moves the quote to `approved` and `finalized` in the same request and writes the snapshot to `data/store/finalized_quotes.json`.
- The specialist is the draft's preparer (or their backup). The management request is created at sign-off, with out-of-office dates checked again then.
- `confirm` and `backorder` can resolve flags; which one applies depends on the flag. Stock-not-found and out-of-stock accept only `backorder`. `substitute`, `remove` and `change_price` are recorded but leave the flag open until editing exists. Missing prices and unresolved approvers cannot be resolved, only rejected.
- Errors are `{error, message, details?}`: 400 invalid body, 401 unknown user, 403 not assigned, 404, 409 duplicate / completed / unresolved flags, 415 non-JSON body, 422 not applicable.

## Demo with curl

Start the mock stock API and `npm run dev`, then run from the project root. Decisions are permanent: to run the demo again, delete `data/store/`, run `npm run seed` and restart.

```sh
B=http://localhost:3000
J='content-type: application/json'
W=' [HTTP %{http_code}]\n'

# Process the ten sample drafts (safe to repeat)
curl -s -w "$W" -X POST $B/quotes/process -H 'X-User-ID: S01' -H "$J" -d @data/draft_quotes.json

# 1. Specialist only: DQ-24101
curl -s -w "$W" -X POST $B/quotes/DQ-24101/approve -H 'X-User-ID: S02'   # 403, assigned to S01
curl -s -w "$W" -X POST $B/quotes/DQ-24101/approve -H 'X-User-ID: S01' -H "$J" -d '{"comment":"Pricing checked"}'   # finalized
curl -s -w "$W" -X POST $B/quotes/DQ-24101/approve -H 'X-User-ID: S01'   # 409, already finalized

# 2. Backup approver: DQ-24106 (regional manager U02 is out of office, so U04)
curl -s -w "$W" -X POST $B/quotes/DQ-24106/approve -H 'X-User-ID: U04'   # 403, specialist signs first
curl -s -w "$W" -X POST $B/quotes/DQ-24106/approve -H 'X-User-ID: S03' -H "$J" -d '{"comment":"Lines verified"}'   # pending_approval
curl -s -w "$W" -X POST $B/quotes/DQ-24106/approve -H 'X-User-ID: U02'   # 403
curl -s -w "$W" -X POST $B/quotes/DQ-24106/approve -H 'X-User-ID: U04' -H "$J" -d '{"comment":"Approved as backup"}'   # finalized
curl -s -w "$W" $B/quotes/DQ-24106/audit -H 'X-User-ID: U04'

# 3. Review flags: DQ-24103 (line 3 is not in the stock API)
curl -s -w "$W" -X POST $B/quotes/DQ-24103/approve -H 'X-User-ID: S01'   # 409, unresolved flag
curl -s -w "$W" -X POST $B/quotes/DQ-24103/review -H 'X-User-ID: S01' -H "$J" -d '{"flagId":"part_not_found:3","decision":"substitute","comment":"Find an equivalent"}'   # recorded, still open
curl -s -w "$W" -X POST $B/quotes/DQ-24103/review -H 'X-User-ID: S01' -H "$J" -d '{"flagId":"part_not_found:3","decision":"backorder","comment":"Customer accepts backorder"}'   # resolved
curl -s -w "$W" -X POST $B/quotes/DQ-24103/approve -H 'X-User-ID: S01'   # pending_approval
curl -s -w "$W" -X POST $B/quotes/DQ-24103/approve -H 'X-User-ID: U05'   # finalized

# 4. Rejection, duplicate, editing
curl -s -w "$W" -X POST $B/quotes/DQ-24102/reject -H 'X-User-ID: S02' -H "$J" -d '{"comment":"Customer withdrew the RFQ"}'
curl -s -w "$W" -X POST $B/quotes/DQ-24110/approve -H 'X-User-ID: S02'   # 409, duplicate of DQ-24102
curl -s -w "$W" -X PATCH $B/quotes/DQ-24105 -H 'X-User-ID: S02'          # 501
curl -s -w "$W" $B/quotes -H 'X-User-ID: S01'
```
