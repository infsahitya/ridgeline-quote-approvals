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
npm run dev         # GET http://localhost:3000/health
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
