import { workforceDay } from "./workforce-date";
import { BadRequestException,Body,ConflictException,Controller,ForbiddenException,Get,Inject,NotFoundException,Param,Post,Query } from "@nestjs/common";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { CurrentUser,type AuthUser } from "./auth";
import { PrismaService,writeAudit } from "./platform";
import { has,linkedEmployee,workforceScope } from "./workforce-scope";
import { processAttendance } from "@gov-hris/contracts";
import { diagnoseLoan, diagnoseLoanSchedule } from "./loan-reconciliation";
import { diagnoseLeave } from "./leave-entitlement";
import {leaveApprovalPreflight} from "./leave-preflight";

const uuid=z.string().uuid();
const decision=z.object({action:z.enum(["APPROVE","REJECT"]),note:z.string().trim().min(5).max(500)}).strict();
const pagination=z.object({page:z.coerce.number().int().min(1).max(10000).default(1),pageSize:z.coerce.number().int().min(1).max(100).default(20)}).strict();
function validated<T>(s:z.ZodType<T,z.ZodTypeDef,unknown>,raw:unknown):T{const p=s.safeParse(raw);if(!p.success)throw new BadRequestException({code:"INVALID_INPUT",message:"Invalid review input."});return p.data;}
function validId(id:string){if(!uuid.safeParse(id).success)throw new NotFoundException();}
function conflict(code:string,message:string):never{throw new ConflictException({code,message});}
@Controller("workforce/review")
export class WorkforceReviewController{
 constructor(@Inject(PrismaService)private readonly prisma:PrismaService){}
 @Get("corrections")
 async corrections(@Query()raw:unknown,@CurrentUser()user:AuthUser){
  if(!has(user,"attendance.adjust"))throw new ForbiddenException();
  const p=validated(pagination,raw);
  return this.prisma.$transaction(async db=>{
   const scope=await workforceScope(db,user,"attendance");
   const me=await linkedEmployee(db,user);
   const where={employee:scope,employeeId:me?{not:me.id}:undefined,status:"PENDING" as const,requestedBy:{not:user.sub}};
   const [rows,total]=await Promise.all([db.attendanceAdjustment.findMany({where,orderBy:[{createdAt:"asc"},{id:"asc"}],skip:(p.page-1)*p.pageSize,take:p.pageSize,select:{id:true,date:true,kind:true,oldValue:true,newValue:true,employee:{select:{firstName:true,lastName:true}},attendance:{select:{finalized:true}}}}),db.attendanceAdjustment.count({where})]);
   return {rows:rows.map(({employee,attendance,...x})=>({...x,date:x.date.toISOString().slice(0,10),employeeName:employee.firstName+" "+employee.lastName,finalized:attendance?.finalized??null})),total,...p};
  },{isolationLevel:"RepeatableRead"});
 }
 @Post("corrections/:id")
 async correct(@Param("id")id:string,@Body()raw:unknown,@CurrentUser()user:AuthUser){
  validId(id);const input=validated(decision,raw);
  if(!has(user,"attendance.adjust"))throw new ForbiddenException();
  return this.prisma.$transaction(async db=>{
   const scope=await workforceScope(db,user,"attendance");
   const adj=await db.attendanceAdjustment.findFirst({where:{id,employee:scope}});
   if(!adj)throw new NotFoundException();
   const me=await linkedEmployee(db,user);
   if(adj.requestedBy===user.sub||me?.id===adj.employeeId)throw new ForbiddenException();
   if(adj.status!=="PENDING")conflict("INVALID_STATE","Correction already decided.");
   if(input.action==="APPROVE"){
    // Serialize with payroll generation using existing period rows. Only this API's
    // writers are coordinated; external imports/period creation require deployment review.
    await db.$queryRaw`SELECT id FROM "PayrollPeriod" WHERE "from"<=${adj.date}::date AND "to">=${adj.date}::date ORDER BY id FOR UPDATE`;
    if(await db.payrollPeriod.count({where:{from:{lte:adj.date},to:{gte:adj.date},OR:[{closed:true},{runs:{some:{}}}]}}))
      conflict("PAYROLL_LOCKED","A payroll run or closed period covers this date.");
    if(!adj.attendanceId)conflict("SOURCE_REVIEW","Existing attendance source required.");
    await db.$queryRaw`SELECT id FROM "AttendanceDay" WHERE id=${adj.attendanceId}::uuid FOR UPDATE`;
    const row=await db.attendanceDay.findUnique({where:{id:adj.attendanceId!}});
    if(!row||row.employeeId!==adj.employeeId||row.date.getTime()!==adj.date.getTime()||row.finalized)conflict("SOURCE_REVIEW","Attendance source changed or is finalized.");
    if(!["INCOMPLETE","ON_TIME","LATE","UNDERTIME","LATE_AND_UNDERTIME"].includes(row.status)||!["CLOCK_IN","CLOCK_OUT"].includes(adj.kind))
      conflict("SCHEDULE_REVIEW","Special attendance or adjustment requires manual review.");
    if([0,6].includes(adj.date.getUTCDay())||await db.holiday.count({where:{date:adj.date}}))conflict("SCHEDULE_REVIEW","Weekend or holiday requires separate review.");
    if(await db.leaveRequest.count({where:{employeeId:adj.employeeId,status:"APPROVED",startDate:{lte:adj.date},endDate:{gte:adj.date}}}))conflict("LEAVE_REVIEW","Approved leave overlaps this attendance date.");
    const assignments=await db.employeeScheduleAssignment.findMany({where:{employeeId:adj.employeeId,from:{lte:adj.date},OR:[{to:null},{to:{gte:adj.date}}]},include:{shift:true},take:2});
    if(assignments.length!==1)conflict("SCHEDULE_REVIEW","Exactly one effective shift assignment is required.");
    const shift=assignments[0].shift;
    if(shift.startMin<0||shift.endMin>1440||shift.endMin<=shift.startMin||shift.lunchMin<0||shift.lunchMin>=shift.endMin-shift.startMin||shift.graceMin<0)conflict("SCHEDULE_REVIEW","Unsupported shift configuration.");
    const old=adj.kind==="CLOCK_IN"?row.clockIn:row.clockOut;
    if((old===null?null:String(old))!==adj.oldValue||!adj.newValue||!/^([01]\d|2[0-3]):[0-5]\d$/.test(adj.newValue))conflict("STALE_CORRECTION","Clock source or proposal changed.");
    const [h,m]=adj.newValue.split(":").map(Number),next=h*60+m;
    const clockIn=adj.kind==="CLOCK_IN"?next:row.clockIn,clockOut=adj.kind==="CLOCK_OUT"?next:row.clockOut;
    if(clockIn===null||clockOut===null||clockIn<0||clockOut>=1440||clockOut<=clockIn)conflict("CLOCK_REVIEW","Complete same-day clock interval required.");
    const computed=processAttendance({clockIn,clockOut,shift:{...shift,id:shift.id},isHoliday:false,isRestDay:false});
    await db.attendanceDay.update({where:{id:row.id},data:{clockIn,clockOut,...computed,source:"ADJUSTMENT"}});
   }
   const status=input.action==="APPROVE"?"APPROVED":"REJECTED";
   const changed=await db.attendanceAdjustment.updateMany({where:{id,status:"PENDING"},data:{status,decidedBy:user.sub,decidedAt:new Date()}});
   if(changed.count!==1)conflict("INVALID_STATE","Correction changed concurrently.");
   await writeAudit(db,{actorId:user.sub,actorName:user.fullName,action:"attendance.review_correction",entity:"AttendanceAdjustment",entityId:id,before:{status:"PENDING"},after:{status,reviewNote:input.note},requestId:randomUUID()});
   return {id,status};
  });
 }
 @Get("leave/:id/preflight")
 async leavePreflight(@Param("id")id:string,@CurrentUser()user:AuthUser){
  validId(id);if(!has(user,"leave.approve.hr"))throw new ForbiddenException();
  return this.prisma.$transaction(async db=>{
   const scope=await workforceScope(db,user,"leave");
   const row=await db.leaveRequest.findFirst({where:{id,employee:scope}});
   if(!row)throw new NotFoundException();
   const me=await linkedEmployee(db,user);
   if(me?.id===row.employeeId)throw new ForbiddenException();
   return leaveApprovalPreflight(db,row,user.sub);
  },{isolationLevel:"RepeatableRead"});
 }
 @Post("leave/:id")
 async reviewLeave(@Param("id")id:string,@Body()raw:unknown,@CurrentUser()user:AuthUser){
  validId(id);const input=validated(decision,raw);
  return this.prisma.$transaction(async db=>{
   const scope=await workforceScope(db,user,"leave");
   const initial=await db.leaveRequest.findFirst({where:{id,employee:scope},select:{employeeId:true}});
   if(!initial)throw new NotFoundException();
   // Shared lock order with filing and pending cancellation. Re-read state and scope after waiting.
   await db.$queryRaw`SELECT id FROM "Employee" WHERE id=${initial.employeeId}::uuid FOR UPDATE`;
   const currentScope=await workforceScope(db,user,"leave");
   const row=await db.leaveRequest.findFirst({where:{id,employeeId:initial.employeeId,employee:currentScope}});
   if(!row)throw new NotFoundException();
   const me=await linkedEmployee(db,user);
   if(me?.id===row.employeeId)throw new ForbiddenException();
   const stage=row.status==="PENDING_SUPERVISOR"?"SUPERVISOR":row.status==="PENDING_HR"?"HR":null;
   if(!stage)conflict("INVALID_STATE","Leave request already decided.");
   if(!has(user,stage==="SUPERVISOR"?"leave.approve.supervisor":"leave.approve.hr"))throw new ForbiddenException();
   if(stage==="HR"&&input.action==="APPROVE")conflict("POLICY_REVIEW","Final approval requires qualified entitlement, calendar and payroll integration.");
   if(await db.leaveLedgerEntry.count({where:{refId:id}}))conflict("LEDGER_REVIEW","Existing ledger activity requires review.");
   const prior=await db.leaveApproval.findMany({where:{requestId:id},select:{stage:true,action:true},take:3});
   if(stage==="SUPERVISOR"&&prior.length||stage==="HR"&&(prior.length!==1||prior[0].stage!=="SUPERVISOR"||prior[0].action!=="APPROVE"))
     conflict("APPROVAL_HISTORY_REVIEW","Unexpected leave approval history requires review.");
   const status=input.action==="REJECT"?"REJECTED":"PENDING_HR";
   const changed=await db.leaveRequest.updateMany({where:{id,status:row.status},data:{status}});
   if(changed.count!==1)conflict("INVALID_STATE","Leave request changed concurrently.");
   await db.leaveApproval.create({data:{requestId:id,stage,actorId:user.sub,action:input.action,note:input.note}});
   await writeAudit(db,{actorId:user.sub,actorName:user.fullName,action:"leave.review",entity:"LeaveRequest",entityId:id,before:{status:row.status},after:{status,stage},requestId:randomUUID()});
   return {id,status};
  });
 }
 @Get("leave-entitlement")
 async entitlement(@CurrentUser()user:AuthUser){
  return this.prisma.$transaction(async db=>{
   const me=await linkedEmployee(db,user);
   if(!me) return {asOf:workforceDay().toISOString().slice(0,10),rows:[]};
   const employee=await db.employee.findUniqueOrThrow({where:{id:me.id},select:{appointmentType:true}});
   const asOf=workforceDay();
   const types=await db.leaveType.findMany({where:{active:true},select:{id:true,name:true,code:true,requiresDoc:true,policies:{where:{effectiveFrom:{lte:asOf}},take:1001}},orderBy:{code:"asc"},take:101});
   if(types.length>100)conflict("POLICY_REVIEW","Too many leave types for bounded diagnostic.");
   const entries=await db.leaveLedgerEntry.findMany({where:{employeeId:me.id,at:{lte:new Date()}},select:{leaveTypeId:true,type:true,daysH:true,refId:true},take:10001});
   if(entries.length>10000||types.some(t=>t.policies.length>1000))conflict("LEDGER_REVIEW","Diagnostic history exceeds bounded limit.");
   return {asOf:asOf.toISOString().slice(0,10),rows:types.map(t=>({id:t.id,name:t.name,code:t.code,requiresDoc:t.requiresDoc,...diagnoseLeave(employee.appointmentType,asOf,t.policies,entries.filter(e=>e.leaveTypeId===t.id))}))};
  },{isolationLevel:"RepeatableRead"});
 }
 @Get("loan-inventory")
 async loanInventory(@Query()raw:unknown,@CurrentUser()user:AuthUser){
  if(!has(user,"loans.manage"))throw new ForbiddenException();
  const p=validated(pagination.extend({pageSize:z.coerce.number().int().min(1).max(20).default(20)}),raw);
  return this.prisma.$transaction(async db=>{
   const scope=await workforceScope(db,user,"loan");
   const where={employee:scope,status:{in:["ACTIVE","PAID"] as ("ACTIVE"|"PAID")[]}};
   const [loans,total]=await Promise.all([db.employeeLoan.findMany({where,orderBy:{id:"asc"},skip:(p.page-1)*p.pageSize,take:p.pageSize,select:{id:true,refNo:true,status:true,balance:true,ledger:{take:1001,select:{type:true,amount:true,refType:true,refId:true}}}}),db.employeeLoan.count({where})]);
   return {total,...p,rows:loans.map(l=>({id:l.id,refNo:l.refNo,status:l.status,...(l.ledger.length>1000?{evaluable:false,balanced:false,expectedCents:null,recordedCents:null,issues:["LEDGER_LIMIT"],entryCount:l.ledger.length}:diagnoseLoan(l.balance,l.status,l.ledger))}))};
  },{isolationLevel:"RepeatableRead"});
 }
 @Get("loans/:id")
 async loan(@Param("id")id:string,@CurrentUser()user:AuthUser){
  validId(id);
  return this.prisma.$transaction(async db=>{
   const scope=await workforceScope(db,user,"loan");
   const loan=await db.employeeLoan.findFirst({where:{id,employee:scope},select:{id:true,status:true,balance:true,termMonths:true}});
   if(!loan)throw new NotFoundException();
   const entries=await db.loanLedgerEntry.findMany({where:{loanId:id},select:{type:true,amount:true,refType:true,refId:true},take:10001});
   if(entries.length>10000)conflict("LEDGER_REVIEW","Ledger exceeds bounded diagnostic limit.");
   const schedule=await db.loanPaymentSchedule.findMany({where:{loanId:id},orderBy:{seq:"asc"},select:{seq:true,amount:true,paidAt:true,paidVia:true},take:1001});
   return {id,status:loan.status,...diagnoseLoan(loan.balance,loan.status,entries),
    schedule:schedule.length>1000?{consistent:false,issues:["SCHEDULE_LIMIT"],installmentCount:schedule.length,totalCents:null,markedPaidCents:null,allocationVerified:false as const}:diagnoseLoanSchedule(loan.termMonths,loan.balance,loan.status,entries,schedule)};
  },{isolationLevel:"RepeatableRead"});
 }
}
