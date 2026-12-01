import {createHash} from "node:crypto";
type Stage="verify"|"approve"|"release";
type Actors={createdBy?:string|null;verifiedBy?:string|null;approvedBy?:string|null};
export function governanceIssue(stage:Stage,actor:string,run:Actors):string|null{
 const prior=[run.createdBy,...(stage==="verify"?[]:[run.verifiedBy]),...(stage==="release"?[run.approvedBy]:[])];
 if(prior.some(id=>!id))return "MISSING_PREDECESSOR";
 if(new Set(prior).size!==prior.length||prior.includes(actor))return "ACTOR_REUSE";
 return null;
}
function canonical(value:unknown):string{
 if(value===null||typeof value==="string"||typeof value==="boolean"||typeof value==="number")return JSON.stringify(value);
 if(Array.isArray(value))return "["+value.map(canonical).join(",")+"]";
 if(value&&typeof value==="object")return "{"+Object.entries(value).filter(([,v])=>v!==undefined).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>JSON.stringify(k)+":"+canonical(v)).join(",")+"}";
 throw Error("Invalid policy evidence");
}
export function capturePolicyEvidence(input: {periodFrom:string;periodTo:string;rules:{id:string;demo:boolean}[];taxBrackets:unknown[]}){
 const payload=JSON.parse(canonical({version:1,model:"configured-payroll-v1",...input}));
 return {payload,digest:createHash("sha256").update(canonical(payload)).digest("hex")};
}
export function validPolicyEvidence(value:unknown,requireNonDemo=false):boolean{
 try{
  if(!value||typeof value!=="object")return false;
  const v=value as {digest?:string;payload?:{version:number;model:string;periodFrom:string;periodTo:string;rules:{id:string;demo:boolean}[];taxBrackets:unknown[]}};
  const p=v.payload;
  return !!p&&p.version===1&&p.model==="configured-payroll-v1"&&typeof p.periodFrom==="string"&&typeof p.periodTo==="string"&&p.periodFrom<=p.periodTo&&Array.isArray(p.rules)&&p.rules.length===4&&new Set(p.rules.map(r=>r.id)).size===4&&p.rules.every(r=>typeof r.id==="string"&&typeof r.demo==="boolean"&&(!requireNonDemo||!r.demo))&&Array.isArray(p.taxBrackets)&&p.taxBrackets.length>0&&v.digest===createHash("sha256").update(canonical(p)).digest("hex");
 }catch{return false;}
}
