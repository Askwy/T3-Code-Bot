import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, History, Moon, Plus, Sun, UsersRound, X } from "lucide-react";
import { discuss } from "./discussion";
import type { BotPlace } from "./entry";
import type { BotHost } from "./host";
import { namespace } from "./rooms";
import type { Vault } from "./storage";
import { createFloor, meetingLimits, meetingReceipt, meetingTask, queuedPhase,
  type Floor, type MeetingDispatch, type MeetingReceipt } from "./meetingState";
import { autoReceipt, createAutoFloor, type AutoFloor } from "./autoMeeting";
import { automatic, incompleteMembers, journalKey, keepMeeting, minutesText, modeName, statements,
  type Minutes, type Participant, type Session } from "./meetingJournal";
import { ConfirmSend, DraftEditor, initialForm, ManualPrompts, MeetingPreview, MeetingSetup, Permission,
  prepareMeeting, type MeetingForm } from "./MeetingSetup";
import { MeetingRecords, MeetingSheet } from "./MeetingRecords";
import { MeetingRoom } from "./MeetingRoom";
import "./meeting.css";

type Props = {
  place: BotPlace;
  vault: Vault;
  host: BotHost;
  directOnly?: boolean;
  seed: string;
  onTask: (draft: { id: string; title: string; detail: string; source: string }) => void;
  onClose: () => void;
};
const receiptKey = (place:BotPlace) => "bot:meeting:1:"+namespace(place);
const changed="其他窗口已更新会议记录。请先关闭并重新核对，不会自动重发。";

function readLast(key:string) {
  try {
    const raw=localStorage.getItem(key);
    if(raw===null)return {raw,receipt:null,error:""};
    const receipt=JSON.parse(raw) as MeetingReceipt;
    if(!receipt || typeof receipt.id!=="string" || ![receipt.check,receipt.used,receipt.confirmed,receipt.time]
      .every(v=>Number.isSafeInteger(v)&&v>=0) || receipt.used>meetingLimits.calls ||
      receipt.check+receipt.confirmed>receipt.used || (receipt.pendingIds!==undefined&&(
        !Array.isArray(receipt.pendingIds)||receipt.pendingIds.length!==receipt.check||
        receipt.pendingIds.some(id=>typeof id!=="string"||!/^[a-f0-9]{8}$/u.test(id))))) throw Error();
    return {raw,receipt,error:""};
  } catch {
    return {raw:null,receipt:null,error:"无法核实上次会议的记录。请先检查本机存储，仍可整理草稿。"};
  }
}

type Run = {
  floor: Floor | AutoFloor;
  revision: string;
  people: Participant[];
  keep: boolean;
  journal: string;
  created: number;
  archived?: Minutes;
};

export function Meeting(p: Props) {
  return <MeetingDialog key={JSON.stringify([namespace(p.place),p.place.mainThreadId,p.seed,!!p.directOnly])} {...p}/>;
}

function ended(view:Session) {
  return automatic(view) ? view.closed&&!view.running :
    !view.running && (view.closed||!queuedPhase(view).length);
}

function makeMinutes(run:Run,view:Session,pins:string[],choice:string):Minutes {
  const waiting=view.turns.some(t=>t.state==="unknown"||t.state==="stopping");
  return {
    id:view.id,question:view.plan.question,material:view.plan.material,mode:modeName(view),
    used:view.used,budget:view.plan.budget,created:run.created,people:run.people,
    lines:statements(view),pins,choice,incomplete:incompleteMembers(view),
    outcome:waiting?"结果待核实":automatic(view)?view.reason:view.closed?"已停止后续发言":
      ended(view)?"讨论结束":view.running?"正在讨论":"未完成全部发言",
  };
}

function MeetingDialog(p:Props) {
  const {place,host,vault}=p;
  const key=receiptKey(place);
  const journal=journalKey(place,vault.archiveId);
  const [last,setLast]=useState(()=>readLast(key));
  const [form,setForm]=useState(()=>initialForm(p,p.seed));
  const [run,setRun]=useState<Run|null>(null);
  const [view,setView]=useState<Session|null>(null);
  const [agreed,agree]=useState(false);
  const [checked,acknowledge]=useState(false);
  const [busy,setBusy]=useState(false);
  const [problem,warn]=useState("");
  const [archiveProblem,archiveWarn]=useState("");
  const [excerpt,setExcerpt]=useState("");
  const [draft,setDraft]=useState("");
  const [title,setTitle]=useState<string|null>(null);
  const [draftId,setDraftId]=useState(()=>crypto.randomUUID());
  const [sheet,open]=useState<"history"|"draft"|null>(null);
  const [scheme,theme]=useState<"dark"|"light"|null>(null);
  const [pins,pin]=useState<string[]>([]);
  const [choice,choose]=useState("");
  const dialog=useRef<HTMLElement>(null);
  const active=useRef<Run|null>(null);
  const alive=useRef(false);
  const acquiring=useRef(false);
  const locked=useRef(false);
  const transferring=useRef(false);
  const raw=useRef(last.raw);
  const seen=useRef("");
  const access=useRef({ready:host.ready,revision:vault.revision});
  const review=useRef({pins,choice});

  const inProgress=busy||!!view?.running;
  const first=!view?.used;
  const manual=view&&!automatic(view)?view:null;
  const next=manual?queuedPhase(manual)[0]:undefined;
  const pending=!!last.receipt?.check;
  const stale=!!run&&(run.revision!==vault.revision||run.journal!==journal);
  const ready=agreed&&host.ready&&!last.error&&!inProgress&&!stale&&(!pending||checked)&&
    (!manual||!!next&&(!next.summary||!!excerpt.trim()));
  const data=run&&view?makeMinutes(run,view,pins,choice):null;
  function archive(current:Run,v:Session) {
    if(!v.used||v.running)return;
    const {pins:marked,choice:pick}=review.current;
    const tag=JSON.stringify([v.id,v.used,marked,pick]);
    if(seen.current===tag)return;
    seen.current=tag;
    const record=makeMinutes(current,v,marked,pick);
    const prior=current.archived;
    current.archived=record;
    void keepMeeting(current.journal,record,current.keep,prior).then(written=>{
      if(written===false&&alive.current&&active.current===current)
        archiveWarn("本场记录已被删除或更新，当前窗口不会覆盖或重新保存。");
    }).catch(()=>{
      if(alive.current)archiveWarn("会议记录未能保存到本机，请在刷新前复制纪要。");
    });
  }

  useLayoutEffect(()=>{
    access.current={ready:host.ready,revision:vault.revision};
    review.current={pins,choice};
    if(run&&(!host.ready||stale)&&acquiring.current) {
      run.floor.stop();
      warn("项目、连接或角色资料已变化。后续发送已取消，请重新核对。");
    }
  },[host.ready,vault.revision,run,stale,pins,choice]);
  useLayoutEffect(()=>{
    alive.current=true;
    return ()=>{
      alive.current=false;
      const current=active.current;
      if(!current)return;
      const v=current.floor.snapshot();
      if(v.running)current.floor.stop();
      else archive(current,v);
    };
  },[]);
  useEffect(()=>{
    if(run&&view&&ended(view)&&!busy)archive(run,view);
  },[run,view,busy,pins,choice]);
  useEffect(()=>{
    if(!sheet)dialog.current?.querySelector<HTMLElement>("[data-meeting-focus]")?.focus({preventScroll:true});
  },[first,!!run]);

  function reset(question="") {
    if(acquiring.current)return;
    if(run&&view)archive(run,view);
    const prior=readLast(key);
    raw.current=prior.raw;setLast(prior);acknowledge(false);
    active.current=null;setRun(null);setView(null);open(null);
    setForm({...initialForm(p),question});setDraftId(crypto.randomUUID());
    setDraft("");setTitle(null);setExcerpt("");agree(false);warn("");archiveWarn("");pin([]);choose("");
  }
  function back() {
    if(acquiring.current||view?.used)return;
    active.current=null;setRun(null);setView(null);agree(false);warn("");
  }

  function confirmSource(current:Run) {
    if(!alive.current||active.current!==current||!access.current.ready||
      access.current.revision!==current.revision||!locked.current||localStorage.getItem(key)!==raw.current) {
      throw Error(changed);
    }
  }

  function persist(v: Session) {
    if(localStorage.getItem(key)!==raw.current)throw Error(changed);
    const encoded=JSON.stringify(automatic(v)?autoReceipt(v):meetingReceipt(v));
    localStorage.setItem(key,encoded);
    if(localStorage.getItem(key)!==encoded)throw Error(changed);
    raw.current=encoded;
  }

  function preview() {
    if(acquiring.current||active.current)return;
    try {
      const initial=prepareMeeting(p,form);
      const revision=vault.revision;
      const participants=[...(initial.plan.chair?.model.instanceId?[initial.plan.chair]:[]),...initial.plan.speakers];
      const people=participants.map(({id,name,job})=>({id,name,job,
        avatar:vault.roles.find(r=>r.id===id)?.avatar??"bot"}));
      const reserve=(v:Session)=>{confirmSource(current);persist(v)};
      const update=(v:Session)=>{
        if(alive.current&&active.current===current)setView(v);
        if(!locked.current||!v.used)return;
        try{persist(v)}
        catch(e){
          if(alive.current)warn("本机会议回执无法写入。请核对原生对话后再操作。");
          if(automatic(v))throw e;
          if(!v.closed)queueMicrotask(()=>current.floor.stop());
        }
      };
      const dispatch=async(request:MeetingDispatch)=>{
        const valid=()=>{
          try{confirmSource(current);return !request.signal.aborted}
          catch{return false}
        };
        if(!valid())throw Object.assign(Error(changed),{code:"NOT_SENT"});
        return discuss({...request,place,readOnly:false,expectedRevision:revision,canSend:valid});
      };
      const current:Run={people,revision,journal,keep:form.keep,created:Date.now(),
        floor:automatic(initial)?createAutoFloor(initial,dispatch,update,reserve):createFloor(initial,dispatch,update,reserve)};
      active.current=current;setRun(current);setView(initial);agree(false);warn("");
    } catch(e){warn(e instanceof Error?e.message:"请核对角色、发言顺序和模型。")}
  }

  async function start() {
    if(!ready||!view||!run||run!==active.current||acquiring.current)return;
    acquiring.current=true;setBusy(true);agree(false);warn("");
    try{
      if(!navigator.locks)throw Error("当前客户端不支持跨窗口协调，已停止发送。");
      await navigator.locks.request(key,{ifAvailable:true},async lock=>{
        if(!lock||localStorage.getItem(key)!==raw.current)throw Error(changed);
        if(!alive.current||active.current!==run||run.floor.snapshot().closed)return;
        locked.current=true;
        try{
          confirmSource(run);
          if("start" in run.floor)await run.floor.start();
          else if(next)await run.floor.send(next.id,excerpt);
        }finally{locked.current=false}
      });
    } catch(e){
      if(alive.current)warn(e instanceof Error&&/[\p{Script=Han}]/u.test(e.message)?e.message:"未能继续，请先检查本机回执和原生对话。");
    } finally {
      acquiring.current=false;
      if(active.current===run){
        const final=run.floor.snapshot();
        if(alive.current){setBusy(false);setView(final);if(final.used>view.used)setExcerpt("")}
        else archive(run,final);
      }
    }
  }

  function append(text:string,where:"draft"|"excerpt") {
    const old=where==="draft"?draft:excerpt;
    const value=old?old+"\n\n"+text:text;
    if(value.length>meetingLimits.material){warn("材料过长，请从原文选取一段较短的摘录。");return}
    if(where==="draft"){setDraft(value);open("draft")}
    else {setExcerpt(value);agree(false)}
    warn("");
  }

  function transfer() {
    const task=meetingTask(form.question,title,draft);
    if(transferring.current||acquiring.current||task.problem)return;
    transferring.current=true;
    p.onTask({id:view?.id??draftId,title:task.title,detail:task.detail,source:"会议室 · "+(view?modeName(view):"手工整理")});
  }
  const editor=<DraftEditor question={form.question} draft={draft} title={title}
    edit={(t,d)=>{setTitle(t);setDraft(d)}} available={!inProgress}
    transfer={transfer} open={sheet==="draft"}/>;
  const previous=last.receipt&&<div className={pending?"t3bm-warning":"t3bm-hint"} role="status">
    上次会议预留 {last.receipt.used} 次，收到 {last.receipt.confirmed} 份回答。
    {pending&&<>仍有 {last.receipt.check} 次待核实，请在 T3 中查找标题以「Bot 讨论」开头的对话。
      <div className="t3bm-lookup">标题末尾编号 {last.receipt.pendingIds?.map(id=><code key={id}>{id}</code>)}</div>
      本场不会自动重发。</>}
  </div>;
  const permission=<Permission auto={!!view&&automatic(view)} agreed={agreed} change={agree}/>;
  const confirm=view?<ConfirmSend view={view} disabled={!ready} send={()=>void start()}/>:null;
  const manualControls=manual&&next&&!inProgress?<div className="t3bm-next">
    {(next.summary||manual.plan.mode==="round"&&manual.used>0)&&<label className="t3bm-input">
      {next.summary?"汇总材料":"只给下位成员的摘录"}
      <textarea aria-label={next.summary?"汇总材料":"只给下位成员的摘录"} rows={2} value={excerpt} maxLength={meetingLimits.material}
        placeholder="只有已选摘录和自己填写的内容会被转交"
        onChange={e=>{setExcerpt(e.target.value);agree(false)}}/>
    </label>}
    <ManualPrompts view={manual} excerpt={excerpt}/>{permission}{confirm}
  </div>:null;
  const error=problem||last.error||host.error||archiveProblem||
    (stale?"档案已更新，请重新核对资料。":"");
  return <section ref={dialog} className="t3bm" role="dialog" aria-modal="true"
    aria-label={p.directOnly?"点名提问":"项目会议室"}
    data-theme={scheme??"auto"} data-phase={!run?"setup":first?"preview":"live"}
    onKeyDown={e=>{
      e.stopPropagation();
      if(e.key==="Escape"&&!e.nativeEvent.isComposing){
        e.preventDefault();
        if(sheet)open(null);else if(inProgress)run?.floor.stop();else p.onClose();
      }
      if(e.key==="Tab"){
        const layer=dialog.current?.querySelector<HTMLElement>(".t3bm-mask")??dialog.current;
        const list=Array.from(layer?.querySelectorAll<HTMLElement>(
          "button:enabled,input:enabled,select:enabled,textarea:enabled,summary,[tabindex='0']")??[])
          .filter(el=>el.getClientRects().length&&!el.closest("[inert]"));
        if(list.length&&e.target===(e.shiftKey?list.at(0):list.at(-1))){
          e.preventDefault();(e.shiftKey?list.at(-1):list.at(0))?.focus();
        }
      }
    }}>
    <header className="t3bm-head" inert={!!sheet}>
      <span className="t3bm-mark"><UsersRound size={18}/></span>
      <strong>会议室</strong><span className="t3bm-divider"/>
      <span className="t3bm-ell t3bm-grow" title={place.root}>{place.project}</span>
      {!view&&<button className="t3b-tool" aria-label="会议记录" title="会议记录" onClick={()=>open("history")}><History size={17}/></button>}
      {view&&!first&&!inProgress&&<button className="t3bm-link" onClick={()=>reset()}><Plus size={15}/>新会议</button>}
      <button className="t3b-tool" aria-label="切换明暗主题" title="切换明暗主题"
        onClick={()=>theme((scheme??(dialog.current&&getComputedStyle(dialog.current).colorScheme==="dark"?"dark":"light"))==="dark"?"light":"dark")}>
        {scheme==="light"?<Moon size={16}/>:<Sun size={16}/>}
      </button>
      <button className="t3b-tool" aria-label="关闭会议室" title={inProgress?"请先停止会议":"关闭会议室"}
        disabled={inProgress} onClick={p.onClose}><X size={18}/></button>
    </header>
    {error&&<div role="alert" className="t3bm-warning t3bm-error">{error}</div>}
    {!view?<MeetingSetup src={p} form={form} change={(f:MeetingForm)=>{setForm(f);warn("")}} preview={preview}
      warning={previous} bottom={editor}/>:
    first?<><div className="t3bm-scroll">
      <MeetingPreview view={view} keep={form.keep}/>
      {pending&&<>{previous}<label className="t3bm-check"><input type="checkbox" checked={checked}
        onChange={e=>acknowledge(e.target.checked)}/>已核对上次待定发言，确认另开会议</label></>}
      {permission}
    </div>
    <footer className="t3bm-foot"><button className="t3bm-link" disabled={busy} onClick={back}><ArrowLeft size={14}/>返回编辑</button>{confirm}</footer>
    </>:run&&data&&<MeetingRoom key={data.id} data={data} view={view} progress={inProgress}
      controls={"start" in run.floor?run.floor:null} stop={()=>run.floor.stop()}
      next={next&&!busy?(next.summary?"汇总材料":"下次发言"):null}
      manual={manualControls} append={append} togglePin={id=>pin(ids=>ids.includes(id)?ids.filter(i=>i!==id):[...ids,id])}
      choose={choose} warn={warn} prepareDraft={()=>{
        if(!draft)setDraft(minutesText(data));open("draft");
      }}/>}
    {sheet==="draft"&&<MeetingSheet title="整理会议任务" back={()=>open(null)}>{editor}</MeetingSheet>}
    {sheet==="history"&&<MeetingRecords storage={journal} back={()=>open(null)} repeat={reset}/>}
  </section>;
}
