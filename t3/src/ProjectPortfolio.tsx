import { useId, useState } from "react";
import { ArrowLeft, FileText, RefreshCw } from "lucide-react";
import { acceptanceNames, attemptLabel, integrationNames, taskNames, verdict, type BoardTask } from "./boardState";
import { dailyReport, filterRows, groups, portfolioRows, usageText,
  type PortfolioFilter, type PortfolioProject, type PortfolioRow } from "./portfolio";
import "./portfolio.css";

type Props = {
  projects:readonly PortfolioProject[];
  currentKey?:string|undefined;
  allowTransfer?:boolean;
  onRemove:(key:string)=>void;
  onRefresh:(key:string)=>void;
  onDraft:(key:string,task:BoardTask)=>void;
};
const stamp=(n:number)=>new Date(n).toLocaleString("zh-CN",{dateStyle:"short",timeStyle:"short"});
const guide="逐个打开项目，在任务看板连接任务库后，手动加入总览。";

export function Portfolio(props:Props) {
  const projects=props.projects.map((p,i,list)=>list.some(other=>other.key!==p.key&&other.name===p.name)
    ? {...p,name:p.name+" #"+(i+1)} : p);
  return <section className="t3pf" aria-label="跨项目总览">
    {projects.length?<Overview {...props} projects={projects}/>:
      <div className="t3board-empty"><strong>还没有加入总览的项目</strong><p>{guide}</p></div>}
  </section>;
}

function Overview({projects,onRemove,onRefresh,onDraft,currentKey="",allowTransfer=true}:Props) {
  const [day,setDay]=useState<number|null>(null);
  // Keep only the chosen date. Open reports always reflect the current grants.
  const rows=portfolioRows(projects);
  const scope=JSON.stringify(projects.map(p=>[p.key,p.snapshot.storeId,p.offline]));
  return <>
    <div className="t3pf-line">
      <h3>{day===null?"项目总览":new Date(day).toLocaleDateString("zh-CN")+" 日报"}</h3>
      <button type="button" className="t3board-main" onClick={()=>setDay(day===null?Date.now():null)}>
        {day===null?<><FileText size={14}/>生成日报</>:<><ArrowLeft size={14}/>返回总览</>}
      </button>
    </div>
    <small>{day===null?guide:"按本机日期和更新时间汇总所有已连接项目。用量为任务累计值。日报仅在这里显示。"}</small>
    <div className="t3pf-projects">
      {projects.map(p=><div className="t3pf-line" key={p.key}>
        <div><strong>{p.name}</strong><small>
          <b data-tone={p.offline?"warn":"plain"}>{p.offline?"失联":p.loading?"刷新中":"本机任务库"}</b>
          {" · 上次同步 "+stamp(p.snapshot.updated)}</small></div>
        <button type="button" aria-label={"刷新 "+p.name} title="刷新" disabled={p.loading}
          onClick={()=>onRefresh(p.key)}><RefreshCw size={14}/></button>
        <button type="button" aria-label={"撤销授权 "+p.name} onClick={()=>onRemove(p.key)}>撤销授权</button>
      </div>)}
    </div>
    {projects.some(p=>p.offline)&&<small role="status">失联项目仅显示上次同步时间，未计入当前进度和日报。</small>}
    {!projects.some(p=>!p.offline)?<p className="t3board-empty">暂无可核对的在线项目。</p>:
      day===null?<Browse key={scope} rows={rows} currentKey={currentKey} onDraft={allowTransfer?onDraft:undefined}/>:
      dailyReport(rows,day).map(({title,hint,rows:items})=><section key={title} className="t3pf-section">
        <div className="t3pf-line"><strong>{title} · {items.length}</strong><small>{hint}</small></div>
        {items.map(row=><Card key={JSON.stringify([row.project.key,row.task.id])} row={row}/>)}
      </section>)}
  </>;
}

function Browse({rows,currentKey,onDraft}:{rows:PortfolioRow[];currentKey:string;onDraft:Props["onDraft"]|undefined}) {
  const [text,search]=useState("");
  const [filter,choose]=useState<PortfolioFilter>("全部");
  const visible=filterRows(rows,text,filter);
  return <>
    <div className="t3pf-priority">
      {groups.slice(0,3).map(group=><button key={group} type="button" aria-pressed={filter===group}
        onClick={()=>choose(filter===group?"全部":group)}>
        {group}<strong>{rows.filter(r=>r.group===group).length}</strong>
      </button>)}
    </div>
    <div className="t3pf-line t3pf-search">
      <input type="search" aria-label="搜索总览" placeholder="搜索项目、任务、负责人或步骤" autoComplete="off"
        value={text} onChange={e=>search(e.target.value)}/>
      <select aria-label="总览状态筛选" value={filter} onChange={e=>choose(e.target.value as PortfolioFilter)}>
        <option>全部</option>{groups.map(group=><option key={group}>{group}</option>)}
      </select>
      <small role="status">{visible.length} 条记录</small>
    </div>
    {visible.length?visible.map(row=><Card key={JSON.stringify([row.project.key,row.task.id])} row={row}
      onDraft={row.project.key===currentKey?undefined:onDraft}/>):
      <p className="t3board-empty">{rows.length?"没有符合条件的任务":"这些项目还没有任务记录"}</p>}
  </>;
}

function Card({row,onDraft}:{row:PortfolioRow;onDraft?:Props["onDraft"]|undefined}) {
  const {project:p,task:t,group,updated}=row;
  const [open,toggle]=useState(false);
  const id=useId();
  const outcome=verdict(t);
  const attempt=t.attempts?.at(-1);
  const info=[...new Set([taskNames[t.state],t.owner,t.step,t.blocker,t.next])].filter(s=>s&&s!==group);
  const tone=group==="被阻塞"||group==="待核实"||outcome==="gap"?"warn":group==="已交付"?"done":"plain";
  return <article className="t3pf-card">
    <div className="t3pf-line">
      <b data-tone={tone}>{group}</b><strong>{p.name}</strong>
      <small>本机任务库 · 更新于 {stamp(updated)}</small>
    </div>
    <strong>{t.title}</strong>
    {t.integration&&<small>{integrationNames[t.integration]}</small>}
    {!!info.length&&<p>{info.join(" · ")}</p>}
    <div className="t3pf-line">
      <small>{acceptanceNames[outcome]} · {usageText(t)}</small>
      <button type="button" aria-expanded={open} aria-controls={open?id:undefined} onClick={()=>toggle(!open)}>
        {open?"收起依据":"查看依据"} · {t.evidence?.length??0}
      </button>
      {onDraft&&<button type="button" disabled={p.loading} title="在当前项目打开可编辑草稿"
        onClick={()=>onDraft(p.key,t)}>转交草稿</button>}
    </div>
    {open&&<div className="t3pf-proof" id={id}>
      {t.source&&<p>任务来源 · {t.source}</p>}
      {attempt&&<p>最近尝试 · {attemptLabel(attempt)}{attempt.updated&&" · "+stamp(attempt.updated)}</p>}
      <p>成果版本 · {t.artifact||"待核实"}</p>
      {t.evidence?.length?t.evidence.map((line,i)=><p key={i}>{line}</p>):<p>尚无可查看的依据。</p>}
      {outcome==="pending"&&<small>执行成功或旧版依据均不能证明当前成果通过验收。</small>}
    </div>}
  </article>;
}
