import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUp, BookmarkPlus, Brain, Check, ChevronDown, Clipboard, Columns2, CornerUpRight, Ellipsis, Forward,
  ExternalLink, History, LoaderCircle, MessageSquarePlus, Minus, PencilLine, Quote, Search,
  ShieldCheck, Square, X } from "lucide-react";
import { EnvironmentId } from "@t3tools/contracts";
import ChatMarkdown from "../components/ChatMarkdown";
import { Avatar } from "./Avatar";
import type { BotPlace } from "./entry";
import { useBotThread, type BotHost, type BotMessage, type BotModel } from "./host";
import { confirmSend, editRoom, getSession, makeTurn, newRoom, readBook, reserveSend, roomKey, setSession,
  userPart, writeBook, type Book, type Room } from "./rooms";
import { verifyArchive } from "./archive";
import { loadDefaults, ModelDefaults, resolveDefault, startsWithMemory, useModelDefaults } from "./modelDefaults";
import { checkDraft, composeSummary, deliveredCopy, readDraft, summaryFields, writeDraft } from "./recovery";
import { loadVault, type MemoryNote, type Persona } from "./storage";
import { RecallDetails, useRecall, type OneTurnTargets } from "./Recall";
import { HandoffDialog, type HandoffProps } from "./HandoffDialog";
import { handoffEvent, handoffLabels, selectedExcerpt, type HandoffEvent } from "./handoff";

type Props = HandoffProps & {
  place: BotPlace;
  person: Persona;
  notes: MemoryNote[];
  revision: string;
  host: BotHost;
  focus: boolean;
  onFocus: () => void;
  quote: () => string;
  onChoose: () => void;
  onMemory: (text?: string, source?: string) => void;
  targets?: OneTurnTargets;
  onNative: () => void;
  onSplit?: (() => void) | undefined;
  onFloat?: (() => void) | undefined;
};
const reason = (e: unknown) => e instanceof Error && /[\u4e00-\u9fa5]/u.test(e.message)
  ? e.message : "未能核实操作结果。请检查 T3 原生对话，勿重复发送。";
// Share the formatter across one list, but pick up a changed system time zone
// when the menu opens again.
const roomDate = () => {
  const format = new Intl.DateTimeFormat("zh-CN", {month:"short",day:"numeric"});
  return (time: number) => {
    if (!time) return "草稿";
    const date = new Date(time);
    return Number.isNaN(date.getTime()) ? date.toString() : format.format(date);
  };
};
const highlights: Record<string,string[]> = {
  bot:["梳理当前项目的任务","检查上线前的风险"],
  lan:["给出两种界面思路","梳理核心交互"],
  ze:["检查前端结构","列出实现步骤"],
  orange:["精简一段文案","统一按钮措辞"],
  he:["整理调研提纲","比较两种方案"],
  chen:["列出关键测试场景","检查边界条件"],
};

export function Tool({ title, action, children, test, active = false, disabled = false }: {
  title: string; action: () => void; children: ReactNode; test?: string;
  active?: boolean; disabled?: boolean;
}) {
  return <button type="button" className={"t3b-tool"+(active?" is-on":"")} aria-label={title}
    title={title} disabled={disabled} data-testid={test} onClick={action}>{children}</button>;
}

function chooseInitial(key: string, place: BotPlace, roleId: string, host: BotHost) {
  const book = readBook(key);
  let initialMemory: boolean | undefined;
  for (const room of book.rooms) {
    if (!room.thread && !room.model && room.memory) {
      initialMemory ??= startsWithMemory(place,roleId,host,true);
      room.memory = initialMemory;
    }
  }
  const selected = getSession(key + ":current");
  return { book, current: book.rooms.find(r => r.id === selected)?.id ?? book.rooms[0]!.id };
}

export function RoleChat(p: Props) {
  return <RoleWindow {...p} key={roomKey(p.place,p.person.id)}/>;
}

function RoleWindow(p: Props) {
  const key = roomKey(p.place, p.person.id);
  const [state, set] = useState(() => chooseInitial(key, p.place, p.person.id, p.host));
  const [problem, report] = useState("");
  const [history, show] = useState(false);
  const countTime = history ? roomDate() : null;
  const { book, current } = state;
  const room = book.rooms.find(r => r.id === current) ?? book.rooms[0]!;
  function open(value: Book, id: string) {
    setSession(key + ":current", id);
    set({book:value,current:id}); show(false); report("");
  }
  const reload = useCallback(() => {
    try { set(chooseInitial(key,p.place,p.person.id,p.host)); report(""); }
    catch (error) { report(reason(error)); }
  }, [key,p.place,p.person.id,p.host]);
  useEffect(() => {
    const handler = (event: StorageEvent) => { if (!event.key || event.key === key) reload(); };
    // A transfer staged from the other pane shares the same document, so
    // localStorage's cross-window event will not notify this component.
    const handoff = (event:Event)=>{ if ((event as CustomEvent<HandoffEvent>).detail?.key===key) reload(); };
    window.addEventListener("storage",handler);
    window.addEventListener(handoffEvent,handoff);
    return () => {
      window.removeEventListener("storage",handler);
      window.removeEventListener(handoffEvent,handoff);
    };
  }, [key,reload]);
  function save(changed: Room) {
    open(writeBook(key,book,editRoom(book,changed)),changed.id);
  }
  function add(model: BotModel | null = null, summary?: string) {
    try {
      const previous=room.binding?.instanceId ?? room.model?.instanceId;
      const next = newRoom("对话 "+(book.rooms.length + 1),model,false);
      if(!model && !summary){
        const destination=resolveDefault(p.host,p.person.id,loadDefaults(p.place,p.person.id),next,null);
        next.memory=(!previous || previous===destination.planned?.instanceId) &&
          startsWithMemory(p.place,p.person.id,p.host,room.memory);
      }
      if (summary) {
        const draftKey=key+":"+next.id+":draft";
        writeDraft(draftKey,readDraft(draftKey),summary,model?.instanceId ?? null,false);
      }
      open(writeBook(key,book,[next,...book.rooms]),next.id);
    } catch (e) { report(reason(e)); }
  }
  return <section className={"t3b-chat"+(p.focus?" is-active":"")} onFocus={p.onFocus}
    onPointerDown={p.onFocus} data-testid={"t3b-chat-"+p.person.id} aria-label={p.person.name+"的对话"}>
    <header className="t3b-chat-top">
      <button type="button" className="t3b-person" onClick={p.onChoose} title="切换角色">
        <Avatar avatar={p.person.avatar} size={37}/>
        <span><strong>{p.person.name}<ChevronDown size={13}/></strong><small>{p.person.job}</small></span>
      </button>
      <div className="t3b-flex"/>
      <Tool test={"t3b-memory-"+p.person.id} title="人设和记忆" action={()=>p.onMemory()}><Brain size={17}/><span className="t3b-wide">记忆</span></Tool>
      <Tool title="历史对话" active={history} action={()=>show(!history)}><History size={17}/></Tool>
      <Tool title="新建独立对话" test={"t3b-new-"+p.person.id} action={()=>add()}><MessageSquarePlus size={17}/></Tool>
      {p.onSplit && <Tool title="与另一个角色并排" action={p.onSplit}><Columns2 size={16}/></Tool>}
      {p.onFloat && <Tool title="悬浮到主对话上方" action={p.onFloat}><ExternalLink size={16}/></Tool>}
    </header>
    {countTime && <div className="t3b-overlay" onKeyDown={event=>{if(event.key==="Escape"){event.stopPropagation();show(false)}}}>
      <button className="t3b-dismiss" aria-label="关闭会话列表" onClick={()=>show(false)}/>
      <div className="t3b-menu t3b-history">
        <div className="t3b-mini">{p.person.name}的对话 · {book.rooms.length}</div>
        {book.rooms.map(row=><button key={row.id} className={"t3b-option"+(row===room?" is-on":"")} onClick={()=>open(book,row.id)}>
          <span>{row.label}</span><small>{row.pendingSend || (row.thread && !row.binding) ?
            "待核实" : row.thread?countTime(row.updated):row.handoff?.strict?"只读草稿":"未发送"}</small>
          {row===room && <Check size={14}/>}
        </button>)}
        <button className="t3b-option" onClick={()=>add()}><MessageSquarePlus size={15}/>新建对话</button>
      </div>
    </div>}
    {problem && <div className="t3b-alert">{problem}<button onClick={reload}>重新载入</button></div>}
    <RoomChat {...p} key={room.id} room={room} book={book} base={key} save={save} add={add} reload={reload}/>
  </section>;
}

type RoomProps = Props & { room:Room; book:Book; base:string; save:(room:Room)=>void;
  add:(model:BotModel|null,summary?:string)=>void; reload:()=>void };
function truncate(text:string, limit:number) {
  if (text.length <= limit) return text;
  let end = 0;
  for (const char of text) {
    end += char.length;
    if (--limit === 0) break;
  }
  return text.slice(0,end);
}
const formatRef = (model: BotModel) => model.instanceId + " · " + model.model;

type Transfer = {message:string;reply:string;excerpt:string;initial:"menu"|"transfer"};
type MessageView = {
  name: string; avatar: string; root: string; environmentId: string;
  onMemory: Props["onMemory"];
  openTransfer: (value: Transfer) => void;
  copyId: (id: string) => void;
  setOperation: (value: string) => void;
};

// Typing leaves the list untouched. A new T3 snapshot can replace every row
// object, so pass each row its display values and stable event handlers.
const MessageList = memo(function MessageList({messages,busy,copied,...view}: MessageView & {
  messages: BotMessage[]; busy: boolean; copied: string;
}) {
  return messages.map((m,index) => <MessageRow key={m.id} {...m} {...view}
    streaming={busy && index===messages.length-1} copied={m.id===copied}/>);
});

const MessageRow = memo(function MessageRow({id,role,text,time,name,avatar,root,environmentId,
  streaming,copied,onMemory,openTransfer,copyId,setOperation}: MessageView & BotMessage & {
  streaming: boolean; copied: boolean;
}) {
  const message = role === "user" ? userPart(text) : text;
  function candidate(button: HTMLButtonElement) {
    const body = button.closest(".t3b-message,.t3b-me")?.querySelector(".t3h-bodytext,.t3b-usertext") ?? null;
    const selected = window.getSelection();
    const excerpt = selectedExcerpt(body, selected);
    if (selected && !selected.isCollapsed && !excerpt) {
      setOperation("请在这条消息内选择要摘录的文字。");
      return;
    }
    const value = excerpt || message;
    const snippet = truncate(value,1000);
    const source = (role === "user" ? "我的消息 · "+name : name+"的回复") + (time?" · "+time:"");
    onMemory(snippet, source + (snippet.length<value.length ? " · 已截至前 1000 字" : ""));
  }
  function share(button:HTMLButtonElement,initial:Transfer["initial"]) {
    const content=button.closest(".t3b-message")?.querySelector(".t3h-bodytext")??null;
    openTransfer({message:id,reply:text,initial,excerpt:selectedExcerpt(content,window.getSelection())});
  }
  if (role==="user") return <div className="t3b-me"><span className="t3b-usertext">{message}</span>
    <button type="button" className="t3b-tool" aria-label="从我的消息摘录记忆" title="从我的消息摘录记忆"
      onMouseDown={e=>e.preventDefault()} onClick={e=>candidate(e.currentTarget)}><BookmarkPlus size={14}/></button>
  </div>;
  return <article className="t3b-reply">
    <Avatar avatar={avatar} size={29}/>
    <div className="t3b-message">
      <div className="t3b-who"><b>{name}</b><small>{time}</small></div>
      <div className="t3h-bodytext"><ChatMarkdown text={text} cwd={root} environmentId={EnvironmentId.make(environmentId)}
        parseRawHtml={false} previewMarkdownFences={false} renderInsights={false}
        isStreaming={streaming} streamingId={id} className="t3b-markdown"/></div>
      <div className="t3b-actions">
        <button type="button" className="t3h-open" aria-label="转交给角色" title="转交给角色"
          disabled={streaming} onMouseDown={e=>e.preventDefault()}
          onClick={e=>share(e.currentTarget,"transfer")}><Forward size={14}/>转交</button>
        <button type="button" className="t3b-tool" aria-label="更多交接操作" title="邀请审查、汇报、创建任务或分享至会议室"
          disabled={streaming} onMouseDown={e=>e.preventDefault()}
          onClick={e=>share(e.currentTarget,"menu")}><Ellipsis size={16}/></button>
        <button type="button" className="t3b-tool" aria-label="摘录为记忆" title="摘录为记忆"
          disabled={streaming} onMouseDown={e=>e.preventDefault()}
          onClick={e=>candidate(e.currentTarget)}><BookmarkPlus size={14}/></button>
        <Tool title="复制回复" action={()=>{void navigator.clipboard.writeText(text).then(()=>copyId(id)).catch(()=>setOperation("复制未完成，请选中文字复制。"))}}>
          {copied?<Check size={14}/>:<Clipboard size={14}/>}
        </Tool>
      </div>
    </div>
  </article>;
});

function RoomChat(p:RoomProps) {
  const {place,person,host,room,notes,base} = p;
  const session=useBotThread({...place,threadId:room.thread,roleId:person.id,roomId:room.id,
    binding:room.binding,awaiting:room.pendingSend?.messageId});
  const draftKey=base + ":" + room.id + ":draft";
  const [draftState,setDraft]=useState(()=>readDraft(draftKey));
  const draft=draftState.text;
  const [draftError,showDraftError]=useState("");
  // In split view the selected room may already be mounted. A book reload
  // alone won't reinitialize that textarea. Preserve any unsaved local edit.
  useEffect(()=>{
    if(!room.handoff || room.thread || draftError)return;
    const restore=(event:Event)=>{
      const change=(event as CustomEvent<HandoffEvent>).detail;
      if(!change?.restored || change.key!==base || change.roomId!==room.id || change.id!==room.handoff?.id)return;
      try {
        const next=readDraft(draftKey);
        if(next.text)setDraft(current=>current.text?current:next);
      } catch(e){showDraftError(reason(e))}
    };
    window.addEventListener(handoffEvent,restore);
    return ()=>window.removeEventListener(handoffEvent,restore);
  },[base,draftKey,draftError,room.id,room.thread,room.handoff]);
  const [excerpt,setExcerpt]=useState("");
  const [transfer,openTransfer]=useState<Transfer|null>(null);
  const [modelSearch,search]=useState("");
  const [pop,toggle]=useState<"model"|"details"|"rename"|"handoff"|null>(null);
  const [cross,setCross]=useState<BotModel|null>(null);
  const [sending,setSending]=useState(false);
  const [operation,setOperation]=useState("");
  const [waiting,setWaiting]=useState(false);
  const [copied,copyId]=useState("");
  const input=useRef<HTMLTextAreaElement>(null);
  const feed=useRef<HTMLDivElement>(null);
  const follow=useRef(true);
  const started=useRef(false);
  const mounted=useRef(false);
  useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false}},[]);
  const name=person.name;
  const preference=useModelDefaults(place,person.id,host,room,session.currentModel,draft,draftState.instanceId);
  const {planned,chosen,model}=preference;
  const modelName=chosen?.label ?? (planned ? "原模型不可用" : "选择模型");
  const incoming=room.handoff && !room.thread ? room.handoff : null;
  const duplicateHandoff=deliveredCopy(room,draftState);
  const recallLocked=!!room.pendingSend || sending;
  const recall = useRecall({
    id:person.id, room:room.id, thread:room.thread, revision:p.revision, instance:model?.instanceId,
    notes, query:draft, enabled:room.memory && !incoming && !duplicateHandoff,
    pending:recallLocked, sending:started, targets:p.targets,
  });
  const {hits,conflicts,omitted}=recall.plan;
  const sender=room.handoff?p.roles.find(role=>role.id===room.handoff?.from):null;
  const canSend=!!(host.ready && model && !chosen?.disabled && !session.busy && !room.pendingSend &&
    !incoming?.strict && !duplicateHandoff && !conflicts.length && !preference.error && !draftError &&
    !session.loading && !sending && !session.pending && !session.error && !cross);
  const native=()=>{session.openNative();p.onNative()};
  const amend=(text:string,persist=draftState.saved!==null)=>{
    try {
      setDraft(writeDraft(draftKey,draftState,text,planned?.instanceId ?? null,persist,room.handoff?.messageId));
      showDraftError("");
    } catch(e) {
      setDraft({...draftState,text});
      showDraftError(reason(e));
    }
  };
  const observed = useRef("");
  // A reply can be lost after T3 accepts the message. Reconcile by the exact
  // run and message ID, never by text, title, time or a second dispatch.
  useEffect(()=>{
    const pending=room.pendingSend;
    const id=session.confirmedMessageId;
    if(!pending || sending || !id || observed.current===p.book.rev)return;
    observed.current=p.book.rev;
    try {
      p.save(confirmSend(room,pending.operationId,id));
      const sent=session.messages.find(m=>m.role==="user" && m.id===id);
      if(sent && draft.trim() && draftState.afterHandoff!==id && userPart(sent.text)===draft.trim())amend("");
      setOperation("");
    } catch(e) {setOperation(reason(e));}
  });
  function update(room:Room) {
    try {p.save(room);setOperation("");toggle(null);search("");}
    catch(e) {setOperation(reason(e));}
  }
  const last=session.messages.at(-1);
  useEffect(()=>{
    if(follow.current && feed.current)feed.current.scrollTop=feed.current.scrollHeight;
  },[last?.id,last?.text,session.busy]);
  function pick(next:BotModel){
    const previous=session.currentModel ?? planned;
    if((room.thread && !session.currentModel) ||
       (previous && previous.instanceId!==next.instanceId && (room.thread || draftState.instanceId!==next.instanceId))){
      setCross(next);toggle(null);return;
    }
    update({...room,model:next});
  }
  async function send(){
    const question=draft.trim();
    if(!question||!canSend||started.current||!model||providerChanged)return;
    started.current=true;setSending(true);setOperation("");
    try{
      if (loadVault(place).revision !== p.revision || readBook(base).rev !== p.book.rev) {
        throw new Error("角色、记忆或会话已更新，请重新打开面板后再发送。");
      }
      let sent=false;
      const dispatch=async()=>{
        await verifyArchive(place,p.revision);
        if(!mounted.current)throw new Error("当前角色窗口已关闭，未发送。");
        preference.verify();
        checkDraft(draftKey,draftState);
        if (deliveredCopy(room,draftState)) throw Error("这份交接已经发送，请勿重复提交。");
        const latest = loadVault(place);
        if(readBook(base).rev!==p.book.rev || latest.revision!==p.revision) {
          throw new Error("角色记忆或会话已由其他窗口更新，请重新载入后核对。");
        }
        const recalled = recall.verify(latest.notes[person.id] ?? []);
        await session.send({text:incoming?question:makeTurn(person,recalled,question),title:name+" · "+(room.label==="新对话"?"对话 1":room.label),
          modelSelection:model,onReserve:(thread,messageId,instanceId)=>{
            recall.assertCurrent();
            p.save(reserveSend(base,room,thread,messageId,instanceId));
            // Even if the acknowledgement is lost, this one-shot context
            // belongs only to the reserved message and cannot be re-sent.
            recall.consume();
          }});
        sent=true;
      };
      if(navigator.locks) {
        await navigator.locks.request("bot:send:"+base+":"+room.id,{ifAvailable:true},async lock=>{
          if(!lock)throw new Error("另一个窗口正在发送，请勿重复操作。");
          await dispatch();
        });
      }else throw new Error("当前环境不能锁定对话发送，请在 T3 原生对话中操作。");
      if(sent && mounted.current){
        amend("");
        follow.current=true;
      }
    }catch(e){setOperation(reason(e));}
    finally{started.current=false;setSending(false);}
  }
  function cite(){
    const content=p.quote().trim();
    if(!content){setOperation("主对话里暂时没有可引用的回复。");return}
    const lines=truncate(content,3500).split("\n").map(line=>"> "+line).join("\n");
    amend(draft+(draft?"\n\n":"")+"主对话摘录\n"+lines+"\n\n");
    setOperation("已放进本窗口草稿。请检查摘录后再发送。");
    input.current?.focus();
  }
  function handoff(){
    // Selection must be entirely within this conversation, never the other
    // pane or the primary chat. Do not auto-quote a whole reply or its metadata.
    const selected=window.getSelection();
    const local=selected && !selected.isCollapsed && selected.rangeCount===1 &&
      feed.current?.contains(selected.getRangeAt(0).commonAncestorContainer);
    setExcerpt(local ? truncate(selected.toString().trim(),1500) : "");
    toggle("handoff");
  }
  const providerChanged=room.thread && session.currentModel && planned &&
    session.currentModel.instanceId !== planned.instanceId;
  const problem=operation || host.error || (!sending && session.error) || preference.error || chosen?.disabled ||
    (providerChanged?"当前服务商与记录不一致，请换一个模型或新建会话。":"");
  return <>
    <div className="t3b-roomline">
      <button className="t3b-rename" title="重命名本机对话标签" onClick={()=>toggle("rename")}>
        <span>{room.label}</span><PencilLine size={12}/>
      </button>
      <div className="t3b-flex"/>
      <button type="button" className="t3b-textbutton" title="可先选中本对话中的文字，再整理接续摘要"
        disabled={sending} onMouseDown={e=>e.preventDefault()} onClick={handoff}>接续摘要</button>
      {room.thread && <button className="t3b-textbutton" disabled={!!session.error||session.loading} onClick={native}>
        在 T3 打开<CornerUpRight size={13}/>
      </button>}
    </div>
    <div className="t3b-feed" ref={feed} onScroll={e=>{
      const f=e.currentTarget;follow.current=f.scrollHeight-f.scrollTop-f.clientHeight<55;
    }}>
      {!room.thread ? <div className="t3b-greeting">
        <Avatar avatar={person.avatar} size={75}/>
        <h2>和{name}聊聊</h2>
        <p>{person.soul}</p>
        <div className="t3b-suggestions">{(highlights[person.id]??["先介绍一下自己","一起梳理需求"]).map(s=>
          <button key={s} disabled={sending} onClick={()=>{amend(draft ? draft+"\n"+s : s);input.current?.focus()}}>{s}</button>
        )}</div>
      </div>:null}
      {room.thread && !session.messages.length && !session.error && !session.busy &&
        <div className="t3b-loading">{session.loading?"正在同步会话…":"本对话还没有可显示的消息。"}</div>}
      <MessageList messages={session.messages} busy={session.busy} copied={copied} name={name} avatar={person.avatar}
        root={place.root} environmentId={place.environmentId} onMemory={p.onMemory}
        openTransfer={openTransfer} copyId={copyId} setOperation={setOperation}/>
      {(sending || session.busy) && <div className="t3b-running" role="status"><LoaderCircle size={14} className="t3b-spin"/>{sending?"正在发送…":name+" 正在处理"}</div>}
    </div>
    {transfer && room.thread && !session.error && session.messages.some(m=>m.id===transfer.message&&
      m.role==="assistant"&&m.text===transfer.reply) &&
      <HandoffDialog {...p} {...transfer} source={{role:person.id,thread:room.thread,message:transfer.message}}
        check={()=>{
          if(!mounted.current || loadVault(place).revision!==p.revision || readBook(base).rev!==p.book.rev)
            throw Error("来源对话或角色已更新，请关闭并重新检查。");
        }} onNotice={setOperation} onClose={()=>openTransfer(null)}/>}
    {pop && <div className="t3b-overlay" onKeyDown={e=>{if(e.key==="Escape"){e.stopPropagation();toggle(null)}}}>
      <button className="t3b-dismiss" aria-label="关闭菜单" onClick={()=>toggle(null)}/>
      {pop==="rename" ? <form className="t3b-menu t3b-rename-form" onSubmit={e=>{
        e.preventDefault();const label=String(new FormData(e.currentTarget).get("label")??"").replace(/[\p{Cc}\p{Cf}]/gu," ").trim();
        if(label)update({...room,label});
      }}><label>本机对话名称<input name="label" maxLength={48} defaultValue={room.label} required/></label>
        <p>不会修改 T3 中的原生对话名称。</p>
        <button className="t3b-primary">保存</button></form> :
      pop==="handoff" ? <form className="t3b-menu t3b-rename-form" onSubmit={e=>{
        e.preventDefault();
        const data=new FormData(e.currentTarget);
        const summary=composeSummary(data);
        if(!summary){setOperation("请至少填写一项接续内容。");toggle(null);return;}
        const target=host.models.find(m=>JSON.stringify([m.selection.instanceId,m.selection.model])===data.get("target"));
        if(!target || target.disabled){setOperation("目标模型已不可用，请重新选择。");toggle(null);return;}
        p.add(target.selection,summary);
      }}>
        <p>只把填入的内容放进新草稿，保留当前对话。新对话默认关闭记忆，核对人设和内容后再发送。</p>
        {excerpt && <p>已将选中文字放入目标栏，最多 1500 字，可修改或删除。</p>}
        {summaryFields.map(label=><label key={label}>{label}<textarea name={label} maxLength={1500}
          defaultValue={label==="目标"?excerpt:""} rows={label==="目标"&&excerpt ? 3 : 1}
          style={{display:"block",width:"100%",border:"1px solid var(--b-line)",borderRadius:7,padding:6}}/></label>)}
        <label>目标模型<select name="target" required style={{width:"100%"}} defaultValue={planned ?
          JSON.stringify([planned.instanceId,planned.model]) : ""}>
          <option disabled value="">请选择</option>
          {host.models.map(m=>{
            const value=JSON.stringify([m.selection.instanceId,m.selection.model]);
            return <option key={value} value={value} disabled={!!m.disabled}>{formatRef(m.selection)}</option>;
          })}
        </select></label>
        <button type="submit" className="t3b-primary">生成接续草稿</button>
        <button type="button" onClick={()=>toggle(null)}>取消</button>
      </form> :
      pop==="details" ? <div className="t3b-menu t3b-context">
        <div className="t3b-mini">这次发送给 {chosen?.provider??"所选服务商"} 的资料</div>
        <div className="t3b-mini">{preference.summary}</div>
        {!incoming&&!duplicateHandoff&&<p>{person.soul}</p>}
        {room.memory&&!incoming&&!duplicateHandoff&&<RecallDetails plan={recall.plan} project={place.project}
          recipient={name} roles={p.roles} choose={recall.resolve} locked={recallLocked}
          reset={recall.hasChoices ? recall.reset : undefined} removeOnce={recall.once ? recall.removeOnce : undefined}/>}
        <div className="t3b-mini">{duplicateHandoff?"原交接草稿已锁定，不会作为追问发送。":incoming?"交接首条只发送输入框中的正文，不附加人设或记忆。":"人设随本次消息发送。T3 会保留会话历史，关闭记忆不会清除旧消息。"}</div>
        <button className="t3b-option" disabled={!!incoming||recallLocked}
          onClick={()=>{if(!started.current)update({...room,memory:!room.memory})}}>
          <Brain size={15}/>{room.memory?"本对话停用记忆":"本对话启用记忆"}
        </button></div>:
      <div className="t3b-menu t3b-picker">
        <ModelDefaults state={preference} />
        <label className="t3b-filter"><Search size={14}/><input aria-label="筛选模型" placeholder="搜索服务商或模型"
          value={modelSearch} onChange={e=>search(e.target.value)}/></label>
        <div className="t3b-mini">在当前 T3 目录中选择 · 监督模式</div>
        {host.models.filter(m=>(m.provider+" "+m.label+" "+formatRef(m.selection)).toLowerCase().includes(modelSearch.toLowerCase()))
          .map(m=><button key={JSON.stringify([m.selection.instanceId,m.selection.model])} type="button" disabled={!!m.disabled}
            className={"t3b-option"+(m===chosen?" is-on":"")} title={formatRef(m.selection)} onClick={()=>pick(m.selection)}>
            <span>{m.label}<small>{m.provider} · {m.selection.instanceId}{m.disabled?" · "+m.disabled:""}</small></span>
            {m===chosen && <Check size={15}/>}
          </button>)}
        {!host.models.length && <p>当前环境没有可用的模型目录。请在 T3 中检查提供商。</p>}
      </div>}
    </div>}
    <div className="t3b-compose">
      {(conflicts.length>0 || (draft.trim() && (hits.length>0 || omitted>0)) || recall.once) &&
        <div className="t3b-recall-line">
          <button type="button" disabled={sending} onClick={()=>toggle("details")} aria-label="核对本次召回">
            {conflicts.length ? "有 "+conflicts.length+" 个同名规则待选择" :
              (recall.once?"含一条临时资料 · ":"")+"将附带 "+hits.length+" 条记忆"+(omitted?" · 省略 "+omitted+" 条":"")}
            {" · 核对来源与范围"}
          </button>
          {recall.once&&<Tool title="移除临时资料" action={recall.removeOnce} disabled={recallLocked}><X size={13}/></Tool>}
        </div>}
      {duplicateHandoff&&!room.pendingSend&&<div className="t3b-alert" role="alert">
        <span>这份交接已经发送。本窗口草稿已保留并锁定发送。请先核对原消息，复制要保留的修改后点“清空”，再填写新追问。</span>
      </div>}
      {room.handoff && <div className="t3h-receipt">
        <b>{handoffLabels[room.handoff.kind]} · {sender?.name??"原角色"} → {name}</b>
        <span>编号 {room.handoff.id.slice(0,8)} · 来源修订 {room.handoff.revision}</span>
        {incoming ? <span>{incoming.strict?"严格只读草稿。当前宿主无法保证只读，已锁定发送。":
          "仅发送下方正文，不附带人设或记忆。请核对收件模型。"}</span> :
          <span>{room.pendingSend?.messageId===room.handoff.messageId?"交接待核实":"已关联首条消息"}</span>}
      </div>}
      {room.pendingSend && !sending && <div className="t3b-alert" role="status">
        <span>发送结果待核实，不会重发。请核对 T3 原生记录。</span>
        <button type="button" onClick={p.reload}>重新核对</button>
      </div>}
      {draftError && <div className="t3b-alert" role="alert"><span>{draftError}</span>
        <button type="button" onClick={()=>{try {setDraft(readDraft(draftKey));showDraftError("")}catch(e){showDraftError(reason(e))}}}>载入最新草稿</button>
      </div>}
      {session.pending && <div className="t3b-alert"><span>有问题或审批需要你处理。</span><button onClick={native}>进入原对话</button></div>}
      {problem && <div className="t3b-alert" role="status"><span>{problem}</span>
        {operation && <Tool action={()=>setOperation("")} title="关闭提示"><X size={13}/></Tool>}</div>}
      {cross && <div className="t3b-confirm">
        <p>改用 {formatRef(cross)} 时将新建对话，不带入原来的聊天和草稿。新会话的记忆默认关闭。</p>
        <button className="t3b-primary" onClick={()=>{p.add(cross);setCross(null)}}>另开对话</button>
        <button onClick={()=>setCross(null)}>取消</button>
      </div>}
      <div className="t3b-newmsg">
        <textarea ref={input} rows={2} data-testid={"t3b-draft-"+person.id} value={draft}
          disabled={sending} placeholder={"发消息给"+name+"…"} aria-label={"发消息给"+name}
          onChange={e=>amend(e.target.value)} onKeyDown={e=>{
            e.stopPropagation();
            if(e.key==="Enter"&&!e.shiftKey&&!e.altKey&&!e.nativeEvent.isComposing&&e.keyCode!==229){
              e.preventDefault();void send();
            }
          }}/>
        <div className="t3b-composer-tools">
          <Tool title="引用主对话最近一条回复到草稿" action={cite} disabled={sending}><Quote size={15}/></Tool>
          <button type="button" className="t3b-model" data-testid={"t3b-model-"+person.id}
            title={planned?formatRef(planned):"选择模型"} onClick={()=>{search("");toggle("model")}}
            disabled={sending||session.busy||session.pending||!!room.pendingSend}>
            <span>{chosen ? chosen.provider+" · " : ""}{modelName}</span><ChevronDown size={13}/>
          </button>
          <div className="t3b-flex"/>
          <Tool title="检查人设与本次记忆" action={()=>toggle("details")} active={room.memory}>
            <Brain size={15}/>{room.memory?hits.length:<Minus size={10}/>}
          </Tool>
          {session.busy&&!sending ?
            <button type="button" className="t3b-stop" disabled={waiting} title="停止当前回合" aria-label="停止当前回合"
              onClick={async()=>{setWaiting(true);try{await session.stop()}catch(e){setOperation(reason(e))}finally{setWaiting(false)}}}><Square size={12} fill="currentColor"/></button>:
            <button className="t3b-send" data-testid={"t3b-send-"+person.id} aria-label="发送" title="发送 · Enter"
              disabled={!canSend||!!providerChanged||!draft.trim()} onClick={()=>void send()}><ArrowUp size={18}/></button>}
        </div>
      </div>
      <div className="t3b-disclosure">
        <ShieldCheck size={12}/><span title={place.root}>{place.project} · 监督模式</span>
        <label title="默认仅保留在当前窗口。勾选后会把本对话草稿以明文保存到当前设备。">
          <input type="checkbox" checked={draftState.saved!==null} disabled={sending}
            onChange={e=>amend(draft,e.target.checked)}/> 关窗后保留草稿
        </label>
        <button className="t3b-textbutton" type="button" aria-label="清空本对话草稿" disabled={sending||!draft}
          onClick={()=>amend("")}>清空</button>
      </div>
    </div>
  </>;
}
