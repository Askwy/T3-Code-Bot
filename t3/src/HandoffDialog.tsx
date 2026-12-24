import { useEffect, useRef, useState } from "react";
import { ArrowRight, Check, ClipboardList, Forward, MessagesSquare, ScanSearch, Send, X } from "lucide-react";
import { Avatar } from "./Avatar";
import type { BotPlace } from "./entry";
import type { BotHost } from "./host";
import { loadDefaults, resolveDefault } from "./modelDefaults";
import type { Persona } from "./storage";
import { composeDelivery, ConfirmEmptyDraft, fieldsFor, handoffLabels, inspectDestination, material, sourceId,
  stageDeliveries, type Action, type Delivery, type Destination, type DraftFields, type HandoffSource, type TaskDraft } from "./handoff";
import "./handoff.css";

export type HandoffProps = {
  roles: Persona[];
  onOpenRole: (id: string) => void;
  onTask: (draft: TaskDraft) => void;
  onShare: (text: string) => void;
};
type Props = HandoffProps & {
  place: BotPlace;
  host: BotHost;
  person: Persona;
  source: HandoffSource;
  reply: string;
  excerpt: string;
  initial: Action | "menu";
  onClose: () => void;
  check: () => void;
  onNotice: (message: string) => void;
};
type Card = { role: Persona; target: Destination; preview: string; fields: DraftFields };
const icons={transfer:Forward,review:ScanSearch,report:Send,task:ClipboardList,meeting:MessagesSquare};
const descriptions:Record<Action,string>={
  transfer:"将选中的文字放入另一位角色的草稿。",
  review:"列出审查目标与检查项，不替代正式验收。",
  report:"向项目管家汇报进度、阻塞和下一步。",
  task:"准备可编辑的任务草案，登记前还需确认。",
  meeting:"把摘录放进会议草稿，稍后再决定参加者。",
};
const failure=(e:unknown)=>e instanceof Error && /[\u4e00-\u9fa5]/u.test(e.message)
  ? e.message : "交接未完成。请核对目标角色和本机草稿。";
function recipient(place:BotPlace,role:Persona,host:BotHost,fields:DraftFields):Card {
  const result=resolveDefault(host,role.id,loadDefaults(place,role.id),{thread:null,model:null},null);
  const label=result.planned ? result.planned.instanceId+" · "+result.planned.model : "发送前选择模型";
  const preview=label+(result.error?" · "+result.error:"");
  return {role,fields,preview,target:inspectDestination(place,role.id,result.planned?.instanceId??null)};
}

function Editor({kind,fields,reply,change}:{kind:Action;fields:DraftFields;reply:string;
  change:(value:Partial<DraftFields>)=>void}) {
  return <>
    <label><span>{kind==="report"?"已完成":"摘录"}</span>
      <textarea aria-label="交接摘录" rows={3} value={fields.excerpt} maxLength={12000}
        placeholder="可在回复中先选中文字，也可在此直接填写"
        onChange={e=>change({excerpt:e.target.value})}/>
    </label>
    {!fields.excerpt && <button className="t3h-link" type="button"
      onClick={()=>change({excerpt:reply})}>使用完整回复 · {Array.from(reply).length} 字</button>}
    {kind!=="meeting" && <>
      <label>{kind==="report"?"当前阻塞":kind==="review"?"审查目标":kind==="task"?"任务标题":"请对方处理什么"}
        <input value={fields.request} maxLength={kind==="task"?120:1000}
          onChange={e=>change({request:e.target.value})} placeholder={kind==="task"?"输入简洁的任务标题":"补充本次目的"}/>
      </label>
      <div className="t3h-pair">
        <label>{kind==="report"?"下一步":kind==="review"?"检查项":"验收要点"}
          <textarea rows={2} maxLength={1500} value={fields.checks}
            onChange={e=>change({checks:e.target.value})} placeholder="可选"/>
        </label>
        <label>证据位置
          <textarea rows={2} maxLength={1500} value={fields.evidence}
            onChange={e=>change({evidence:e.target.value})} placeholder="文件、测试结果等"/>
        </label>
      </div>
    </>}
  </>;
}

export function HandoffDialog(p:Props) {
  const modal=useRef<HTMLDialogElement>(null);
  const [kind,choose]=useState(p.initial);
  const [cards,update]=useState<Card[]>([]);
  const [single,edit]=useState(fieldsFor("task",p.excerpt));
  const [busy,setBusy]=useState(false);
  const [error,report]=useState("");
  const [restore,confirmRestore]=useState<ConfirmEmptyDraft|null>(null);
  const pending=useRef(false);
  const open=useRef(true);
  const others=p.roles.filter(r=>r.id!==p.person.id);
  const manager=others.find(r=>r.id==="bot");
  const direct=kind==="transfer"||kind==="review"||kind==="report";
  function start(action:Action) {
    report("");choose(action);edit(fieldsFor(action,p.excerpt));update([]);
    if(action==="report" && manager) select(manager,action);
  }
  function select(role:Persona,action:Action) {
    try {
      const card=recipient(p.place,role,p.host,fieldsFor(action,p.excerpt));
      update(list=>list.some(c=>c.role.id===role.id)?list:list.concat(card));report("");
    } catch(e) {report(failure(e))}
  }
  function amend(id:string,change:Partial<DraftFields>){
    confirmRestore(null);
    update(list=>list.map(card=>card.role.id===id ?
      {...card,fields:{...card.fields,...change,revision:card.fields.revision+1}}:card));
    report("");
  }
  function check() {
    if(!open.current)throw Error("窗口已关闭，未继续交接。");
    p.check();
  }
  const ready=kind!=="menu" && (direct ?
    cards.length>0 && cards.every(c=>!!material(kind,c.fields)) :
    kind==="task"?!!single.request.trim():!!single.excerpt.trim());
  async function submit(){
    if(!ready||pending.current)return;
    pending.current=true;setBusy(true);report("");
    try{
      check();
      if(kind==="task"){
        const detail=material(kind,{...single,request:""});
        if(detail.length>2000) throw Error("任务说明最多 2000 字，请先精简摘录、验收要点或证据位置。");
        const id=await sourceId(p.place,p.source);
        check();
        p.onTask({id,title:single.request.trim(),detail,
          source:p.person.name+" · "+id.slice(0,8)});
      }else if(kind==="meeting"){
        if(single.excerpt.trim().length>6000) throw Error("会议材料最多 6000 字，请先精简摘录。");
        p.onShare(single.excerpt.trim());
      }else{
        const notices=await stageDeliveries(p.place,p.source,cards.map(({fields,target})=>({fields,target,kind})),
          ()=>{
            check();
            for(const c of cards){
              if(recipient(p.place,c.role,p.host,c.fields).preview!==c.preview)
                throw Error("接收角色的模型已变化，请重新预览。");
            }
          },restore?.drafts);
        if(!open.current)return;
        const reused=notices.filter(item=>item.reused).length;
        p.onNotice(restore ? "已恢复所选空草稿，没有发送消息。" : reused ? "已定位原有交接，没有重复投递。" :
          "已为 "+notices.length+" 位角色准备独立草稿，没有发送消息。");
        p.onOpenRole(notices[0]!.role);
      }
      p.onClose();
    }catch(e){
      confirmRestore(e instanceof ConfirmEmptyDraft?e:null);
      report(e instanceof ConfirmEmptyDraft?"":failure(e));
    }
    finally{pending.current=false;setBusy(false)}
  }
  useEffect(()=>{
    const dialog=modal.current;
    open.current=true;
    dialog?.showModal();
    return ()=>{open.current=false;dialog?.close()};
  },[]);
  return <dialog className="t3h" aria-label={kind==="menu"?"更多操作":handoffLabels[kind]} ref={modal}
    onCancel={e=>{e.preventDefault();if(!pending.current)p.onClose()}}
    onKeyDown={e=>e.stopPropagation()} onPointerDown={e=>e.stopPropagation()}>
    <header>
      <Avatar avatar={p.person.avatar} size={30}/>
      <div><strong>{kind==="menu"?"更多操作":handoffLabels[kind]}</strong>
        <small>{p.place.project} · 来自{p.person.name}的回复</small></div>
      <button type="button" className="t3b-tool" disabled={busy} aria-label="关闭交接" onClick={p.onClose}><X size={16}/></button>
    </header>
    {kind==="menu" ? <div className="t3h-menu">
      {(["transfer","review","report","task","meeting"] as const).map(action=>{
        const Icon=icons[action];
        const disabled=action==="report"?!manager:(action==="review"||action==="transfer")&&!others.length;
        return <button type="button" key={action} disabled={disabled} onClick={()=>start(action)}>
          <Icon size={18}/><span><b>{handoffLabels[action]}</b>
          <small>{disabled?"没有其他可用的接收角色。":descriptions[action]}</small></span>
          <ArrowRight size={16}/>
        </button>;
      })}
    </div> : <>
      <div className="t3h-body" inert={busy}>
        {direct&&kind!=="report"&&<div className="t3h-choices" role="group" aria-label="接收角色">
          {others.map(r=>{
            const on=cards.some(c=>c.role.id===r.id);
            return <button type="button" aria-pressed={on} key={r.id} aria-label={r.name} onClick={()=>{
              confirmRestore(null);
              if(on)update(list=>list.filter(c=>c.role.id!==r.id));else select(r,kind);
            }}><Avatar avatar={r.avatar} size={20}/>{r.name}{on&&<Check size={13}/>}</button>;
          })}
        </div>}
        {direct && !cards.length && <p className="t3h-tip">{others.length ?
          "先选择接收角色。可以选择多位，再为每位分别编辑摘录和要求。" : "请先新建另一位角色。"}</p>}
        {direct&&cards.map(({role,target,fields,preview})=>{
          const change=(patch:Partial<DraftFields>)=>amend(role.id,patch);
          const delivery:Delivery={kind,fields,target};
          return <section key={role.id} aria-label={"给"+role.name+"的交接"}>
            <div className="t3h-recipient"><Avatar avatar={role.avatar} size={27}/>
              <div><b>{role.name}</b><small>{preview}</small></div>
            </div>
            <Editor kind={kind} fields={fields} reply={p.reply} change={change}/>
            {target.draft.text&&<div className="t3h-existing">
              <p>对方已有草稿。原件保留，本次另开独立草稿。</p>
              {target.canAppend&&<label className="t3h-flag"><input type="checkbox" checked={fields.append}
                onChange={e=>change({append:e.target.checked})}/>追加到原草稿的副本</label>}
            </div>}
            <label className="t3h-flag"><input type="checkbox" checked={fields.strict}
              onChange={e=>change({strict:e.target.checked})}/>要求严格只读</label>
            <small>{fields.strict?"当前宿主无法保证严格只读。这份草稿将锁定发送，仅供查看和复制。":
              "仅放入草稿。你确认发送后使用监督模式，可能出现工具审批。"}</small>
            <details open={fields.append}>
              <summary>预览给{role.name}的正文</summary>
              <pre>{material(kind,fields) ? previewBody(delivery) : "请先添加内容"}</pre>
            </details>
          </section>;
        })}
        {!direct&&<section><p>{descriptions[kind]}</p>
          <Editor kind={kind} fields={single} reply={p.reply} change={patch=>edit({...single,...patch})}/>
        </section>}
      </div>
      <footer>
        {error&&<p role="alert">{error}</p>}
        {restore&&<p role="alert">
          {restore.drafts.map(item=>cards.find(c=>c.role.id===item.role)?.role.name).join("、")}
          已有同一份交接，草稿为空。确认后会重新放入预览的正文，保留原保存方式。
          {restore.drafts.some(item=>item.empty.saved!==null)?"已启用关窗保留的草稿会写入本机。":""}
          {cards.length>restore.drafts.length?"其他已选角色也会同时处理。":""}
        </p>}
        <small>仅转交已选内容。不会附带其他聊天、角色人设、私人记忆或执行权限。</small>
        <div>
          <button type="button" disabled={busy} onClick={p.onClose}>取消</button>
          <button type="button" className="t3b-primary" disabled={busy||!ready} onClick={()=>void submit()}>
            {restore?"确认恢复空草稿":kind==="task"?"预览任务草案":kind==="meeting"?"放入会议草稿":
              cards.length>1?"放入 "+cards.length+" 份草稿":"放入草稿"}
          </button>
        </div>
      </footer>
    </>}
  </dialog>;
}

function previewBody(delivery:Delivery) {
  try {return composeDelivery(delivery)} catch(e){return failure(e)}
}
