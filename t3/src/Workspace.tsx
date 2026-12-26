import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Bell, Bot, Check, ClipboardList, Columns2, Database, GripHorizontal, Maximize2, MessagesSquare, Minus, PanelLeft, PanelRight,
  Plus, Search, SquareArrowOutUpRight, UserRoundPlus, UsersRound, X } from "lucide-react";
import { Avatar, PortraitSheet } from "./Avatar";
import type { Layout, PanelProps } from "./entry";
import { useBotHost } from "./host";
import { useAtomValue } from "@effect/atom-react";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import { Inspector, PersonaEditor } from "./Inspector";
import { RoleChat, Tool } from "./RoleChat";
import { bindOneTurn, type OneTurnTargets } from "./Recall";
import { getSession, namespace, setSession } from "./rooms";
import { erasureStorageKey, loadVault, vaultStorageKey, type Persona, type Vault } from "./storage";
import "./workspace.css";
import { ArchiveDialog } from "./ArchiveDialog";
import { archiveKey, connection, disconnect, frozen, linked, refreshArchive, verifyArchive } from "./archive";
import { Board, useBoardInbox } from "./Board";
import { Meeting } from "./Meeting";
import { directOnly, useProjectInbox } from "./collaboration";
import type { TaskDraft } from "./boardState";
import "./collaboration.css";

const modes = [
  ["desk", "角色工作台", PanelLeft], ["dock", "右侧随聊", PanelRight],
  ["split", "双窗并排", Columns2], ["float", "悬浮小窗", SquareArrowOutUpRight],
] as const;
type Two = [string,string];
type Drawer = {roleId:string; seed?:string; seedSource?:string; seedTarget?:ReturnType<typeof bindOneTurn>};
const byId = (roles:Persona[],id:string) => roles.find(p=>p.id===id);
const peer = (roles:Persona[],id:string) =>
  roles.find(r=>r.id==="ze" && r.id!==id) ?? roles.find(r=>r.id!==id);
const find = (r:Persona, query:string) => (r.name+" "+r.job).toLowerCase().includes(query.trim().toLowerCase());

export default function Workspace({place,layout,change,quote}:PanelProps) {
  const host = useBotHost(place);
  const localEnvironment=useAtomValue(localEnvironmentIdAtom);
  const canConnect=host.ready&&localEnvironment===place.environmentId;
  const [vault,setVault]=useState(()=>loadVault(place));
  const roles=vault.roles;
  const key="bot:focused:"+namespace(place);
  const [selected,select]=useState(()=>byId(roles,getSession(key))?.id ?? roles[0]!.id);
  const active=byId(roles,selected)??roles[0]!;
  const [pair,setPair]=useState<Two>(()=>[active.id,peer(roles,active.id)?.id??""]);
  const [pick,pickList]=useState(false);
  const [filter,setFilter]=useState("");
  const [collapsed,collapse]=useState(false);
  const [drawer,inspect]=useState<Drawer|null>(null);
  const [targets]=useState<OneTurnTargets>(()=>new Map());
  // Filtering roles and dragging the window should leave message actions
  // stable. Bind an excerpt to the active destination only at click time.
  const memoryActions=useMemo(()=>new Map(roles.map(({id})=>[id,(seed?:string,seedSource?:string)=>{
    const next={roleId:id,...(seed && {seed,seedTarget:bindOneTurn(targets,id)}),...(seedSource&&{seedSource})};
    inspect(current=>current?.roleId===id&&!seed?null:next);
  }] as const)),[roles,targets]);
  const [editor,edit]=useState<Persona|null|false>(false);
  const [stale,warn]=useState(false);
  const [archive,showArchive]=useState(false);
  const [message,notice]=useState("");
  const bound=linked(place);
  const connected=connection(place);
  const needsLink=frozen(place)&&(!bound||!connected||!canConnect);
  const [surface,openSurface]=useState<null|{tab:"meeting";seed:string}|{tab:"tasks"|"inbox";draft:TaskDraft|null}>(null);
  const inbox=useProjectInbox(place,host.ready,()=>change(null));
  const unread=useBoardInbox(place,inbox.alerts,canConnect);
  function stageTask(draft:TaskDraft){openSurface({tab:"tasks",draft});}
  function share(seed:string){openSurface({tab:"meeting",seed});}
  const [size,setSize]=useState(0);
  const [offset,move]=useState<{x:number;y:number}|null>(null);
  const shell=useRef<HTMLDivElement>(null);
  const drag=useRef<{id:number;dx:number;dy:number}|null>(null);
  const split=layout==="split" && roles.length>1;
  const left=byId(roles,pair[0]) ?? active;
  const other=byId(roles,pair[1]);
  const right=other && other.id!==left.id ? other : peer(roles,left.id);
  const cards=split && right ? [left,right] : [active];
  const narrow=size>0 && size<660;
  const float=layout==="float"||layout==="mini";
  const table=layout==="desk" && !collapsed && !narrow;
  const memory=drawer&&byId(roles,drawer.roleId);
  const pinned=layout==="desk" && size>=1030;
  const storeKey=vaultStorageKey(place);
  const invalidLocal=!bound&&vault.revision==="invalid";
  useEffect(()=>{
    const refresh=(e:StorageEvent)=>{
      if(e.key===archiveKey(place)){warn(true);return}
      const erasing=e.key===erasureStorageKey(place);
      if(e.key!==storeKey&&e.key!==null&&!erasing)return;
      try{
        if(e.storageArea&&e.storageArea!==localStorage)return;
        if(bound||connected||frozen(place)){if(!erasing)warn(true);return}
        // Events may arrive late or in pairs during erasure. Read the live
        // document, never the event payload. Keep ordinary editors mounted
        // so they can show a revision conflict against the refreshed value.
        const next=loadVault(place);
        const reset=erasing||e.key===null;
        inspect(current=>reset||!current||!byId(next.roles,current.roleId)?null:current);
        setVault(next);warn(false);notice("");
      }catch{
        // Changing the revision also invalidates any send awaiting a check.
        // Keep room components mounted so their unsent text survives recovery.
        inspect(null);edit(false);
        setVault(v=>({roles:v.roles.map(r=>({...r,soul:""})),notes:{},revision:"invalid"}));
        warn(true);
      }
    };
    window.addEventListener("storage",refresh);
    return ()=>window.removeEventListener("storage",refresh);
  },[storeKey,place,bound,connected]);
  useEffect(()=>{
    if(!connected||!canConnect)return;
    let alive=true;
    const check=()=>void verifyArchive(place,vault.revision).then(()=>{
      if(alive)notice("");
    }).catch(error=>{
      if(!alive || connection(place)!==connected)return;
      if(error?.code==="ARCHIVE_STALE"){
        inspect(null);
        setVault(connected.cache);
        notice("档案已更新，已清空旧记忆预览。请刷新档案再发送。");
      }else notice("档案可能已更新或连接中断。缓存核对时间 "+new Date(connected.checked).toLocaleTimeString("zh-CN"));
    });
    const timer=window.setInterval(check,5000);
    window.addEventListener("focus",check);
    return ()=>{alive=false;window.clearInterval(timer);window.removeEventListener("focus",check)};
  },[connected,place.environmentId,place.projectId,place.root,vault.revision,canConnect]);
  useEffect(()=>{
    const node=shell.current;
    if(!node)return;
    const observer=new ResizeObserver(([box])=>{if(box)setSize(Math.round(box.contentRect.width))});
    observer.observe(node);
    return ()=>observer.disconnect();
  },[]);
  function focus(id:string){select(id);setSession(key,id)}
  function choose(id:string) {
    if(split && !cards.some(p=>p.id===id)){
      const replaceLeft=active.id===left.id;
      setPair(replaceLeft?[id,right!.id]:[left.id,id]);
    }else if(!split) setPair([id,peer(roles,id)?.id??""]);
    if(pinned && drawer)inspect({roleId:id});
    else inspect(null);
    focus(id); setFilter("");pickList(false);
  }
  function swap(mode:Layout|null,id=active.id){
    if(mode==="split"&&!split)setPair([id,peer(roles,id)?.id??""]);
    focus(id);inspect(null);edit(false);pickList(false);setFilter("");change(mode);
  }
  function save(next:Vault,selectId?:string){
    setVault(next);warn(false);notice("");
    if (!selectId) return;
    const id=byId(next.roles,selectId)?.id??next.roles[0]!.id;
    setPair([id,peer(next.roles,id)?.id??""]);
    focus(id);inspect(null);pickList(false);setFilter("");
    if(next.roles.length<2&&layout==="split")change("desk");
  }
  async function refresh(){
    try {
      if(needsLink){showArchive(true);return}
      const next=bound?await refreshArchive(place):loadVault(place);
      if (drawer && !byId(next.roles,drawer.roleId)) inspect(null);
      save(next);
    }catch{notice("刷新失败，已保留草稿。请重新连接本机档案。")}
  }
  function startDrag(e:ReactPointerEvent<HTMLDivElement>){
    if(!float || e.button!==0 || (e.target as HTMLElement).closest("button"))return;
    const rect=shell.current?.getBoundingClientRect();
    if(!rect)return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current={id:e.pointerId,dx:e.clientX-rect.left,dy:e.clientY-rect.top};
  }
  function dragWindow(e:ReactPointerEvent<HTMLDivElement>){
    const moving=drag.current, box=shell.current;
    if(!moving||!box||moving.id!==e.pointerId||!box.parentElement)return;
    const region=box.parentElement.getBoundingClientRect();
    const x=Math.max(0,Math.min(e.clientX-moving.dx-region.left,region.width-box.offsetWidth));
    const y=Math.max(0,Math.min(e.clientY-moving.dy-region.top,region.height-box.offsetHeight));
    move({x,y});
  }
  function roleButton(r:Persona,mini=false){
    const on=r.id===active.id;
    return <button key={r.id} type="button" className={"t3b-row"+(on?" is-on":"")+(mini?" is-mini":"")}
      data-testid={"t3b-role-"+r.id} title={r.name+" · "+r.job} aria-label={r.name+" · "+r.job}
      aria-pressed={on} onClick={()=>choose(r.id)}>
      <Avatar avatar={r.avatar} size={mini?28:36}/>
      <span className="t3b-row-info"><strong>{r.name}</strong>{!mini&&<small>{r.job}</small>}</span>
      {!mini && on && <Check size={14}/>}
    </button>;
  }
  function roster(isDrawer:boolean) {
    const visible=roles.filter(r=>find(r,filter));
    const manager=byId(visible,"bot");
    return <aside className={"t3b-rail"+(isDrawer?" is-overlay":"")}>
      <div className="t3b-railhead"><UsersRound size={15}/><b>我的角色</b><span>{roles.length}</span>
        <div className="t3b-flex"/>
        <Tool title="新建角色" test="t3b-create" action={()=>{pickList(false);edit(null)}}><Plus size={17}/></Tool>
        {isDrawer&&<Tool title="关闭角色列表" action={()=>pickList(false)}><X size={15}/></Tool>}
      </div>
      <label className="t3b-filter"><Search size={14}/>
        <input aria-label="搜索角色" placeholder="搜索名字或职责" value={filter} onChange={e=>setFilter(e.target.value)}/></label>
      <div className="t3b-roster">
        {manager&&roleButton(manager)}
        {manager&&visible.length>1&&<div className="t3b-rule"/>}
        {visible.filter(p=>p.id!=="bot").map(p=>roleButton(p))}
        {!visible.length&&<p>没有匹配的角色</p>}
      </div>
      <button className="t3b-add" onClick={()=>{pickList(false);edit(null)}}><UserRoundPlus size={15}/>新建角色</button>
    </aside>;
  }
  return <div className="t3b" data-mode={layout} ref={shell} aria-label="Bot 角色面板"
    style={float&&offset?{left:"clamp(0px,"+offset.x+"px,100% - var(--b-fw))",top:"clamp(0px,"+offset.y+"px,100% - var(--b-fh))",right:"auto"}:undefined}
    onKeyDown={e=>{
      if(!surface&&e.key==="Escape"&&!e.nativeEvent.isComposing){
        if(editor!==false)edit(false);else if(pick)pickList(false);else if(drawer)inspect(null);else if(!e.defaultPrevented)change(null);
      }
      e.stopPropagation();
    }}>
    <PortraitSheet/>
    <div className="t3b-tools" inert={!!surface} onPointerDown={startDrag} onPointerMove={dragWindow}
      onLostPointerCapture={()=>{drag.current=null}}>
      {float && <GripHorizontal size={15} className="t3b-grip"/>}
      {layout==="mini"?<button className="t3b-mini-title" onClick={()=>swap("float")}>
        <Avatar avatar={active.avatar} size={23}/>{active.name}</button>:<>
        <div className="t3b-logo"><Bot size={17}/></div>
        <span className="t3b-brand">Bot</span>
        <span className="t3b-project" title={place.root}>{place.project}</span>
      </>}
      <div className="t3b-flex"/>
      {layout!=="mini"&&canConnect&&<Tool title={bound?"本机统一档案":"仅当前客户端 · 连接本机档案"} test="t3b-archive"
        active={!!connected} action={()=>showArchive(true)}><Database size={15}/></Tool>}
      {layout!=="mini"&&<nav className="t3b-modes" aria-label="聊天布局">
        {modes.map(([mode,label,Icon])=>
          <button key={mode} title={mode==="split"&&roles.length===1?"创建第二个角色后可并排":label}
            aria-label={label} aria-pressed={mode===layout} data-testid={"t3b-mode-"+mode}
            disabled={mode==="split"&&roles.length===1} onClick={()=>swap(mode)}>
            <Icon size={15}/><span>{({desk:"工作台",dock:"随聊",split:"并排",float:"悬浮"})[mode]}</span>
          </button>)}
      </nav>}
      {layout==="desk"&&<Tool title={table?"收起角色列表":"打开角色列表"} action={()=>narrow?pickList(true):collapse(!collapsed)}>
        <UsersRound size={16}/></Tool>}
      {float&&<Tool title={layout==="mini"?"展开独立窗口":"最小化"} action={()=>swap(layout==="mini"?"float":"mini")}>
        {layout==="mini"?<Maximize2 size={14}/>:<Minus size={15}/>}</Tool>}
      <Tool title="关闭面板并返回主对话" test="t3b-close" action={()=>swap(null)}><X size={16}/></Tool>
    </div>
    {layout!=="mini"&&<>
      {surface&&<div className="t3b-modal t3bc-modal" onKeyDown={e=>e.stopPropagation()}>
        {surface.tab==="meeting"?<Meeting place={place} host={host} vault={vault} directOnly={directOnly}
          seed={surface.seed} onTask={stageTask} onClose={()=>openSurface(null)}/>:
          <Board place={place} vault={vault} initial={surface.tab} draft={surface.draft}
            onClose={()=>openSurface(null)} alerts={inbox.alerts} onOpen={inbox.open} canConnect={canConnect}/>}
      </div>}
      <div className="t3bc-body" inert={!!surface}>
      <nav className="t3bc-nav" aria-label="项目协作">
        <button type="button" data-testid="t3b-meet" onClick={()=>share("")} disabled={needsLink||invalidLocal}>
          <MessagesSquare size={15}/>{directOnly?"点名提问":"会议室"}</button>
        <button type="button" data-testid="t3b-board" onClick={()=>openSurface({tab:"tasks",draft:null})}>
          <ClipboardList size={15}/>任务看板</button>
        <button type="button" data-testid="t3b-inbox" onClick={()=>openSurface({tab:"inbox",draft:null})}>
          <Bell size={15}/>消息中心{unread>0&&<span className="t3bc-counter">{unread>99?"99+":unread}</span>}</button>
        <div className="t3b-flex"/>
        <span className="t3bc-source" title={place.root}>{place.project}</span>
      </nav>
      {archive&&canConnect&&<ArchiveDialog scope={place} onClose={()=>showArchive(false)}
        onReady={data=>{save(data,active.id);showArchive(false)}}/>}
      {needsLink?<div className="t3b-alert" role="status">
        <span>{!canConnect?"请先确认本机环境、项目和操作权限。":bound?"此项目已使用统一档案，请重新连接。":"此环境已切换统一档案。请核对项目目录后连接，原资料保持只读。"}
          只发送原文时，可在 T3 另开空白对话。</span>
        {canConnect&&<button onClick={()=>showArchive(true)}>重新连接</button>}
      </div>:<>
      {(stale||message||connected)&&<div className="t3b-alert" role="status">
        <span>{invalidLocal?"本机角色资料无法核验，已清空记忆预览并暂停聊天。草稿已保留，请修复资料后重新载入。":
          message||(stale?"资料在其他窗口有更新。":"本机统一档案")}</span>
        <button onClick={()=>void refresh()}>{connected?"刷新档案":"重新载入"}</button>
        {connected&&<button onClick={()=>{disconnect(place);warn(true);notice("");edit(false);inspect(null)}}>断开</button>}
      </div>}
      {!table&&<div className="t3b-tabs" inert={invalidLocal}>
        <div>{(split&&narrow?cards:roles).map(r=>roleButton(r,true))}</div>
        <Tool title="我的角色" test="t3b-pick" action={()=>pickList(true)}><UsersRound size={16}/></Tool>
        <Tool title="新建角色" action={()=>edit(null)}><Plus size={17}/></Tool>
      </div>}
      <div className="t3b-content" inert={invalidLocal}>
        {table&&roster(false)}
        <div className={"t3b-work"+(split?" is-paired":"")}>
          {cards.map(person=>
            <RoleChat key={person.id} place={place} host={host} person={person}
              roles={roles} onOpenRole={choose} onTask={stageTask} onShare={share}
              notes={vault.notes[person.id]??[]} revision={vault.revision} focus={person.id===active.id}
              onFocus={()=>{if(active.id!==person.id)focus(person.id)}} quote={quote}
              targets={targets}
              onMemory={memoryActions.get(person.id)!}
              onChoose={()=>{focus(person.id);pickList(true)}}
              onNative={()=>change(null)}
              onSplit={!split&&roles.length>1?()=>swap("split",person.id):undefined}
              onFloat={!float?()=>swap("float",person.id):undefined}/>
          )}
        </div>
        {memory&&drawer&&<>
          {!pinned&&<button className="t3b-shade" aria-label="关闭资料" onClick={()=>inspect(null)}/>}
          <aside className={"t3b-inspector"+(pinned?" is-wide":"")}>
            <Inspector key={memory.id} scope={place} project={place.project} vault={vault} role={memory}
              onVault={save} onClose={()=>inspect(null)} onEdit={()=>edit(memory)}
              bindOnce={()=>{
                const accept=drawer.seedTarget ?? bindOneTurn(targets,memory.id);
                return note=>{accept(note);inspect(null)};
              }}
              {...(drawer.seed&&{seed:drawer.seed})} {...(drawer.seedSource&&{seedSource:drawer.seedSource})}
              onSeedConsumed={()=>inspect({roleId:memory.id})}/>
          </aside></>}
        {pick&&<>
          <button className="t3b-shade" aria-label="取消选择" onClick={()=>pickList(false)}/>
          {roster(true)}
        </>}
      </div>
      {editor!==false && <div className="t3b-modal"><PersonaEditor scope={place} vault={vault} role={editor} onVault={save} onClose={()=>edit(false)}/></div>}
      </>}
      </div>
    </>}
  </div>;
}
