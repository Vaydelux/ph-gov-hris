type Entry={type:string;daysH:number;refId:string|null};
type Policy={id:string;employeeClass:string;annualDays:number;effectiveFrom:Date};
export function diagnoseLeave(appointmentType:string,asOf:Date,policies:Policy[],entries:Entry[]){
 const issues=new Set<string>();
 const eligible=policies.filter(p=>p.effectiveFrom<=asOf&&(p.employeeClass==="ALL"||p.employeeClass===appointmentType)).sort((a,b)=>b.effectiveFrom.getTime()-a.effectiveFrom.getTime());
 const latest=eligible.filter(p=>p.effectiveFrom.getTime()===eligible[0]?.effectiveFrom.getTime());
 const specific=latest.filter(p=>p.employeeClass===appointmentType);
 const chosen=specific.length?specific:latest;
 const policy=chosen.length===1&&Number.isSafeInteger(chosen[0].annualDays)&&chosen[0].annualDays>=0?chosen[0]:null;
 if(!policy)issues.add("POLICY_UNVERIFIED");
 let net=0n;const refs=new Set<string>();
 for(const entry of entries){
  if(!Number.isSafeInteger(entry.daysH)||entry.daysH<=0){issues.add("INVALID_LEDGER_AMOUNT");continue;}
  const amount=BigInt(entry.daysH);
  if(entry.refId){const key=entry.type+":"+entry.refId;if(refs.has(key))issues.add("DUPLICATE_REFERENCE");refs.add(key);}
  if(entry.type==="CREDIT")net+=amount;
  else if(entry.type==="DEBIT"||entry.type==="EXPIRY"){net-=amount;if(!entry.refId&&entry.type==="DEBIT")issues.add("MISSING_DEBIT_REFERENCE");}
  else issues.add("UNSUPPORTED_LEDGER_ENTRY");
 }
 if(!entries.some(e=>e.type==="CREDIT"))issues.add("OPENING_CREDIT_UNVERIFIED");
 if(net<0n)issues.add("NEGATIVE_BALANCE");
 if(net>BigInt(Number.MAX_SAFE_INTEGER)||net<BigInt(Number.MIN_SAFE_INTEGER))issues.add("UNSAFE_LEDGER_TOTAL");
 return {evaluable:issues.size===0,balanceDaysH:issues.size===0?Number(net):null,annualDays:policy?.annualDays??null,policyId:policy?.id??null,issues:[...issues],entryCount:entries.length};
}
