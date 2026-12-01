import { BadRequestException, Controller, Get, Inject, Query } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { RequirePermissions } from "./auth";
import { PrismaService } from "./platform";

const filters = z.object({ page:z.coerce.number().int().min(1).max(10000).default(1), pageSize:z.coerce.number().int().min(1).max(100).default(14),
  q:z.string().trim().max(100).default(""), entity:z.string().trim().min(1).max(80).optional(), action:z.string().trim().min(1).max(100).optional() }).strict();
@Controller("audit")
@RequirePermissions("audit.view")
export class AuditController {
  constructor(@Inject(PrismaService) private readonly prisma:PrismaService){}
  @Get()
  async list(@Query() raw:unknown) {
    const parsed=filters.safeParse(raw);
    if (!parsed.success) throw new BadRequestException({code:"INVALID_QUERY",message:"Invalid audit filters."});
    const {page,pageSize,q,entity,action}=parsed.data;
    const where:Prisma.AuditLogWhereInput={ entity,action, ...(q ? {OR:[{actorName:{contains:q,mode:"insensitive"}},{action:{contains:q,mode:"insensitive"}},{entity:{contains:q,mode:"insensitive"}},{entityId:{contains:q,mode:"insensitive"}}]}:{}) };
    return this.prisma.$transaction(async tx=>{
      const [rows,total]=await Promise.all([tx.auditLog.findMany({where,select:{id:true,actorId:true,actorName:true,action:true,entity:true,entityId:true,requestId:true,at:true},orderBy:[{at:"desc"},{id:"asc"}],skip:(page-1)*pageSize,take:pageSize}),tx.auditLog.count({where})]);
      return {rows:rows.map(row=>({...row,at:row.at.toISOString()})),total,page,pageSize};
    },{isolationLevel:"RepeatableRead"});
  }
}
