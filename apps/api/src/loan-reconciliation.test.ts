import {describe,it,expect} from "vitest";
import {diagnoseLoan,diagnoseLoanSchedule} from "./loan-reconciliation";
const e=(type:string,amount:string,refId:string|null="fixture")=>({type,amount,refType:type,refId});
describe("historical loan diagnostic",()=>{
 it("reconciles explicit opening and repayment without floating-point drift",()=>{
  expect(diagnoseLoan("800.01","ACTIVE",[e("DISBURSEMENT","1000.01"),e("PAYROLL_PAYMENT","200")])).toMatchObject({balanced:true,expectedCents:80001});
 });
 it("flags a historical stored-balance discrepancy without changing it",()=>{
  expect(diagnoseLoan("1000","ACTIVE",[e("DISBURSEMENT","1000"),e("PAYROLL_PAYMENT","200")])).toMatchObject({balanced:false,evaluable:true,expectedCents:80000,issues:["BALANCE_MISMATCH"]});
 });
 it("does not infer principal from an application or missing disbursement",()=>{
  expect(diagnoseLoan("800","ACTIVE",[e("PAYROLL_PAYMENT","200")])).toMatchObject({evaluable:false,expectedCents:null,issues:expect.arrayContaining(["OPENING_BALANCE_UNVERIFIED"])});
 });
 it("rejects ambiguous adjustments, reversals and missing payment references",()=>{
  const x=diagnoseLoan("800","ACTIVE",[e("DISBURSEMENT","1000"),e("ADJUSTMENT","10"),e("MANUAL_PAYMENT","200",null)]);
  expect(x.evaluable).toBe(false);expect(x.issues).toEqual(expect.arrayContaining(["UNSUPPORTED_LEDGER_ENTRY","MISSING_PAYMENT_REFERENCE"]));
 });
 it("flags duplicate references, overpayment and paid status mismatch",()=>{
  const x=diagnoseLoan("1","PAID",[e("DISBURSEMENT","100"),e("PAYROLL_PAYMENT","60"),e("PAYROLL_PAYMENT","60")]);
  expect(x.issues).toEqual(expect.arrayContaining(["DUPLICATE_REFERENCE","NEGATIVE_LEDGER_BALANCE","STATUS_BALANCE_MISMATCH"]));
 });
});

describe("loan schedule diagnostic (read only)",()=>{
 const entries=[e("DISBURSEMENT","1000"),e("PAYROLL_PAYMENT","500")];
 const rows=[{seq:1,amount:"500",paidAt:new Date("2026-11-01"),paidVia:"PAYROLL"},{seq:2,amount:"500",paidAt:null,paidVia:null}];
 it("checks matching principal, recorded markers and outstanding amount without certifying receipt allocation",()=>{
  expect(diagnoseLoanSchedule(2,"500","ACTIVE",entries,rows)).toMatchObject({consistent:true,totalCents:100000,markedPaidCents:50000,allocationVerified:false});
 });
 it("detects missing or duplicate installments and an inconsistent payment marker",()=>{
  expect(diagnoseLoanSchedule(2,"500","ACTIVE",entries,[]).issues).toContain("SCHEDULE_MISSING");
  expect(diagnoseLoanSchedule(2,"500","ACTIVE",entries,[rows[0],{...rows[1],seq:1,paidVia:"MANUAL"}]).issues).toEqual(expect.arrayContaining(["SCHEDULE_SEQUENCE_INVALID","SCHEDULE_PAYMENT_MARKER_INVALID"]));
 });
 it("does not silently settle schedule rows after payroll ledger posting",()=>{
  expect(diagnoseLoanSchedule(2,"500","ACTIVE",entries,[{...rows[0],paidAt:null,paidVia:null},rows[1]]).issues).toEqual(expect.arrayContaining(["SCHEDULE_PAYMENT_TOTAL_MISMATCH","SCHEDULE_BALANCE_MISMATCH"]));
 });
 it("rejects a ledger discrepancy even with a matching schedule",()=>{
  expect(diagnoseLoanSchedule(2,"600","ACTIVE",entries,rows).issues).toContain("LEDGER_REVIEW_REQUIRED");
 });
 it("accepts a fully paid zero balance with matching markers",()=>{
  expect(diagnoseLoanSchedule(2,"0","PAID",[...entries,e("MANUAL_PAYMENT","500")],[rows[0],{...rows[1],paidAt:new Date("2026-12-01"),paidVia:"MANUAL"}]).consistent).toBe(true);
 });
});

it("does not assume an active loan is paid or a draft loan is eligible",()=>{
 const entries=[e("DISBURSEMENT","100"),e("MANUAL_PAYMENT","100")];
 const schedule=[{seq:1,amount:"100",paidAt:new Date("2026-11-01"),paidVia:"MANUAL"}];
 expect(diagnoseLoanSchedule(1,"0","ACTIVE",entries,schedule).issues).toContain("LEDGER_REVIEW_REQUIRED");
 expect(diagnoseLoanSchedule(1,"0","DRAFT",entries,schedule).issues).toContain("SCHEDULE_STATUS_REVIEW");
});
