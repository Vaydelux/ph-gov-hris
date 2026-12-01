import { describe, expect, it } from "vitest";
import { decimalCents, lineView, periodView, runView } from "./payroll-view";

describe("payroll transport contracts", () => {
  it.each([["0",0],["1.01",101],["-0.01",-1],["123456789.12",12345678912],["90071992547409.91",Number.MAX_SAFE_INTEGER]])("converts %s exactly", (amount, expected) => {
    expect(decimalCents(amount)).toBe(expected);
  });
  it.each(["NaN","1.001","90071992547409.92","-90071992547409.92","1e3"])("rejects invalid or unsafe decimal %s", amount => {
    expect(() => decimalCents(amount)).toThrow();
  });
  it("maps raw period and run fields into date-only and centavo-based browser contracts", () => {
    const createdAt = new Date("2026-11-30T05:00:00Z");
    const run = runView({ id: "run", periodId: "period", status: "COMPUTED", progress: 100, stage: null, log: [], employeeCount: 2, gross: "123.45", deductions: "1.01", net: "122.44", idempotencyKey: "run:period", createdAt } as never);
    expect(run).toMatchObject({ grossCents: 12345, deductionsCents: 101, netCents: 12244, stage: "", createdAt: "2026-11-30T05:00:00.000Z" });
    expect(periodView({ id:"period", label:"Fixture", from:createdAt,to:createdAt,cutoff:createdAt,closed:false } as never).from).toBe("2026-11-30");
    expect(run).not.toHaveProperty("gross");
  });
  it("maps historical snapshot aliases without reading mutable employee data", () => {
    const line = { id:"line", runId:"run", employeeId:"employee", snapshot:{name:"Synthetic",schedule:"Fixture",position:"Analyst",department:"Fixture",grade:1,step:1,employeeNo:"E-1"},
      basic:"100",ot:"0",lateDeduct:"0",gross:"100",gsis:"0",philhealth:"0",pagibig:"0",wtax:"0",loan:"0",totalDeduct:"0",net:"100",
      earnings:[{label:"Basic",amount:"100"}],deductions:[],attendance:{present:20,lateDays:0,absent:0,otMin:0,lateMin:0,utMin:0} };
    const view = lineView(line as never);
    expect(view.snapshot).toMatchObject({fullName:"Synthetic",scheduleName:"Fixture"});
    expect(view.earningLines).toEqual([{label:"Basic",cents:10000}]);
    expect(view.attendanceSnapshot.present).toBe(20);
    expect(() => lineView({...line,attendance:null} as never)).toThrow(/historical/);
  });
});
