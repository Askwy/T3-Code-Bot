import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check, ChevronRight, ClipboardList, MessageCircle, Square, UsersRound, X } from "lucide-react";
import { Avatar } from "./Avatar";
import { discuss } from "./discussion";
import type { BotPlace } from "./entry";
import type { BotHost, BotModel } from "./host";
import { loadDefaults, resolveDefault } from "./modelDefaults";
import { namespace } from "./rooms";
import type { Persona, Vault } from "./storage";
import {
  createFloor, meetingLimits, meetingModes, meetingOutline, meetingReceipt, meetingStates, meetingTask, meetingText,
  participantsPending, planMeeting, queuedPhase,
  type Floor, type MeetingMode, type MeetingReceipt, type MeetingSnapshot, type Speaker,
} from "./meetingState";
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
const modes = ["direct","review","round"] as const;
const help = {
  direct: "点选一名角色提问一次。在正文里输入 @ 或引用姓名不会触发点名。",
  review: "成员分别阅读相同材料。首轮互不可见，结束后一并展示回答。",
  round: "按点选顺序发言。每次手动确认，上一位的回答不会自动传给下一位。",
};
const manager = "bot";
const pair = (value: BotModel) => JSON.stringify([value.instanceId,value.model]);
const modelText = (value: BotModel) => [value.instanceId,value.model,
  ...Object.entries(value.options??{}).map(([k,v])=>k+"="+String(v))].join(" · ");
const joinText = (old:string,next:string) => old ? old+"\n\n"+next : next;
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

function resolveSpeaker(p:Props, person:Persona, pick:BotModel|null) {
  return resolveDefault(p.host,person.id,loadDefaults(p.place,person.id),{thread:null,model:pick},null);
}

function asSpeaker(p:Props,person:Persona,pick:BotModel|null):Speaker {
  const {model,error}=resolveSpeaker(p,person,pick);
  if(!model||error)throw Error(person.name+" · "+(error||"请选择模型"));
  return {id:person.id,name:person.name,job:person.job,model};
}

type ChoiceProps = {
  person: Persona;
  parent: Props;
  pick: BotModel | null;
  change: (model:BotModel|null)=>void;
};
function ModelPicker({person,parent,pick,change}: ChoiceProps) {
  const resolved=resolveSpeaker(parent,person,pick);
  return <div className="t3bm-model">
    <select aria-label={person.name+"的发言模型"} value={pick?pair(pick):""}
      onChange={e=>change(parent.host.models.find(m=>pair(m.selection)===e.target.value)?.selection??null)}>
      <option value="">沿用默认 · {pick?"角色设置":resolved.planned?modelText(resolved.planned):"未指定"}</option>
      {pick&&!resolved.chosen&&<option disabled value={pair(pick)}>不可用 · {modelText(pick)}</option>}
      {parent.host.models.map((row,i)=><option key={i} value={pair(row.selection)} disabled={!!row.disabled}>
        {row.provider} · {row.selection.instanceId} / {row.label}{row.disabled?" · "+row.disabled:""}
      </option>)}
    </select>
    {resolved.error&&<small className="t3bm-warn">{resolved.error}</small>}
  </div>;
}
function Quantity({label,value,max,change}:{label:string;value:number;max:number;change:(v:number)=>void}) {
  return <label>{label}<select aria-label={label} value={value} onChange={e=>change(Number(e.target.value))}>
    {Array.from({length:max},(_,i)=><option key={i} value={i+1}>{i+1}</option>)}
  </select></label>;
}

export function Meeting(p: Props) {
  return <MeetingDialog key={JSON.stringify([namespace(p.place),p.place.mainThreadId,p.seed,!!p.directOnly])} {...p}/>;
}

function MeetingDialog(p:Props) {
  const {vault,place,host}=p;
  const [mode,setMode]=useState<MeetingMode>("direct");
  const [question,setQuestion]=useState("");
  const [material,setMaterial]=useState(p.seed);
  const [selected,setSelected]=useState<string[]>([]);
  const [picks,setPicks]=useState<Record<string,BotModel|null>>({});
  const [rounds,setRounds]=useState(1);
  const [parallel,setParallel]=useState(2);
  const [budget,setBudget]=useState(4);
  const [summary,setSummary]=useState(false);
  const [excerpt,setExcerpt]=useState("");
  const [draft,setDraft]=useState("");
  const [taskTitle,setTaskTitle]=useState<string|null>(null);
  const [agreed,agree]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,warn]=useState("");
  const [view,replace]=useState<MeetingSnapshot|null>(null);
  const [last]=useState(()=>readLast(receiptKey(place)));
  const raw=useRef(last.raw);
  const active=useRef<Floor|null>(null);
  const alive=useRef(false);
  const acquiring=useRef(false);
  const [draftId]=useState(()=>crypto.randomUUID());
  const transferring=useRef(false);
  const scroll=useRef<HTMLDivElement>(null);
  const modeReview=mode==="review";
  const modeDirect=mode==="direct";
  const chair=vault.roles.find(person=>person.id===manager);
  const managerSelected=selected.includes(manager);
  const summarize=!!chair&&!modeDirect&&!managerSelected&&summary;
  const people=selected.flatMap(id=>vault.roles.filter(r=>r.id===id));
  const roundCount=mode==="round"?rounds:1;
  const selectedCalls=people.length*roundCount;
  const projected=selectedCalls+Number(summarize);
  const concurrency=modeReview?Math.min(parallel,Math.max(1,people.length),budget):1;
  const batch=view?queuedPhase(view):[];
  const next=batch[0];
  const inProgress=busy||!!view?.running;
  const receiving=!!view?.turns.some(t=>t.state==="running"||t.state==="stopping");
  const managerNext=!!next?.summary;
  const task=meetingTask(question,taskTitle,draft);
  const manualAvailable=!inProgress&&!task.problem;
  const canPreview=(modeDirect?people.length===1:people.length>=2)&&!!question.trim()&&
    material.length<=meetingLimits.material&&people.length===selected.length;

  useEffect(()=>{
    alive.current=true;
    return ()=>{alive.current=false;active.current?.stop()};
  },[]);
  function close(){
    if(inProgress)active.current?.stop();
    p.onClose();
  }
  function selectMode(nextMode:MeetingMode) {
    if(nextMode===mode||p.directOnly)return;
    setMode(nextMode);
    setSelected([]);
    setSummary(false);
    warn("");
  }
  function toggle(id:string) {
    if(id===manager)setSummary(false);
    setSelected(ids=>ids.includes(id)?ids.filter(v=>v!==id):modeDirect?[id]:[...ids,id]);
    warn("");
  }
  function move(index:number,delta:number) {
    const copy=[...selected];
    const id=copy[index]!;
    copy.splice(index,1);copy.splice(index+delta,0,id);
    setSelected(copy);
  }
  function picker(person:Persona) {
    return <ModelPicker parent={p} person={person} pick={picks[person.id]??null}
      change={model=>{setPicks(before=>({...before,[person.id]:model}));warn("")}}/>;
  }
  function persist(value:MeetingSnapshot) {
    const key=receiptKey(place);
    if (localStorage.getItem(key)!==raw.current) throw Error(changed);
    const encoded=JSON.stringify(meetingReceipt(value));
    localStorage.setItem(key,encoded);
    if(localStorage.getItem(key)!==encoded)throw Error(changed);
    raw.current=encoded;
  }
  function preview(){
    if(!canPreview||acquiring.current||(p.directOnly&&!modeDirect))return;
    warn("");
    try {
      const plan=planMeeting({mode,question,material,parallel:concurrency,rounds:roundCount,budget:modeDirect?1:budget,
        speakers:people.map(person=>asSpeaker(p,person,picks[person.id]??null)),
        chair:summarize&&chair?asSpeaker(p,chair,picks[manager]??null):null});
      const revision=vault.revision;
      active.current=createFloor(plan,async request=>{
        if(!alive.current || request.signal.aborted) throw Object.assign(Error(),{code:"NOT_SENT"});
        // The host verifies the current project and archive on every request.
        return discuss({...request,place,readOnly:false,expectedRevision:revision});
      },value=>{
        if(alive.current)replace(value);
        if(value.used) {
          try { persist(value); }
          catch { if(alive.current)warn("会议记录无法写入，请核实原生对话后再操作。") }
        }
      },value=>{
        try {persist(value)}
        catch { if(alive.current)warn("无法预留这次调用，请先核对本机存储与其他窗口。");throw Error() }
      });
      replace(plan);agree(false);setExcerpt("");scroll.current?.scrollTo(0,0);
    } catch(e){warn(e instanceof Error?e.message:"请先核对模型和参与者。")}
  }
  async function start(){
    const floor=active.current;
    if(!floor||!view||!next||acquiring.current||!agreed||!host.ready||last.error)return;
    acquiring.current=true;
    setBusy(true);warn("");agree(false);
    try {
      if(!navigator.locks)throw Error();
      await navigator.locks.request(receiptKey(place),{ifAvailable:true},async lock=>{
        if(!lock||localStorage.getItem(receiptKey(place))!==raw.current)throw Error(changed);
        if(!alive.current || active.current!==floor || floor.snapshot().closed)return;
        await floor.send(next.id,excerpt);
        if(alive.current)setExcerpt("");
      });
    } catch(e) {
      if(alive.current)warn(e instanceof Error&&e.message===changed?changed:"会议未能继续。请检查本机记录和原生对话，再决定下一步。");
    } finally {acquiring.current=false;if(alive.current)setBusy(false)}
  }
  function append(text:string,target:"draft"|"excerpt") {
    const joined=joinText(target==="draft"?draft:excerpt,text);
    if(joined.length>meetingLimits.material){warn("内容超出限制，请选中所需的短句后手动粘贴。");return;}
    if(target==="draft")setDraft(joined);
    else {setExcerpt(joined);agree(false)}
    warn("");
  }
  function prepareTask() {
    if(!manualAvailable||transferring.current)return;
    transferring.current=true;
    p.onTask({id:view?.id??draftId,title:task.title,detail:task.detail,
      source:"会议室 · "+meetingModes[mode]});
  }

  return <section className="t3bm" role="dialog" aria-modal="true" aria-label={p.directOnly?"点名提问":"项目会议室"}
    onKeyDown={event=>{
      event.stopPropagation();
      if(event.key==="Escape"&&!event.nativeEvent.isComposing){
        event.preventDefault();
        if(inProgress)active.current?.stop();else close();
      }
      if(event.key==="Tab"){
        const targets=event.currentTarget.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary');
        const visible=Array.from(targets).filter(el=>el.getClientRects().length);
        const first=visible.at(0),end=visible.at(-1);
        if(first&&end&&event.target===(event.shiftKey?first:end)){
          event.preventDefault();(event.shiftKey?end:first).focus();
        }
      }
    }}>
    <header className="t3bm-head">
      <span className="t3bm-mark"><UsersRound size={18}/></span>
      <div><h2>{p.directOnly?"点名提问":"项目会议室"}</h2><span title={place.root}>{place.project}</span></div>
      <button type="button" className="t3b-tool" aria-label="关闭会议室" title="关闭会议室"
        disabled={inProgress&&!view?.closed} onClick={close}><X size={17}/></button>
    </header>
    <div ref={scroll} className="t3bm-scroll">
      {!view?<div className="t3bm-setup">
        {last.receipt&&<p className={last.receipt.check?"t3bm-warning":"t3bm-hint"} role="status">
          上次会议预留 {last.receipt.used} 次，收到 {last.receipt.confirmed} 份回答。
          {last.receipt.check>0&&<>仍有 {last.receipt.check} 次待核实。请在 T3 项目列表查找标题以「Bot 讨论」开头的对话。
            {last.receipt.pendingIds?.length?<span className="t3bm-lookup">标题末尾编号
              {last.receipt.pendingIds.map((id,i)=><code key={i}>{id}</code>)}</span>:null}
            这里不会自动重发。</>}
        </p>}
        {!p.directOnly&&<nav aria-label="讨论方式">
          {modes.map(key=><button key={key} type="button" aria-pressed={mode===key} onClick={()=>selectMode(key)}>{meetingModes[key]}</button>)}
        </nav>}
        <p className="t3bm-hint">{help[mode]}</p>
        <label className="t3bm-input">议题
          <textarea autoFocus rows={2} placeholder="这次希望解决什么问题？" maxLength={meetingLimits.topic} value={question}
            onChange={e=>setQuestion(e.target.value)}/>
        </label>
        <label className="t3bm-input">共享摘录
          <textarea aria-label="共享摘录" rows={3} maxLength={meetingLimits.material} placeholder="只粘贴可以给所有参会角色看的材料，可留空"
            value={material} onChange={e=>setMaterial(e.target.value)}/>
        </label>
        {material.length>meetingLimits.material&&<p className="t3bm-warning">请先将摘录缩短到 {meetingLimits.material} 字以内。</p>}
        <div className="t3bm-line"><b>{modeDirect?"点名一位角色":"选择成员"}</b>
          <small>{people.length} / {modeDirect?1:meetingLimits.participants}</small></div>
        <div className="t3bm-roles" role="group" aria-label="点名角色">
          {vault.roles.map(person=>{
            const chosen=selected.includes(person.id);
            return <button key={person.id} type="button" aria-pressed={chosen} aria-label={"@"+person.name}
              disabled={!modeDirect&&!chosen&&people.length>=meetingLimits.participants} onClick={()=>toggle(person.id)}>
              <Avatar avatar={person.avatar} size={22}/><span>@{person.name}</span>{chosen&&<Check size={13}/>}
            </button>;
          })}
        </div>
        {!!people.length&&<div className="t3bm-members">
          {people.map((person,i)=><div key={person.id} className="t3bm-member">
            <strong>{i+1} · {person.name}</strong>{picker(person)}
            {mode==="round"&&<div>
              <button type="button" className="t3b-tool" disabled={!i} aria-label={"提前"+person.name} onClick={()=>move(i,-1)}><ArrowUp size={14}/></button>
              <button type="button" className="t3b-tool" disabled={i===people.length-1} aria-label={"推后"+person.name} onClick={()=>move(i,1)}><ArrowDown size={14}/></button>
            </div>}
          </div>)}
        </div>}
        {!modeDirect&&chair&&!managerSelected&&<>
          <label className="t3bm-check"><input type="checkbox" checked={summary} onChange={e=>setSummary(e.target.checked)}/>
            增加{chair.name}汇总 · 另需 1 次，材料单独确认</label>
          {summarize&&picker(chair)}
        </>}
        {!modeDirect&&<div className="t3bm-quantity">
          {mode==="round"&&<Quantity label="讨论轮数" value={rounds} max={meetingLimits.rounds} change={setRounds}/>}
          {modeReview&&<Quantity label="最多并发" value={parallel} max={meetingLimits.parallel} change={setParallel}/>}
          <Quantity label="调用上限" value={budget} max={meetingLimits.calls} change={setBudget}/>
        </div>}
        {projected>budget&&<p className="t3bm-warning">计划 {projected} 次。按当前顺序，最后 {projected-budget} 次超出预算，不会发出。可以手工汇总。</p>}
        <p className="t3bm-hint">仅使用议题、所选摘录和当前发言人的名字与职责。不会附带私人记忆、人设或旧会话。费用未知。</p>
      </div>:<>
        <div className="t3bm-line"><b>{meetingModes[view.plan.mode]}</b><small>并发 {view.plan.parallel} · 不自动追问</small></div>
        <h3>{view.plan.question}</h3>
        {view.plan.material&&<details className="t3bm-details"><summary>共享摘录</summary><p>{view.plan.material}</p></details>}
        <div className={"t3bm-cards"+(modeReview?" is-review":"")}>
          {view.turns.map(turn=>{
            const response=turn.answer&&!(modeReview&&view.running&&!turn.summary&&view.turns.some(t=>!t.summary&&["running","stopping","queued"].includes(t.state)));
            return <article key={turn.id} data-state={turn.state}>
              <div className="t3bm-line"><b>{turn.summary?"汇总 · ":mode==="round"?"第 "+turn.round+" 轮 · ":""}{turn.speaker.name}</b>
                <small>{meetingStates[turn.state]}</small></div>
              <small>{modelText(turn.speaker.model)}</small>
              {turn.attempted&&turn.state!=="skipped"&&<small>Bot 讨论 · {turn.speaker.name} · {turn.id.slice(0,8)}</small>}
              {response&&<><p>{turn.answer}</p>
                {!inProgress&&<div className="t3bm-links">
                  {next&&<button type="button" onClick={()=>append(turn.speaker.name+"\n"+turn.answer,"excerpt")}>
                    加入{managerNext?"汇总材料":"下次发言"}</button>}
                  <button type="button" onClick={()=>append(turn.speaker.name+"\n"+turn.answer,"draft")}>加入草案</button>
                </div>}
              </>}
            </article>;
          })}
        </div>
        {view.used>0&&!inProgress&&participantsPending(view).length>0&&<p className="t3bm-hint">
          未完整回应 · {participantsPending(view).join("、")}。未回应不代表同意。</p>}
        {view.turns.some(t=>t.state==="limited")&&<p className="t3bm-warning">超出预算的发言不会发送，请手工补充结论。</p>}
        {view.turns.some(t=>t.state==="unknown"||t.state==="stopping")&&<p className="t3bm-warning">
          仍有发言需要在 T3 中核实。未再派发后续请求，不会自动重发。</p>}
        {next&&<>
          {(managerNext||mode==="round"&&view.used>0)&&<label className="t3bm-input">
            {managerNext?"汇总材料":"只给下位成员的摘录"}
            <textarea rows={4} value={excerpt} aria-label={managerNext?"汇总材料":"只给下位成员的摘录"}
              maxLength={meetingLimits.material} placeholder="手动粘贴或从上方选择，再核对和删改"
              onChange={e=>{setExcerpt(e.target.value);agree(false)}}/>
          </label>}
          <b>{managerNext?"管家汇总":"本次发送"} · {batch.length} 次</b>
          {batch.map(turn=><details className="t3bm-details" key={turn.id}>
            <summary>预览给 {turn.speaker.name} 的内容 · {modelText(turn.speaker.model)}</summary>
            <p>{meetingText(view,turn,excerpt)}</p>
          </details>)}
          <label className="t3bm-check"><input type="checkbox" checked={agreed} onChange={e=>agree(e.target.checked)}/>
            允许在 T3 监督模式下讨论（不能保证只读）</label>
          <p className="t3bm-hint">严格只读时请保留草案。确认后每份发言使用独立 T3 会话，可能消耗模型额度。切勿分享敏感资料。</p>
        </>}
      </>}
      {!inProgress&&<details className="t3bm-details" open={!!draft||!!view&&!next}>
        <summary><ClipboardList size={14}/> 手工整理任务草案</summary>
        <label className="t3bm-task-title">任务标题
          <input aria-label="会议任务标题" value={taskTitle??task.title} placeholder="默认使用议题首行，可在这里修改"
            onChange={e=>setTaskTitle(e.target.value)}/>
        </label>
        <textarea aria-label="会议任务草案" rows={4} value={draft} maxLength={meetingLimits.material}
          onChange={e=>setDraft(e.target.value)} placeholder="写下共识、分歧、待确认事项或下一步。留空时只带入议题。"/>
        <small>{draft.trim()?"任务说明":"使用议题作为说明"} · {task.detail.length} / 2000</small>
        {task.problem&&(question||draft||taskTitle!==null)&&<p className="t3bm-warning" role="alert">{task.problem}</p>}
        <div className="t3bm-links">
          <button type="button" onClick={()=>append(meetingOutline,"draft")}>追加空白模板</button>
          <button type="button" disabled={!manualAvailable} onClick={prepareTask}>转为任务草案</button>
        </div>
        <small>只交给任务编辑器，需另行确认登记。关闭后不会保留会议正文或草案。</small>
      </details>}
    </div>
    <footer>
      {(last.error||error||host.error)&&<p className="t3bm-warning" role="alert">{last.error||error||host.error}</p>}
      <div className="t3bm-line">
        <span role="status">{view?"已预留 "+view.used+" / "+view.plan.budget+" 次":
          "最多 "+Math.min(budget,projected)+" 次 · 并发 "+concurrency}</span>
        <div className="t3bm-buttons">
          {view&&!inProgress&&<button type="button" className="t3bm-secondary" onClick={()=>{
            active.current=null;replace(null);agree(false);setExcerpt("");warn("");scroll.current?.scrollTo(0,0);
          }}>{view.used?"新会议":"返回编辑"}</button>}
          {!view?<button type="button" className="t3bm-primary" disabled={!canPreview} onClick={preview}>
            核对发言<ChevronRight size={15}/></button>
            :inProgress?<button type="button" className="t3bm-stop" disabled={view.closed&&!receiving}
              onClick={()=>active.current?.stop()}><Square fill="currentColor" size={11}/>停止会议</button>
            :next?<button type="button" className="t3bm-primary" disabled={!agreed||!host.ready||!!last.error||
              (managerNext&&!excerpt.trim())} onClick={()=>void start()}><MessageCircle size={14}/>
              {managerNext?"发送汇总":modeReview?"发送独立评审":"发送给 "+next.speaker.name}</button>
            :<button type="button" className="t3bm-secondary" onClick={close}>关闭</button>}
        </div>
      </div>
    </footer>
  </section>;
}
