import {describe,it,expect} from "vitest";
import {diagnoseLoan} from "./loan-reconciliation";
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
