import { fetchQueueIntents,fetchQueueHealth } from "../lib/api";
import { useApi } from "../state/store";
import { Button,Card,PageHeader } from "../components/ui";

export function OperationsPage(){
 const r=useApi(fetchQueueIntents,[]);
 const health=useApi(fetchQueueHealth,[]);
 return <div><PageHeader title="Operations diagnostics" sub="Read-only view of recorded payroll and report processing intents."/>
 <Button variant="outline" onClick={()=>{r.reload();health.reload();}}>Refresh diagnostics</Button>
 {r.error?<Card className="mt-4"><p>{r.error}</p><Button onClick={r.reload}>Retry</Button></Card>:r.loading?<div className="skeleton mt-4 h-36"/>:r.data&&<>
 <div className="mt-4 grid gap-4 md:grid-cols-2">{(["payroll","reports"] as const).map(lane=><Card key={lane}><h2 className="font-bold capitalize">{lane}</h2><p className="mt-2 text-sm">Queued over {r.data!.queuedAgeThresholdMinutes} minutes: <strong>{r.data!.olderQueued[lane]}</strong></p><div className="mt-4 space-y-2">{Object.entries(r.data![lane]).map(([status,n])=><div className="flex justify-between border-b py-2 text-sm" key={status}><span>{status.replace(/_/g," ")}</span><strong>{n}</strong></div>)}</div></Card>)}</div>
 <p className="mt-4 text-xs text-ink-500">As of {r.data.asOf}. Counts describe database intent, not Redis delivery, worker health, or proof of a failed job. No automatic retry or record mutation is performed here.</p></>}
 <Card className="mt-4"><h2 className="font-bold">Redis queue counts</h2>{health.error?<p>{health.error}</p>:health.loading?<p>Checking Redis…</p>:health.data?.status!=="ok"?<p>Redis probe unavailable. Database intent counts remain independent.</p>:<div className="grid gap-4 md:grid-cols-3">{Object.entries(health.data.queues).map(([name,counts])=><div key={name}><h3 className="font-semibold">{name}</h3>{Object.entries(counts).map(([state,n])=><div key={state} className="flex justify-between border-b py-1 text-sm"><span>{state}</span><strong>{n}</strong></div>)}</div>)}</div>}<p className="mt-3 text-sm">Worker signal: {health.data?.workerSignal.status==="recent"?"Recent ("+health.data.workerSignal.ageSeconds+"s ago)":"Unknown or stale"}. A recent signal is not proof of processing capacity.</p><p className="mt-3 text-xs text-ink-500">Point-in-time queue counts, not confirmation of individual delivery.</p></Card>
 </div>;
}
