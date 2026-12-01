import {ConflictException,ForbiddenException,NotFoundException} from "@nestjs/common";
import type {PrismaClient} from "@prisma/client";
import type {AuthUser} from "./auth";
import {writeAudit} from "./platform";
import {decimalCents} from "./payroll-view";
import {diagnoseLoanSchedule} from "./loan-reconciliation";
import {randomUUID} from "node:crypto";
const review=(message:string):never=>{throw new ConflictException({code:"LOAN_RECEIPT_REVIEW",message});};
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Test-only qualification foundation. No HTTP route or production activation. */
export async function postQualifiedReceipt(prisma:PrismaClient,input:{loanId:string;receiptId:string;amountCents:number},actor:AuthUser){
 if(process.env.NODE_ENV!=="test"||process.env.HRIS_POSTGRES_TEST!=="1")throw new ForbiddenException("Receipt posting is not enabled outside qualification.");
 const url=new URL(process.env.DATABASE_URL??"");
 if(url.hostname!=="127.0.0.1"||url.pathname!=="/hris_ci"||process.env.DIRECT_URL!==process.env.DATABASE_URL)throw new ForbiddenException("Disposable database required.");
 if(!actor.permissions.has("*")&&!actor.permissions.has("loans.manage"))throw new ForbiddenException();
 if(!uuid.test(input.loanId)||!uuid.test(input.receiptId)||!Number.isSafeInteger(input.amountCents)||input.amountCents<=0)review("Invalid receipt input.");
 const loanId=input.loanId.toLowerCase(),receiptId=input.receiptId.toLowerCase();
 return prisma.$transaction(async tx=>{
  await tx.$queryRaw`SELECT 1::int AS locked FROM pg_advisory_xact_lock(715032,hashtext(${receiptId}))`;
  await tx.$queryRaw`SELECT id FROM "EmployeeLoan" WHERE id=${loanId}::uuid FOR UPDATE`;
  const previous=await tx.loanReceipt.findUnique({where:{id:receiptId}});
  if(previous){
   if(previous.loanId!==loanId||decimalCents(previous.amount)!==input.amountCents)review("Receipt reference reused with different payment.");
   return {receiptId,ledgerId:previous.ledgerId,replayed:true};
  }
  const loan=await tx.employeeLoan.findUnique({where:{id:loanId},include:{ledger:{take:1001},schedule:{orderBy:{seq:"asc"},take:1001,include:{receipt:true}}}});
  if(!loan)throw new NotFoundException();
  if(loan.status!=="ACTIVE"||loan.ledger.length>1000||loan.schedule.length>1000||!diagnoseLoanSchedule(loan.termMonths,loan.balance,loan.status,loan.ledger,loan.schedule).consistent)review("Loan ledger or schedule requires review.");
  const payments=loan.ledger.filter(e=>e.type==="MANUAL_PAYMENT"||e.type==="PAYROLL_PAYMENT");
  const paid=loan.schedule.filter(s=>s.paidAt);
  if(paid.length!==payments.length||paid.some((s,i)=>s.seq!==i+1||!s.receipt||s.receipt.loanId!==loanId||!payments.some(e=>e.id===s.receipt!.ledgerId&&e.refId===s.receipt!.id&&e.type==="MANUAL_PAYMENT"&&decimalCents(e.amount)===decimalCents(s.amount)&&decimalCents(s.receipt!.amount)===decimalCents(s.amount))))review("Historical payment allocation unverified.");
  const next=loan.schedule.find(s=>!s.paidAt);
  if(!next||decimalCents(next.amount)!==input.amountCents||decimalCents(loan.balance)<input.amountCents)review("Exact next whole installment required.");
  const cents=BigInt(input.amountCents),amount=(cents/100n).toString()+"."+(cents%100n).toString().padStart(2,"0");
  const balance=BigInt(decimalCents(loan.balance))-cents;
  const changed=await tx.employeeLoan.updateMany({where:{id:loanId,status:"ACTIVE",balance:loan.balance},data:{balance:{decrement:amount},status:balance===0n?"PAID":"ACTIVE"}});
  if(changed.count!==1)review("Loan changed during posting.");
  const at=new Date();
  const marked=await tx.loanPaymentSchedule.updateMany({where:{id:next!.id,paidAt:null,paidVia:null},data:{paidAt:at,paidVia:"MANUAL"}});
  if(marked.count!==1)review("Schedule changed during posting.");
  const ledger=await tx.loanLedgerEntry.create({data:{loanId,type:"MANUAL_PAYMENT",amount,refType:"MANUAL",refId:receiptId,memo:"Exact installment receipt",actorId:actor.sub}});
  await tx.loanReceipt.create({data:{id:receiptId,loanId,ledgerId:ledger.id,scheduleId:next!.id,amount,actorId:actor.sub,postedAt:at}});
  await writeAudit(tx,{actorId:actor.sub,actorName:actor.fullName,action:"loan.receipt_qualified",entity:"EmployeeLoan",entityId:loanId,after:{receiptId,amountCents:input.amountCents},requestId:randomUUID()});
  return {receiptId,ledgerId:ledger.id,replayed:false};
 });
}
