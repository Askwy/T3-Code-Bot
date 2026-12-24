import type { VaultScope } from "./storage";
import { getSession, namespace, newRoom, readBook, roomKey, setSession, writeBook,
  type HandoffKind, type Room } from "./rooms";
import { checkDraft, readDraft, writeDraft, type Draft } from "./recovery";

export type HandoffSource = { role: string; thread: string; message: string };
export type TaskDraft = { id: string; title: string; detail: string; source: string };
export type DraftFields = {
  excerpt: string;
  request: string;
  checks: string;
  evidence: string;
  strict: boolean;
  append: boolean;
  revision: number;
};
export type Destination = {
  role: string;
  key: string;
  current: string;
  draft: Draft;
  revision: string;
  instanceId: string | null;
  canAppend: boolean;
};
export type Delivery = {
  kind: HandoffKind;
  fields: DraftFields;
  target: Destination;
};

export const handoffLabels = {
  transfer:"转交给角色", review:"邀请审查", report:"汇报管家",
  task:"创建任务", meeting:"分享到会议室",
} as const;
export type Action = keyof typeof handoffLabels;
export const handoffEvent = "t3bot:handoff-draft";
export type HandoffEvent = {key:string; roomId:string; id:string; restored:boolean};
export type RestoreRequest = {
  id:string; role:string; key:string; roomId:string; revision:string; instanceId:string|null; empty:Draft;
};
export class ConfirmEmptyDraft extends Error {
  readonly drafts:RestoreRequest[];
  constructor(drafts:RestoreRequest[]) {
    super("已有同一份交接，但原草稿为空。请确认是否恢复正文。");
    this.drafts=drafts;
  }
}
const changed = "目标草稿已更新。请关闭并重新预览，不会覆盖原稿。";
const unavailable = "本机草稿不可用，请检查存储空间与权限。";

export function fieldsFor(kind: Action, excerpt: string): DraftFields {
  return {
    excerpt, request:"", checks:"", evidence:"", append:false, revision:1,
    strict:kind==="review",
  };
}

// @mentions, prior messages and role profiles never expand the scope of an excerpt.
// In particular selection outside the clicked reply must not be copied.
export function selectedExcerpt(body: Element | null, selection: Selection | null) {
  if (!body || !selection || selection.isCollapsed || selection.rangeCount !== 1) return "";
  const range = selection.getRangeAt(0);
  return body.contains(range.commonAncestorContainer) ? selection.toString().trim() : "";
}

export function material(kind: Action, fields: DraftFields) {
  const rows = [
    [kind==="report"?"已完成":"摘录", fields.excerpt],
    [kind==="review"?"审查目标":kind==="report"?"当前阻塞":kind==="task"?"任务标题":"请处理", fields.request],
    [kind==="review"?"检查项":kind==="report"?"下一步":"验收要点", fields.checks],
    ["证据位置", fields.evidence],
  ] as const;
  return rows.flatMap(([label,text])=>text.trim()?[label+" · "+text.trim()]:[]).join("\n\n");
}

async function identifier(parts: readonly unknown[]) {
  const input=new TextEncoder().encode(JSON.stringify(parts));
  const hash=new Uint8Array(await crypto.subtle.digest("SHA-256",input));
  return Array.from(hash.subarray(0,16),n=>n.toString(16).padStart(2,"0")).join("");
}

export function sourceId(scope:VaultScope, source:HandoffSource) {
  return identifier(["task-v1",namespace(scope),source.role,source.thread,source.message]);
}

export function inspectDestination(scope:VaultScope,role:string,instanceId:string|null):Destination {
  const key=roomKey(scope,role);
  const book=readBook(key);
  const current=getSession(key+":current");
  const room=book.rooms.find(r=>r.id===current)??book.rooms[0]!;
  const draft=readDraft(key+":"+room.id+":draft");
  // Never append from another provider, an unverified send, or a restricted transfer.
  const canAppend=!!draft.text.trim() && !!instanceId && instanceId===draft.instanceId &&
    !room.pendingSend && !room.handoff && (!room.thread || room.binding?.instanceId===instanceId);
  return {role,key,current:room.id,draft,revision:book.rev,instanceId,canAppend};
}

export function composeDelivery({kind,fields,target}:Delivery) {
  const body=material(kind,fields);
  if (!body) throw Error("请先添加要交接的内容。");
  if (fields.append && !target.canAppend) throw Error(changed);
  const text=(fields.append?target.draft.text+"\n\n":"")+body;
  if (text.length>24000) throw Error("草稿过长，请先精简内容。");
  return text;
}

// A sender may have submitted the original in another window between the
// preview and this decision. Acquire the same lock as RoleChat before checking
// its revision again. Never wait for a live model turn just to restore text.
async function withRestoreLocks<T>(requests:readonly RestoreRequest[],run:()=>Promise<T>):Promise<T> {
  const [first,...rest]=requests;
  if(!first)return run();
  return navigator.locks.request("bot:send:"+first.key+":"+first.roomId,{ifAvailable:true},async lock=>{
    if(!lock) throw Error("另一窗口正在发送，请先核对交接状态。");
    return withRestoreLocks(rest,run);
  });
}

// Every transfer is a NEW local room. The previous room and its draft are never
// overwritten, even when the user explicitly appended to a copy of that draft.
export async function stageDeliveries(scope:VaultScope, source:HandoffSource, deliveries:Delivery[],
  recheck:()=>void, restore:readonly RestoreRequest[]=[]) {
  if (!deliveries.length || new Set(deliveries.map(d=>d.target.role)).size!==deliveries.length)
    throw Error("请为每位收件人准备一份独立草稿。");
  if (!navigator.locks) throw Error("此客户端不支持跨窗口协调，未写入交接草稿。");
  const prepared=await Promise.all(deliveries.map(async delivery=>{
    const {target,kind,fields}=delivery;
    const text=composeDelivery(delivery);
    if (source.role===target.role || target.key!==roomKey(scope,target.role) ||
        (kind==="report" && target.role!=="bot")) throw Error("请重新选择接收角色。");
    const id=await identifier(["transfer-v1",target.key,source.role,source.thread,source.message,
      kind,fields.strict,text]);
    return {target,kind,fields,text,id};
  }));
  if(restore.some(item=>!prepared.some(p=>p.id===item.id && p.target.key===item.key)))throw Error(changed);
  return navigator.locks.request("bot:handoff:"+namespace(scope),()=>withRestoreLocks(restore,async()=>{
    recheck();
    const asks:RestoreRequest[]=[];
    const pending=prepared.map(input=>{
      const {target,kind,fields,id}=input;
      const book=readBook(target.key);
      const existing=book.rooms.find(r=>r.handoff?.id===id);
      const approval=restore.find(item=>item.id===id);
      if(approval && (!existing || existing.thread || existing.pendingSend || existing.id!==approval.roomId ||
        approval.revision!==book.rev || approval.instanceId!==target.instanceId))throw Error(changed);
      if(existing) {
        if(!existing.thread){
          const key=target.key+":"+existing.id+":draft";
          const draft=readDraft(key);
          if([existing.model?.instanceId,draft.instanceId].some(instance=>instance && instance!==target.instanceId))
            throw Error("原交接的模型实例已不同，请打开接收角色核对原草稿。");
          if(approval){
            if(draft.text || approval.empty.text)throw Error(changed);
            checkDraft(key,approval.empty);
          } else if(!draft.text) {
            asks.push({id,role:target.role,key:target.key,roomId:existing.id,revision:book.rev,
              instanceId:target.instanceId,empty:draft});
          }
        }
        return {...input,book,room:existing,reused:true,approval};
      }
      if(book.rev!==target.revision)throw Error(changed);
      if(fields.append) {
        const prior=inspectDestination(scope,target.role,target.instanceId);
        if(prior.current!==target.current || !prior.canAppend) throw Error(changed);
        checkDraft(target.key+":"+target.current+":draft",target.draft);
      }
      const room:Room=newRoom(handoffLabels[kind]+" · "+id.slice(0,6),null,false);
      room.handoff={id,key:target.key,roomId:room.id,from:source.role,fromThread:source.thread,
        fromMessage:source.message,to:target.role,kind,revision:fields.revision,strict:fields.strict};
      return {...input,book,room,reused:false,approval:undefined};
    });
    if(asks.length)throw new ConfirmEmptyDraft(asks);
    const done: {role:string;roomId:string;reused:boolean}[]=[];
    for(const {target,text,room,book,reused,approval} of pending){
      const key=target.key+":"+room.id+":draft";
      try {
        if(!reused) {
          const initial=readDraft(key);
          if(initial.text || initial.saved!==null) throw Error(changed);
          writeDraft(key,initial,text,target.instanceId,false);
          try { writeBook(target.key,book,[room,...book.rooms]); }
          catch(e) {
            setSession(key,"");setSession(key+":instance","");setSession(key+":afterHandoff","");
            throw e;
          }
        } else if(approval) {
          if(readBook(target.key).rev!==approval.revision)throw Error(changed);
          writeDraft(key,approval.empty,text,target.instanceId);
        }
        if (!setSession(target.key+":current",room.id)) throw Error(unavailable);
        done.push({role:target.role,roomId:room.id,reused});
        window.dispatchEvent(new CustomEvent<HandoffEvent>(handoffEvent,{ detail:{
          key:target.key,roomId:room.id,id:room.handoff!.id,restored:!!approval,
        }}));
      } catch (e) {
        if (done.length) throw Error("已处理 "+done.length+" 位收件人。其余草稿未确认，请检查各角色历史。没有发送消息。");
        throw e;
      }
    }
    return done;
  }));
}
