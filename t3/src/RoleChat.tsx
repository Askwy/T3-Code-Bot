import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUp, BookmarkPlus, Brain, Check, ChevronDown, Clipboard, Columns2, CornerUpRight,
  ExternalLink, History, LoaderCircle, MessageSquarePlus, Minus, PencilLine, Quote, Search,
  ShieldCheck, Square, X } from "lucide-react";
import { EnvironmentId } from "@t3tools/contracts";
import ChatMarkdown from "../components/ChatMarkdown";
import { Avatar } from "./Avatar";
import type { BotPlace } from "./entry";
import { useBotThread, type BotHost, type BotModel } from "./host";
import { editRoom, getSession, makeTurn, newRoom, readBook, resolveChoice, roomKey, setSession,
  userPart, writeBook, type Book, type Room } from "./rooms";
import { loadVault, recall, type MemoryNote, type Persona } from "./storage";

type Props = {
  place: BotPlace;
  person: Persona;
  notes: MemoryNote[];
  revision: string;
  host: BotHost;
  focus: boolean;
  onFocus: () => void;
  quote: () => string;
  onChoose: () => void;
  onMemory: (text?: string) => void;
  onNative: () => void;
  onSplit?: (() => void) | undefined;
  onFloat?: (() => void) | undefined;
};
const reason = (e: unknown) => e instanceof Error && /[\u4e00-\u9fa5]/u.test(e.message)
  ? e.message : "未能核实操作结果。请检查 T3 原生对话，勿重复发送。";
const countTime = (time: number) => time ? new Date(time).toLocaleDateString("zh-CN",{month:"short",day:"numeric"}) : "草稿";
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

function chooseInitial(key: string) {
  const book = readBook(key);
  const selected = getSession(key + ":current");
  return { book, current: book.rooms.find(r => r.id === selected)?.id ?? book.rooms[0]!.id };
}

export function RoleChat(p: Props) {
  const key = roomKey(p.place, p.person.id);
  const [state, set] = useState(() => chooseInitial(key));
  const [problem, report] = useState("");
  const [history, show] = useState(false);
  const { book, current } = state;
  const room = book.rooms.find(r => r.id === current) ?? book.rooms[0]!;
  function open(value: Book, id: string) {
    setSession(key + ":current", id);
    set({book:value,current:id}); show(false); report("");
  }
  const reload = useCallback(() => {
    try { set(chooseInitial(key)); report(""); }
    catch (error) { report(reason(error)); }
  }, [key]);
  useEffect(() => {
    const handler = (event: StorageEvent) => { if (!event.key || event.key === key) reload(); };
    window.addEventListener("storage",handler);
    return () => window.removeEventListener("storage",handler);
  }, [key,reload]);
  function save(changed: Room) {
    open(writeBook(key,book,editRoom(book,changed)),changed.id);
  }
  function add(model: BotModel | null = null) {
    try {
      const next = newRoom("对话 "+(book.rooms.length + 1),model,model ? false : room.memory);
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
    {history && <div className="t3b-overlay" onKeyDown={event=>{if(event.key==="Escape"){event.stopPropagation();show(false)}}}>
      <button className="t3b-dismiss" aria-label="关闭会话列表" onClick={()=>show(false)}/>
      <div className="t3b-menu t3b-history">
        <div className="t3b-mini">{p.person.name}的对话 · {book.rooms.length}</div>
        {book.rooms.map(row=><button key={row.id} className={"t3b-option"+(row===room?" is-on":"")} onClick={()=>open(book,row.id)}>
          <span>{row.label}</span><small>{row.thread?countTime(row.updated):"未发送"}</small>
          {row===room && <Check size={14}/>}
        </button>)}
        <button className="t3b-option" onClick={()=>add()}><MessageSquarePlus size={15}/>新建对话</button>
      </div>
    </div>}
    {problem && <div className="t3b-alert">{problem}<button onClick={reload}>重新载入</button></div>}
    <RoomChat {...p} key={room.id} room={room} book={book} base={key} save={save} add={add}/>
  </section>;
}

type RoomProps = Props & { room:Room; book:Book; base:string; save:(room:Room)=>void; add:(model:BotModel)=>void };
const truncate = (text:string, limit:number) => Array.from(text).slice(0,limit).join("");
const formatRef = (model: BotModel) => model.instanceId + " · " + model.model;

function RoomChat(p:RoomProps) {
  const {place,person,host,room,notes,base} = p;
  const session=useBotThread({...place,threadId:room.thread,roleId:person.id});
  const draftKey=base + ":" + room.id + ":draft";
  const [draft,setDraft]=useState(()=>getSession(draftKey));
  const [modelSearch,search]=useState("");
  const [pop,toggle]=useState<"model"|"details"|"rename"|null>(null);
  const [cross,setCross]=useState<BotModel|null>(null);
  const [sending,setSending]=useState(false);
  const [operation,setOperation]=useState("");
  const [waiting,setWaiting]=useState(false);
  const [copied,copyId]=useState("");
  const input=useRef<HTMLTextAreaElement>(null);
  const feed=useRef<HTMLDivElement>(null);
  const follow=useRef(true);
  const started=useRef(false);
  const name=person.name;
  const baseModel=person.id==="bot" ? host.currentModel ?? host.defaultModel : host.defaultModel;
  const planned=room.model ?? session.currentModel ?? baseModel;
  const chosen=resolveChoice(host.models,planned);
  const model=chosen ? (room.model ? chosen.selection : planned) : null;
  const modelName=chosen?.label ?? (planned ? "原模型不可用" : "选择模型");
  const recalled = room.memory ? recall(notes,draft) : [];
  const canSend=!!(host.ready && model && !chosen?.disabled && !session.busy &&
    !session.loading && !sending && !session.pending && !session.error && !cross);
  const native=()=>{session.openNative();p.onNative()};
  const amend=(text:string)=>{
    setDraft(text);
    if(!setSession(draftKey,text))setOperation("无法保存临时草稿，请勿关闭窗口。");
  };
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
       (previous && previous.instanceId!==next.instanceId && (room.thread || draft.trim() || recalled.length))){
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
        if(readBook(base).rev!==p.book.rev || loadVault(place).revision!==p.revision) {
          throw new Error("角色记忆或会话已由其他窗口更新，请重新载入后核对。");
        }
        await session.send({text:makeTurn(person,recalled,question),title:name+" · "+(room.label==="新对话"?"对话 1":room.label),
          modelSelection:model,onBind:(thread)=>{
            if(room.thread)throw new Error("会话已经存在。");
            p.save({...room,thread,model:room.model,updated:Date.now(),label:room.label==="新对话"?"对话 1":room.label});
          }});
        sent=true;
      };
      if(navigator.locks) {
        await navigator.locks.request("bot:send:"+base+":"+room.id,{ifAvailable:true},async lock=>{
          if(!lock)throw new Error("另一个窗口正在发送，请勿重复操作。");
          await dispatch();
        });
      }else await dispatch();
      if(sent){
        if(getSession(draftKey)===draft)setSession(draftKey,"");
        setDraft((s)=>s===draft?"":s);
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
  const providerChanged=room.thread && session.currentModel && planned &&
    session.currentModel.instanceId !== planned.instanceId;
  const problem=operation || host.error || (!sending && session.error) || chosen?.disabled ||
    (providerChanged?"当前服务商与记录不一致，请换一个模型或新建会话。":"");
  return <>
    <div className="t3b-roomline">
      <button className="t3b-rename" title="重命名本机对话标签" onClick={()=>toggle("rename")}>
        <span>{room.label}</span><PencilLine size={12}/>
      </button>
      <div className="t3b-flex"/>
      {room.thread && <button className="t3b-textbutton" disabled={!!session.error} onClick={native}>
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
      {session.messages.map(m=>m.role==="user"?
        <div className="t3b-me" key={m.id}>{userPart(m.text)}</div>:
        <article className="t3b-reply" key={m.id}>
          <Avatar avatar={person.avatar} size={29}/>
          <div className="t3b-message">
            <div className="t3b-who"><b>{name}</b><small>{m.time}</small></div>
            <ChatMarkdown text={m.text} cwd={place.root} environmentId={EnvironmentId.make(place.environmentId)}
              parseRawHtml={false} previewMarkdownFences={false} renderInsights={false}
              isStreaming={m===last&&session.busy} streamingId={m.id} className="t3b-markdown"/>
            <div className="t3b-actions">
              <Tool title="摘录为记忆" action={()=>p.onMemory(truncate(m.text,1000))}><BookmarkPlus size={14}/></Tool>
              <Tool title="复制回复" action={()=>{void navigator.clipboard.writeText(m.text).then(()=>copyId(m.id)).catch(()=>setOperation("复制未完成，请选中文字复制。"))}}>
                {copied===m.id?<Check size={14}/>:<Clipboard size={14}/>}
              </Tool>
            </div>
          </div>
        </article>)}
      {(sending || session.busy) && <div className="t3b-running" role="status"><LoaderCircle size={14} className="t3b-spin"/>{sending?"正在发送…":name+" 正在处理"}</div>}
    </div>
    {pop && <div className="t3b-overlay" onKeyDown={e=>{if(e.key==="Escape"){e.stopPropagation();toggle(null)}}}>
      <button className="t3b-dismiss" aria-label="关闭菜单" onClick={()=>toggle(null)}/>
      {pop==="rename" ? <form className="t3b-menu t3b-rename-form" onSubmit={e=>{
        e.preventDefault();const label=String(new FormData(e.currentTarget).get("label")??"").replace(/[\p{Cc}\p{Cf}]/gu," ").trim();
        if(label)update({...room,label});
      }}><label>本机对话名称<input name="label" maxLength={48} defaultValue={room.label} required/></label>
        <p>不会修改 T3 中的角色绑定标题。</p>
        <button className="t3b-primary">保存</button></form> :
      pop==="details" ? <div className="t3b-menu t3b-context">
        <div className="t3b-mini">这次发送给 {chosen?.provider??"所选服务商"} 的资料</div>
        <p>{person.soul}</p>
        {recalled.map(n=><p key={n.scope+n.key}><b>{n.key}</b> · {n.text}</p>)}
        <div className="t3b-mini">人设随本次消息发送。T3 会保留会话历史，关闭记忆不会清除旧消息。</div>
        <button className="t3b-option" onClick={()=>update({...room,memory:!room.memory})}>
          <Brain size={15}/>{room.memory?"本对话停用记忆":"本对话启用记忆"}
        </button></div>:
      <div className="t3b-menu t3b-picker">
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
            disabled={sending||session.busy||session.pending}>
            <span>{chosen ? chosen.provider+" · " : ""}{modelName}</span><ChevronDown size={13}/>
          </button>
          <div className="t3b-flex"/>
          <Tool title="检查人设与本次记忆" action={()=>toggle("details")} active={room.memory}>
            <Brain size={15}/>{room.memory?recalled.length:<Minus size={10}/>}
          </Tool>
          {session.busy&&!sending ?
            <button type="button" className="t3b-stop" disabled={waiting} title="停止当前回合" aria-label="停止当前回合"
              onClick={async()=>{setWaiting(true);try{await session.stop()}catch(e){setOperation(reason(e))}finally{setWaiting(false)}}}><Square size={12} fill="currentColor"/></button>:
            <button className="t3b-send" data-testid={"t3b-send-"+person.id} aria-label="发送" title="发送 · Enter"
              disabled={!canSend||!!providerChanged||!draft.trim()} onClick={()=>void send()}><ArrowUp size={18}/></button>}
        </div>
      </div>
      <div className="t3b-disclosure"><ShieldCheck size={12}/><span title={place.root}>{place.project} · 项目根目录</span><span>{room.thread?"独立会话":"发送时新建会话"} · 监督模式</span></div>
    </div>
  </>;
}
