import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Bell, Check, ChevronRight, ClipboardList, FilePenLine, GitMerge, Plus, RefreshCw, Search, X } from "lucide-react";
import type { BotPlace } from "./entry";
import type { Meter, RoleUsage } from "./boardState";
import type { Vault } from "./storage";
import { bindingFor } from "./ArchiveDialog";
import { acceptanceNames, alertNames, attemptLabel, integrationNames, boardKey, draftFields, loadBoard, taskNames,
  verdict, writeBoard, type BoardData, type BoardTask, type NativeAlert, type SavedDraft, type TaskDraft } from "./boardState";
import { forgetSource, registerDraft, syncBoard, useBoardData } from "./boardBridge";
import { PortfolioPanel } from "./PortfolioPanel";
import "./board.css";

export type { NativeAlert } from "./boardState";
export { useBoardInbox } from "./boardBridge";

type Tab="tasks"|"inbox"|"portfolio";
type Props={place:BotPlace;vault:Vault;initial:Tab;draft:TaskDraft|null;onClose:()=>void;
  alerts:NativeAlert[];onOpen:(id:string)=>void;canConnect:boolean};
type Focus={mode:"task";id:string}|{mode:"draft";id:string}|null;
type Editor = { draft:TaskDraft; expected:string|null; confirming:boolean; retry:boolean; storeId?:string|undefined;
  ledgerId?:string|null|undefined; rejected:boolean };
type View = ReturnType<typeof useBoardData>;
type Run = (fn:()=>Promise<void>)=>Promise<void>;
type Control={busy:boolean;run:Run};
const stamp=(n:number)=>new Date(n).toLocaleString("zh-CN",{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"});
const hint=(error:unknown)=>error instanceof Error&&/[\u4e00-\u9fa5]/u.test(error.message)
  ?error.message:"未能核实操作结果，请刷新后再试。";
const filters=["全部","草案","待处理","进行中","已结束"] as const;
type Filter=typeof filters[number];
const eventFilters=["全部","未读",...Object.values(alertNames)];
const matches=(q:string,...items:(string|undefined)[])=>!q||items.join(" ").toLocaleLowerCase().includes(q);
const lastAttempt=(task:BoardTask)=>task.attempts?.at(-1);
function inGroup(task:BoardTask,filter:Filter){
  const state=task.state;
  if(filter==="全部")return true;
  if(filter==="待处理")return state==="waiting"||state==="registered"||!!task.blocker||
    verdict(task)==="failed"||["unknown","failed"].includes(lastAttempt(task)?.state??"");
  if(filter==="进行中")return state==="active"||state==="queued";
  if(filter==="已结束")return state==="completed"||state==="cancelled";
  return false;
}
function edit(draft:TaskDraft,saved?:SavedDraft):Editor {
  return { draft:saved?draftFields(saved):draft, expected:saved?.revision??null, confirming:false,
    retry:!!saved?.pending,storeId:saved?.storeId,ledgerId:saved?.ledgerId,rejected:!!saved?.rejected };
}
function openDraft(data:BoardData,draft:TaskDraft|null):Editor|null {
  if(!draft||data.receipts.some(r=>r.id===draft.id))return null;
  return edit(draft,data.drafts.find(d=>d.id===draft.id));
}

export function Board(props:Props){
  return <BoardDialog key={JSON.stringify([boardKey(props.place),props.initial,props.draft?.id])} {...props}/>;
}
function BoardDialog({place,vault,initial,draft,onClose,alerts,onOpen,canConnect}:Props){
  const view=useBoardData(place,alerts,canConnect);
  const {key,data,issue,latest,loading,offline,unread}=view;
  const receipt=draft&&data.receipts.find(row=>row.id===draft.id);
  const [tab,selectTab]=useState<Tab>(draft?"tasks":initial);
  const [editor,setEditor]=useState(()=>openDraft(data,draft));
  const [focus,select]=useState<Focus>(()=>receipt&&receipt.storeId===latest?.storeId&&latest?{mode:"task",id:receipt.task}:null);
  const [pair,pairing]=useState(false);
  const [code,typeCode]=useState("");
  const [text,search]=useState("");
  const [filter,choose]=useState<Filter>("全部");
  const [alertFilter,chooseAlert]=useState("全部");
  const [busy,setBusy]=useState(false);
  const [error,warn]=useState("");
  const [info,notify]=useState(receipt?"此草案已登记，重复打开不会创建新任务。":
    draft&&data.drafts.some(row=>row.id===draft.id)?"已恢复同一来源的本机草案，保留你上次的修改。":"");
  const guard=useRef(false);
  const pane=useRef<HTMLElement>(null);
  const returnTo=useRef<HTMLElement|null>(null);
  const connected=!!latest&&!offline&&canConnect;
  const q=text.trim().toLocaleLowerCase();
  const tasks=(latest?.tasks??[]).filter(t=>inGroup(t,filter)&&matches(q,t.title,t.detail,t.owner,t.step,t.source,t.blocker));
  const drafts=data.drafts.filter(d=>(filter==="全部"||filter==="草案"||(filter==="待处理"&&d.pending))&&
    matches(q,d.title,d.detail,d.source));
  const active=focus?.mode==="task"?tasks.find(t=>t.id===focus.id):null;
  const local=focus?.mode==="draft"?drafts.find(d=>d.id===focus.id):null;
  const run:Run=async fn=>{
    if(guard.current)return;
    guard.current=true;setBusy(true);warn("");notify("");
    try{await fn()}catch(error){warn(hint(error))}
    finally{guard.current=false;setBusy(false)}
  };
  const control={busy,run};
  function toTasks(id?:string){
    selectTab("tasks");choose("全部");search("");select(id?{mode:"task",id}:null);
  }
  function back(){
    if(guard.current)return;
    if(pair){pairing(false);typeCode("");warn("");return}
    if(editor){
      if(editor.confirming)setEditor({...editor,confirming:false});
      else setEditor(null);
      warn("");return;
    }
    onClose();
  }
  useEffect(()=>{
    returnTo.current=document.activeElement as HTMLElement|null;
    pane.current?.focus();
    return ()=>{if(returnTo.current?.isConnected)returnTo.current.focus()};
  },[]);
  async function saveDraft(current:Editor,copy=false){
    const updated=await writeBoard(key,{op:"save",draft:copy?{...current.draft,id:crypto.randomUUID()}:current.draft,
      expected:copy?null:current.expected});
    setEditor(null);toTasks();select({mode:"draft",id:updated.drafts[0]!.id});
    notify(copy?"已另存为新草案，原稿保留。新编号需另行确认登记。":"已保存到此项目的本机草案。未登记，未执行。");
  }
  async function register(current:Editor){
    if(!connected)throw Error("请先连接并核对任务来源。");
    try{
      if(!current.storeId)throw Error("无法核对原任务库，请先检查原登记。");
      const id=await registerDraft(place,current.draft,current.expected,current.retry,current.storeId,current.ledgerId);
      setEditor(null);toTasks(id);notify("已登记到任务记录。未派工，未修改项目文件。");
    }catch(error){
      const latestDraft=loadBoard(key).drafts.find(d=>d.id===current.draft.id);
      if(latestDraft?.pending||(latestDraft&&error instanceof Error&&"code" in error&&error.code==="REJECTED"))
        setEditor(edit(latestDraft,latestDraft));
      throw error;
    }
  }
  const source=!canConnect?"当前环境不能连接本机任务库":offline?"连接中断 · 仅显示上次记录":
    latest?"本机任务记录":loading?"正在连接…":"未连接任务记录";
  return <section className="t3board" role="dialog" aria-modal="true" ref={pane} tabIndex={-1}
    aria-label="项目任务与消息" data-testid="t3b-board-dialog" onKeyDown={e=>{
      if(e.key==="Escape"){e.stopPropagation();e.preventDefault();back()}
      if(e.key==="Tab"){
        const nodes=pane.current?.querySelectorAll<HTMLElement>("button:enabled,input:enabled,textarea:enabled,select:enabled");
        const list=Array.from(nodes??[]).filter(el=>el.getClientRects().length);
        const first=list[0], last=list.at(-1);
        if(first&&last&&(document.activeElement===(e.shiftKey?first:last)||document.activeElement===pane.current)){
          e.preventDefault();(e.shiftKey?last:first).focus();
        }
      }
    }}>
    <header className="t3board-head">
      <nav aria-label="任务与消息">
        <button type="button" aria-pressed={tab==="tasks"} disabled={busy||!!editor} onClick={()=>{toTasks();warn("");notify("")}}>
          <ClipboardList size={16}/>任务看板</button>
        <button type="button" aria-pressed={tab==="inbox"} disabled={busy||!!editor}
          onClick={()=>{selectTab("inbox");search("");warn("");notify("")}}>
          <Bell size={15}/>消息{unread.length>0&&<em>{unread.length}</em>}</button>
        <button type="button" aria-pressed={tab==="portfolio"} disabled={busy||!!editor}
          onClick={()=>{selectTab("portfolio");search("");warn("");notify("")}}>项目总览</button>
      </nav>
      <span className="t3board-project" title={place.project}>{place.project}</span>
      <button type="button" aria-label="关闭任务与消息" disabled={busy} onClick={onClose}><X size={17}/></button>
    </header>
    <div className="t3board-source">
      <span data-state={offline?"stale":connected?"online":"local"}>{source}</span>
      {latest&&<small>上次同步 {stamp(latest.updated)}</small>}
      {latest&&<button type="button" aria-label="刷新任务" title="刷新任务" disabled={busy||loading}
        onClick={()=>void run(async()=>syncBoard(place))}><RefreshCw size={14}/></button>}
      {canConnect&&<button type="button" disabled={busy||loading} onClick={()=>{
        if(connected){forgetSource(place);notify("已断开任务记录，保留本机草案。")}
        else{pairing(!pair);typeCode("");warn("")}
      }}>{connected?"断开":pair?"收起":"连接任务库"}</button>}
    </div>
    {pair&&canConnect&&<form className="t3board-pair" onSubmit={e=>{
      e.preventDefault();
      void run(async()=>{await syncBoard(place,code);typeCode("");pairing(false);notify("已连接。只读查看任务，登记需要单独确认。")});
    }}>
      <p>运行 <code>bot board serve</code>，加上下方绑定参数、<code>--root</code> 实际项目目录和 <code>--home</code> 版本 4 任务库目录。只使用本机任务服务的连接码。</p>
      <small>当前项目 · {place.root}</small>
      <input value={"--binding "+bindingFor(place)} readOnly aria-label="任务绑定参数" onFocus={e=>e.currentTarget.select()}/>
      <div><input value={code} onChange={e=>typeCode(e.target.value)} type="password" autoComplete="off"
        disabled={busy} aria-label="任务连接码" placeholder="仅粘贴本机任务连接码"/>
        <button className="t3board-main" disabled={busy||!code.trim()}>连接并读取</button></div>
    </form>}
    {(issue||error)&&<div className="t3board-status" role="alert">{issue||error}</div>}
    {info&&<div className="t3board-status" role="status">{info}</div>}
    {editor?<DraftForm editor={editor} set={setEditor} back={back} storeId={connected&&!issue?latest?.storeId:undefined}
      ledgerId={latest?.ledgerId} disabled={busy||!!issue} onSave={copy=>void run(()=>saveDraft(editor,copy))}
      onRegister={()=>void run(()=>register(editor))}/>:
    tab==="portfolio"?<PortfolioPanel place={place} vault={vault} enabled={canConnect}
      connected={connected&&!loading} onImport={item=>{toTasks();setEditor(edit(item))}}/>:
    tab==="inbox"?<Inbox view={view} filter={alertFilter} choose={chooseAlert} control={control}
      onOpen={onOpen} openTask={toTasks}/>:
    <>
      <div className="t3board-actions">
        <label><Search size={14}/><input aria-label="搜索任务" placeholder="搜索任务、角色或步骤" value={text}
          onChange={e=>{search(e.target.value);select(null)}}/></label>
        <select value={filter} aria-label="任务筛选" onChange={e=>{choose(e.target.value as Filter);select(null)}}>
          {filters.map(f=><option key={f}>{f}</option>)}
        </select>
        <button className="t3board-main" type="button" disabled={busy||!!issue} onClick={()=>{
          setEditor(edit({id:crypto.randomUUID(),title:"",detail:"",source:"手动创建"}));notify("");warn("");
        }}><Plus size={14}/>新建草案</button>
      </div>
      <div className="t3board-columns" data-focused={!!(active||local)}>
        <div className="t3board-list" aria-label="项目任务列表">
          {drafts.map(d=><button type="button" key={d.id} aria-pressed={local?.id===d.id} onClick={()=>select({mode:"draft",id:d.id})}>
            <span><b data-tone={d.pending?"warn":"plain"}>{d.pending?"登记待核实":"本机草案"}</b><small>{stamp(d.updated)}</small></span>
            <strong>{d.title}</strong><small>{d.source}</small></button>)}
          {tasks.map(t=><button type="button" key={t.id} aria-pressed={active?.id===t.id} onClick={()=>select({mode:"task",id:t.id})}>
            <span><b data-tone={t.blocker||verdict(t)==="failed"?"warn":t.state==="completed"?"done":"plain"}>{taskNames[t.state]}</b>
              <small>{stamp(t.updated)}</small></span>
            <strong>{t.title}</strong><small>{[t.owner,t.step||t.source,t.blocker||t.next].filter(Boolean).join(" · ")||"暂无步骤"}</small>
          </button>)}
          {!drafts.length&&!tasks.length&&<div className="t3board-empty"><FilePenLine size={23}/><strong>
            {q||filter!=="全部"?"没有符合条件的任务":latest?"此项目暂无任务":"先整理一份草案"}</strong>
            <p>{q||filter!=="全部"?"试试其他筛选条件。":"可从角色回复创建，也可在这里新建。草案不会自动派工。"}</p></div>}
        </div>
        <article className="t3board-detail" key={focus?.id??"none"}>
          <button type="button" className="t3board-back" onClick={()=>select(null)}><ArrowLeft size={14}/>返回列表</button>
          {active?<TaskDetails task={active} vault={vault}/>:local?
            <LocalDetails draft={local} control={control} onEdit={()=>setEditor(edit(local,local))} drop={async()=>{
              await writeBoard(key,{op:"drop",id:local.id,expected:local.revision});select(null);notify("已移除本机草案。");
            }}/>:<div className="t3board-empty"><ClipboardList size={24}/>
              <strong>{focus?"当前列表中未找到记录":"选择任务查看详情"}</strong>
              <p>{focus?"请检查连接来源并刷新。":"分别查看需求进度、执行尝试和当前成果的验收结果。"}</p></div>}
        </article>
      </div>
    </>}
  </section>;
}

function DraftForm({editor,set,back,storeId,ledgerId,disabled,onSave,onRegister}:{
  editor:Editor;set:(v:Editor)=>void;back:()=>void;storeId:string|undefined;ledgerId:string|null|undefined;
  disabled:boolean;onSave:(copy:boolean)=>void;onRegister:()=>void;
}){
  const {draft,confirming,retry}=editor;
  const mismatch=!!storeId&&(retry||confirming)&&(storeId!==editor.storeId||
    ((!retry||editor.ledgerId!=null)&&editor.ledgerId!==ledgerId));
  const connected=!!storeId&&!mismatch;
  const readonly=disabled||confirming||retry;
  const valid=!!draft.title.trim()&&draft.title.length<=120&&draft.detail.length<=2000&&draft.source.length<=120;
  return <div className="t3board-form">
    <h3>{retry?"登记结果待核实":confirming?"确认登记到本机任务记录":"任务草案"}</h3>
    <p>{retry?"请先在原任务库刷新核对。仅当仍需重试时使用同一登记编号，内容已锁定。":
      confirming?"只登记下列内容。不会调用模型、申请写入权或启动执行。":"草案只在本机明文保存。请移除不希望保留的对话内容、个人路径和私人资料。"}</p>
    <label>标题<input value={draft.title} readOnly={readonly} aria-label="任务标题"
      onChange={e=>set({...editor,draft:{...draft,title:e.target.value}})}/></label>
    <label>说明与验收要点<textarea value={draft.detail} readOnly={readonly} rows={6} aria-label="任务说明"
      onChange={e=>set({...editor,draft:{...draft,detail:e.target.value}})}/></label>
    <label>来源<input value={draft.source} readOnly={readonly} aria-label="任务来源"
      onChange={e=>set({...editor,draft:{...draft,source:e.target.value}})}/></label>
    {!valid&&<small>请填写标题。标题和来源各限 120 字，说明限 2000 字。</small>}
    {mismatch?<small role="alert">当前任务库与原登记或预览不同，请重新核对原任务库。</small>:
      !connected&&<small>连接本机任务记录后才可登记。</small>}
    <footer>
      <button type="button" disabled={disabled} onClick={back}>{confirming?"上一步":"取消"}</button>
      {!retry&&!confirming&&editor.rejected&&<button type="button" disabled={disabled||!valid}
        onClick={()=>onSave(true)}>另存为新草案</button>}
      {!retry&&!confirming&&<button type="button" disabled={disabled||!valid} onClick={()=>onSave(false)}
        className={connected?"":"t3board-main"}>保存本机草案</button>}
      {connected&&<button type="button" className="t3board-main" disabled={!valid||disabled}
        onClick={confirming?onRegister:()=>set({...editor,confirming:true,storeId,ledgerId:retry?editor.ledgerId:ledgerId})}>
        {confirming?(retry?"按原编号重试":"确认登记"):(retry?"核对原登记":"预览登记")}</button>}
    </footer>
  </div>;
}
function LocalDetails({draft,control,onEdit,drop}:{
  draft:SavedDraft;control:Control;onEdit:()=>void;drop:()=>Promise<void>;
}){
  const [deleting,ask]=useState(false);
  return <>
    <small>{draft.pending?"登记结果待核实":"本机草案"} · {stamp(draft.updated)}</small>
    <h3>{draft.title}</h3>
    <p>{draft.detail||"尚未填写说明。"}</p>
    {draft.source&&<small>来源 · {draft.source}</small>}
    <footer>
      {deleting?<><span>移除这份本机草案？</span>
        <button type="button" onClick={()=>ask(false)}>取消</button>
        <button type="button" disabled={control.busy} onClick={()=>void control.run(drop)}>确认移除</button>
      </>:<>
        {!draft.pending&&<button type="button" disabled={control.busy} onClick={()=>ask(true)}>移除</button>}
        <button type="button" className="t3board-main" disabled={control.busy} onClick={onEdit}>
          {draft.pending?"核对登记":"编辑草案"}</button>
      </>}
    </footer>
  </>;
}
function TaskDetails({task:t,vault}:{task:BoardTask;vault:Vault}){
  const outcome=verdict(t);
  const attempts=t.attempts??[];
  const last=lastAttempt(t);
  const owner=vault.roles.find(r=>r.id===t.owner)?.name??t.owner;
  const facts=[
    ["责任人",owner],["当前步骤",t.step],["阻塞原因",t.blocker],["下一步",t.next],["来源",t.source],
    ["授权范围",t.scope?.join("、")],["成果版本",t.artifact],
  ];
  return <>
    <small>任务记录 · 更新于 {stamp(t.updated)}</small>
    <h3>{t.title}</h3>
    <div className="t3board-facts">
      <span>需求<b>{taskNames[t.state]}</b></span>
      <span>执行<b>{last?attemptLabel(last):"未记录"}</b></span>
      <span>验收<b data-tone={outcome==="verified"?"done":outcome==="pending"?"plain":"warn"}>{acceptanceNames[outcome]}</b></span>
    </div>
    {t.integration&&<div className="t3board-integration" data-state={t.integration}>
      <GitMerge size={15} aria-hidden/><strong>{integrationNames[t.integration]}</strong>
      <small>{t.integration==="verified"?"本机任务记录":t.integration==="retest"?
        "需重新核对整合后的版本":"由主控处理"}</small></div>}
    {t.ready&&(!t.integration||t.integration==="verified")&&<p>当前成果已通过检查，等待主控验收。</p>}
    {t.roleUsage?.length?<Usage roles={t.roleUsage}/>:null}
    {t.detail&&<p>{t.detail}</p>}
    <dl>{facts.map(([key,value])=><div key={key}><dt>{key}</dt><dd>{value||"未提供"}</dd></div>)}</dl>
    {!!attempts.length&&<details><summary>执行尝试 · {attempts.length}</summary>
      {attempts.map((a,i)=><p key={a.id}>第 {i+1} 次 · {attemptLabel(a)}{a.updated&&" · "+stamp(a.updated)}</p>)}
    </details>}
    <details open><summary>验收依据 · {t.evidence?.length??0}</summary>
      {t.evidence?.length?t.evidence.map((e,i)=><p key={i}>{e}</p>):<p>尚无可查看的依据。</p>}
      {outcome==="pending"&&<small>当前版本待检查。历史记录不计作本次验收通过。</small>}
    </details>
  </>;
}
function Usage({roles}:{roles:RoleUsage[]}){
  const names={implement:"编码",review:"审查",other:"其他"};
  const show=(n:number|null,unit:string)=>n===null?"未知":n.toLocaleString("zh-CN",{maximumFractionDigits:8})+unit;
  const line=(m:Meter)=>[
    "Token "+show(m.tokens,""),"费用 "+show(m.costUsd," 美元"),
    "排队 "+show(m.queueMs," ms"),"等待用户 "+show(m.waitMs," ms"),"执行 "+show(m.runMs," ms"),
  ].join(" · ");
  return <details><summary>角色用量与耗时</summary>
    {roles.map(r=><div key={r.role}>
      <b>{names[r.role]} · 已发出 {r.calls} 次 · 观察跨度 {show(r.observedMs," ms")}</b>
      <p>预留 {r.reserved} · 待核实 {r.unknown} · 失败 {r.failed} · 停止 {r.stopped} · 再次尝试 {r.rework}</p>
      <p>实报 · {line(r.reported)}</p>
      <p>估算 · {line(r.estimated)}</p>
      <p>缺少 Token 记录 {r.missing.tokens} 次 · 缺少费用记录 {r.missing.costUsd} 次</p>
    </div>)}
    <small>只汇总已登记的执行。观察跨度从首次预留到最近回执，执行耗时按次累计。</small>
  </details>;
}
function Inbox({view,filter,choose,control,onOpen,openTask}:{
  view:View;filter:string;choose:(key:string)=>void;control:Control;onOpen:(id:string)=>void;openTask:(id:string)=>void;
}){
  const {data,key,events,unread,read,issue}=view;
  const filtered=events.filter(e=>filter==="全部"||(filter==="未读"?!read.has(e.key):filter===alertNames[e.kind]));
  const {busy,run}=control;
  const mark=(keys:string[])=>void run(async()=>{await writeBoard(key,{op:"read",keys})});
  async function desktop(){
    if(!data.desktop){
      if(typeof Notification==="undefined")throw Error("当前客户端不支持桌面提醒。");
      if(await Notification.requestPermission()!=="granted")throw Error("桌面提醒未获许可，应用内消息仍可使用。");
    }
    await writeBoard(key,{op:"desktop",enabled:!data.desktop});
  }
  return <>
    <div className="t3board-actions">
      <select aria-label="消息筛选" value={filter} onChange={e=>choose(e.target.value)}>
        {eventFilters.map(f=><option key={f}>{f}</option>)}
      </select>
      <span className="t3b-flex"/>
      <button type="button" disabled={!!issue||busy||!unread.length}
        onClick={()=>mark(unread.map(item=>item.key))}><Check size={14}/>全部已读</button>
      <button type="button" disabled={!!issue||busy} aria-pressed={data.desktop}
        title="仅提醒有新消息，不显示项目名称或内容" onClick={()=>void run(desktop)}>
        <Bell size={14}/>{data.desktop?"关闭桌面提醒":"开启桌面提醒"}</button>
    </div>
    <div className="t3board-inbox">
      <small>标为已读不会批准、答复或执行任务。桌面提醒只显示通用提示。</small>
      {!filtered.length&&<div className="t3board-empty"><Bell size={21}/><strong>暂无{filter==="全部"?"":filter}消息</strong></div>}
      {filtered.map(e=><article key={e.key} data-read={read.has(e.key)}>
        <header><b>{alertNames[e.kind]}</b><small>{e.channel==="native"?"T3":"任务记录"} · {stamp(e.updated)}</small></header>
        <strong>{e.title}</strong><p>{e.detail}</p>
        <footer>
          {read.has(e.key)?<small>已读</small>:<button type="button" disabled={!!issue||busy} onClick={()=>mark([e.key])}>标为已读</button>}
          <button type="button" onClick={()=>e.channel==="native"?onOpen(e.id):openTask(e.id)}>
            {e.channel==="native"?"在 T3 打开":"查看任务"}<ChevronRight size={13}/></button>
        </footer>
      </article>)}
    </div>
  </>;
}
