import {describe,it,expect} from "vitest";
import {diagnoseLeave} from "./leave-entitlement";
const day=(s:string)=>new Date(s+"T00:00:00Z");
const asOf=day("2026-11-30");
const policy={id:"p",employeeClass:"ALL",annualDays:15,effectiveFrom:day("2026-01-01")};
const credit={type:"CREDIT",daysH:1500,refId:null};
describe("leave entitlement diagnostic",()=>{
 it("uses eligible effective policy and integer hundredths",()=>{
  expect(diagnoseLeave("PERMANENT",asOf,[policy,{...policy,id:"future",effectiveFrom:day("2027-01-01")}],[credit,{type:"DEBIT",daysH:125,refId:"r"}])).toMatchObject({evaluable:true,balanceDaysH:1375,annualDays:15,policyId:"p"});
 });
 it("uses specific class on same effective date",()=>{
  expect(diagnoseLeave("PERMANENT",asOf,[policy,{...policy,id:"specific",employeeClass:"PERMANENT",annualDays:12}],[credit]).policyId).toBe("specific");
 });
 it("rejects ambiguous policy and opening history",()=>{
  expect(diagnoseLeave("PERMANENT",asOf,[policy,{...policy,id:"other"}],[])).toMatchObject({evaluable:false,balanceDaysH:null,issues:expect.arrayContaining(["POLICY_UNVERIFIED","OPENING_CREDIT_UNVERIFIED"])});
 });
 it("rejects unsupported adjustment semantics and duplicate debit references",()=>{
  const d={type:"DEBIT",daysH:100,refId:"r"};
  expect(diagnoseLeave("PERMANENT",asOf,[policy],[credit,d,d,{type:"REVERSAL",daysH:100,refId:"r"}]).issues).toEqual(expect.arrayContaining(["DUPLICATE_REFERENCE","UNSUPPORTED_LEDGER_ENTRY"]));
 });
 it("rejects negative balance, invalid amount and unreferenced debit",()=>{
  expect(diagnoseLeave("PERMANENT",asOf,[policy],[credit,{type:"DEBIT",daysH:2000,refId:null},{type:"CREDIT",daysH:-1,refId:null}]).issues).toEqual(expect.arrayContaining(["NEGATIVE_BALANCE","INVALID_LEDGER_AMOUNT","MISSING_DEBIT_REFERENCE"]));
 });
});
