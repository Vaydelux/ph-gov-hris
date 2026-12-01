import { workforceDay } from "./workforce-date";
import { BadRequestException,Body,ConflictException,Controller,ForbiddenException,Get,Inject,NotFoundException,Param,Post,Query } from "@nestjs/common";
import { z } from "zod";
import { CurrentUser,type AuthUser } from "./auth";
import { PrismaService,writeAudit } from "./platform";
import { has,linkedEmployee,workforceScope } from "./workforce-scope";
import { randomUUID } from "node:crypto";
import { decimalCents } from "./payroll-view";
import { diagnoseLeave } from "./leave-entitlement";
import { workingDaysInclusive } from "@gov-hris/contracts";

const pageSchema=z.object({page:z.coerce.number().int().min(1).max(10000).default(1),pageSize:z.coerce.number().int().min(1).max(100).default(20),employeeId:z.string().uuid().optional(),mine:z.enum(["true","false"]).default("true")});
const monthSchema=z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).refine(s=>Number(s.slice(0,4))>=2000&&Number(s.slice(0,4))<=2100);
const monthNow=()=>workforceDay().toISOString().slice(0,7);
const employeeSelect={id:true,firstName:true,lastName:true,employeeNo:true} as const;
const name=(e:{firstName:string;lastName:string})=>e.firstName+" "+e.lastName;
const date=(d:Date)=>d.toISOString().slice(0,10);
function parse<T>(schema:z.ZodType<T,z.ZodTypeDef,unknown>,raw:unknown):T{const result=schema.safeParse(raw);if(!result.success)throw new BadRequestException({code:"INVALID_QUERY",message:"Invalid workforce filters."});return result.data;}
function paging(p:{page:number;pageSize:number}){return {skip:(p.page-1)*p.pageSize,take:p.pageSize};}
function monthBounds(ym:string){const [y,m]=ym.split("-").map(Number);return {gte:new Date(Date.UTC(y,m-1,1)),lt:new Date(Date.UTC(y,m,1))};}

@Controller("workforce")
export class WorkforceController {
  constructor(@Inject(PrismaService)private readonly prisma:PrismaService){}
  @Get("attendance")
  attendance(@Query()raw:unknown,@CurrentUser()user:AuthUser){
    const p=parse(pageSchema.extend({month:monthSchema.default(monthNow()),status:z.enum(["ON_TIME","LATE","UNDERTIME","LATE_AND_UNDERTIME","ABSENT","ON_LEAVE","HOLIDAY","REST_DAY","OFFICIAL_BUSINESS","INCOMPLETE"]).optional()}).strict(),raw);
    return this.prisma.$transaction(async db=>{
      const scope=await workforceScope(db,user,"attendance",p.mine==="true");
      const where={employee:{AND:[scope,{id:p.employeeId}]},date:monthBounds(p.month),status:p.status};
      const [rows,total]=await Promise.all([db.attendanceDay.findMany({where,...paging(p),orderBy:[{date:"desc"},{id:"asc"}],select:{id:true,employeeId:true,date:true,clockIn:true,clockOut:true,totalMin:true,lateMin:true,undertimeMin:true,otMin:true,status:true,finalized:true,source:true,employee:{select:employeeSelect}}}),db.attendanceDay.count({where})]);
      return {rows:rows.map(({employee,...row})=>({...row,date:date(row.date),employeeName:name(employee),employeeNo:employee.employeeNo})),total,page:p.page,pageSize:p.pageSize};
    },{isolationLevel:"RepeatableRead"});
  }
  @Get("leave")
  leave(@Query()raw:unknown,@CurrentUser()user:AuthUser){
    const p=parse(pageSchema.extend({status:z.enum(["PENDING_SUPERVISOR","PENDING_HR","APPROVED","REJECTED","CANCELLED"]).optional()}).strict(),raw);
    return this.prisma.$transaction(async db=>{
      const scope=await workforceScope(db,user,"leave",p.mine==="true");
      const where={employee:{AND:[scope,{id:p.employeeId}]},status:p.status};
      const [rows,total]=await Promise.all([db.leaveRequest.findMany({where,...paging(p),orderBy:[{filedAt:"desc"},{id:"asc"}],select:{id:true,employeeId:true,startDate:true,endDate:true,workingDays:true,status:true,filedAt:true,employee:{select:employeeSelect},leaveType:{select:{name:true,code:true}}}}),db.leaveRequest.count({where})]);
      return {rows:rows.map(({employee,leaveType,...row})=>({...row,startDate:date(row.startDate),endDate:date(row.endDate),filedAt:row.filedAt.toISOString(),employeeName:name(employee),typeName:leaveType.name})),total,page:p.page,pageSize:p.pageSize};
    },{isolationLevel:"RepeatableRead"});
  }
  @Get("leave/ledger")
  leaveLedger(@Query()raw:unknown,@CurrentUser()user:AuthUser){
    const p=parse(pageSchema.strict(),raw);
    return this.prisma.$transaction(async db=>{
      const scope=await workforceScope(db,user,"leave",true);
      const where={employee:{AND:[scope,{id:p.employeeId}]}};
      const [rows,total]=await Promise.all([db.leaveLedgerEntry.findMany({where,...paging(p),orderBy:[{at:"desc"},{id:"asc"}],select:{id:true,type:true,daysH:true,at:true,leaveType:{select:{name:true}}}}),db.leaveLedgerEntry.count({where})]);
      return {rows:rows.map(({leaveType,...row})=>({...row,typeName:leaveType.name,at:row.at.toISOString()})),total,page:p.page,pageSize:p.pageSize};
    },{isolationLevel:"RepeatableRead"});
  }
  @Get("loans")
  loans(@Query()raw:unknown,@CurrentUser()user:AuthUser){
    const p=parse(pageSchema.extend({status:z.enum(["DRAFT","SUBMITTED","UNDER_REVIEW","APPROVED","ACTIVE","PAID","REJECTED","CANCELLED"]).optional()}).strict(),raw);
    return this.prisma.$transaction(async db=>{
      const scope=await workforceScope(db,user,"loan",p.mine==="true");
      const where={employee:{AND:[scope,{id:p.employeeId}]},status:p.status};
      const [rows,total]=await Promise.all([db.employeeLoan.findMany({where,...paging(p),orderBy:[{appliedAt:"desc"},{id:"asc"}],select:{id:true,refNo:true,employeeId:true,status:true,appliedAmount:true,approvedAmount:true,balance:true,installment:true,termMonths:true,employee:{select:employeeSelect},loanType:{select:{name:true}}}}),db.employeeLoan.count({where})]);
      return {rows:rows.map(({employee,loanType,appliedAmount,approvedAmount,balance,installment,...row})=>({...row,employeeName:name(employee),typeName:loanType.name,appliedCents:decimalCents(appliedAmount),approvedCents:approvedAmount?decimalCents(approvedAmount):null,balanceCents:decimalCents(balance),installmentCents:decimalCents(installment)})),total,page:p.page,pageSize:p.pageSize};
    },{isolationLevel:"RepeatableRead"});
  }
  @Get("loans/:id/ledger")
  loanLedger(@Param("id")id:string,@Query()raw:unknown,@CurrentUser()user:AuthUser){
    if(!z.string().uuid().safeParse(id).success)throw new NotFoundException();
    const p=parse(pageSchema.pick({page:true,pageSize:true,mine:true}).strict(),raw);
    return this.prisma.$transaction(async db=>{
      const scope=await workforceScope(db,user,"loan",p.mine==="true");
      const loan=await db.employeeLoan.findFirst({where:{id,employee:scope},select:{id:true,refNo:true,balance:true,status:true}});
      if(!loan)throw new NotFoundException({code:"NOT_FOUND",message:"Loan not found."});
      const where={loanId:id};
      const [rows,total]=await Promise.all([db.loanLedgerEntry.findMany({where,...paging(p),orderBy:[{at:"desc"},{id:"asc"}],select:{id:true,type:true,amount:true,refType:true,at:true}}),db.loanLedgerEntry.count({where})]);
      return {rows:rows.map(({amount,...row})=>({...row,amountCents:decimalCents(amount),at:row.at.toISOString()})),total,page:p.page,pageSize:p.pageSize,loan:{id,refNo:loan.refNo,status:loan.status,balanceCents:decimalCents(loan.balance)}};
    },{isolationLevel:"RepeatableRead"});
  }
  /** Only request a correction. No direct modification of a payroll attendance source. */
  @Post("attendance/:id/correction")
  async requestCorrection(@Param("id")id:string,@Body()raw:unknown,@CurrentUser()user:AuthUser){
    if(!z.string().uuid().safeParse(id).success)throw new NotFoundException();
    const input=parse(z.object({kind:z.enum(["CLOCK_IN","CLOCK_OUT"]),time:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),reason:z.string().trim().min(5).max(500)}).strict(),raw);
    return this.prisma.$transaction(async db=>{
      const me=await linkedEmployee(db,user);
      if(!me)throw new NotFoundException();
      // Lock the existing row so competing requests for the same correction serialize.
      await db.$queryRaw`SELECT id FROM "AttendanceDay" WHERE id=${id}::uuid AND "employeeId"=${me.id}::uuid FOR UPDATE`;
      const row=await db.attendanceDay.findFirst({where:{id,employeeId:me.id}});
      if(!row)throw new NotFoundException();
      if(row.finalized)throw new ConflictException({code:"ATTENDANCE_FINALIZED",message:"Finalized attendance requires a separate correction review."});
      if(await db.attendanceAdjustment.count({where:{employeeId:me.id,date:row.date,kind:input.kind,status:"PENDING"}}))
        throw new ConflictException({code:"PENDING_CORRECTION",message:"A pending correction already exists."});
      const old=input.kind==="CLOCK_IN"?row.clockIn:row.clockOut;
      const correction=await db.attendanceAdjustment.create({data:{attendanceId:row.id,employeeId:me.id,date:row.date,kind:input.kind,oldValue:old===null?null:String(old),newValue:input.time,reason:input.reason,requestedBy:user.sub}});
      await writeAudit(db,{actorId:user.sub,actorName:user.fullName,entity:"AttendanceAdjustment",entityId:correction.id,action:"attendance.request_correction",after:{status:"PENDING",kind:input.kind},requestId:randomUUID()});
      return {id:correction.id,status:correction.status};
    });
  }
  /** File a pending ordinary full-day request; never approve or debit a ledger. */
  @Post("leave")
  async fileLeave(@Body()raw:unknown,@CurrentUser()user:AuthUser){
    if(!has(user,"leave.file"))throw new ForbiddenException();
    const iso=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(s=>{const d=new Date(s+"T00:00:00Z");return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===s;});
    const input=parse(z.object({leaveTypeId:z.string().uuid(),startDate:iso,endDate:iso,reason:z.string().trim().min(5).max(500)}).strict(),raw);
    const start=new Date(input.startDate+"T00:00:00Z"),end=new Date(input.endDate+"T00:00:00Z");
    const today=date(workforceDay());
    if(input.startDate<today||end<start||end.getTime()-start.getTime()>30*86400000||start.getUTCFullYear()!==end.getUTCFullYear())
      throw new BadRequestException({code:"INVALID_DATES",message:"Select a current or future period of at most 31 calendar days within one year."});
    const review=(message:string):never=>{throw new ConflictException({code:"LEAVE_REVIEW_REQUIRED",message});};
    return this.prisma.$transaction(async db=>{
      const me=await linkedEmployee(db,user);
      if(!me)throw new NotFoundException();
      await db.$queryRaw`SELECT id FROM "Employee" WHERE id=${me.id}::uuid FOR UPDATE`;
      const employee=await db.employee.findUniqueOrThrow({where:{id:me.id},select:{appointmentType:true,status:true,hiredAt:true}});
      if(employee.status!=="ACTIVE"||employee.hiredAt>start)review("Employee status or hiring date requires review.");
      const type=await db.leaveType.findUnique({where:{id:input.leaveTypeId},include:{policies:{where:{effectiveFrom:{lte:end}},take:1001}}});
      if(!type?.active||type.requiresDoc||type.policies.length>1000)review("Leave type requires manual or document review.");
      const shifts=await db.employeeScheduleAssignment.findMany({where:{employeeId:me.id,from:{lte:end},OR:[{to:null},{to:{gte:start}}]},include:{shift:true},take:2});
      if(shifts.length!==1||shifts[0].from>start||(shifts[0].to&&shifts[0].to<end)||shifts[0].shift.endMin<=shifts[0].shift.startMin||shifts[0].shift.startMin<0||shifts[0].shift.endMin>1440||shifts[0].shift.lunchMin<0||shifts[0].shift.lunchMin>=shifts[0].shift.endMin-shifts[0].shift.startMin||shifts[0].shift.graceMin<0)review("A single effective ordinary shift is required.");
      const holidays=await db.holiday.findMany({where:{date:{gte:start,lte:end}},select:{date:true}});
      const days=workingDaysInclusive(input.startDate,input.endDate,new Set(holidays.map(h=>date(h.date))));
      if(days<=0)review("No working days in selected date range.");
      const overlap=await db.leaveRequest.count({where:{employeeId:me.id,status:{in:["PENDING_SUPERVISOR","PENDING_HR","APPROVED"]},startDate:{lte:end},endDate:{gte:start}}});
      if(overlap)review("An existing pending or approved request overlaps these dates.");
      const entries=await db.leaveLedgerEntry.findMany({where:{employeeId:me.id,leaveTypeId:type!.id,at:{lte:new Date()}},select:{type:true,daysH:true,refId:true},take:10001});
      if(entries.length>10000)review("Leave ledger exceeds review limit.");
      const initial=diagnoseLeave(employee.appointmentType,start,type!.policies,entries);
      const final=diagnoseLeave(employee.appointmentType,end,type!.policies,entries);
      if(!initial.evaluable||!final.evaluable||initial.policyId!==final.policyId||initial.balanceDaysH===null)review("Effective policy or ledger requires review.");
      const pending=await db.leaveRequest.aggregate({where:{employeeId:me.id,leaveTypeId:type!.id,status:{in:["PENDING_SUPERVISOR","PENDING_HR"]}},_sum:{workingDays:true}});
      if(initial.balanceDaysH! <((pending._sum.workingDays??0)+days)*100)review("Recorded balance is insufficient after existing pending requests.");
      const request=await db.leaveRequest.create({data:{employeeId:me.id,leaveTypeId:type!.id,startDate:start,endDate:end,workingDays:days,reason:input.reason}});
      await writeAudit(db,{actorId:user.sub,actorName:user.fullName,entity:"LeaveRequest",entityId:request.id,action:"leave.file_pending",after:{status:request.status,workingDays:days,policyId:initial.policyId},requestId:randomUUID()});
      return {id:request.id,status:request.status,workingDays:days};
    });
  }
  /** Pending requests have no approval debit to reverse. Approved cancellation needs separate policy. */
  @Post("leave/:id/cancel")
  async cancelLeave(@Param("id")id:string,@CurrentUser()user:AuthUser){
    if(!z.string().uuid().safeParse(id).success)throw new NotFoundException();
    return this.prisma.$transaction(async db=>{
      const me=await linkedEmployee(db,user);
      if(!me)throw new NotFoundException();
      await db.$queryRaw`SELECT id FROM "Employee" WHERE id=${me.id}::uuid FOR UPDATE`;
      const row=await db.leaveRequest.findFirst({where:{id,employeeId:me.id}});
      if(!row)throw new NotFoundException();
      if(row.status!=="PENDING_SUPERVISOR"&&row.status!=="PENDING_HR")throw new ConflictException({code:"INVALID_STATE",message:"Only pending leave requests may be cancelled here."});
      if(await db.leaveLedgerEntry.count({where:{employeeId:me.id,refId:id}}))throw new ConflictException({code:"LEDGER_REVIEW",message:"Existing ledger entries require review."});
      const changed=await db.leaveRequest.updateMany({where:{id,employeeId:me.id,status:row.status},data:{status:"CANCELLED"}});
      if(changed.count!==1)throw new ConflictException({code:"INVALID_STATE",message:"Request changed; refresh and retry."});
      await writeAudit(db,{actorId:user.sub,actorName:user.fullName,entity:"LeaveRequest",entityId:id,action:"leave.cancel_pending",before:{status:row.status},after:{status:"CANCELLED"},requestId:randomUUID()});
      return {id,status:"CANCELLED"};
    });
  }
  @Get("summary")
  summary(@CurrentUser()user:AuthUser){
    return this.prisma.$transaction(async db=>{
      const [attendance,leave,loan]=await Promise.all([workforceScope(db,user,"attendance"),workforceScope(db,user,"leave"),workforceScope(db,user,"loan")]);
      const today=workforceDay();
      const [attendanceRows,pendingLeave,activeLoans,unreadNotifications]=await Promise.all([db.attendanceDay.count({where:{employee:attendance,date:today}}),db.leaveRequest.count({where:{employee:leave,status:{in:["PENDING_SUPERVISOR","PENDING_HR"]}}}),db.employeeLoan.count({where:{employee:loan,status:"ACTIVE"}}),db.notification.count({where:{userId:user.sub,read:false}})]);
      return {asOf:date(today),attendanceRows,pendingLeave,activeLoans,unreadNotifications};
    },{isolationLevel:"RepeatableRead"});
  }
}
