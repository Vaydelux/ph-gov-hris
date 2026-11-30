import { decimalCents } from "./payroll-view";

type Money={toString():string};
type Entry={type:string;amount:Money;refType:string;refId:string|null};
export function diagnoseLoan(balance:Money,status:string,entries:Entry[]){
  const recorded=decimalCents(balance);
  let disbursed=0n,paid=0n,openingCount=0;
  const issues=new Set<string>();
  const seen=new Set<string>();
  for(const entry of entries){
    const amount=BigInt(decimalCents(entry.amount));
    if(amount<=0n)issues.add("NON_POSITIVE_ENTRY");
    if(entry.refId){const key=entry.refType+":"+entry.refId;if(seen.has(key))issues.add("DUPLICATE_REFERENCE");seen.add(key);}
    if(entry.type==="DISBURSEMENT"){disbursed+=amount;openingCount++;}
    else if(entry.type==="PAYROLL_PAYMENT"||entry.type==="MANUAL_PAYMENT"){paid+=amount;if(!entry.refId)issues.add("MISSING_PAYMENT_REFERENCE");}
    else issues.add("UNSUPPORTED_LEDGER_ENTRY");
  }
  if(openingCount!==1)issues.add("OPENING_BALANCE_UNVERIFIED");
  const expected=disbursed-paid;
  if(expected<0n)issues.add("NEGATIVE_LEDGER_BALANCE");
  if(expected>BigInt(Number.MAX_SAFE_INTEGER)||expected<BigInt(Number.MIN_SAFE_INTEGER))issues.add("UNSAFE_LEDGER_TOTAL");
  if(recorded<0)issues.add("NEGATIVE_RECORDED_BALANCE");
  if((status==="PAID"&&recorded!==0)||(status==="ACTIVE"&&recorded===0))issues.add("STATUS_BALANCE_MISMATCH");
  const evaluable=issues.size===0;
  if(evaluable&&expected!==BigInt(recorded))issues.add("BALANCE_MISMATCH");
  return {recordedCents:recorded,expectedCents:evaluable?Number(expected):null,balanced:evaluable&&issues.size===0,evaluable,issues:[...issues],entryCount:entries.length};
}
