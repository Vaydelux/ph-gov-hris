# Payroll transaction integrity hardening

## Finding
The active NestJS module imports `apps/api/src/payroll.ts`. Its verification/approval transitions previously updated payroll state and wrote the audit row in separate operations. Release committed payslips, loan postings, attendance finalization and RELEASED status before attempting the audit insert. An audit database failure could therefore leave a state-changing payroll operation without its required audit record. The transition precondition was also read before the write, permitting concurrent requests to race on stale state.

## Correction
- Verify/approve state changes use a conditional update on the state that was read.
- State transition and audit row are written in the same Prisma transaction.
- Release reads the approved run and payroll lines inside the transaction.
- Release uses an APPROVED → RELEASED compare-and-set; competing releases fail and roll back.
- Payslips, loan ledger writes, attendance finalization, release state and audit insert commit or roll back together.
- The releasing actor is recorded on loan ledger postings instead of the literal `system`.

## Scope boundary
No statutory rates, payroll formula, salary schedule, loan-priority policy, production database, Supabase settings, schema migration or bank-file behavior is changed. Unit tests use mocked Prisma transaction clients; production PostgreSQL concurrency/rollback behavior still requires a staging integration test before deployment.

## Qualification environment repair
The first workflow run stopped before the new tests because Prisma rejected pre-existing block-comment syntax in the shared schema. Comments were converted to Prisma-supported line comments only; model declarations, fields, enums, indexes, relations and defaults were not changed. The workflow now validates the schema explicitly before client generation.

## Shared schema correction
Prisma validation also found a type-name collision: the schema declared both `enum Role` and `model Role`. The application resolves role codes from database-managed Role records, so `Role.code` is a unique String rather than a duplicate enum. All remaining enum values were expanded to Prisma's supported multiline syntax. This changes no model, field name, relation, index, or database data; if an older database contains the invalid draft enum, a reviewed migration will be needed before applying the corrected schema. No migration was generated or applied in this PR.

## Explicit employee/profile relation names
The shared schema contains two separate unique foreign-key links between Employee and UserProfile (UserProfile.employeeId and Employee.userId). Prisma cannot infer two unnamed relations between the same models. The existing scalar columns are preserved and the two relations are explicitly named with inverse relation fields; no columns or database records are changed.
