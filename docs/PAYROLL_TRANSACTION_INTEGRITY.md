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

## Active API compilation boundary
The active Nest application imports the root `auth.ts` and `payroll.ts` modules. Older duplicate modules remain under `src/auth/`, `src/payroll/`, `src/hr/`, `src/talent/`, `src/money/`, and `src/prisma/`, and are not imported by `app.module.ts`. The API TypeScript project now excludes those legacy paths rather than pretending they are production code. The canonical root Prisma schema generates the client into the active API package, and Express request/response types are declared explicitly. The legacy schema under `apps/api/prisma/` remains untouched and is not used by package scripts.

## Shared API/worker Prisma client generation
The canonical root schema now generates API and worker clients into their respective workspace `.prisma/client` directories. Both TypeScript projects resolve `@prisma/client` through their package-local wrappers, while the shared payroll-processing source resolves through the active project's path mapping. The legacy unused worker processor file is excluded from the worker typecheck; the running worker entrypoint calls the shared `computeRun` implementation directly. The CI gate now typechecks both active API and worker projects.

## Follow-up typecheck correction
The first generated-client attempt confirmed Prisma's guard against writing into the `@prisma/client` package itself. The generators now target each workspace's supported `.prisma/client` directory, and TypeScript path mappings point directly to the generated declarations. The active Supabase guard also now calls its injected `this.prisma` service rather than an undefined free variable.

## Worker compiler path resolution
The first worker typecheck found its tsconfig lacked `baseUrl` while using workspace path aliases. The worker now uses the same package-local base URL convention as the API; no runtime code changes.

## Build artifact qualification
The workflow now also builds the Nest API and worker outputs after their typechecks, so CI validates both compile-time types and the actual distributable build steps. This still does not deploy either service or connect to a database/Redis instance.
