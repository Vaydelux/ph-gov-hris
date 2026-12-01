import type {Prisma} from "@prisma/client";
// Shared transaction lock coordinates participating API writers, not direct SQL.
export async function lockPayrollCalendar(tx:Prisma.TransactionClient){
 await tx.$queryRaw`SELECT 1::int AS locked FROM pg_advisory_xact_lock(715031, 1)`;
}
export async function countOverlappingPaidEmployees(tx:Prisma.TransactionClient,runId:string,from:Date,to:Date){
 const [row]=await tx.$queryRaw<{count:bigint}[]>`
 SELECT COUNT(*) AS count FROM "EmployeePayroll" cur
 WHERE cur."runId"=${runId}::uuid AND EXISTS (
   SELECT 1 FROM "EmployeePayroll" prior JOIN "PayrollRun" r ON r.id=prior."runId"
   JOIN "PayrollPeriod" p ON p.id=r."periodId"
   WHERE prior."employeeId"=cur."employeeId" AND r.id<>${runId}::uuid
     AND r.status='RELEASED' AND p."from"<=${to}::date AND p."to">=${from}::date
 )
 `;
 return Number(row.count);
}
