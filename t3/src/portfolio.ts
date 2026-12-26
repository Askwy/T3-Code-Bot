import { verdict, type BoardSnapshot, type BoardTask } from "./boardState";

export type PortfolioProject = {
  key:string; name:string; offline:boolean; loading:boolean; snapshot:BoardSnapshot;
};
export const groups = ["等待我处理","被阻塞","可验收","进行中","已交付","待核实","排队中","已登记","已取消"] as const;
type Group = typeof groups[number];
export type PortfolioFilter = "全部" | Group;
export type PortfolioRow = {
  project:PortfolioProject; task:BoardTask; group:Group; updated:number;
};

function classify(task:BoardTask):Group {
  const {state,attempts}=task;
  if(state==="cancelled")return "已取消";
  if(state==="registered")return "已登记";
  if(state==="waiting" && task.decisionId)return "等待我处理";
  const outcome=verdict(task);
  if(task.integration==="conflict"||task.integration==="changed")return "被阻塞";
  if(task.integration==="pending")return "待核实";
  if(task.blocker?.trim() || outcome==="failed")return "被阻塞";
  if(state==="completed")return outcome==="verified"||outcome==="gap"?"已交付":"待核实";
  if(state==="waiting" || attempts?.some(a=>a.state==="unknown"))return "待核实";
  // Only the bound task service can check the current artifact and its evidence.
  if(state==="active" && (!task.integration||task.integration==="verified") && task.ready===true && task.artifact?.trim() &&
    !attempts?.some(a=>a.state==="running" || a.state==="reserved"))return "可验收";
  if(attempts?.at(-1)?.state==="failed")return "待核实";
  return state==="queued"?"排队中":"进行中";
}

export function portfolioRows(projects:readonly PortfolioProject[]):PortfolioRow[] {
  return projects.filter(p=>!p.offline).flatMap(project=>project.snapshot.tasks.map(task=>({
    project,task,group:classify(task),
    updated:(task.attempts??[]).reduce((n,a)=>Math.max(n,a.updated??0),task.updated),
  }))).sort((a,b)=>groups.indexOf(a.group)-groups.indexOf(b.group)||b.updated-a.updated);
}

export function filterRows(rows:PortfolioRow[],text:string,group:PortfolioFilter) {
  const q=text.trim().toLocaleLowerCase();
  return rows.filter(({project,task,group:kind})=>(group==="全部"||kind===group)&&
    (!q||[project.name,task.title,task.owner,task.step,task.blocker,task.next,task.source]
      .some(value=>value?.toLocaleLowerCase().includes(q))));
}

export function usageText(task:BoardTask) {
  const u=task.usage;
  if(!u)return "用量未提供";
  return ["调用 "+u.calls+" 次",u.unknown?"待核实 "+u.unknown+" 次":"",
    u.tokens==null?"Token 未提供":u.tokens.toLocaleString("zh-CN")+" Token",
    u.costUsd==null?"费用未知":"US$"+u.costUsd].filter(Boolean).join(" · ");
}

// The source reports update times, not a full transition log. Include older
// outstanding risks and decisions but never count a disconnected snapshot.
export function dailyReport(rows:PortfolioRow[],date:number) {
  const start=new Date(date);
  start.setHours(0,0,0,0);
  const end=new Date(start);
  end.setDate(end.getDate()+1);
  const today=(n:number)=>n>=start.getTime()&&n<end.getTime();
  const delivered=(r:PortfolioRow)=>r.group==="已交付"&&today(r.task.updated);
  const completed=rows.filter(delivered);
  const changes=rows.filter(r=>today(r.updated)&&!delivered(r));
  const risks=rows.filter(r=>r.group==="被阻塞"||r.group==="待核实"||verdict(r.task)==="gap");
  const decisions=rows.filter(r=>r.group==="等待我处理"||r.group==="可验收");
  return [
    {title:"完成事项",hint:"当天更新的已交付任务",rows:completed},
    {title:"变化",hint:"当天更新的其他任务或执行记录",rows:changes},
    {title:"风险",hint:"当前阻塞、待核实事项和已接受的缺口",rows:risks},
    {title:"需要决定",hint:"当前等待答复或可验收的任务",rows:decisions},
  ];
}
