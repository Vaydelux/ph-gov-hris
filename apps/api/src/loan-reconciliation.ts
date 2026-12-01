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

type ScheduleRow={seq:number;amount:Money;paidAt:Date|null;paidVia:string|null};
/** Amount/marker diagnostic only; it cannot establish installment-to-receipt allocation. */
export function diagnoseLoanSchedule(termMonths:number,balance:Money,entries:Entry[],schedule:ScheduleRow[]){
 const issues=new Set<string>();
 const ledger=diagnoseLoan(balance,"ACTIVE",entries);
 // Zero balance is valid for a paid loan; evaluate ledger with the corresponding state.
 const checked=ledger.recordedCents===0?diagnoseLoan(balance,"PAID",entries):ledger;
 if(!checked.balanced)issues.add("LEDGER_REVIEW_REQUIRED");
 if(!Number.isSafeInteger(termMonths)||termMonths<=0||schedule.length!==termMonths)issues.add("SCHEDULE_TERM_MISMATCH");
 if(!schedule.length)issues.add("SCHEDULE_MISSING");
 const seqs=new Set<number>();
 let total=0n,paid=0n;
 for(const row of schedule){
  if(!Number.isSafeInteger(row.seq)||row.seq<1||row.seq>termMonths||seqs.has(row.seq))issues.add("SCHEDULE_SEQUENCE_INVALID");
  seqs.add(row.seq);
  const amount=BigInt(decimalCents(row.amount));
  if(amount<=0n)issues.add("SCHEDULE_AMOUNT_INVALID");
  total+=amount;
  if(row.paidAt){paid+=amount;if(!Number.isFinite(row.paidAt.getTime())||!row.paidVia?.trim())issues.add("SCHEDULE_PAYMENT_MARKER_INVALID");}
  else if(row.paidVia!==null)issues.add("SCHEDULE_PAYMENT_MARKER_INVALID");
 }
 const opening=entries.filter(e=>e.type==="DISBURSEMENT").reduce((sum,e)=>sum+BigInt(decimalCents(e.amount)),0n);
 const repayments=entries.filter(e=>e.type==="PAYROLL_PAYMENT"||e.type==="MANUAL_PAYMENT").reduce((sum,e)=>sum+BigInt(decimalCents(e.amount)),0n);
 if(checked.balanced){
  if(total!==opening)issues.add("SCHEDULE_PRINCIPAL_MISMATCH");
  if(paid!==repayments)issues.add("SCHEDULE_PAYMENT_TOTAL_MISMATCH");
  if(total-paid!==BigInt(checked.recordedCents))issues.add("SCHEDULE_BALANCE_MISMATCH");
 }
 if(total>BigInt(Number.MAX_SAFE_INTEGER)||total<0n||paid>BigInt(Number.MAX_SAFE_INTEGER)||paid<0n)issues.add("SCHEDULE_UNSAFE_TOTAL");
 return {consistent:issues.size===0,issues:[...issues],installmentCount:schedule.length,
  totalCents:total>=0n&&total<=BigInt(Number.MAX_SAFE_INTEGER)?Number(total):null,
  markedPaidCents:paid>=0n&&paid<=BigInt(Number.MAX_SAFE_INTEGER)?Number(paid):null,
  allocationVerified:false as const};
}
