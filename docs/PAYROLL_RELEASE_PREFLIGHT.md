# Payroll release preflight — PR #2

Status: draft; not approved for staging migration or production release.

## Why this gate exists

The candidate resolves a Prisma enum/model name collision by changing `Role.code` to a unique String. It also names the two existing Employee/UserProfile relations and generates package-local clients from the canonical schema. The two employee/profile foreign-key scalars now explicitly use PostgreSQL UUIDs, matching their referenced primary keys. Successful schema validation, generated clients, mocked tests, fresh-database PostgreSQL integration, typechecks and build artifacts do not demonstrate compatibility with an existing database.

Do not run db push, migrate reset, or migrate deploy against an existing environment based solely on these results. No actual database state has been inspected for this document.

## 1. Read-only inventory

A database owner should select an authorized staging database or sanitized restore with the same schema as the intended target. Confirm environment identity without logging connection strings. Run the following metadata inspection in a read-only transaction; adjust schema/table names only after verifying actual mappings.

```sql
BEGIN READ ONLY;
SELECT current_database(), current_schema();
SELECT table_schema, table_name, column_name, data_type, udt_schema, udt_name, is_nullable, column_default
FROM information_schema.columns
WHERE (table_name, column_name) IN
  (('Role','code'), ('UserProfile','employeeId'), ('Employee','userId'))
ORDER BY table_schema, table_name, column_name;
SELECT n.nspname AS type_schema, t.typname, e.enumlabel
FROM pg_type t
JOIN pg_namespace n ON n.oid = t.typnamespace
JOIN pg_enum e ON e.enumtypid = t.oid
WHERE t.typname = 'Role'
ORDER BY n.nspname, e.enumsortorder;
SELECT schemaname, tablename, indexname, indexdef
FROM pg_indexes
WHERE tablename IN ('Role','UserProfile','Employee')
ORDER BY schemaname, tablename, indexname;
SELECT n.nspname AS table_schema, c.relname AS table_name,
       con.conname, pg_get_constraintdef(con.oid) AS definition
FROM pg_constraint con
JOIN pg_class c ON c.oid = con.conrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relname IN ('Role','UserProfile','Employee')
ORDER BY n.nspname, c.relname, con.conname;
SELECT table_schema, table_name
FROM information_schema.tables
WHERE table_name = '_prisma_migrations';
ROLLBACK;
```

If the intended tables exist, check aggregate null/duplicate counts for role codes and mismatches between the two existing employee/profile links using the confirmed schema-qualified identifiers. Verify existing role-code values and authorization policy with the owner. Do not export employee records, payroll data, or credentials into CI logs or the PR.

## 2. Review a candidate migration

- If Role.code already uses text with a unique constraint, do not invent an enum-to-text migration. Check all other schema drift and migration history.
- If it is an enum, prepare a migration against the actual restored schema. Preserve each existing code, uniqueness, grants and referencing constraints; inspect defaults and dependencies before considering an explicit cast. Do not drop an enum type merely because the candidate schema omits it.
- If tables are missing or existing constraints differ, stop and resolve the baseline before generating a migration.
- If either employee/profile foreign key is text rather than UUID, inventory invalid UUID strings and orphan counts on the isolated restore; review dependent constraints, casts, locks and recovery before approving any type change. Preserve both independently named links.
- Use the repository-pinned Prisma CLI to generate a migration diff against the staging baseline and canonical candidate schema. Review the generated SQL for destructive statements, locks, defaults, foreign keys, and data conversions. Do not treat the invalid base Prisma source as a reliable migration baseline.
- Rehearse backup/restore and rollback or forward recovery on the isolated restore. Capture redacted diff, exact candidate SHA and sign-off. No production migration without separate approval.

## 3. Staging integration qualification

Run against real PostgreSQL with the candidate generated clients and synthetic records, not the production database or mocked transactions alone. Use an isolated Redis/worker environment if the full workflow needs it.

| Case | Required result |
| --- | --- |
| Verify/approve happy paths | State and one audit record commit together |
| Stale-state transition | Conditional update rejects; no additional audit row |
| Audit write forced to fail | Transition and all related writes roll back |
| Two simultaneous releases | Exactly one release succeeds; no duplicate payslips or loan postings |
| Release fails after intermediate writes | State, payslips, attendance, loan ledger and audit remain unchanged |
| Successful release | Expected side effects and releasing actor persist |
| RBAC | Authorized roles retain expected permissions; denied roles cannot release payroll |
| Employee/profile relations | Both existing links resolve as intended; no orphan or changed links |

Use independent connections for concurrency cases; assert actual committed rows after completion. Include checks for pre-existing unique constraints and matching role-code values after migration. Do not infer statutory compliance from these transaction tests.

## 4. Release decision

Keep PR #2 draft until reviewed migration/no-migration decision, real integration results, latest CI, and reviewer approval exist for the same candidate. Production deployment and actual migration are separate authorized steps. Portfolio evidence may describe the independent prototype, verified mocked CI and exact-commit disposable PostgreSQL results only; it must not describe this draft as deployed, legally compliant, or qualified against an existing database.

Record evidence links, exact commit SHA, staging schema baseline, migration review decision, test outcomes and outstanding risks before changing release status.

## 5. Automated qualification baseline and remaining boundaries

At commit `c5651d5385febb09be087a6be1fea6477dc2dd2e`, both the API/worker and disposable PostgreSQL jobs passed: https://github.com/Vaydelux/ph-gov-hris/actions/runs/46416339146. The CI database uses synthetic records and is newly created on the runner. This is not a migration rehearsal or evidence that statutory policy is correct.

The subsequent candidate adds atomic worker claims and snapshot replacement, completed-report signing restrictions, report authorization tests, and three additional real PostgreSQL scenarios (stale delivery, rollback, concurrent computation). Qualify their exact head before citing them as passing. A queued computation transaction now has a 60-second timeout; load testing with representative synthetic employee counts and recovery of legacy stranded COMPUTING runs remain necessary. Do not silently requeue historical records. The Redis enqueue/DB transaction boundary, report generation authorization policy and full worker/storage integration still require dedicated qualification.

## 6. Qualified performance and recovery baseline

Exact candidate: `0a416525f5c496b034d1cee3b091c3f77f9bce12`. All five CI jobs passed: https://github.com/Vaydelux/ph-gov-hris/actions/runs/46420612706. The earlier `71b77cd` baseline passed 26 unit tests and 14 PostgreSQL/Redis integration scenarios; this candidate passed 26 unit tests and 15 integration scenarios plus three independent scale jobs.

| Synthetic employees | Compute time (ms) | Prisma query events |
| ---: | ---: | ---: |
| 100 | 166 | 23 |
| 500 | 245 | 39 |
| 1000 | 349 | 59 |

These are individual measurements from separate CI runners, not before/after comparisons or hosted-production performance guarantees. They use fictional employee fixtures with one attendance row each, one salary grade, synthetic contribution rules and no representative allowance/loan distribution. Snapshot counts, aggregate totals, attendance records, replay behavior and structural query budgets were asserted. Release throughput and realistic attendance density still need qualification.

The worker's recovery switch `HRIS_RECONCILE_QUEUED=1` is off by default. Enable only after reviewing old queue IDs, audited queued intents, current worker deployment compatibility and the operational log. The reconciler scans at most 50 records per lane per cycle, waits at least two minutes after creation, checks both canonical and legacy job IDs, and leaves terminal/unaudited records for review. Missing eligible delivery is repaired using stable IDs. It is not an outbox, does not automatically revive stranded COMPUTING/PROCESSING or terminal runs, and does not guarantee exactly-once external side effects.

## 7. Report storage lifecycle and operator inventory

The subsequent candidate separates upload, metadata publication, reference verification and losing-attempt deletion. A lost upload response or unknown database commit must never trigger speculative deletion. Each upload has a fresh attempt-specific key; only a confirmed losing attempt with no generated-file reference is eligible for immediate cleanup. A failed cleanup is recorded as retained, not as a reason to regenerate a completed report.

For hosted staging qualification, use a dedicated private synthetic bucket/environment with no production employee files. Confirm bucket privacy, service-side credentials, direct Data API grants/RLS and expiry behavior for signed URLs. Exercise upload, inaccessible object, simulated response loss, duplicate completion, storage failure and cleanup denial. Verify actual committed metadata and storage contents after each case. Never log signed URLs or object payloads.

For legacy orphans, inventory attempt keys and object age through the Storage API, then compare against GeneratedFile.storagePath in the approved isolated database. Missing metadata is not proof that deletion is safe: exclude in-flight jobs, ambiguous commits, retained artifacts and legal holds. Use a read-only inventory and manual owner-approved remediation plan. Do not delete storage metadata via SQL or automatically delete hosted files. No hosted storage or migration was performed as part of these changes.

## 8. Authenticated transport and lifecycle evidence

The qualified candidate `e32d447` passed all six jobs (46 unit tests, 17 database/Redis integration tests, three denser workload tests and both browser build modes): https://github.com/Vaydelux/ph-gov-hris/actions/runs/46444116126. It computed 1,000 synthetic employees with 20,000 attendance rows in 697 ms and released them in 222 ms (60/19 Prisma query events). These are individual synthetic CI measurements, not production SLAs.

The subsequent `953cf3e` workflow (https://github.com/Vaydelux/ph-gov-hris/actions/runs/46447063255) passed the signed-JWT HTTP suite, PostgreSQL/Redis suite, frontend builds and four scale jobs, including 2,500 employees with 50,000 attendance rows (1,464 ms compute; 484 ms release; 120/34 Prisma query events). API typecheck failed on test-only JSON response typings; do not cite the whole candidate as green. The newer branch corrects the typings and adds reconciliation and Chromium qualification.

The authentication guard validates the configured issuer, authenticated audience, RS256/ES256 signatures and required subject/expiry/issued-at claims, then resolves current grants from PostgreSQL. Browser sign-in uses the Supabase SDK with a publishable/legacy anon key, per-tab session storage and automatic token refresh. The API verifies every token independently; never expose a service-role key in Vite configuration. Password recovery remains administrator-managed until a dedicated recovery workflow is qualified. A signed-out browser session does not imply instantaneous revocation of every previously issued JWT.

The self-service payslip endpoint resolves account ownership on the server and returns released snapshots only. Conflicting identity links fail closed. The read-only reconciliation endpoint checks aggregate totals, snapshot counts and release artifact counts/amounts under a repeatable-read transaction; a balanced diagnostic is not statutory compliance, approval, individual loan reconciliation, or authorization to disburse.

The isolated HTTP and Chromium fixture uses real JWT signatures, NestJS, PostgreSQL and Redis, with a simulated Auth/JWKS/storage-signing service. It does not qualify actual hosted Supabase Auth, bucket privacy, token refresh/rotation or existing employee records. No designated HRIS staging project is available in the connected account. Do not substitute another project's environment. No live database migration, hosted storage operation or actual employee data processing was performed.

## 9. Workforce review, reconciliation and operational visibility

Qualified baseline `19a687c` passed all ten jobs (47 unit, 19 PostgreSQL/Redis, nine shared HTTP scenarios, one Chromium scenario, one worker scenario and four scale scenarios), workflow https://github.com/Vaydelux/ph-gov-hris/actions/runs/46457850540. The 2,500-employee fixture with 50,000 attendance records computed in 2,124 ms and released in 739 ms (120/37 query events), including loan balance settlement.

The subsequent candidate adds a read-only loan diagnostic requiring one documented disbursement, positive payment amounts and unique references. Unsupported adjustments/reversals, missing opening entries, ambiguous references and unsafe totals require review; an apparent discrepancy is not an instruction to rewrite a balance. The diagnostic has a 10,000-entry cap and does not settle schedules or validate the underlying receipts. Review all historical opening amounts, approvals, disbursements, payments and schedules before enabling the balance-decrement implementation on an existing database.

Attendance correction approval is limited to an existing same-day clock interval, a unique effective shift assignment and an ordinary weekday without a holiday or approved leave. The transaction locks overlapping existing payroll-period rows in stable order (shared with API generation), rejects any overlapping run or closed period, locks the attendance source and verifies the old value before applying the engine. The approval, adjustment status and audit insert are atomic. No self-approval. This does not coordinate unreviewed external imports, concurrent external period creation, or historical edits to shift definitions; those writers must be qualified before deployment. The existing engine's weekday, lunch, grace and OT rules are not statutory or agency-specific certification. Special shifts, rest days, holidays, partial/overnight intervals and finalized payroll corrections require separate review.

Leave review supports supervisor forwarding and authorized rejection only, with transactional status, approval record and audit. Final HR approval, leave filing, approved cancellation, entitlement/calendar validation and payroll attendance integration remain gated. No leave debit is generated by these new review actions.

The operations screen exposes only database intent counts and queued records older than 15 minutes, under settings.manage. These are not Redis job counts, worker-health proof or an automatic retry mechanism. The six-size CI matrix extends synthetic workloads to 5,000 and 10,000 employees (up to 200,000 attendance records). Do not publish measurements before exact-head CI completes. No actual employee records, hosted storage or live migration were used.

## 10. Financial diagnostic and workforce concurrency hardening

Baseline fc347be9ff5b3b1d9ee61f54d6bec9d29c369120 passed all 14 jobs (https://github.com/Vaydelux/ph-gov-hris/actions/runs/46464887172). This subsequent candidate must be qualified independently. Payroll reconciliation counts individual gross-minus-deduction identity violations, including equal and opposite net errors hidden by aggregate totals, and negative gross/deduction/loan amounts. It is still read-only and does not authenticate payroll inputs or certify statutory rules.

Individual scoped loan diagnostics now include a bounded schedule comparison (at most 1,000 entries): sequence, term count, amount, paid marker completeness, principal, aggregate payments and outstanding balance. Matching aggregates are not proof of receipt allocation, interest treatment or authorized settlement. No schedule rows are automatically marked paid, no manual payment is enabled, and no ledger entry is repaired. Review supported products, historical evidence, receipt identity, allocation policy and reconciliation under concurrent payroll release before enabling writes.

Workforce default month, summary, effective supervision and leave entitlement use Philippine business dates. Pending leave filing, cancellation and review acquire the employee row lock; review re-reads request state and scope after waiting. This coordinates these API writers only, not direct SQL, external imports, or other unqualified writers. HR final approval and attendance integration remain gated.

Required further qualification: independent payroll/report worker contention; real staged Auth, session revocation, RLS/grants and Storage; migration baseline and restore drill; verified statutory/agency rules, maker-checker role policy, loan receipts and installment allocation. No production changes or portfolio claims are authorized by this diagnostic work.

## 11. Consolidated recovery and financial/security qualification

Candidate 0fe7f51 had an undefined runId in reconciliation. Four dependent CI lanes failed; do not call that candidate green. The repair uses the endpoint's actual id parameter. The full next candidate requires independent qualification.

Production payroll generation, computation, verify, approve and release fail closed unless the operator sets HRIS_PAYROLL_POLICY_APPROVED=1 after documented review; production computation additionally rejects demo rules. This flag is an operational gate, not an attestation that the arithmetic is statutory-compliant. Existing approved historical runs still need independent provenance review. The configured rule shape rejects mid-period changes, missing contribution rates, inverted bounds, invalid basis points and withholding tables with missing, overlapping, gapped or discontinuous thresholds. The current threshold model uses excess-over semantics with contiguous boundaries; no statutory rates were invented. Payroll arithmetic uses exact integer ratio rounding for basis points, daily rate, overtime and late/undertime in the shared engine. Partial loan deductions and invalid attendance inputs are rejected for review.

Payroll release validates individual net arithmetic and requires a documented, reconciled loan opening/payment history (bounded to 1,000 ledger entries per loan). Synthetic fixtures now record opening disbursements. No manual payment route or schedule settlement was enabled. Pending leave remains non-financial; final approval still requires policy, source calendar, payroll lock and debit semantics qualification.

UserProfile.tokensValidAfter is an optional new schema field checked against signed access-token iat. This invalidates old HRIS access tokens after an authorized cutoff change; it does not revoke Supabase refresh sessions or prevent fresh provider token issuance. No admin mutation route or provider session change was added. Hosted migration review must account for this column and the new lookup indexes for loan posting references, leave policy dates and effective shifts. Rehearse schema changes and EXPLAIN on an isolated restore before production; index declarations are not evidence of observed speedup. Correlation headers are constrained to safe length and characters.

CI additionally extracts generated payslip text with pdftotext and checks fictional owner, amount and absence of the other employee. No actual employee data, hosted database, migrations or portfolio deployment changed.

## 12. Structured reporting and governance candidate

171b0af completed 13/14 CI lanes; the new extracted-text assertion failed because the worker printed raw snapshot JSON and wrapped the fictional employee name. The new template emits explicit historical identity, reference, period, gross, deductions and net, escaped with no raw snapshot dump. The shared worker test also submits a synthetic payroll generation job and four reports, verifies committed payroll snapshots and report outputs, and does not claim guaranteed temporal overlap.

Computed runs now retain a canonical, SHA-256-hashed policy input snapshot (model version, period, selected rule values and tax brackets). This detects accidental snapshot mutation, not malicious database-owner edits or statutory correctness. Production transitions require distinct maker, verifier, approver and releaser plus valid non-demo evidence; synthetic scale tests exercise strict actor separation through HRIS_PAYROLL_REQUIRE_SEPARATION. Release verifies run-level exact totals, nonempty employee count and attendance snapshot counts in addition to prior per-line and ledger controls. Existing approved historical runs without evidence require review; no evidence is backfilled. The four-role separation choice requires agency approval before production enablement.

Pending leave filing validates lunch and grace configuration; supervisor/HR decisions reject unexpected prior approval history. Final approval and debit remain gated. Manual loan receipt allocation remains gated. New independent CI lane reconstructs schema SQL from an empty disposable PostgreSQL database and compares it against Prisma schema; it is not an upgrade rehearsal against actual historical data or a hosted migration. No provider session mutation, production data or portfolio change is made.

## 13. Cross-period integrity and leave preflight

The 6bc9da4 baseline passed 15/15. Generation uses a calendar advisory lock and rejects overlapping noncancelled runs; release uses the same lock and rejects employees included in overlapping released runs, including legacy distinct period IDs. External SQL writers remain uncoordinated; legitimate supplemental/retroactive payroll requires a separate model. Reconciliation exposes overlapping paid employee counts. HR leave preflight reports structural readiness only, not final authority or a ledger debit. New date/reference indexes need upgrade qualification. No hosted mutations.

## 14. Receipt qualification and baseline upgrade

LoanReceipt provides a globally unique receipt ID and unique ledger/installment links. The internal test-only function rejects non-disposable environments, mismatched replay, partial amounts and unallocated history. It posts loan balance, exact next installment, ledger, receipt and audit in one transaction. No HTTP route or production activation; payroll posting still does not allocate schedule rows. Real receipt issuance, reconciliation of historic allocations, actor scope and interest/partial-payment policy remain gated. The upgrade lane starts from exact 6bc9da4 schema, inserts one synthetic historical payroll run, generates additive SQL, verifies no Prisma drift, then dumps/restores into another disposable database and rechecks the fixture. This is not evidence for a real historical database or all migration cases.
