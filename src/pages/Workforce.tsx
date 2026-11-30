import { useState } from "react";
import { Link } from "react-router-dom";
import { fetchWorkforce, fetchWorkforceSummary, fetchLoanLedger, requestClockCorrection, cancelPendingLeave, type WorkforceRow } from "../lib/api";
import { useApi,useApp } from "../state/store";
import { Button,Card,DataTable,Field,Input,Modal,PageHeader,Pager,Select,Tag,type Col } from "../components/ui";
import { php } from "../lib/core";
type Domain="attendance"|"leave"|"loans"|"leave/ledger";
export function WorkforceDashboard(){
 const r=useApi(fetchWorkforceSummary,[]);
 return <div><PageHeader title="Workforce overview" sub="Current records within your authorized scope."/>
 {r.error?<Card>{r.error}<Button onClick={r.reload}>Retry</Button></Card>:r.loading?<div className="skeleton h-36"/>:r.data&&<div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">{[["Attendance records today",r.data.attendanceRows,"/attendance"],["Pending leave requests",r.data.pendingLeave,"/leave"],["Active loans",r.data.activeLoans,"/loans"],["Unread notifications",r.data.unreadNotifications,"/notifications"]].map(([label,value,to])=><Link key={String(to)} to={String(to)}><Card><p className="text-sm text-ink-500">{label}</p><p className="mt-2 text-2xl font-bold">{value}</p></Card></Link>)}</div>}
 <p className="mt-4 text-xs text-ink-400">Counts reflect recorded entries, not inferred absences or financial eligibility.</p></div>
}
export function WorkforcePage({domain}:{domain:"attendance"|"leave"|"loans"}){
 const {toast}=useApp();
 const [mine,setMine]=useState(true),[page,setPage]=useState(1),[month,setMonth]=useState(new Date().toISOString().slice(0,7)),[ledger,setLedger]=useState(false),[loan,setLoan]=useState<WorkforceRow|null>(null),[correction,setCorrection]=useState<WorkforceRow|null>(null);
 const [kind,setKind]=useState<"CLOCK_IN"|"CLOCK_OUT">("CLOCK_IN"),[time,setTime]=useState("08:00"),[reason,setReason]=useState(""),[busy,setBusy]=useState(false);
 const actual:Domain=domain==="leave"&&ledger?"leave/ledger":domain;
 const r=useApi(()=>fetchWorkforce(actual,{mine:ledger?true:mine,page,month:domain==="attendance"?month:undefined}),[actual,mine,page,month]);
 const detail=useApi(()=>fetchLoanLedger(loan!.id,mine),[loan?.id,mine],{enabled:!!loan});
 const [cancel,setCancel]=useState<WorkforceRow|null>(null);
 const perform=async(fn:()=>Promise<unknown>)=>{setBusy(true);try{await fn();toast("Request saved","success");setCorrection(null);setCancel(null);r.reload();}catch(e){toast(e instanceof Error?e.message:"Request failed","error");}finally{setBusy(false);}};
 const clock=(n?:number|null)=>n==null?"—":String(Math.floor(n/60)).padStart(2,"0")+":"+String(n%60).padStart(2,"0");
 const columns:Col<WorkforceRow>[] = actual==="leave/ledger"?[
 {key:"typeName",label:"Leave type",render:x=>x.typeName},{key:"type",label:"Entry",render:x=>x.type},{key:"daysH",label:"Days",render:x=>(x.daysH??0)/100},{key:"at",label:"Recorded",render:x=>x.at?.slice(0,10)}
 ]:[{key:"employeeName",label:"Employee",render:x=>x.employeeName},
 ...(domain==="attendance"?[{key:"date",label:"Date",render:(x:WorkforceRow)=>x.date},{key:"clock",label:"In / out",render:(x:WorkforceRow)=>clock(x.clockIn)+" / "+clock(x.clockOut)},{key:"minutes",label:"Worked (min)",render:(x:WorkforceRow)=>x.totalMin},{key:"finalized",label:"Finalized",render:(x:WorkforceRow)=>x.finalized?"Yes":"No"}]:domain==="leave"?[{key:"typeName",label:"Leave type",render:(x:WorkforceRow)=>x.typeName},{key:"dates",label:"Dates",render:(x:WorkforceRow)=>x.startDate+" – "+x.endDate},{key:"workingDays",label:"Days",render:(x:WorkforceRow)=>x.workingDays}]:[{key:"refNo",label:"Reference",render:(x:WorkforceRow)=>x.refNo},{key:"typeName",label:"Type",render:(x:WorkforceRow)=>x.typeName},{key:"balance",label:"Recorded balance",render:(x:WorkforceRow)=>php(x.balanceCents??0)}]),
 {key:"status",label:"Status",render:x=><Tag tone="navy">{x.status}</Tag>},
 {key:"action",label:"Action",render:x=>domain==="loans"?<Button size="sm" onClick={()=>setLoan(x)}>Ledger</Button>:mine&&domain==="attendance"&&!x.finalized?<Button size="sm" variant="outline" onClick={()=>{setCorrection(x);setReason("");}}>Request correction</Button>:mine&&domain==="leave"&&["PENDING_HR","PENDING_SUPERVISOR"].includes(x.status??"")?<Button size="sm" variant="outline" onClick={()=>setCancel(x)}>Cancel request</Button>:null}];
 return <div><PageHeader title={domain==="attendance"?"Attendance records":domain==="leave"?"Leave records":"Loan records"} sub="Authorized records and ledger review. Approval and financial changes require qualified workflows."/>
 <Card pad={false}><div className="flex flex-wrap gap-3 p-4">{!ledger&&<Select value={String(mine)} onChange={e=>{setMine(e.target.value==="true");setPage(1);}}><option value="true">My records</option><option value="false">Accessible records</option></Select>}{domain==="attendance"&&<Input type="month" value={month} onChange={e=>{setMonth(e.target.value);setPage(1);}}/>}{domain==="leave"&&<Button variant="outline" onClick={()=>{setLedger(!ledger);setPage(1);}}>{ledger?"Requests":"My ledger"}</Button>}</div>
 <DataTable rows={r.data?.rows??[]} cols={columns} loading={r.loading} error={r.error??undefined} onRetry={r.reload} footer={r.data&&<Pager page={r.data.page} pageSize={r.data.pageSize} total={r.data.total} onPage={setPage}/>}/></Card>
 {loan&&<Modal open title={"Loan ledger · "+loan.refNo} onClose={()=>setLoan(null)} footer={<Button onClick={()=>setLoan(null)}>Close</Button>}>{detail.error?<p>{detail.error}</p>:detail.loading?<p>Loading ledger…</p>:<><p className="mb-3 text-sm">Recorded balance: {php(detail.data?.loan.balanceCents??0)}. Ledger entries shown as recorded, not a certified reconciliation.</p>{detail.data?.rows.map(x=><div className="flex justify-between border-b py-2 text-sm" key={x.id}><span>{x.type} · {x.at.slice(0,10)}</span><span>{php(x.amountCents)}</span></div>)}<p className="mt-3 text-xs">Showing {detail.data?.rows.length??0} of {detail.data?.total??0} entries.</p></>}</Modal>}
 {correction&&<Modal open title="Request clock correction" onClose={()=>setCorrection(null)} footer={<Button disabled={reason.trim().length<5} loading={busy} onClick={()=>perform(()=>requestClockCorrection(correction.id,{kind,time,reason}))}>Submit request</Button>}><Field label="Clock field"><Select value={kind} onChange={e=>setKind(e.target.value as typeof kind)}><option value="CLOCK_IN">Clock in</option><option value="CLOCK_OUT">Clock out</option></Select></Field><Field label="Proposed time"><Input type="time" value={time} onChange={e=>setTime(e.target.value)}/></Field><Field label="Reason"><Input value={reason} onChange={e=>setReason(e.target.value)} maxLength={500}/></Field><p className="text-sm">Submission does not change your actual attendance.</p></Modal>}
 {cancel&&<Modal open title="Cancel pending leave?" onClose={()=>setCancel(null)} footer={<Button loading={busy} onClick={()=>perform(()=>cancelPendingLeave(cancel.id))}>Confirm cancellation</Button>}><p>Only pending requests without ledger activity can be cancelled here.</p></Modal>}
 </div>
}
