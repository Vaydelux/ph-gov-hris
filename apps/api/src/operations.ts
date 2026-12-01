import { Controller,Get,Inject } from "@nestjs/common";
import { RequirePermissions } from "./auth";
import { env,PrismaService } from "./platform";
import { Queue } from "bullmq";
import IORedis from "ioredis";
import { withDeliveryDeadline } from "./queue-delivery";

@Controller("operations")
@RequirePermissions("settings.manage")
export class OperationsController{
 constructor(@Inject(PrismaService)private readonly prisma:PrismaService){}
 private probeInFlight?:Promise<unknown>;
 private lastProbe?:{at:number;value:unknown};
 @Get("queue-health")
 async queueHealth(){
  if(this.lastProbe&&Date.now()-this.lastProbe.at<5000)return this.lastProbe.value;
  if(this.probeInFlight)return this.probeInFlight;
  const work=async()=>{
   const redis=new IORedis(env.REDIS_URL,{lazyConnect:true,enableOfflineQueue:false,maxRetriesPerRequest:1,connectTimeout:2000,commandTimeout:2000,retryStrategy:()=>null});
   redis.on("error",()=>undefined);
   const queues:Queue[]=[];
   try{
    await withDeliveryDeadline(()=>redis.connect(),2500);
    await withDeliveryDeadline(()=>redis.ping(),2500);
    for(const name of ["payroll","reports","dlq"]){const q=new Queue(name,{connection:redis,skipVersionCheck:true});q.on("error",()=>undefined);queues.push(q);}
    const counts=await withDeliveryDeadline(()=>Promise.all(queues.map(q=>q.getJobCounts("waiting","active","delayed","failed","completed","paused"))),2500);
    const stamp=await withDeliveryDeadline(()=>redis.get("hris:worker:heartbeat:v1"),2500);
    const ageMs=stamp&&/^\d{13}$/.test(stamp)?Date.now()-Number(stamp):null;
    const workerFresh=ageMs!==null&&ageMs>=-5000&&ageMs<=45000;
    return {asOf:new Date().toISOString(),source:"REDIS_QUEUE_COUNTS",status:"ok",queues:Object.fromEntries(queues.map((q,i)=>[q.name,counts[i]])),workerSignal:{status:workerFresh?"recent":"unknown",ageSeconds:workerFresh?Math.max(0,Math.floor(ageMs!/1000)):null}};
   }catch{return {asOf:new Date().toISOString(),source:"REDIS_QUEUE_COUNTS",status:"unavailable",queues:{},workerSignal:{status:"unknown",ageSeconds:null}};}
   finally{redis.disconnect();await withDeliveryDeadline(()=>Promise.allSettled(queues.map(q=>q.close())),1000).catch(()=>undefined);}
  };
  this.probeInFlight=work().then(value=>{this.lastProbe={at:Date.now(),value};return value;}).finally(()=>{this.probeInFlight=undefined;});
  return this.probeInFlight;
 }
 @Get("queue-intents")
 async queueIntents(){
  // Database-backed diagnostic, not Redis health or proof of queue delivery.
  // No job payloads, employee data, provider identifiers or mutable actions.
  const now=new Date(),cutoff=new Date(now.getTime()-15*60*1000);
  return this.prisma.$transaction(async tx=>{
   const [payroll,reports,oldPayroll,oldReports]=await Promise.all([
    tx.payrollRun.groupBy({by:["status"],_count:{_all:true}}),
    tx.reportRun.groupBy({by:["status"],_count:{_all:true}}),
    tx.payrollRun.count({where:{status:"QUEUED",createdAt:{lt:cutoff}}}),
    tx.reportRun.count({where:{status:"QUEUED",createdAt:{lt:cutoff}}}),
   ]);
   return {asOf:now.toISOString(),source:"DATABASE_INTENTS",queuedAgeThresholdMinutes:15,
    payroll:Object.fromEntries(payroll.map(x=>[x.status,x._count._all])),
    reports:Object.fromEntries(reports.map(x=>[x.status,x._count._all])),
    olderQueued:{payroll:oldPayroll,reports:oldReports}};
  },{isolationLevel:"RepeatableRead"});
 }
}
