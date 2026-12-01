import {describe,it,expect} from "vitest";
import {capturePolicyEvidence,validPolicyEvidence,governanceIssue} from "../../../packages/payroll-processing/src/governance";
describe("payroll governance",()=>{
 const run={createdBy:"maker",verifiedBy:"checker",approvedBy:"approver"};
 it.each(["verify","approve","release"] as const)("rejects the maker at %s",stage=>expect(governanceIssue(stage,"maker",run)).toBe("ACTOR_REUSE"));
 it("requires complete distinct predecessor actors",()=>{
  expect(governanceIssue("approve","approver",{createdBy:"maker"})).toBe("MISSING_PREDECESSOR");
  expect(governanceIssue("release","releaser",{...run,verifiedBy:"maker"})).toBe("ACTOR_REUSE");
  expect(governanceIssue("release","releaser",run)).toBeNull();
 });
 const evidence=()=>capturePolicyEvidence({periodFrom:"2026-11-01",periodTo:"2026-11-30",rules:["g","p","i","w"].map(id=>({id,demo:false})),taxBrackets:[{rateBps:0,fromCents:0}]});
 it("validates a stored snapshot and detects edits",()=>{
  const e=evidence();expect(validPolicyEvidence(e,true)).toBe(true);e.payload.taxBrackets[0].rateBps=5;expect(validPolicyEvidence(e,true)).toBe(false);
 });
 it("rejects missing or demo evidence in production",()=>{
  expect(validPolicyEvidence(null,true)).toBe(false);
  const e=capturePolicyEvidence({periodFrom:"2026-11-01",periodTo:"2026-11-30",rules:["g","p","i","w"].map(id=>({id,demo:true})),taxBrackets:[{}]});
  expect(validPolicyEvidence(e)).toBe(true);expect(validPolicyEvidence(e,true)).toBe(false);
 });
});
