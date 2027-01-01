import { useEffect, useRef, useState } from "react";
import { connection, frozen, linked, verifyArchive } from "./archive";
import { loadVault } from "./storage";
import { joinPortfolio, leavePortfolio, portfolioProjects, usePortfolio } from "./boardBridge";
import type { BoardTask, TaskDraft } from "./boardState";
import type { BotPlace } from "./entry";
import { Portfolio } from "./ProjectPortfolio";
import type { Vault } from "./storage";

type Props={
  place:BotPlace; vault:Vault; enabled:boolean; connected:boolean;
  onImport:(draft:TaskDraft)=>void;
};
type Transfer={
  from:string; task:string; stamp:number; target:string; title:string; detail:string;
  role:string; revision:string; model:string; confirmed:boolean;
};

export function PortfolioPanel({place,vault,enabled,connected,onImport}:Props){
  const {projects,current,joined,refresh}=usePortfolio(place,enabled);
  const [draft,edit]=useState<Transfer|null>(null);
  const [checking,setChecking]=useState(false);
  const [error,warn]=useState("");
  const active=useRef(true);
  useEffect(()=>{active.current=true;return ()=>{active.current=false}},[]);
  const trusted=vault.revision!=="invalid"&&(!frozen(place)||
    (linked(place)&&connection(place)?.cache.revision===vault.revision));
  const here=projects.find(p=>p.key===current);
  const source=projects.find(p=>p.key===draft?.from);
  const item=source?.snapshot.tasks.find(t=>t.id===draft?.task);
  // Identity includes the pairing serial. Rejoining never restores a pending copy.
  const valid=trusted&&draft&&here&&source&&!here.offline&&!source.offline&&item&&item.updated===draft.stamp&&
    draft.target===JSON.stringify([source.name,here.name]);
  if(draft&&!valid)edit(null);
  function start(key:string,task:BoardTask){
    const from=projects.find(p=>p.key===key);
    warn("");
    if(!trusted||!from||from.offline||from.loading||!here||here.offline||key===current)return;
    edit({from:key,task:task.id,stamp:task.updated,target:JSON.stringify([from.name,here.name]),
      title:task.title,detail:"",role:"",revision:"",model:"",confirmed:false});
  }
  function remove(key:string){
    edit(null);
    leavePortfolio(key);
  }
  if(draft&&valid&&source&&here){
    const role=vault.roles.find(r=>r.id===draft.role&&r.revision===draft.revision);
    const detail=[draft.detail.trim(),"接收角色 · "+(role?.name??""),
      "拟用模型 · "+draft.model.trim(),"仅作待办，执行前须重新授权。"].join("\n");
    const ready=!checking&&role&&draft.confirmed&&connected&&!source.loading&&draft.title.trim()&&
      draft.title.length<=120&&draft.model.trim()&&detail.length<=2000;
    function change(patch:Partial<Transfer>){
      if(draft)edit({...draft,confirmed:false,...patch});
    }
    async function confirm(){
      if(!draft||!ready||!role||!here||!source)return;
      setChecking(true);
      warn("");
      try{
        await verifyArchive(place,vault.revision);
        const verified=loadVault(place);
        const live=portfolioProjects(place);
        if(!active.current)return;
        if(verified.revision!==vault.revision||!verified.roles.some(r=>r.id===role.id&&r.revision===role.revision)||
          ![source,here].every(p=>live.some(v=>v.key===p.key&&v.name===p.name&&
            !v.offline&&!v.loading&&v.snapshot===p.snapshot)))throw Error();
        onImport({id:crypto.randomUUID(),title:draft.title.trim(),detail,source:source.name.slice(0,120)});
      }catch{
        if(active.current)warn("未能核对最新项目或接收角色。请刷新后重新确认。");
      }finally{if(active.current)setChecking(false)}
    }
    return <div className="t3board-form" inert={checking}>
      <h3>转交到当前项目</h3>
      <p>{source.name} → {here.name}</p>
      <label>选中的标题<input value={draft.title} maxLength={120} onChange={e=>change({title:e.target.value})}/></label>
      <label>允许转交的资料<textarea rows={3} placeholder="默认只带标题。按需补充可共享的说明。"
        value={draft.detail} onChange={e=>change({detail:e.target.value})}/></label>
      <label>接收项目的角色<select aria-label="接收项目的角色" value={role?.id??""} onChange={e=>{
        const target=vault.roles.find(r=>r.id===e.target.value);
        change({role:target?.id??"",revision:target?.revision??""});
      }}><option value="">重新选择角色</option>
        {vault.roles.map(r=><option key={r.id} value={r.id}>{r.name} · {r.job}</option>)}</select></label>
      <label>拟用模型<input placeholder="仅供核对，无调用权限" maxLength={150} value={draft.model}
        onChange={e=>change({model:e.target.value})}/></label>
      <p>只把上面的内容和来源项目名复制到当前项目的编辑器。确认后副本独立保留，不发送消息、不继承原项目权限。</p>
      <label style={{display:"flex",alignItems:"center"}}><input type="checkbox" style={{width:"auto"}}
        checked={draft.confirmed} onChange={e=>change({confirmed:e.target.checked})}/>已核对接收项目、角色、资料与模型，允许复制</label>
      {error&&<p role="alert">{error}</p>}
      <footer><button type="button" onClick={()=>edit(null)}>取消转交</button>
        <button type="button" className="t3board-main" disabled={!ready}
          onClick={()=>void confirm()}>{checking?"核对中…":"复制为本机草案"}</button></footer>
    </div>;
  }
  return <>
    <div className="t3board-join">
      <small>{joined?"仅本窗口 · 每个项目可单独撤回。刷新只读取任务记录。":
        "逐个连接项目并加入总览，允许本窗口中已加入的同环境项目互看任务与验收记录。关闭窗口后失效。"}</small>
      {joined?<button type="button" onClick={()=>remove(current)}>撤回当前项目</button>:
        <button type="button" className="t3board-main" disabled={!enabled||!connected}
          onClick={()=>joinPortfolio(place)}>加入项目总览</button>}
    </div>
    {!trusted&&<p className="t3board-status">请先连接并核实当前项目的角色档案，再转交任务。</p>}
    <Portfolio projects={projects} currentKey={current} allowTransfer={trusted&&!!here&&!here.offline} onRefresh={refresh} onRemove={remove} onDraft={start}/>
  </>;
}
