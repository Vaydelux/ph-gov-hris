import { workforceDay } from "./workforce-date";
import type { Prisma } from "@prisma/client";
import type { AuthUser } from "./auth";

export const has = (user:AuthUser, capability:string) => user.permissions.has("*") || user.permissions.has(capability);
export async function linkedEmployee(db:Prisma.TransactionClient,user:AuthUser) {
  const profile=await db.userProfile.findUnique({where:{id:user.sub},select:{active:true,employee:{select:{id:true,departmentId:true,userId:true}},employeeUser:{select:{id:true,departmentId:true,linkedProfile:{select:{id:true}}}}}});
  const a=profile?.employee,b=profile?.employeeUser;
  if(!profile?.active || (a?.userId && a.userId!==user.sub) || (b?.linkedProfile && b.linkedProfile.id!==user.sub) || (a&&b&&a.id!==b.id)) return null;
  return a??b??null;
}
export async function workforceScope(db:Prisma.TransactionClient,user:AuthUser,domain:"attendance"|"leave"|"loan",ownOnly=false):Promise<Prisma.EmployeeWhereInput>{
  const me=await linkedEmployee(db,user);
  const own:Prisma.EmployeeWhereInput=me?{id:me.id}:{id:{in:[]}};
  if(ownOnly)return own;
  if(user.permissions.has("*"))return {};
  const cap=domain==="attendance"?"attendance.read":domain==="leave"?"leave.view.team":"loans.manage";
  if(!has(user,cap))return own;
  const roles=domain==="attendance"?["HR_OFFICER","PAYROLL_OFFICER","ACCOUNTING"]:domain==="leave"?["HR_OFFICER"]:["HR_OFFICER","PAYROLL_OFFICER","ACCOUNTING"];
  if(user.roleCodes.some(role=>roles.includes(role)))return {};
  if(!me||domain==="loan")return own;
  const allowed:Prisma.EmployeeWhereInput[]=[own];
  if(user.roleCodes.includes("DEPARTMENT_HEAD"))allowed.push({departmentId:me.departmentId});
  if(user.roleCodes.includes("SUPERVISOR")){
    const today=workforceDay();
    allowed.push({supervisorHistory:{some:{supervisorId:me.id,from:{lte:today},OR:[{to:null},{to:{gte:today}}]}}});
  }
  return {OR:allowed};
}
