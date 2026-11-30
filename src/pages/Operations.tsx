import { fetchQueueIntents } from "../lib/api";
import { useApi } from "../state/store";
import { Button,Card,PageHeader } from "../components/ui";

export function OperationsPage(){
 const r=useApi(fetchQueueIntents,[]);
 return <div><PageHeader title="Operations diagnostics" sub="Read-only view of recorded payroll and report processing intents."/>
 <Button variant="outline" onClick={r.reload}>Refresh diagnostics</Button>
 {r.error?<Card className="mt-4"><p>{r.error}</p><Button onClick={r.reload}>Retry</Button></Card>:r.loading?<div className="skeleton mt-4 h-36"/>:r.data&&<>
 <div className="mt-4 grid gap-4 md:grid-cols-2">{(["payroll","reports"] as const).map(lane=><Card key={lane}><h2 className="font-bold capitalize">{lane}</h2><p className="mt-2 text-sm">Queued over {r.data!.queuedAgeThresholdMinutes} minutes: <strong>{r.data!.olderQueued[lane]}</strong></p><div className="mt-4 space-y-2">{Object.entries(r.data![lane]).map(([status,n])=><div className="flex justify-between border-b py-2 text-sm" key={status}><span>{status.replaceAll("_"," ")}</span><strong>{n}</strong></div>)}</div></Card>)}</div>
 <p className="mt-4 text-xs text-ink-500">As of {r.data.asOf}. Counts describe database intent, not Redis delivery, worker health, or proof of a failed job. No automatic retry or record mutation is performed here.</p></>}
 </div>;
}
