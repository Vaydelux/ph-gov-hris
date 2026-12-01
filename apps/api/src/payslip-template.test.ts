import {describe,it,expect} from "vitest";
import {renderPayslip} from "../../../packages/report-processing/src/payslip-template";
const d=(s:string)=>({toFixed:()=>s});
const input={snapshot:{name:"Synthetic owner",employeeNo:"FIX-1",bankAccountEnc:"DO_NOT_PRINT"},number:"SLIP-1",period:"2026-11",releasedAt:new Date("2026-12-01"),basic:d("1000.00"),ot:d("0.00"),lateDeduct:d("0.00"),gross:d("1000.00"),gsis:d("0.00"),philhealth:d("0.00"),pagibig:d("0.00"),wtax:d("0.00"),loan:d("0.00"),totalDeduct:d("0.00"),net:d("1000.00")};
describe("released payslip template",()=>{
 it("renders named fields and exact decimal amounts without raw snapshot data",()=>{
  const html=renderPayslip(input);expect(html).toContain("Employee: Synthetic owner");expect(html).toContain("Net: 1000.00");expect(html).not.toContain("DO_NOT_PRINT");
 });
 it("escapes identity and reference values",()=>{
  const html=renderPayslip({...input,snapshot:{name:"<script>bad</script>",employeeNo:"A&B"},number:"<x>"});
  expect(html).toContain("&lt;script&gt;bad&lt;/script&gt;");expect(html).toContain("A&amp;B");expect(html).not.toContain("<script>");
 });
 it("rejects incomplete historical identity",()=>expect(()=>renderPayslip({...input,snapshot:{name:"Missing ID"}})).toThrow());
 it("rejects malformed monetary output",()=>expect(()=>renderPayslip({...input,net:d("NaN")})).toThrow());
});
