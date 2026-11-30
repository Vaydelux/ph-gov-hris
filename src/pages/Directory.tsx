import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { fetchDirectory, fetchDirectoryEmployee, type DirectoryRow } from "../lib/api";
import { useApi } from "../state/store";
import { Avatar, Card, DataTable, PageHeader, Pager, SearchInput, Select, StatusChip, Button, type Col } from "../components/ui";

export function DirectoryPage() {
  const [q,setQ] = useState("");
  const [departmentId,setDepartment] = useState("");
  const [status,setStatus] = useState("");
  const [page,setPage] = useState(1);
  const result = useApi(() => fetchDirectory({ q, departmentId: departmentId || undefined, status: status || undefined, page }), [q,departmentId,status,page]);
  const columns: Col<DirectoryRow>[] = [
    { key: "fullName", label: "Employee", render: e => <Link to={"/employees/" + e.id} className="flex items-center gap-3"><Avatar name={e.fullName} hue={e.avatarHue} size={32}/><span className="font-semibold text-navy-900">{e.fullName}<span className="block text-xs text-ink-400">{e.employeeNo}</span></span></Link> },
    { key: "position", label: "Position", render: e => e.position },
    { key: "department", label: "Department", render: e => e.department },
    { key: "appointmentType", label: "Appointment", render: e => e.appointmentType },
    { key: "status", label: "Status", render: e => <StatusChip status={e.status}/> },
  ];
  return <div><PageHeader title="Employee directory" sub="Read-only directory of employee records within your authorized scope."/>
    <Card pad={false}><div className="flex flex-wrap gap-3 border-b border-ink-100 p-4">
      <SearchInput value={q} onChange={v=>{setQ(v);setPage(1);}} placeholder="Search name, number or position"/>
      <Select value={departmentId} onChange={e=>{setDepartment(e.target.value);setPage(1);}}><option value="">All accessible departments</option>{(result.data?.departments ?? []).map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</Select>
      <Select value={status} onChange={e=>{setStatus(e.target.value);setPage(1);}}><option value="">All statuses</option><option value="ACTIVE">Active</option><option value="ON_LEAVE">On leave</option><option value="SEPARATED">Separated</option></Select>
    </div><DataTable rows={result.data?.rows ?? []} cols={columns} loading={result.loading} error={result.error ?? undefined} onRetry={result.reload} footer={result.data && <Pager page={result.data.page} pageSize={result.data.pageSize} total={result.data.total} onPage={setPage}/>}/></Card>
  </div>;
}
export function DirectoryEmployeePage() {
  const { id }=useParams();
  const result=useApi(()=>fetchDirectoryEmployee(id!),[id]);
  return <div><Link to="/employees" className="text-sm font-bold text-royal-600">← Employee directory</Link>
    {result.error ? <Card><p>{result.error}</p><Button onClick={result.reload}>Retry</Button></Card> : result.loading || !result.data ? <div className="skeleton mt-4 h-48 w-full"/> : <Card className="mt-4"><div className="flex items-center gap-4"><Avatar name={result.data.fullName} hue={result.data.avatarHue} size={68}/><div><h1 className="text-xl font-bold">{result.data.fullName}</h1><p>{result.data.position} · {result.data.department}</p><p className="text-sm text-ink-400">{result.data.employeeNo} · {result.data.appointmentType}</p><StatusChip status={result.data.status}/></div></div></Card>}
  </div>;
}
