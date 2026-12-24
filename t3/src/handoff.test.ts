import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { composeDelivery, ConfirmEmptyDraft, fieldsFor, inspectDestination, material, sourceId, stageDeliveries, type Delivery } from "./handoff";
import { confirmSend, editRoom, getSession, readBook, reserveSend, roomKey, writeBook } from "./rooms";
import { deliveredCopy, readDraft, writeDraft } from "./recovery";

const scope={environmentId:"local",projectId:"demo",root:"C:\\demo"};
const source={role:"lan",thread:"lan-layout",message:"design-4"};
const key=roomKey(scope,"ze");
const local=new Map<string,string>();
const session=new Map<string,string>();
const store=(map:Map<string,string>)=>({
  getItem:(k:string)=>map.get(k)??null,
  setItem:(k:string,v:string)=>map.set(k,v),
  removeItem:(k:string)=>map.delete(k),
});
const target=(role="ze",instance="p",text="两行同步预览"):Delivery=>({
  target:inspectDestination(scope,role,instance),
  fields:fieldsFor("transfer",text),kind:"transfer",
});
const checked=()=>{};
const draft=(role:string)=>{
  const base=roomKey(scope,role);
  const current=getSession(base+":current");
  return readDraft(base+":"+current+":draft");
};
beforeEach(()=>{
  local.clear();session.clear();
  vi.stubGlobal("localStorage",store(local));
  vi.stubGlobal("sessionStorage",store(session));
  vi.stubGlobal("window",new EventTarget());
  // Node versions before Web Locks run the action synchronously per request.
  vi.stubGlobal("navigator",{locks:{request:(_key:string,fn:object|(()=>unknown),run?:(lock:object)=>unknown)=>
    typeof fn==="function"?fn():run!({})}});
});
afterEach(()=>vi.unstubAllGlobals());

async function askRestore(preview:Delivery) {
  try {
    await stageDeliveries(scope,source,[preview],checked);
  } catch(error) {
    if(error instanceof ConfirmEmptyDraft)return error.drafts;
    throw error;
  }
  throw Error("不应跳过空草稿确认");
}

test("C01 · 只预览、取消不写入；明确追加使用副本，原稿与持久化设置不变",async()=>{
  const oldKey=key+":first:draft";
  const initial=writeDraft(oldKey,readDraft(oldKey),"实现原稿","p",true);
  const preview=target();
  const before=Array.from(local);
  expect(preview.target.canAppend).toBe(true);
  expect(composeDelivery(preview)).not.toContain("实现原稿");
  expect(Array.from(local)).toEqual(before);
  preview.fields.append=true;
  await stageDeliveries(scope,source,[preview],checked);
  expect(readDraft(oldKey)).toEqual(initial);
  expect(draft("ze").text).toBe("实现原稿\n\n摘录 · 两行同步预览");
  expect(draft("ze").saved).toBeNull();
  expect(readBook(key).rooms[0]).toMatchObject({memory:false,thread:null,
    handoff:{from:"lan",fromMessage:"design-4",to:"ze",kind:"transfer"}});
  expect(local.get(key)).not.toContain("实现原稿");
  expect(local.get(key)).not.toContain("两行同步预览");
});

test("C01 · 追加时原稿发生变化、模型实例不同，均拒绝使用旧摘录",async()=>{
  const oldKey=key+":first:draft";
  const first=writeDraft(oldKey,readDraft(oldKey),"原稿","p");
  const preview=target();
  preview.fields.append=true;
  writeDraft(oldKey,first,"后续的修改","p");
  await expect(stageDeliveries(scope,source,[preview],checked)).rejects.toThrow(/更新/u);
  expect(readDraft(oldKey).text).toBe("后续的修改");
  const other=target("ze","different-provider");
  other.fields.append=true;
  await expect(stageDeliveries(scope,source,[other],checked)).rejects.toThrow();
  expect(local.has(key)).toBe(false);
});

test("C02 · 重复确认只产生一份交接，回执不明重开不会再次投递",async()=>{
  const preview=target();
  const stage=()=>stageDeliveries(scope,source,[preview],checked);
  const [a,b]=await Promise.all([stage(),stage()]);
  expect(a[0]?.roomId).toBe(b[0]?.roomId);
  const prior=readBook(key);
  expect(prior.rooms).toHaveLength(2);
  const first=reserveSend(key,prior.rooms[0]!,"ze-response","start-msg","p");
  writeBook(key,prior,editRoom(prior,first));
  session.clear();
  expect((await stage())[0]?.reused).toBe(true);
  expect(draft("ze").text).toBe("");
  const restored=readBook(key);
  const pending=restored.rooms[0]!;
  expect(pending.handoff?.messageId).toBe("start-msg");
  expect(()=>reserveSend(key,pending,"ze-response","new-msg","p")).toThrow();
  expect(()=>confirmSend(pending,"wrong","start-msg")).toThrow();
  const confirmed=confirmSend(pending,pending.pendingSend!.operationId,"start-msg");
  const followup=reserveSend(key,confirmed,"ze-response","follow-msg","p");
  expect(followup.handoff?.messageId).toBe("start-msg");
  expect(followup.pendingSend?.messageId).toBe("follow-msg");
});

test("C02 · 同一任务来源跨重开共用标识，其他项目、会话、消息分别隔离",async()=>{
  const id=await sourceId(scope,source);
  expect(id).toMatch(/^[a-f0-9]{32}$/u);
  expect(await sourceId({...scope,root:"c:/DEMO/"},source)).toBe(id);
  for (const other of [{...scope,environmentId:"else"},{...scope,projectId:"p2"},{...scope,root:"/other"}]){
    expect(await sourceId(other,source)).not.toBe(id);
  }
  expect(await sourceId(scope,{...source,thread:"other"})).not.toBe(id);
  expect(await sourceId(scope,{...source,message:"other"})).not.toBe(id);
});

test("C02/C03 · 两个窗口共享同一交接，先发送的一方锁住另一方的旧副本，保留改动和新草稿",async()=>{
  const otherWindow=new Map<string,string>();
  const stage=()=>stageDeliveries(scope,source,[target()],checked);
  const [a]=await stage();
  vi.stubGlobal("sessionStorage",store(otherWindow));
  const preview=target();
  const request=await askRestore(preview);
  const [b]=await stageDeliveries(scope,source,[preview],checked,request);
  expect(b!.roomId).toBe(a!.roomId);
  const k=key+":"+a!.roomId+":draft";
  const original=readDraft(k);
  vi.stubGlobal("sessionStorage",store(session));
  const book=readBook(key);
  const first=reserveSend(key,book.rooms[0]!,"target","message-a","p");
  const pending=writeBook(key,book,editRoom(book,first));
  const delivered=confirmSend(first,first.pendingSend!.operationId,"message-a");
  writeBook(key,pending,editRoom(pending,delivered));
  writeDraft(k,readDraft(k),"","p");
  vi.stubGlobal("sessionStorage",store(otherWindow));
  const actual=readBook(key).rooms[0]!;
  expect(readDraft(k)).toEqual(original);
  expect(deliveredCopy(actual,readDraft(k))).toBe(true);
  const revised=writeDraft(k,original,"本窗口还有改动","p",false,"message-a");
  expect(deliveredCopy(actual,revised)).toBe(true);
  expect(readDraft(k).text).toBe("本窗口还有改动");
  const blank=writeDraft(k,revised,"","p");
  const follow=writeDraft(k,blank,"新的追问","p",false,"message-a");
  expect(deliveredCopy(actual,follow)).toBe(false);
  expect(readDraft(k).text).toBe("新的追问");
  const kept=writeDraft(k,follow,follow.text,"p",true);
  otherWindow.clear();
  expect(readDraft(k)).toEqual(kept);
  expect(deliveredCopy(actual,readDraft(k))).toBe(false);
  expect(deliveredCopy({...actual,handoff:{...actual.handoff!,messageId:"unrelated"}},kept)).toBe(true);
});

test("C01/C02 · 持久空稿须先确认，重开重放不能覆盖后续编辑或已发送内容",async()=>{
  const [placed]=await stageDeliveries(scope,source,[target()],checked);
  const k=key+":"+placed!.roomId+":draft";
  const blank=writeDraft(k,readDraft(k),"","p",true);
  const preview=target();
  const restore=await askRestore(preview);
  expect(readDraft(k)).toEqual(blank);
  const edited=writeDraft(k,blank,"刚刚输入的内容","p");
  await expect(stageDeliveries(scope,source,[preview],checked,restore)).rejects.toThrow();
  expect(readDraft(k)).toEqual(edited);
  writeDraft(k,edited,"","p");
  const approved=await askRestore(preview);
  await stageDeliveries(scope,source,[preview],checked,approved);
  expect(readDraft(k).saved).not.toBeNull();
  expect(readDraft(k).text).toBe("摘录 · 两行同步预览");
  writeDraft(k,readDraft(k),"","p");
  const previous=await askRestore(preview);
  const book=readBook(key);
  const reserved=reserveSend(key,book.rooms[0]!,"thread","sent","p");
  writeBook(key,book,editRoom(book,reserved));
  await expect(stageDeliveries(scope,source,[preview],checked,previous)).rejects.toThrow(/更新/u);
  expect(readDraft(k).text).toBe("");
  expect((await stageDeliveries(scope,source,[preview],checked))[0]?.reused).toBe(true);
  expect(readDraft(k).text).toBe("");
});

test("C03 · 已存在的交接不能借新的实例预览复用或覆盖原稿",async()=>{
  await stageDeliveries(scope,source,[target()],checked);
  await expect(stageDeliveries(scope,source,[target("ze","q")],checked)).rejects.toThrow(/实例/u);
  expect(draft("ze").instanceId).toBe("p");
});

test("C03 · 两个收件人独立编辑，摘要不带其他内容、私有字段、模型、线程或记忆",async()=>{
  const first=target("ze","studio-a","先检查字号");
  const second=target("chen","studio-b","只看窄屏");
  const input={...first.fields,privateHistory:"private-history",permissions:"write-all",soul:"secret"};
  first.fields=input;
  second.fields.revision=3;
  await stageDeliveries(scope,source,[first,second],checked);
  expect(draft("ze")).toEqual({text:"摘录 · 先检查字号",instanceId:"studio-a",saved:null});
  expect(draft("chen")).toEqual({text:"摘录 · 只看窄屏",instanceId:"studio-b",saved:null});
  const chen=readBook(roomKey(scope,"chen")).rooms[0]!;
  expect(chen.handoff?.revision).toBe(3);
  expect(chen.memory).toBe(false);
  const bad=roomKey({...scope,projectId:"else"},"ze");
  local.set(bad,local.get(key)!);
  expect(()=>readBook(bad)).toThrow();
});

test("C03 · 严格只读审查仅存草稿，底层拒绝预留发送",async()=>{
  const review=target();
  review.fields=fieldsFor("review","检查标题");
  review.kind="review";
  review.fields.checks="滚动";
  expect(material("review",review.fields)).toContain("检查项 · 滚动");
  await stageDeliveries(scope,source,[review],checked);
  const room=readBook(key).rooms[0]!;
  expect(room.handoff?.strict).toBe(true);
  expect(()=>reserveSend(key,room,"thread","request","p")).toThrow(/只读/u);
});

test("C06 · 没有任务库时也能本地交接；来源已过期时不写任何内容",async()=>{
  const preview=target();
  await expect(stageDeliveries(scope,source,[preview],()=>{throw Error("旧版本")})).rejects.toThrow(/旧版本/u);
  expect(local.size+session.size).toBe(0);
  const report=target("bot","p","字号已完成");
  report.kind="report";
  report.fields.request="等待回归";
  await stageDeliveries(scope,source,[report],checked);
  expect(draft("bot").text).toBe("已完成 · 字号已完成\n\n当前阻塞 · 等待回归");
  expect(readBook(roomKey(scope,"bot")).rooms[0]!.thread).toBeNull();
});
