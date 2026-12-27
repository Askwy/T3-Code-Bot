import { ArrowDown, ArrowUp, Check, ChevronRight, ClipboardList, Layers3, MessagesSquare,
  Repeat2, Send, Sparkles, UserRound } from "lucide-react";
import { Avatar } from "./Avatar";
import { RoundTable, type Seat } from "./RoundTable";
import { autoMaxCalls, autoPreview, planAuto, type AutoPlan } from "./autoMeeting";
import { meetingLimits, meetingModes, meetingTask, meetingOutline, meetingText, planMeeting, queuedPhase,
  type MeetingMode, type MeetingSnapshot, type Speaker } from "./meetingState";
import { automatic, modeName, type Session } from "./meetingJournal";
import type { BotHost, BotModel } from "./host";
import type { Persona, Vault, VaultScope } from "./storage";
import { loadDefaults, resolveDefault } from "./modelDefaults";
import { useRef, type ReactNode } from "react";

export type MeetingForm = {
  mode: MeetingMode | "auto";
  strategy: AutoPlan["strategy"];
  question: string;
  material: string;
  selected: string[];
  picks: Record<string,BotModel>;
  rounds: number;
  parallel: number;
  budget: number;
  summary: boolean;
  keep: boolean;
};
export type RoomSource = { vault: Vault; place: VaultScope; host: BotHost; directOnly?: boolean };
export const modelText = (m: BotModel) => m.instanceId + " / " + m.model +
  Object.entries(m.options ?? {}).map(([k,v]) => " · " + k + "=" + String(v)).join("");
const pair = (m: BotModel) => JSON.stringify([m.instanceId,m.model]);
const labels = {auto:"自动群聊",...meetingModes};
const modes = [
  ["auto",Sparkles],["direct",UserRound],["review",Layers3],["round",Repeat2],
] as const;

export function initialForm(src: RoomSource, seed = ""): MeetingForm {
  const eligible=src.vault.roles.filter(r=>r.id!=="bot");
  const auto=!src.directOnly && !seed && eligible.length>=2 && src.vault.roles.some(r=>r.id==="bot");
  return {
    mode:auto?"auto":"direct", strategy:"free", question:"", material:seed,
    selected:auto?eligible.slice(0,4).map(r=>r.id):[], picks:{}, rounds:2, parallel:2, budget:10,
    summary:auto, keep:false,
  };
}
function membership(src:RoomSource,form:MeetingForm) {
  const chair=src.vault.roles.find(r=>r.id==="bot");
  const members=form.selected.flatMap(id=>src.vault.roles.filter(r=>r.id===id));
  const auto=form.mode==="auto", direct=form.mode==="direct", free=auto&&form.strategy==="free";
  const summary=!!chair&&!direct&&form.summary&&!form.selected.includes("bot");
  const needsChair=free||summary;
  const rounds=auto||form.mode==="round"?form.rounds:1;
  const calls=members.length*rounds+Number(summary)+Number(free);
  const budget=direct?1:form.budget;
  const parallel=(form.mode==="review"||(auto&&!free))?Math.max(1,Math.min(form.parallel,members.length,budget)):1;
  return {chair,members,auto,direct,free,summary,rounds,calls,budget,parallel,needsChair,
    recipients:needsChair&&chair?[chair,...members]:members};
}

function selectModel(src:RoomSource,form:MeetingForm,person:Persona) {
  return resolveDefault(src.host, person.id, loadDefaults(src.place,person.id),
    {thread:null,model:form.picks[person.id]??null},null);
}
export function prepareMeeting(src:RoomSource,form:MeetingForm):Session {
  const m=membership(src,form);
  if ((src.directOnly&&!m.direct)||m.members.length!==form.selected.length) throw Error("成员已变化，请重新核对。");
  function speaker(p:Persona,required=true):Speaker {
    const {model,error}=selectModel(src,form,p);
    if (required&&!model) throw Error(p.name+" · "+(error||"请先选择可用模型。"));
    return {id:p.id,name:p.name,job:p.job,model:required&&model?model:{instanceId:"",model:""}};
  }
  const common={question:form.question,material:form.material,speakers:m.members.map(r=>speaker(r)),
    rounds:m.rounds,parallel:m.parallel,budget:m.budget};
  if (form.mode==="auto") {
    if (!m.chair) throw Error("自动群聊需要项目管家，请改用手动模式。");
    return planAuto({...common,strategy:form.strategy,summary:m.summary,chair:speaker(m.chair,m.needsChair)});
  }
  return planMeeting({...common,mode:form.mode,chair:m.summary&&m.chair?speaker(m.chair):null});
}

function Quantity({label,value,max,onChange}:{label:string;value:number;max:number;onChange:(n:number)=>void}) {
  return <label>{label}<select aria-label={label} value={value} onChange={e=>onChange(Number(e.target.value))}>
    {Array.from({length:max},(_,i)=><option key={i+1} value={i+1}>{i+1}</option>)}
  </select></label>;
}

export function MeetingSetup({src,form,change,preview,warning,bottom}: {
  src:RoomSource; form:MeetingForm; change:(f:MeetingForm)=>void; preview:()=>void;
  warning:ReactNode; bottom:ReactNode;
}) {
  const {host,vault}=src;
  const modelFields=useRef(new Map<string,HTMLSelectElement>());
  const m=membership(src,form);
  const roles=m.auto?vault.roles.filter(p=>p.id!=="bot"):vault.roles;
  const cap=m.direct?1:meetingLimits.participants;
  const enough=m.direct?m.members.length===1:m.members.length>=2;
  const minimum=Number(m.free)+Number(m.summary)+1;
  const canPreview=enough&&!!form.question.trim()&&form.material.length<=meetingLimits.material&&
    m.members.length===form.selected.length&&(!m.auto||!!m.chair&&m.budget>=minimum);
  const unresolved=m.recipients.filter(person=>!selectModel(src,form,person).model).length;
  const patch=(data:Partial<MeetingForm>)=>change({...form,...data});
  const selected=(id:string)=>form.selected.includes(id);
  function toggle(id:string) {
    patch({selected:selected(id)?form.selected.filter(r=>r!==id):m.direct?[id]:[...form.selected,id],
      ...(id==="bot"?{summary:false}:{})});
  }
  function move(index:number,delta:number) {
    const next=[...form.selected];
    const [id]=next.splice(index,1);
    next.splice(index+delta,0,id!);
    patch({selected:next});
  }
  function choose(value:string,role?:string) {
    const pick=host.models.find(c=>!c.disabled&&pair(c.selection)===value);
    const picks={...form.picks};
    for(const id of role?[role]:m.recipients.map(r=>r.id)){
      if (pick) picks[id]=pick.selection;
      else delete picks[id];
    }
    patch({picks});
  }
  const options=host.models.map((c,i)=><option key={i} value={pair(c.selection)} disabled={!!c.disabled}>
    {c.provider} · {c.selection.instanceId} / {c.label}{c.disabled?" · "+c.disabled:""}
  </option>);
  const seats:Seat[]=m.recipients.map(({id,name,job,avatar})=>({id,name,job,avatar,host:id==="bot",state:"waiting"}));
  const capacity=Math.min(m.calls,m.budget);
  return <div className="t3bm-layout t3bm-planning">
    <section className="t3bm-hall">
      <div className="t3bm-title"><span className="t3bm-kind"><MessagesSquare size={15}/>{labels[form.mode]}</span>
        <h3 title={form.question}>{form.question.trim()||"今天想和大家讨论什么？"}</h3>
      </div>
      <div className="t3bm-stage">{seats.length ? <RoundTable seats={seats}
        label={m.auto?(m.free?"自由讨论":"先独立评审"):labels[form.mode]}
        onSelect={id=>{
          const field=modelFields.current.get(id);
          field?.scrollIntoView({block:"center"});field?.focus({preventScroll:true});
        }}/> :
        <div className="t3bm-empty"><UserRound size={36}/><strong>{m.direct?"点名一位角色":"选择讨论成员"}</strong></div>}</div>
      <div className="t3bm-plan-stats">
        <span><b>{seats.length}</b> 位参与</span><span><b>{m.rounds}</b> 轮</span>
        <span><b>{m.parallel}</b> 并发</span><span>最多 <b>{capacity}</b> 次调用</span>
      </div>
    </section>
    <section className="t3bm-side">
      <div className="t3bm-scroll t3bm-setup">
        {warning}
        {!src.directOnly&&<nav className="t3bm-mode" aria-label="讨论方式">
          {modes.map(([key,Icon])=><button key={key} type="button" aria-label={labels[key]}
            aria-pressed={form.mode===key} disabled={key==="auto"&&!m.chair}
            onClick={()=>{if(form.mode!==key)patch({mode:key,selected:key==="auto"?
              roles.filter(r=>r.id!=="bot").slice(0,4).map(r=>r.id):[],summary:key==="auto"})}}>
            <Icon size={17}/>{labels[key]}</button>)}
        </nav>}
        {m.auto?<div className="t3bm-strategies" aria-label="自动主持方式">
          <button type="button" aria-label="自由讨论" aria-pressed={m.free} onClick={()=>patch({strategy:"free"})}>
            <strong>自由讨论</strong><small>管家开场，按分歧追问</small></button>
          <button type="button" aria-label="结构化讨论" aria-pressed={!m.free} onClick={()=>patch({strategy:"structured"})}>
            <strong>结构化讨论</strong><small>独立评审，再交叉回应</small></button>
        </div>:<p className="t3bm-hint">{m.direct?"只有手选的角色会收到问题，回答一次。":
          form.mode==="round"?"每步手动确认，只带入你交给下一位的摘录。":"成员分别作答，收齐后再一起展示。"}</p>}
        <label className="t3bm-input">议题
          <textarea data-meeting-focus aria-label="议题" rows={2} placeholder="提出一个需要大家解决的问题" maxLength={meetingLimits.topic}
            value={form.question} onChange={e=>patch({question:e.target.value})}/>
        </label>
        <label className="t3bm-input">共享摘录
          <textarea aria-label="共享摘录" rows={2} maxLength={meetingLimits.material} placeholder="选填，所有参会者可见"
            value={form.material} onChange={e=>patch({material:e.target.value})}/>
        </label>
        {form.material.length>meetingLimits.material&&<p className="t3bm-warning">摘录超过 {meetingLimits.material} 字，请精简。</p>}
        <div className="t3bm-line"><strong>{m.direct?"点名角色":"参会成员"}</strong>
          <small>{m.auto&&m.needsChair?"管家另计 · ":""}{m.members.length} / {cap}</small></div>
        <div className="t3bm-roles" role="group" aria-label="点名角色">
          {roles.map(person=><button key={person.id} type="button" aria-pressed={selected(person.id)}
            aria-label={"@"+person.name} title={person.name+" · "+person.job}
            disabled={!m.direct&&!selected(person.id)&&m.members.length>=cap} onClick={()=>toggle(person.id)}>
            <Avatar avatar={person.avatar} size={36}/><span>{person.name}</span>
            {selected(person.id)&&<i><Check size={11}/></i>}
          </button>)}
        </div>
        {!m.direct&&m.chair&&!selected("bot")&&<label className="t3bm-check">
          <input type="checkbox" checked={m.summary} onChange={e=>patch({summary:e.target.checked})}/>
          增加{m.chair.name}汇总 · {m.auto?"预留 1 次":"材料单独确认"}
        </label>}
        {!m.direct&&<div className="t3bm-quantity">
          {(m.auto||form.mode==="round")&&<Quantity label="讨论轮数" value={form.rounds} max={meetingLimits.rounds} onChange={rounds=>patch({rounds})}/>}
          {(form.mode==="review"||m.auto&&!m.free)&&<Quantity label="最多并发" value={form.parallel} max={meetingLimits.parallel} onChange={parallel=>patch({parallel})}/>}
          <Quantity label="调用上限" value={m.budget} max={meetingLimits.calls} onChange={budget=>patch({budget})}/>
        </div>}
        {m.calls>m.budget&&<p className="t3bm-warning">完整计划需 {m.calls} 次。
          {m.auto?(m.budget<minimum?"至少需要 "+minimum+" 次。":"将按上限提前结束，部分成员可能无法发言。"):"超过上限的发言将跳过。"}</p>}
        {!!m.recipients.length&&<div className="t3bm-models">
          <div className="t3bm-line"><strong>发言模型</strong><small>{unresolved?unresolved+" 位需指定":"按下方实例发送"}</small></div>
          {m.recipients.length>1&&<label className="t3bm-member">全员模型
            <select aria-label="全员模型" value="" onChange={e=>choose(e.target.value)}>
              <option value="" disabled>一次指定全部参会者…</option>
              <option value="reset">恢复各自默认</option>{options}
            </select>
          </label>}
          {m.recipients.map((person,i)=>{
            const resolved=selectModel(src,form,person);
            const pick=form.picks[person.id];
            return <div key={person.id} className="t3bm-member">
              <span className="t3bm-ell" title={person.name}>{person.name}</span>
              <div className="t3bm-model">
                <select aria-label={person.name+"的发言模型"} value={pick?pair(pick):""} onChange={e=>choose(e.target.value,person.id)}
                  ref={el=>{if(el)modelFields.current.set(person.id,el);else modelFields.current.delete(person.id)}}>
                  <option value="">沿用默认 · {pick?"角色设置":resolved.planned?modelText(resolved.planned):"未指定"}</option>
                  {pick&&!resolved.chosen&&<option disabled value={pair(pick)}>不可用 · {modelText(pick)}</option>}
                  {options}
                </select>
                {resolved.error&&<small>{resolved.error}</small>}
              </div>
              {form.mode==="round"&&(!m.summary||i>0)&&<div className="t3bm-row">
                <button className="t3b-tool" disabled={i===Number(m.summary)} aria-label={"提前"+person.name} onClick={()=>move(i-Number(m.summary),-1)}><ArrowUp size={14}/></button>
                <button className="t3b-tool" disabled={i===m.recipients.length-1} aria-label={"推后"+person.name} onClick={()=>move(i-Number(m.summary),1)}><ArrowDown size={14}/></button>
              </div>}
            </div>;
          })}
        </div>}
        <label className="t3bm-check"><input type="checkbox" checked={form.keep} onChange={e=>patch({keep:e.target.checked})}/>
          在本机保留本场记录</label>
        <p className="t3bm-hint">{form.keep?"本场结束后，议题、材料和发言将以明文保存在当前客户端。最多保留最近 12 场。":
          "本场记录仅在当前窗口保留，刷新后清除。已发出的 T3 原生历史仍在。"}</p>
        {bottom}
      </div>
      <footer className="t3bm-foot">
        <span>{m.auto?"一次确认":"按步确认"} · 最多 {capacity} 次</span>
        <button className="t3bm-primary" disabled={!canPreview} onClick={preview}>核对发言<ChevronRight size={15}/></button>
      </footer>
    </section>
  </div>;
}

export function Permission({auto,agreed,change}:{auto:boolean;agreed:boolean;change:(v:boolean)=>void}) {
  return <label className="t3bm-check t3bm-agree"><input type="checkbox" checked={agreed} onChange={e=>change(e.target.checked)}/>
    <span>允许在 T3 监督模式下讨论{auto?"，在本场上限内自动把公开发言和我的插话转给已列出的参会模型（含跨实例）":"，只发送已核对的内容"}。不能保证只读，可能消耗额度。</span></label>;
}

export function ManualPrompts({view,excerpt}:{view:MeetingSnapshot;excerpt:string}) {
  return <>{queuedPhase(view).map(turn=><details key={turn.id} className="t3bm-details">
    <summary>预览给 {turn.speaker.name} 的内容 · {modelText(turn.speaker.model)}</summary>
    <p>{meetingText(view,turn,excerpt)}</p>
  </details>)}</>;
}

export function MeetingPreview({view,keep}:{view:Session;keep:boolean}) {
  const auto=automatic(view), plan=view.plan;
  const participants=[...(plan.chair?.model.instanceId?[plan.chair]:[]),...plan.speakers];
  return <div className="t3bm-preview">
    <div className="t3bm-kind"><Sparkles size={15}/>{modeName(view)} · 核对发言</div>
    <h3>{plan.question}</h3>
    <div className="t3bm-plan-stats">
      <span>最多 <b>{auto?autoMaxCalls(view.plan):Math.min(plan.budget,view.turns.length)}</b> 次</span>
      <span>最多 <b>{plan.rounds}</b> 轮</span><span>并发 <b>{plan.parallel}</b></span>
    </div>
    <div className="t3bm-review-list">{participants.map(r=><div key={r.id}>
      <strong>{r.name}</strong><span>{r.job}</span><small>{modelText(r.model)}</small>
    </div>)}</div>
    {plan.material&&<details className="t3bm-details"><summary>共享摘录</summary><p>{plan.material}</p></details>}
    <p className="t3bm-hint">每次发言使用独立 T3 会话，只带议题、职责和获准材料。不会读取其他角色的私人记忆或旧会话。失败也可能占用次数。</p>
    {auto?<><p className="t3bm-notice">{view.plan.strategy==="structured"?"首轮成员互不可见，后续":"管家开场后，"}
      自动分享本场公开发言。长内容会标注节选。{view.plan.summary?"已为最后的汇总预留 1 次。":"本场不自动汇总。"}
      {keep?"本机将明文保留本场记录。":"仅在本窗口保留本场记录。"}</p>
      {autoPreview(view).map(({speaker,text})=><details key={speaker.id} className="t3bm-details">
        <summary>首批预览 · {speaker.name}</summary><p>{text}</p>
      </details>)}</>:<ManualPrompts view={view} excerpt=""/>}
  </div>;
}

export function DraftEditor({question,title,draft,edit,available,transfer,open=false}:{
  question:string; title:string|null; draft:string; edit:(title:string|null,detail:string)=>void;
  available:boolean; transfer:()=>void; open?:boolean;
}) {
  const task=meetingTask(question,title,draft);
  return <details className="t3bm-details t3bm-task" open={open||!!draft}>
    <summary><ClipboardList size={14}/> 手工整理任务草案</summary>
    <label>任务标题<input aria-label="会议任务标题" value={title??task.title} maxLength={120}
      onChange={e=>edit(e.target.value,draft)}/></label>
    <textarea aria-label="会议任务草案" rows={4} value={draft} maxLength={meetingLimits.material}
      onChange={e=>edit(title,e.target.value)} placeholder="整理结论、分歧与下一步。留空时只带入议题。"/>
    <small>{draft.trim()?"任务说明":"使用议题作为说明"} · {task.detail.length} / 2000</small>
    {task.problem&&(question||draft||title!==null)&&<p className="t3bm-warning" role="alert">{task.problem}</p>}
    <div className="t3bm-links">
      <button disabled={draft.length+meetingOutline.length+2>meetingLimits.material}
        onClick={()=>edit(title,draft?draft+"\n\n"+meetingOutline:meetingOutline)}>追加空白模板</button>
      <button disabled={!available||!!task.problem} onClick={transfer}>转为任务草案</button>
    </div>
    <small>只进入可编辑的任务草案，登记需另行确认。</small>
  </details>;
}

export function sendLabel(view:Session){
  if (automatic(view)) return "开始自动群聊";
  const next=queuedPhase(view)[0];
  return next?.summary?"发送汇总":view.plan.mode==="review"?"发送独立评审":"发送给 "+(next?.speaker.name??"成员");
}
export function ConfirmSend({view,disabled,send}:{view:Session;disabled:boolean;send:()=>void}){
  return <button className="t3bm-primary" disabled={disabled} onClick={send}>
    <Send size={15}/>{sendLabel(view)}
  </button>;
}
