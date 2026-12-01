type Decimal = {toFixed:(digits:number)=>string};
type PayslipInput = {snapshot:unknown;number:string;period:string;releasedAt:Date;basic:Decimal;ot:Decimal;lateDeduct:Decimal;gross:Decimal;gsis:Decimal;philhealth:Decimal;pagibig:Decimal;wtax:Decimal;loan:Decimal;totalDeduct:Decimal;net:Decimal};
const escape = (v:string) => v.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
function field(v:unknown):string {
  if(typeof v!=="string"||!v.trim()||v.length>500)throw Error("Incomplete historical payslip identity");
  return escape(v);
}
export function renderPayslip(i:PayslipInput):string{
  if(!i.snapshot||typeof i.snapshot!=="object"||Array.isArray(i.snapshot))throw Error("Invalid historical payslip snapshot");
  const s=i.snapshot as Record<string,unknown>;
  const name=field(s.fullName??s.name), employeeNo=field(s.employeeNo);
  const money=(v:Decimal)=>{const n=v.toFixed(2);if(!/^-?\d+\.\d{2}$/.test(n))throw Error("Invalid payslip amount");return n;};
  const row=(label:string,value:Decimal)=>`<tr><th scope="row">${label}</th><td>${money(value)}</td></tr>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Payslip</title><style>
  @page{size:A4;margin:18mm}*{box-sizing:border-box}body{font:13px Arial,sans-serif;color:#182b42;margin:0}header{border-bottom:3px solid #284b70;padding-bottom:16px;margin-bottom:20px}h1{font-size:23px;margin:0 0 6px}p{margin:6px 0;overflow-wrap:anywhere}.muted{color:#526479}h2{font-size:15px;margin:22px 0 8px}table{width:100%;border-collapse:collapse}th,td{padding:8px;border-bottom:1px solid #dce4ec;text-align:left}td{text-align:right;font-variant-numeric:tabular-nums}th{font-weight:normal}.total{margin-top:18px;padding:14px;background:#eaf0f6;font-size:18px;font-weight:bold}footer{margin-top:20px;color:#526479;font-size:11px}
  </style></head><body><header><h1>Government HRIS — Payslip</h1><p class="muted">Private · Released payroll snapshot · PHP</p></header>
  <h2>Employee details</h2><p>Employee: ${name}</p><p>Employee no: ${employeeNo}</p><p>Period: ${field(i.period)}</p><p>Reference: ${field(i.number)}</p><p>Released: ${escape(i.releasedAt.toISOString().slice(0,10))} (UTC)</p>
  <h2>Earnings and adjustments</h2><table>${row("Basic salary",i.basic)}${row("Overtime",i.ot)}${row("Late / undertime",i.lateDeduct)}${row("Gross",i.gross)}</table>
  <h2>Deductions</h2><table>${row("GSIS",i.gsis)}${row("PhilHealth",i.philhealth)}${row("Pag-IBIG",i.pagibig)}${row("Withholding tax",i.wtax)}${row("Loan",i.loan)}${row("Total deductions",i.totalDeduct)}</table>
  <p class="total">Net: ${money(i.net)}</p><footer>Values as recorded in the released payroll; not a bank disbursement instruction.</footer></body></html>`;
}
