import {describe,it,expect} from "vitest";
import {validateContribution,validateTaxBrackets,validatePeriodRuleVersions,productionPayrollEnabled} from "../../../packages/payroll-processing/src/policy-guard";
const rule={id:"r",schemeId:"s",effectiveFrom:"2026-01-01",employeeBps:0,employerBps:0,note:"synthetic",demo:true};
const bracket={id:"b",ruleId:"r",fromCents:0,toCents:null,baseCents:0,rateBps:0};
describe("configured payroll policy boundaries",()=>{
 it("accepts explicit zero contributions",()=>expect(()=>validateContribution(rule)).not.toThrow());
 it.each([-1,10001,0.5,NaN])("rejects invalid contribution rate %s",employeeBps=>expect(()=>validateContribution({...rule,employeeBps})).toThrow());
 it("requires explicit employee contribution",()=>expect(()=>validateContribution({...rule,employeeBps:undefined})).toThrow());
 it("rejects inverted or negative boundaries",()=>{
  expect(()=>validateContribution({...rule,monthlyFloorCents:100,monthlyCapCents:99})).toThrow();
  expect(()=>validateContribution({...rule,monthlyFloorCents:-1})).toThrow();
 });
 it("accepts open-ended contiguous tax thresholds",()=>expect(()=>validateTaxBrackets([{...bracket,toCents:10000},{...bracket,id:"b2",fromCents:10000,rateBps:1000}])).not.toThrow());
 it("rejects empty, gapped, overlapping, finite-last and discontinuous schedules",()=>{
  for(const rows of [[],[{...bracket,toCents:1}],[{...bracket,toCents:999},{...bracket,fromCents:1000}],[{...bracket,toCents:1001},{...bracket,fromCents:1000}],[{...bracket,toCents:1000},{...bracket,fromCents:1000,baseCents:1}]])
    expect(()=>validateTaxBrackets(rows)).toThrow();
 });
 it("rejects policy changes inside the period but accepts a rule on the first day",()=>{
  const from=new Date("2026-11-01"),to=new Date("2026-11-30");
  expect(()=>validatePeriodRuleVersions([{effectiveFrom:from}],from,to)).not.toThrow();
  expect(()=>validatePeriodRuleVersions([{effectiveFrom:to}],from,to)).toThrow(/Partial-period/);
 });
 it("keeps production payroll gated until explicit policy approval",()=>{
  expect(productionPayrollEnabled({NODE_ENV:"production"})).toBe(false);
  expect(productionPayrollEnabled({NODE_ENV:"production",HRIS_PAYROLL_POLICY_APPROVED:"1"})).toBe(true);
  expect(productionPayrollEnabled({NODE_ENV:"test"})).toBe(true);
 });
});
