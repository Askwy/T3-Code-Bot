import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, AtSign, Check, ChevronDown, ChevronUp, Clock3, Copy, FileText, Gauge,
  Info, LayoutPanelLeft, MessageCircle, MessagesSquare, Pause, Pin, Play, Sparkles, Square, UsersRound, X } from "lucide-react";
import { Avatar } from "./Avatar";
import { autoLimits, autoMaxCalls, type AutoFloor, type AutoSnapshot } from "./autoMeeting";
import { meetingStates } from "./meetingState";
import { automatic, describeLine, isBlind, type Minutes, type Session, type Statement } from "./meetingJournal";
import { MeetingSheet, MinutesBody } from "./MeetingRecords";
import { MeetingCompare, SubtitleTrial, isSubtitleTopic } from "./MeetingCompare";
import { modelText } from "./MeetingSetup";
import { RoundTable, type Seat } from "./RoundTable";

type Props = {
  view: Session; data: Minutes;
  progress: boolean; controls: AutoFloor | null;
  stop:()=>void; next:string|null; manual:ReactNode;
  append:(text:string,where:"draft"|"excerpt")=>void;
  togglePin:(id:string)=>void; choose:(text:string)=>void;
  prepareDraft:()=>void; warn:(text:string)=>void;
};

type Layout = "table" | "chat" | "compare";
const layouts = [["table","圆桌",UsersRound],["chat","群聊",MessagesSquare],["compare","对照",LayoutPanelLeft]] as const;

function Clock({started,ticking}:{started:number;ticking:boolean}){
  const [now,set]=useState(Date.now);
  useEffect(()=>{
    set(Date.now());
    if(!ticking)return;
    const timer=window.setInterval(()=>set(Date.now()),1000);
    return ()=>window.clearInterval(timer);
  },[ticking]);
  const seconds=Math.max(0,Math.floor((now-started)/1000));
  return <span className="t3bm-clock"><Clock3 size={13}/>{String(Math.floor(seconds/60)).padStart(2,"0")}:{String(seconds%60).padStart(2,"0")}</span>;
}

function seatState(turn?:Statement):Seat["state"] {
  if(!turn)return "waiting";
  if(turn.state==="running")return "speaking";
  if(turn.state==="answered")return "answered";
  if(turn.state==="failed"||turn.state==="skipped")return "failed";
  return turn.state==="stopped"||turn.state==="cancelled"?"stopped":"unknown";
}
function messageStatus(line:Statement){
  if (line.state==="answered"&&!line.text)return "首轮结束后一起展示";
  return meetingStates[line.state];
}

function Agenda({view}:{view:Session}){
  const auto=automatic(view)?view:null;
  const groups=auto?.plan.strategy==="structured";
  const finished=!view.running&&(view.closed||!view.turns.some(t=>t.state==="queued"));
  const turns=view.turns.filter(t=>t.attempted);
  const summary=turns.filter(t=>t.summary);
  const members=turns.filter(t=>!t.summary&&t.round>0);
  const stages:{name:string;state:string}[]=[];
  function stage(name:string,items:typeof turns,required:number){
    const state=items.some(t=>t.state==="running"||t.state==="stopping")?"active":
      items.length>=required&&items.every(t=>t.state==="answered")?"past":
      items.length&&finished?"partial":"";
    stages.push({name,state});
  }
  const count=view.plan.speakers.length;
  if(groups){
    stage("独立评审",members.filter(t=>t.round===1),count);
    const cross=members.filter(t=>t.round>1);
    if(cross.length||(!finished&&!summary.length&&view.plan.rounds>1&&!auto?.summaryRequested))
      stage("交叉回应",cross,count*Math.max(1,...cross.map(t=>t.round-1)));
  }else{
    if(auto)stage("管家开场",turns.filter(t=>t.round===0),1);
    else stages.push({name:"核对发言",state:"past"});
    const rounds=auto?Math.max(1,...members.map(t=>t.round)):view.plan.rounds;
    stage("成员发言",members,count*rounds);
  }
  if(summary.length||(!finished&&view.plan.chair&&(!auto||auto.plan.summary)))stage("管家汇总",summary,1);
  else stages.push({name:"结束",state:finished?"past":""});
  return <div className="t3bm-steps" aria-label="会议进度">
    {stages.map(({name,state},i)=><span key={name} className={state} aria-current={state==="active"?"step":undefined}>
      <i>{state==="past"?<Check size={12}/>:state==="partial"?"!":i+1}</i>{name}</span>)}
  </div>;
}

function DiscussionInput({view,controls,target,setTarget,warn}:{
  view:AutoSnapshot;controls:AutoFloor;target:string;setTarget:(id:string)=>void;warn:(t:string)=>void;
}) {
  const [text,edit]=useState("");
  const [picking,pick]=useState(false);
  const input=useRef<HTMLTextAreaElement>(null);
  const max=autoLimits.notes-view.notes.reduce((total,n)=>total+n.text.length,0);
  const chosen=view.plan.speakers.find(p=>p.id===target);
  const pending=view.plan.speakers.find(p=>p.id===view.priority);
  const canSpeak=!view.closed&&!view.summaryRequested&&!view.turns.at(-1)?.summary&&
    view.used<autoMaxCalls(view.plan)&&view.notes.length<autoLimits.noteCount&&max>0;
  useEffect(()=>{if(target)input.current?.focus()},[target]);
  function submit(){
    if(!text.trim()||!canSpeak)return;
    if(!controls.interject(text,target||undefined)){
      warn(target?"该成员没有剩余发言机会。请取消点名或重新选择。":"已无可用后续发言或材料超出上限。");
      return;
    }
    edit("");setTarget("");pick(false);warn("");
  }
  // Keep the draft even if a reply arrives or a summary consumes the last slot.
  if(!canSpeak&&!text)return null;
  return <div className="t3bm-compose">
    {pending&&<small>已点名 {pending.name}，将在可用轮次优先发言</small>}
    {!canSpeak&&<small>本场已停止接收补充，未发出的文字仅供复制。</small>}
    {picking&&<div className="t3bm-mentions" role="group" aria-label="点名一位已授权成员">
      {view.plan.speakers.map(p=><button type="button" key={p.id} onClick={()=>{
        setTarget(p.id);pick(false);input.current?.focus();
      }}>{p.name}<small>{p.job}</small></button>)}
    </div>}
    <div className="t3bm-compose-box">
      {chosen&&<button className="t3bm-target" aria-label="取消点名" onClick={()=>setTarget("")}>@{chosen.name} <X size={12}/></button>}
      <textarea ref={input} aria-label="发言内容" rows={2} placeholder="插句话，或点 @ 指定回应者…"
        value={text} readOnly={!canSpeak} maxLength={Math.min(autoLimits.note,max)}
        onChange={e=>edit(e.target.value)}
        onKeyDown={e=>{
          if(e.key==="Escape"&&picking){e.preventDefault();e.stopPropagation();pick(false)}
          if(e.key==="Enter"&&!e.shiftKey&&!e.altKey&&!e.nativeEvent.isComposing&&e.keyCode!==229){
            e.preventDefault();submit();
          }
        }}/>
      <div className="t3bm-row">
        <button type="button" className="t3b-tool" aria-label="点名成员" aria-expanded={picking}
          disabled={!canSpeak} onClick={()=>pick(!picking)}><AtSign size={17}/></button>
        <small className="t3bm-grow">{canSpeak?(text?text.length+" / "+Math.min(autoLimits.note,max):"本场公开，下一次发言起可见"):"草稿未发送"}</small>
        <button className="t3bm-primary t3bm-send" aria-label="发送插话" title="发送插话 · Enter" disabled={!text.trim()||!canSpeak}
          onClick={submit}><ArrowUp size={18}/></button>
      </div>
    </div>
  </div>;
}

function Speech({line,room,select,children}:{
  line:Statement;room:Props;select:(id:string)=>void;children?:ReactNode;
}){
  const {data,togglePin,append,progress,next}=room;
  const person=data.people.find(p=>p.id===line.author);
  const [copied,copy]=useState(false);
  const [expanded,expand]=useState(false);
  const long=line.text.length>900||line.text.split("\n").length>12;
  const pinned=data.pins.includes(line.id);
  const note=describeLine(line,data.people);
  const meta=line.phase==="summary"?"汇总":line.phase==="opening"?"主持":
    line.round>1?"第 "+line.round+" 轮":person?.job;
  const status=messageStatus(line);
  return <article className={"t3bm-msg"+(!person?" mine":"")+(line.phase==="summary"?" summary":"")} data-state={line.state}>
    {person&&<button className="t3bm-face" title={"查看"+person.name+"的资料与发言"} aria-label={"查看"+person.name+"的发言"}
      onClick={()=>select(person.id)}><Avatar avatar={person.avatar} size={33}/></button>}
    <div className="t3bm-copy">
      <div className="t3bm-meta"><b>{note}</b>{meta&&line.phase==="member"&&<small>{meta}</small>}
        {!!line.text&&<>
          <span className="t3bm-grow"/>
          <button aria-label={copied?"已复制":"复制发言"} className="t3b-tool" title={copied?"已复制":"复制发言"}
            onClick={async()=>{try{await navigator.clipboard.writeText(line.text);copy(true)}
              catch{room.warn("复制失败，请选中发言正文后复制。")}}}>{copied?<Check size={14}/>:<Copy size={14}/>}</button>
          <button aria-label={pinned?"取消标记":"标记到纪要"} title={pinned?"取消标记":"标记到纪要"} className="t3b-tool"
            aria-pressed={pinned} onClick={()=>togglePin(line.id)}><Pin size={14}/></button>
        </>}
      </div>
      {line.text?<><p className={!expanded&&long?"t3bm-fold":""}>{line.text}</p>
        {long&&<button className="t3bm-link" onClick={()=>expand(!expanded)}>{expanded?"收起":"展开全文"}</button>}</>:
        <span className="t3bm-turn-state">{status}{line.state==="running"&&<i className="t3bm-dots" aria-hidden="true"><i/><i/><i/></i>}</span>}
      {line.truncated&&<small className="t3bm-excerpt">本次发言收到的是节选</small>}
      {["unknown","stopping","running"].includes(line.state)&&<small className="t3bm-receipt">
        Bot 讨论 · {person?.name} · <code>{line.id.slice(0,8)}</code></small>}
      {children}
      {!progress&&!!line.text&&<div className="t3bm-links">
        {next&&<button onClick={()=>append(note+"\n"+line.text,"excerpt")}>加入{next}</button>}
        <button onClick={()=>append(note+"\n"+line.text,"draft")}>加入草案</button>
      </div>}
    </div>
  </article>;
}

export function MeetingRoom(props:Props){
  const {view,data,controls,manual,progress,stop,next,choose,prepareDraft,warn}=props;
  const auto=automatic(view)?view:null;
  const [layout,layoutTo]=useState<Layout>("table");
  const [compared,showCompare]=useState(false);
  const [notes,showNotes]=useState(false);
  const [person,select]=useState<string|null>(null);
  const [target,setTarget]=useState("");
  const [collapsed,collapse]=useState(false);
  const [size,setSize]=useState(24);
  const [unread,notify]=useState(false);
  const flow=useRef<HTMLDivElement>(null);
  const following=useRef(true);
  const seats:Seat[]=data.people.map(p=>({...p,
    state:seatState(data.lines.findLast(line=>line.author===p.id)),
    host:p.id==="bot"&&!!view.plan.chair?.model.instanceId,
  }));
  const speakers=seats.filter(p=>p.state==="speaking");
  const selected=seats.find(p=>p.id===person);
  const active=auto?.phase==="running";
  const paused=auto?.phase==="paused";
  const stopping=data.lines.some(l=>l.state==="stopping");
  const unknown=data.lines.some(l=>l.state==="unknown");
  const last=data.lines.at(-1);
  const summarizing=auto?.summaryRequested||last?.phase==="summary";
  const done=!progress&&!next;
  const waiting=!!next&&!progress;
  const status=stopping?"停止核实中":unknown?"待核实":paused?"已暂停":waiting?"待确认":
    progress?"进行中":auto?.phase==="stopped"?"已停止":auto?.phase==="blocked"?"已中断":"已结束";
  const label=speakers.length>1?speakers.length+" 人发言中":speakers.length===1?
    speakers[0]!.name+" 正在发言":status;
  const firstMember=data.lines.find(l=>l.phase==="member"&&l.text);
  const member=selected&&auto?.plan.speakers.some(p=>p.id===selected.id);
  const canAsk=!!(controls&&member&&!summarizing&&(paused||active));
  const incomplete=data.incomplete;
  const autoControls=!!auto&&!!controls&&progress;
  const tail=()=>{
    const el=flow.current;
    if(el)el.scrollTop=el.scrollHeight;
    following.current=true;
    notify(false);
  };
  useLayoutEffect(()=>{
    if(notes)return;
    if(following.current||waiting)tail();
    else notify(true);
  },[last?.id,last?.state,waiting,notes,layout]);
  function changeLayout(value:Layout){
    if(value==="compare")showCompare(true);
    layoutTo(value);showNotes(false);following.current=true;
  }
  function setTab(value:boolean){
    showNotes(value);following.current=true;
    if(flow.current)flow.current.scrollTop=0;
  }
  const controlsRow=<div className="t3bm-actions">
    {autoControls&&!summarizing&&!stopping&&
      <button className="t3bm-primary" onClick={()=>paused?controls.resume():controls.pause()}>
        {paused?<Play size={16}/>:<Pause size={16}/>}{paused?"继续":"暂停"}</button>}
    {autoControls&&auto.plan.summary&&!summarizing&&!stopping&&
      <button className="t3bm-secondary" title="等在途发言结束后跳过排队成员，使用预留额度汇总"
        onClick={()=>controls.summarize()}><Sparkles size={16}/>管家汇总</button>}
    {progress&&<button className="t3bm-stop" disabled={stopping||view.closed&&!speakers.length}
      onClick={stop}><Square size={13} fill="currentColor"/>停止会议</button>}
    {done&&<button className="t3bm-secondary" onClick={()=>{setTab(true);if(layout==="compare")layoutTo("chat")}}>
      <FileText size={16}/>查看纪要</button>}
    {waiting&&<button className="t3bm-primary" onClick={()=>{setTab(false);layoutTo("chat");requestAnimationFrame(tail)}}>
      核对下一步</button>}
    <button className="t3b-tool" title="本场设置与调用记录" aria-label="本场设置与调用记录"
      onClick={()=>select("~details")}><Info size={17}/></button>
  </div>;
  return <div className="t3bm-live" data-layout={layout} data-collapse={collapsed}>
    <div className="t3bm-heading">
      <div className="t3bm-subject">
        <div className="t3bm-row"><h3 className="t3bm-ell" title={data.question}>{data.question}</h3>
          <span className="t3bm-status" data-attention={paused||unknown||stopping}><i/>{status}</span></div>
        <div className="t3bm-meta">
          <span className="t3bm-kind"><Sparkles size={13}/>{data.mode}</span>
          <Clock started={data.created} ticking={!done&&!paused}/>
          <span className="t3bm-clock" title="已预留 / 本场上限"><Gauge size={14}/>{view.used} / {view.plan.budget} 次</span>
        </div>
      </div>
      <nav className="t3bm-layouts" aria-label="会议布局">
        {layouts.map(([id,name,Icon])=><button key={id} aria-label={name} aria-pressed={id===layout}
          onClick={()=>changeLayout(id)}><Icon size={15}/>{name}</button>)}
      </nav>
      {layout==="table"&&<button className="t3b-tool t3bm-collapse" aria-label={collapsed?"展开圆桌":"收起圆桌"}
        onClick={()=>collapse(!collapsed)}>{collapsed?<ChevronDown size={16}/>:<ChevronUp size={16}/>}</button>}
    </div>
    {unknown&&<div className="t3bm-warning">仍有发言需要在 T3 里按短编号核实。后续调用已取消，不会重发。</div>}
    {!unknown&&(paused||auto?.summaryRequested||auto?.phase==="blocked"||done)&&
      <div className="t3bm-hint t3bm-outcome" role="status">{data.outcome}
        {done&&incomplete.length>0&&" · 未完整回应 "+incomplete.join("、")}</div>}
    {!auto&&view.turns.some(t=>t.state==="limited")&&<p className="t3bm-warning">超出调用上限的发言不会发送。</p>}
    <div className="t3bm-layout t3bm-running">
      {layout==="table"?<section className="t3bm-hall">
        <div className="t3bm-stage"><RoundTable seats={seats} label={label} onSelect={select}/></div>
        <Agenda view={view}/>
      </section>:layout==="chat"?<aside className="t3bm-roster">
        <strong>参会成员 · {seats.length}</strong>
        {seats.map(p=><button key={p.id} data-state={p.state} onClick={()=>select(p.id)}>
          <Avatar avatar={p.avatar} size={31}/><span className="t3bm-grow"><b>{p.name}</b><small>{p.job}</small></span>
          <small>{p.state==="speaking"?"发言中":data.lines.filter(l=>l.author===p.id&&!!l.text).length+" 次"}</small>
        </button>)}
        <Agenda view={view}/>
      </aside>:null}
      {compared&&<section hidden={layout!=="compare"} className="t3bm-compare">
        <MeetingCompare data={data} choose={choose} size={size} onSize={setSize}/>
      </section>}
      <aside className="t3bm-side t3bm-conversation">
        <nav className="t3bm-tabs" aria-label="会议内容">
          <button aria-pressed={!notes} onClick={()=>setTab(false)}><MessageCircle size={15}/>讨论 <span>{data.lines.length}</span></button>
          <button aria-pressed={notes} onClick={()=>setTab(true)}><FileText size={15}/>纪要</button>
          <div className="t3bm-grow"/>
          {layout!=="chat"&&<button className="t3b-tool" title="专注群聊" aria-label="专注群聊"
            onClick={()=>{layoutTo("chat");following.current=true}}><MessagesSquare size={16}/></button>}
        </nav>
        <div className="t3bm-scroll t3bm-feed" ref={flow} onScroll={e=>{
          const el=e.currentTarget;
          following.current=el.scrollHeight-el.scrollTop-el.clientHeight<60;
          if(following.current)notify(false);
        }}>
          {notes?<MinutesBody data={data} unpin={props.togglePin} {...(!progress?{draft:prepareDraft}:{})}/>:
            <><div className="t3bm-log" role="log" aria-label="会议对话">
              {data.lines.map(line=><Speech key={line.id} room={props} line={line} select={select}>
                {line===firstMember&&layout!=="compare"&&isSubtitleTopic(data.question)&&
                  <SubtitleTrial size={size} onSize={setSize} onOpen={()=>changeLayout("compare")}/>}
              </Speech>)}
            </div>
            {isBlind(view)&&<p className="t3bm-notice">首轮独立作答，收齐后显示。不会相互转发本轮回答。</p>}
            {manual}
            </>}
        </div>
        {!notes&&unread&&<button className="t3bm-latest" onClick={tail}><ArrowDown size={13}/>回到最新</button>}
        {controls&&auto&&<div hidden={notes}>
          <DiscussionInput view={auto} controls={controls} target={target} setTarget={setTarget} warn={warn}/>
        </div>}
      </aside>
    </div>
    <div className="t3bm-live-controls">{controlsRow}</div>
    {selected&&<MeetingSheet title="成员发言" back={()=>select(null)}>
      <div className="t3bm-row"><Avatar avatar={selected.avatar} size={49}/><div><h3>{selected.name}</h3><small>{selected.job}</small></div></div>
      {canAsk&&<div className="t3bm-actions">
        <button className="t3bm-secondary" onClick={()=>{setTarget(selected.id);select(null);setTab(false);layoutTo("chat")}}>
          <AtSign size={15}/>点名插话</button>
        <button className="t3bm-primary" onClick={()=>{
          const accepted=controls?.prioritize(selected.id);
          select(null);warn(accepted?"":"该成员没有剩余发言机会。");
        }}>请 TA 优先发言</button>
      </div>}
      {data.lines.filter(l=>l.author===selected.id).map(l=><div key={l.id} className="t3bm-note">
        <p>{l.text||messageStatus(l)}</p>
      </div>)}
      {!data.lines.some(l=>l.author===selected.id)&&<p className="t3bm-hint">尚未发言</p>}
    </MeetingSheet>}
    {person==="~details"&&<MeetingSheet title="本场设置与调用记录" back={()=>select(null)}>
      <h3>{data.question}</h3>
      <p>{data.mode} · 最多 {view.plan.rounds} 轮 · 并发 {view.plan.parallel} · 调用上限 {view.plan.budget}</p>
      {data.material&&<details className="t3bm-details"><summary>共享摘录</summary><p>{data.material}</p></details>}
      {view.turns.filter(t=>t.attempted).map(t=><div key={t.id} className="t3bm-note">
        <b>{t.speaker.name} · {meetingStates[t.state]}</b>
        <small>{modelText(t.speaker.model)}</small>
        {"reason" in t&&typeof t.reason==="string"&&<small>{t.reason}</small>}
        {t.state!=="skipped"&&<small>Bot 讨论 · {t.speaker.name} · <code>{t.id.slice(0,8)}</code></small>}
      </div>)}
      <p className="t3bm-hint">调用记录按预留次数统计。真实费用和执行状态以 T3 原生回执为准。</p>
    </MeetingSheet>}
  </div>;
}
