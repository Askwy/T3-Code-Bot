import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { exchange } from "./archive";
import type { PortfolioProject } from "./portfolio";
import type { VaultScope } from "./storage";
import { boardChanged, boardEvents, boardKey, draftFields, emptyBoard, loadBoard, parseSnapshot, writeBoard,
  type BoardData, type BoardSnapshot, type NativeAlert, type SavedDraft, type TaskDraft } from "./boardState";

// The board has a distinct pairing code and capability from the archive.
// Pairing codes and task snapshots stay in memory, never in draft storage.
type Feed = { latest:BoardSnapshot|null; offline:boolean; loading:boolean; code:string; epoch:number };
const sources = new Map<string,Feed>();
// An explicit grant belongs to this particular pairing in this window. It
// cannot survive re-pairing, even when two servers report the same store ID.
type Grant={place:VaultScope;name:string;feed:Feed;serial:number};
const grants=new Map<string,Grant>();
type FeedView=Pick<Feed,"latest"|"loading"|"offline">;
type PortfolioView=Map<string,{environmentId:string;project:PortfolioProject}>;
let published={feeds:new Map<string,FeedView>(),portfolio:new Map() as PortfolioView};
const snapshot=()=>published;
let serial=0;
const changed=(key:string)=>{
  // Publish values, not mutable feed references or pairing codes. The React
  // compiler must see new inputs for joins, revocations and offline transitions.
  const feeds=new Map<string,FeedView>();
  const portfolio:PortfolioView=new Map();
  for(const [id,feed] of sources){
    const {latest,offline,loading}=feed;
    feeds.set(id,{latest,offline,loading});
    const grant=grantFor(id);
    if(!grant||!latest)continue;
    portfolio.set(id,{environmentId:grant.place.environmentId,project:{
      key:id,name:grant.name+" · "+grant.serial,offline,loading,
      snapshot:offline?{...latest,tasks:[]}:latest,
    }});
  }
  published={feeds,portfolio};
  window.dispatchEvent(new CustomEvent(boardChanged,{detail:key}));
};
function subscribe(refresh:()=>void){
  window.addEventListener(boardChanged,refresh);
  return ()=>window.removeEventListener(boardChanged,refresh);
}
export function joinPortfolio(place:VaultScope & {project:string}){
  const key=boardKey(place),feed=sources.get(key);
  if(!feed?.latest||feed.loading||feed.offline||grants.has(key))return;
  const {environmentId,projectId,root}=place;
  grants.set(key,{place:{environmentId,projectId,root},name:place.project,feed,serial:++serial});
  changed(key);
}
export function leavePortfolio(key:string){
  if(grants.delete(key))changed(key);
}
function grantFor(key:string){
  const grant=grants.get(key);
  return grant&&sources.get(key)===grant.feed?grant:undefined;
}
export function portfolioProjects(place:VaultScope,view=published.portfolio):PortfolioProject[]{
  if(!view.has(boardKey(place)))return [];
  return [...view.values()].filter(item=>item.environmentId===place.environmentId).map(item=>item.project);
}
export function usePortfolio(place:VaultScope,enabled:boolean){
  const {portfolio}=useSyncExternalStore(subscribe,snapshot);
  const current=boardKey(place);
  const joined=enabled&&portfolio.has(current);
  const refresh=(key:string)=>{
    const grant=grantFor(key);
    if(!enabled||!grantFor(current)||!grant||grant.place.environmentId!==place.environmentId||grant.feed.loading)return;
    void syncBoard(grant.place).catch(()=>{});
  };
  useEffect(()=>{
    if(!joined)return;
    const update=()=>{
      if(document.visibilityState!=="visible")return;
      for(const p of portfolioProjects(place))if(!p.offline)refresh(p.key);
    };
    update();
    const timer=window.setInterval(update,15000);
    window.addEventListener("focus",update);
    return ()=>{window.clearInterval(timer);window.removeEventListener("focus",update)};
  },[current,joined]);
  return {projects:joined?portfolioProjects(place,portfolio):[],joined,refresh,current};
}
const offline="未能核对本机任务记录。请检查服务、项目绑定和连接码。";
const uncertain="尚未确认登记结果。请先刷新核对，勿重新创建同一任务。";
const mismatch="登记绑定了另一份任务库，请重新连接原任务库核对。";

export function forgetSource(place:VaultScope) {
  const key=boardKey(place);
  grants.delete(key);
  sources.delete(key);
  changed(key);
}

export async function syncBoard(place:VaultScope, pairing?:string) {
  const key=boardKey(place);
  const feed=pairing===undefined?sources.get(key):{
    latest:null,offline:false,loading:false,code:pairing.trim(),epoch:0,
  };
  if(!feed)throw Error(offline);
  if(pairing!==undefined){grants.delete(key);sources.set(key,feed)}
  const epoch=++feed.epoch;
  const active=()=>sources.get(key)===feed&&feed.epoch===epoch;
  feed.loading=true;
  changed(key);
  try{
    const result=await exchange<unknown>(place,feed.code,{op:"board.read"});
    if(!active())return;
    try{
      const latest=parseSnapshot(result);
      if(feed.latest&&(feed.latest.storeId!==latest.storeId||
        (feed.latest.ledgerId!==null&&feed.latest.ledgerId!==latest.ledgerId)))throw Error(mismatch);
      feed.latest=latest;
    }catch{grants.delete(key);throw Error(mismatch)}
    feed.offline=false;
  }catch(error){
    if(!active())return;
    if(error instanceof Error&&"code" in error&&error.code==="REJECTED"){
      grants.delete(key);
      sources.delete(key);
    }
    feed.offline=true;
    if(!feed.latest)sources.delete(key);
    throw Error(offline);
  }finally{
    if(active())feed.loading=false;
    changed(key);
  }
}

export async function registerDraft(place:VaultScope,draft:TaskDraft,expected:string|null,retry=false,previewStore?:string,previewLedger?:string|null) {
  const key=boardKey(place);
  const feed=sources.get(key);
  if(!feed?.latest||feed.offline)throw Error(offline);
  const storeId=feed.latest.storeId;
  const ledgerId=feed.latest.ledgerId;
  if(previewLedger!==undefined&&previewLedger!==ledgerId&&!(retry&&previewLedger===null))throw Error(mismatch);
  if(previewStore!==undefined&&previewStore!==storeId)throw Error(mismatch);
  const register=async()=>{
    if(sources.get(key)!==feed||feed.offline)throw Error(offline);
    let reserved:SavedDraft|undefined;
    if(retry){
      reserved=loadBoard(key).drafts.find(d=>d.id===draft.id&&d.revision===expected&&d.pending);
      if(reserved?.storeId!==storeId||(reserved.ledgerId!=null&&reserved.ledgerId!==ledgerId))throw Error(mismatch);
    }else{
      const updated=await writeBoard(key,{op:"reserve",draft,expected,storeId,ledgerId});
      reserved=updated.drafts.find(d=>d.id===draft.id&&d.pending);
    }
    if(!reserved||sources.get(key)!==feed||feed.latest?.storeId!==storeId)throw Error(uncertain);
    let id:string;
    try{
      // Only the confirmed draft crosses the bridge. No execution, memory,
      // model, permission or working-directory fields are accepted.
      const result=await exchange<{id:string;storeId:string;ledgerId:string}>(place,feed.code,
        {op:"board.register",storeId,ledgerId:reserved.ledgerId??null,...(retry?{retry:true}:{}),draft:draftFields(reserved)});
      id=result.id;
      if(sources.get(key)!==feed||result.storeId!==storeId||(ledgerId!==null&&ledgerId!==result.ledgerId))throw Error(uncertain);
      await writeBoard(key,{op:"ack",id:reserved.id,task:id,storeId,ledgerId:result.ledgerId});
    }catch(error){
      // An explicit refusal of a retry says nothing about the first write.
      if(!retry&&error instanceof Error&&"code" in error&&error.code==="REJECTED"){
        await writeBoard(key,{op:"rejected",id:reserved.id,expected:reserved.revision,storeId});
        throw Object.assign(Error("登记被拒绝。"+error.message+" 草案已保留，可继续编辑或移除。"),{code:"REJECTED"});
      }
      if(sources.get(key)===feed){feed.offline=true;changed(key)}
      throw Error(uncertain);
    }
    // The receipt remains valid even if refreshing the list fails.
    if(sources.get(key)===feed)await syncBoard(place).catch(()=>{});
    return id;
  };
  if(!navigator.locks)throw Error("无法协调窗口间的操作，暂不能登记。");
  return navigator.locks.request(key+":register:"+draft.id,{ifAvailable:true},async lock=>{
    if(!lock)throw Error("另一窗口正在登记，请先核对结果。");
    return register();
  });
}

export function useBoardData(place:VaultScope,alerts:NativeAlert[],canConnect:boolean) {
  const key=boardKey(place);
  const [,render]=useState(0);
  useEffect(()=>{
    function refresh(e:Event) {
      if((e instanceof StorageEvent&&(!e.key||e.key===key))||
         (e instanceof CustomEvent&&e.detail===key))render(n=>n+1);
    }
    window.addEventListener(boardChanged,refresh);
    window.addEventListener("storage",refresh);
    return ()=>{
      window.removeEventListener(boardChanged,refresh);
      window.removeEventListener("storage",refresh);
    };
  },[key]);
  let data:BoardData;
  let issue="";
  try{data=loadBoard(key)}
  catch{data=emptyBoard(key);issue="本机记录不可读，未覆盖旧内容。"}
  const {feeds}=useSyncExternalStore(subscribe,snapshot);
  const feed=canConnect?feeds.get(key):undefined;
  const latest=feed?.latest??null;
  const events=boardEvents(latest?.tasks??[],alerts,latest?.storeId);
  const read=new Set(data.read);
  return {key,data,issue,latest,offline:!!feed?.offline,loading:!!feed?.loading,events,read,
    unread:events.filter(e=>!read.has(e.key))};
}

// Mount once in the active project workspace. Refreshing an explicitly
// connected source never creates a task, sends a message or handles an approval.
export function useBoardInbox(place:VaultScope,alerts:NativeAlert[],canConnect:boolean) {
  const {key,data,unread,latest}=useBoardData(place,alerts,canConnect);
  const previous=useRef<{key:string;ids:Set<string>}|null>(null);
  const paired=!!latest;
  useEffect(()=>{
    if(!canConnect){if(sources.has(key))forgetSource(place);return}
    if(!paired)return;
    const refresh=()=>{
      const source=sources.get(key);
      if(document.visibilityState==="visible"&&source&&!source.loading&&!source.offline)
        void syncBoard(place).catch(()=>{});
    };
    const timer=window.setInterval(refresh,15000);
    window.addEventListener("focus",refresh);
    return ()=>{window.clearInterval(timer);window.removeEventListener("focus",refresh)};
  },[key,canConnect,paired]);
  useEffect(()=>{
    const ids=new Set(unread.map(e=>e.key));
    const old=previous.current;
    previous.current={key,ids};
    if(!data.desktop||!old||old.key!==key||!unread.some(e=>!old.ids.has(e.key))||
       typeof Notification==="undefined"||Notification.permission!=="granted")return;
    // One generic, replaceable alert. Never put project, role, action, or
    // message text on the lock screen.
    try{new Notification("T3 Code Bot",{body:"有新的项目提醒，请打开消息中心查看。",tag:"t3b-inbox",silent:true})}
    catch{ /* In-app notifications remain available. */ }
  },[key,data.desktop,unread]);
  return unread.length;
}
