import { Controller,Get,Inject } from "@nestjs/common";
import { RequirePermissions } from "./auth";
import { PrismaService } from "./platform";

@Controller("operations")
@RequirePermissions("settings.manage")
export class OperationsController{
 constructor(@Inject(PrismaService)private readonly prisma:PrismaService){}
 @Get("queue-intents")
 async queueIntents(){
  // Database-backed diagnostic, not Redis health or proof of queue delivery.
  // No job payloads, employee data, provider identifiers or mutable actions.
  const now=new Date(),cutoff=new Date(now.getTime()-15*60*1000);
  return this.prisma.$transaction(async tx=>{
   const [payroll,reports,oldPayroll,oldReports]=await Promise.all([
    tx.payrollRun.groupBy({by:["status"],_count:{_all:true}}),
    tx.reportRun.groupBy({by:["status"],_count:{_all:true}}),
    tx.payrollRun.count({where:{status:"QUEUED",createdAt:{lt:cutoff}}}),
    tx.reportRun.count({where:{status:"QUEUED",createdAt:{lt:cutoff}}}),
   ]);
   return {asOf:now.toISOString(),source:"DATABASE_INTENTS",queuedAgeThresholdMinutes:15,
    payroll:Object.fromEntries(payroll.map(x=>[x.status,x._count._all])),
    reports:Object.fromEntries(reports.map(x=>[x.status,x._count._all])),
    olderQueued:{payroll:oldPayroll,reports:oldReports}};
  },{isolationLevel:"RepeatableRead"});
 }
}
