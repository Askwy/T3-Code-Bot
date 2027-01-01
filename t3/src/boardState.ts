import type { VaultScope } from "./storage";
import { namespace } from "./rooms";
import { validateRoleText } from "./core/role-memory.mjs";

export type TaskDraft = {id: string; title: string; detail: string; source: string};
export type NativeAlert = {id:string; title:string; detail:string; updated:number;
  kind:"approval"|"question"|"unknown"|"failure"|"delivered"};
export type BoardEvent = NativeAlert & { key:string; channel:"native"|"board" };
export type Meter=Record<"tokens"|"costUsd"|"queueMs"|"waitMs"|"runMs",number|null>;
export type RoleUsage={
  role:"implement"|"review"|"other"; calls:number; reserved:number; unknown:number;
  failed:number; stopped:number; rework:number; observedMs:number;
  reported:Meter; estimated:Meter; missing:Meter;
};
export type BoardTask = {
  integration?:keyof typeof integrationNames;
  ready?:boolean; usage?:{calls:number;unknown:number;tokens:number|null;costUsd:number|null};
  roleUsage?:RoleUsage[];
  id:string; title:string; detail?:string; source?:string; updated:number;
  state:"queued"|"active"|"waiting"|"completed"|"cancelled"|"registered";
  owner?:string; step?:string; blocker?:string; next?:string; scope?:string[]; decisionId?:string;
  artifact?:string; attempts?:{id:string;state:string;updated?:number;stopPending?:boolean}[];
  acceptance?:"pending"|"failed"|"verified"|"gap"; evidence?:string[];
};
export type BoardSnapshot = {storeId:string; ledgerId:string|null; tasks:BoardTask[]; updated:number};
const validStore = (id:unknown):id is string => typeof id==="string" && /^[a-f0-9]{64}$/u.test(id);
export const taskNames = {
  registered:"已登记", queued:"排队中", active:"进行中", waiting:"等待中", completed:"已完成", cancelled:"已取消",
};
export const alertNames = {
  approval:"待审批",question:"待答复",failure:"失败",unknown:"待核实",delivered:"已交付",
};
export const attemptNames = new Map([
  ["reserved","已预留"],["not_sent","未发出"],["running","运行中"],["unknown","待核实"],
  ["failed","失败"],["stopped","已停止"],["succeeded","成功"],
]);
export const integrationNames={
  conflict:"整合有冲突",ready:"待主控整合",pending:"整合待核实",retest:"已整合，待复验",
  verified:"整合已复验",changed:"整合版本已变",gap:"整合有验收缺口",
};
export function attemptLabel(a:{state:string;stopPending?:boolean}){
  return a.stopPending?"已请求停止":attemptNames.get(a.state)??"待核实";
}
export const acceptanceNames = {pending:"待检查",failed:"未通过",verified:"已核验",gap:"存在已接受缺口"};
const validText = (v:unknown, limit:number): v is string =>
  typeof v==="string" && v.length<=limit && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(v);
const idOK = (id:unknown):id is string => validText(id,320) && !!id.trim() && id===id.trim() && !/[\t\r\n]/u.test(id);
const timestamp = (v:unknown):v is number => typeof v==="number" && Number.isSafeInteger(v) && v>0 && v<=8640000000000000;
const textList=(v:unknown)=>Array.isArray(v)&&v.every(entry=>validText(entry,8192));
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
function uniqueIds(records:{id:string}[]) {
  return new Set(records.map(item=>item.id)).size===records.length;
}
const count=(v:unknown)=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
const price=(v:unknown)=>typeof v==="number"&&Number.isFinite(v)&&v>=0;
function usageOK(v:unknown){
  return record(v)&&count(v.calls)&&count(v.unknown)&&(v.tokens===null||count(v.tokens))&&
    (v.costUsd===null||price(v.costUsd));
}
function meterOK(v:unknown,missing=false){
  return record(v)&&["tokens","costUsd","queueMs","waitMs","runMs"].every(k=>
    missing?count(v[k]):v[k]===null||(k==="costUsd"?price(v[k]):count(v[k])));
}
function roleUsageOK(v:unknown){
  return record(v)&&(v.role==="implement"||v.role==="review"||v.role==="other")&&
    ["calls","reserved","unknown","failed","stopped","rework","observedMs"].every(k=>count(v[k]))&&
    meterOK(v.reported)&&meterOK(v.estimated)&&meterOK(v.missing,true);
}
function taskOK(row:unknown):row is BoardTask {
  return record(row) && idOK(row.id) && validText(row.title,8192) && !!row.title.trim() &&
    typeof row.state==="string" && Object.hasOwn(taskNames,row.state) && timestamp(row.updated) &&
    (row.integration===undefined||(typeof row.integration==="string"&&Object.hasOwn(integrationNames,row.integration)))&&
    (row.ready===undefined||typeof row.ready==="boolean")&&
    (row.usage===undefined||usageOK(row.usage))&&
    (row.roleUsage===undefined||(Array.isArray(row.roleUsage)&&row.roleUsage.length<=3&&row.roleUsage.every(roleUsageOK)))&&
    (row.decisionId===undefined||idOK(row.decisionId)) &&
    ["detail","source","owner","step","blocker","next","artifact"].every(key=>
      row[key]===undefined||validText(row[key],65536)) &&
    [row.scope,row.evidence].every(list=>list===undefined||textList(list)) &&
    (row.acceptance===undefined||(typeof row.acceptance==="string"&&Object.hasOwn(acceptanceNames,row.acceptance))) &&
    (row.attempts===undefined||(Array.isArray(row.attempts)&&row.attempts.every(a=>
      record(a)&&idOK(a.id)&&validText(a.state,64)&&(a.stopPending===undefined||typeof a.stopPending==="boolean")&&(a.updated===undefined||timestamp(a.updated)))&&uniqueIds(row.attempts)));
}
export function parseSnapshot(value:unknown):BoardSnapshot {
  if(!record(value)||!validStore(value.storeId)||(value.ledgerId!==null&&!validStore(value.ledgerId))||
     !timestamp(value.updated)||!Array.isArray(value.tasks)||
     !value.tasks.every(taskOK)||!uniqueIds(value.tasks)) throw Error("未能核对任务列表。");
  return {storeId:value.storeId,ledgerId:value.ledgerId,tasks:[...value.tasks].sort((a,b)=>b.updated-a.updated),updated:value.updated};
}

// Only the source can verify the current artifact. A successful attempt is
// not an acceptance verdict, and a stale completion must not trigger delivery.
export function verdict(task:BoardTask) {
  if(task.acceptance==="failed")return "failed";
  if(task.integration==="gap"&&task.acceptance!=="gap")return "pending";
  if(task.integration&&task.integration!=="verified"&&task.integration!=="gap")return "pending";
  if(task.state!=="completed" || !task.artifact || !task.artifact.trim())return "pending";
  return task.acceptance ?? "pending";
}
export function boardEvents(tasks:BoardTask[], native:NativeAlert[], storeId=""):BoardEvent[] {
  const events = new Map<string,BoardEvent>();
  function put(channel:BoardEvent["channel"], item:NativeAlert, attempt="") {
    const key=JSON.stringify(channel==="board" ? [channel,storeId,item.id,attempt,item.kind] : [channel,item.id,attempt,item.kind]);
    const old=events.get(key);
    if(!old || item.updated>old.updated)events.set(key,{...item,key,channel});
  }
  for(const alert of native)put("native",alert);
  for(const task of tasks) {
    const {id,title,updated}=task;
    if(task.state==="cancelled" || task.state==="registered")continue;
    if(task.state==="waiting")put("board",{id,title,updated,kind:"question",detail:task.blocker||task.next||"等待处理"},task.decisionId??"");
    if(verdict(task)==="failed")
      put("board",{id,title,updated,kind:"failure",detail:task.blocker||"验收未通过"},task.artifact??"");
    if(task.state==="completed"){
      const outcome=verdict(task);
      if(outcome==="verified"||outcome==="gap"){
        put("board",{id,title,updated,kind:"delivered",detail:acceptanceNames[outcome]},task.artifact);
      }else if(outcome==="pending"){
        put("board",{id,title,updated,kind:"unknown",detail:"请核实当前成果版本和验收依据。"},task.artifact);
      }
      continue;
    }
    for(const a of task.attempts??[]) {
      if(a.state==="unknown"||a.state==="failed")
        put("board",{id,title,updated:a.updated??updated,kind:a.state==="failed"?"failure":"unknown",
          detail:a.state==="failed"?"执行尝试失败":"执行结果待核实"},a.id);
    }
  }
  return [...events.values()].sort((a,b)=>b.updated-a.updated);
}

// Missing storeId on an old pending reservation never permits replay.
export type SavedDraft = TaskDraft & {revision:string; updated:number; pending:boolean; storeId?:string;
  ledgerId?:string|null; rejected?:boolean};
export type BoardData = {
  version:1; key:string; drafts:SavedDraft[]; receipts:{id:string;task:string;storeId?:string;ledgerId?:string}[];
  read:string[]; desktop:boolean;
};
export const boardKey=(place:VaultScope)=>"bot:board:1:"+namespace(place);
export function emptyBoard(key:string):BoardData {
  return {version:1,key,drafts:[],receipts:[],read:[],desktop:false};
}
export function draftFields(draft:TaskDraft):TaskDraft {
  const {id,title,detail,source}=draft;
  return {id,title:title.trim(),detail:detail.trim(),source:source.trim()};
}
const validDraft=(d:unknown):d is TaskDraft=>record(d)&&idOK(d.id)&&d.id.length<=300&&
  validText(d.title,120)&&!!d.title.trim()&&!/[\r\n]/u.test(d.title)&&
  validText(d.detail,2000)&&validText(d.source,120);
function checkDraft(draft:TaskDraft) {
  if(!validDraft(draft))throw Error("标题限 120 字，说明限 2000 字，来源限 120 字。请先检查摘录。");
  // Do this before reserving the operation: an invalid payload must not
  // lock a user's editable draft in the 'receipt unknown' state.
  for(const value of [draft.title,draft.detail,draft.source]){
    if(!value)continue;
    try{
      validateRoleText(value);
      if(/\b\d{4,5}\.[a-f0-9]{64}\b|\b(?:Basic\s+[A-Za-z0-9+/=]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)|(?:pairing(?:Code|Key)|连接码|授权码|[a-z]*token)\s*["']?\s*[:=：]|:\/\/|(?:thread|task|run|node|mcp):/iu.test(value.normalize("NFKC")))throw Error();
    }catch{throw Error("草案含敏感内容。请移除个人路径、链接、凭据或宿主标识，再保存或登记。")}
  }
}
const storageError="看板记录无法核对，已保留原数据，请检查本机存储。";
export function loadBoard(key:string):BoardData {
  try {
    const raw=localStorage.getItem(key);
    if(raw===null)return emptyBoard(key);
    const x=JSON.parse(raw) as BoardData;
    if(x.version===1&&x.key===key&&typeof x.desktop==="boolean"&&Array.isArray(x.drafts)&&
       x.drafts.every(d=>validDraft(d)&&idOK(d.revision)&&timestamp(d.updated)&&typeof d.pending==="boolean"&&
         (d.storeId===undefined||(d.pending&&validStore(d.storeId)))&&
         (d.ledgerId===undefined||(d.pending&&(d.ledgerId===null||validStore(d.ledgerId))))&&
         (d.rejected===undefined||(!d.pending&&d.rejected===true)))&&
       Array.isArray(x.receipts)&&x.receipts.every(r=>idOK(r.id)&&idOK(r.task)&&
         (r.storeId===undefined||validStore(r.storeId))&&(r.ledgerId===undefined||validStore(r.ledgerId)))&&
       uniqueIds([...x.drafts,...x.receipts])&&
       Array.isArray(x.read)&&x.read.every(k=>validText(k,4096)))return x;
  }catch{ /* Do not echo storage content. */ }
  throw Error(storageError);
}

type Edit = {op:"save";draft:TaskDraft;expected:string|null} |
  {op:"reserve";draft:TaskDraft;expected:string|null;storeId:string;ledgerId:string|null} |
  {op:"drop";id:string;expected:string} | {op:"ack";id:string;task:string;storeId:string;ledgerId:string} |
  {op:"rejected";id:string;expected:string;storeId:string} |
  {op:"read";keys:string[]} | {op:"desktop";enabled:boolean};
const conflict="草案已在其他窗口变更。请先复制当前内容，再重新打开核对。";
export function updateBoard(data:BoardData, edit:Edit):BoardData {
  if(edit.op==="read"){
    const read=[...new Set([...edit.keys,...data.read])].slice(0,2000);
    if(!read.every(k=>validText(k,4096)))throw Error(storageError);
    return {...data,read};
  }
  if(edit.op==="desktop")return {...data,desktop:edit.enabled};
  const id="draft" in edit ? edit.draft.id : edit.id;
  const prior=data.drafts.find(d=>d.id===id);
  const receipt=data.receipts.find(r=>r.id===id);
  if(edit.op==="ack"){
    if(!validStore(edit.storeId)||!validStore(edit.ledgerId))throw Error("无法核对任务库。");
    if(receipt?.task===edit.task&&receipt.storeId===edit.storeId&&receipt.ledgerId===edit.ledgerId)return data;
    if(!prior?.pending||prior.storeId!==edit.storeId||(prior.ledgerId!=null&&prior.ledgerId!==edit.ledgerId)||
       !idOK(edit.task))throw Error("登记回执无法核对。");
    return {...data,drafts:data.drafts.filter(d=>d.id!==id),receipts:[
      ...data.receipts,{id,task:edit.task,storeId:edit.storeId,ledgerId:edit.ledgerId}]};
  }
  if(edit.op==="rejected"){
    if(!validStore(edit.storeId)||!prior?.pending||prior.revision!==edit.expected||prior.storeId!==edit.storeId)
      throw Error(conflict);
    const released={...draftFields(prior),revision:crypto.randomUUID(),updated:Date.now(),pending:false,rejected:true};
    return {...data,drafts:data.drafts.map(d=>d.id===id?released:d)};
  }
  if(receipt)throw Error("该草案已登记，请查看已有任务。");
  if(prior?.pending)throw Error("已发出登记请求，请先核对结果。");
  if((prior?.revision??null)!==edit.expected)throw Error(conflict);
  const drafts=data.drafts.filter(d=>d.id!==id);
  if(edit.op==="drop")return {...data,drafts};
  const draft=draftFields(edit.draft);
  checkDraft(draft);
  if(edit.op==="reserve"&&(!validStore(edit.storeId)||(edit.ledgerId!==null&&!validStore(edit.ledgerId))))
    throw Error("无法核对任务库。");
  const next={...draft,revision:crypto.randomUUID(),updated:Date.now(),pending:edit.op==="reserve",
    ...(edit.op==="reserve"?{storeId:edit.storeId,ledgerId:edit.ledgerId}:prior?.rejected?{rejected:true}:{})};
  return {...data,drafts:[next,...drafts]};
}

export const boardChanged="t3b-board-changed";
export async function writeBoard(key:string,edit:Edit) {
  if(!navigator.locks)throw Error("无法协调窗口间的修改，暂不能保存。");
  return navigator.locks.request(key,async()=>{
    const next=updateBoard(loadBoard(key),edit);
    try {
      const raw=JSON.stringify(next);
      localStorage.setItem(key,raw);
      if(localStorage.getItem(key)!==raw)throw Error();
    }catch{throw Error(storageError)}
    window.dispatchEvent(new CustomEvent(boardChanged,{detail:key}));
    return next;
  });
}
