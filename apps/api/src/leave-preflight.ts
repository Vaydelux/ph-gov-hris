import type {Prisma} from "@prisma/client";
import {workingDaysInclusive} from "@gov-hris/contracts";
import {diagnoseLeave} from "./leave-entitlement";
import {workforceDay} from "./workforce-date";
/** Read-only structural checks, not statutory entitlement or approval. */
export async function leaveApprovalPreflight(db:Prisma.TransactionClient,row:{id:string;employeeId:string;leaveTypeId:string;startDate:Date;endDate:Date;workingDays:number;status:string},actorId:string){
 const issues=new Set<string>(),start=row.startDate,end=row.endDate;
 const iso=(d:Date)=>d.toISOString().slice(0,10);
 if(row.status!=="PENDING_HR")issues.add("INVALID_STATE");
 if(start<workforceDay()||end<start||end.getTime()-start.getTime()>30*86400000||start.getUTCFullYear()!==end.getUTCFullYear())issues.add("DATE_REVIEW");
 const [employee,type,shifts,holidays,overlap,periods,entries,pending,prior,posted,attendance]=await Promise.all([
  db.employee.findUniqueOrThrow({where:{id:row.employeeId},select:{status:true,hiredAt:true,appointmentType:true}}),
  db.leaveType.findUniqueOrThrow({where:{id:row.leaveTypeId},include:{policies:{where:{effectiveFrom:{lte:end}},take:1001}}}),
  db.employeeScheduleAssignment.findMany({where:{employeeId:row.employeeId,from:{lte:end},OR:[{to:null},{to:{gte:start}}]},include:{shift:true},take:2}),
  db.holiday.findMany({where:{date:{gte:start,lte:end}},select:{date:true}}),
  db.leaveRequest.count({where:{id:{not:row.id},employeeId:row.employeeId,status:{in:["PENDING_SUPERVISOR","PENDING_HR","APPROVED"]},startDate:{lte:end},endDate:{gte:start}}}),
  db.payrollPeriod.count({where:{from:{lte:end},to:{gte:start},OR:[{closed:true},{runs:{some:{}}}]}}),
  db.leaveLedgerEntry.findMany({where:{employeeId:row.employeeId,leaveTypeId:row.leaveTypeId,at:{lte:new Date()}},take:10001,select:{type:true,daysH:true,refId:true}}),
  db.leaveRequest.aggregate({where:{id:{not:row.id},employeeId:row.employeeId,leaveTypeId:row.leaveTypeId,status:{in:["PENDING_SUPERVISOR","PENDING_HR"]}},_sum:{workingDays:true}}),
  db.leaveApproval.findMany({where:{requestId:row.id},take:3,select:{stage:true,action:true,actorId:true}}),
  db.leaveLedgerEntry.count({where:{refId:row.id}}),
  db.attendanceDay.count({where:{employeeId:row.employeeId,date:{gte:start,lte:end}}})
 ]);
 if(employee.status!=="ACTIVE"||employee.hiredAt>start)issues.add("EMPLOYEE_REVIEW");
 if(!type.active||type.requiresDoc||type.policies.length>1000||entries.length>10000)issues.add("POLICY_OR_LEDGER_REVIEW");
 const shift=shifts[0]?.shift;
 if(shifts.length!==1||shifts[0].from>start||(shifts[0].to&&shifts[0].to<end)||!shift||shift.startMin<0||shift.endMin>1440||shift.endMin<=shift.startMin||shift.lunchMin<0||shift.lunchMin>=shift.endMin-shift.startMin||shift.graceMin<0)issues.add("SHIFT_REVIEW");
 const days=issues.has("DATE_REVIEW")?null:workingDaysInclusive(iso(start),iso(end),new Set(holidays.map(h=>iso(h.date))));
 if(days===null||days<=0||days!==row.workingDays)issues.add("WORKING_DAYS_REVIEW");
 if(overlap)issues.add("OVERLAPPING_LEAVE");
 if(periods||attendance)issues.add("PAYROLL_OR_ATTENDANCE_REVIEW");
 if(prior.length!==1||prior[0].stage!=="SUPERVISOR"||prior[0].action!=="APPROVE"||prior[0].actorId===actorId)issues.add("APPROVAL_HISTORY_REVIEW");
 if(posted)issues.add("EXISTING_LEDGER_REFERENCE");
 const initial=diagnoseLeave(employee.appointmentType,start,type.policies,entries),final=diagnoseLeave(employee.appointmentType,end,type.policies,entries);
 if(!initial.evaluable||!final.evaluable||initial.policyId!==final.policyId||initial.balanceDaysH===null)issues.add("ENTITLEMENT_REVIEW");
 else if(initial.balanceDaysH<((pending._sum.workingDays??0)+row.workingDays)*100)issues.add("INSUFFICIENT_BALANCE");
 return {requestId:row.id,structurallyReady:issues.size===0,approvalEnabled:false as const,issues:[...issues],workingDays:days,proposedDebitDaysH:Number.isSafeInteger(row.workingDays)&&row.workingDays>0?row.workingDays*100:null};
}
