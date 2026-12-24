import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { checkDraft, composeSummary, readDraft, writeDraft } from "./recovery";
import { confirmSend, editRoom, newRoom, readBook, reserveSend, roomKey, writeBook } from "./rooms";

const scope={environmentId:"local",projectId:"player",root:"/demo"};
const key=roomKey(scope,"lan");
const draftKey=key+":first:draft";
const stored=new Map<string,string>(), temporary=new Map<string,string>();

function store(map:Map<string,string>){
  return {
    getItem:(name:string)=>map.get(name) ?? null,
    setItem:(name:string,value:string)=>map.set(name,value),
    removeItem:(name:string)=>map.delete(name),
  };
}

beforeEach(()=>{
  stored.clear();
  temporary.clear();
  vi.stubGlobal("localStorage",store(stored));
  vi.stubGlobal("sessionStorage",store(temporary));
});
afterEach(()=>vi.unstubAllGlobals());

test("首发与后续操作先保存，关闭或丢回执不能解锁发送",()=>{
  const empty=readBook(key);
  const first=reserveSend(key,empty.rooms[0]!,"thread-1","msg-1","provider");
  writeBook(key,empty,[first]);
  const opened=readBook(key);
  const pending=opened.rooms[0]!;
  expect(pending.binding?.firstMessageId).toBe("msg-1");
  expect(()=>reserveSend(key,pending,"thread-1","msg-2","provider")).toThrow();
  expect(()=>confirmSend(pending,"other","msg-1")).toThrow();
  expect(()=>confirmSend(pending,pending.pendingSend!.operationId,"msg-2")).toThrow();
  const confirmed=confirmSend(pending,pending.pendingSend!.operationId,"msg-1");
  const book=writeBook(key,opened,editRoom(opened,confirmed));
  expect(()=>writeBook(key,opened,[first])).toThrow();
  expect(()=>reserveSend(key,confirmed,"thread-1","msg-2","other-provider")).toThrow();
  expect(()=>reserveSend(key,confirmed,"thread-2","msg-2","provider")).toThrow();
  const next=reserveSend(key,confirmed,"thread-1","msg-2","provider");
  writeBook(key,book,[next]);
  const restored=readBook(key).rooms[0]!;
  expect(restored.binding?.firstMessageId).toBe("msg-1");
  expect(restored.pendingSend?.messageId).toBe("msg-2");
  expect(()=>confirmSend(restored,pending.pendingSend!.operationId,"msg-2")).toThrow();
  expect(()=>reserveSend(key,restored,"thread-1","msg-3","provider")).toThrow();
});

test("迁移保留旧索引但不得凭旧标题绑定，复制后的记录不跨角色或项目复用",()=>{
  const blank=readBook(key);
  const legacy={...blank.rooms[0]!,label:"[bot:lan] 演示",thread:"thread"};
  const original=writeBook(key,blank,[legacy]);
  expect(readBook(key).rooms[0]!.binding).toBeUndefined();
  expect(()=>reserveSend(key,legacy,"thread","id","provider")).toThrow();
  const room=reserveSend(key,newRoom("独立对话",null),"next-thread","msg","provider");
  writeBook(key,original,[room,legacy]);
  for (const target of [roomKey(scope,"ze"),roomKey({...scope,root:"/other"},"lan"),
      roomKey({...scope,environmentId:"remote"},"lan"),roomKey({...scope,projectId:"other"},"lan")]){
    stored.set(target,stored.get(key)!);
    expect(()=>readBook(target)).toThrow();
  }
});

test("默认仅保留临时草稿，勾选后可重开，关掉保留时清除本机副本",()=>{
  const temporaryDraft=writeDraft(draftKey,readDraft(draftKey),"这次的草稿","A");
  expect(stored.size).toBe(0);
  expect(readDraft(draftKey).text).toBe("这次的草稿");
  const kept=writeDraft(draftKey,temporaryDraft,temporaryDraft.text,"A",true);
  expect(temporary.size).toBe(0);
  expect(readDraft(draftKey)).toEqual(kept);
  expect(readDraft(roomKey(scope,"ze")+":first:draft").text).toBe("");
  expect(readDraft(key+":other:draft").text).toBe("");
  const updated=writeDraft(draftKey,kept,"修改草稿","B");
  expect(updated.instanceId).toBe("A");
  expect(()=>checkDraft(draftKey,kept)).toThrow();
  expect(()=>writeDraft(draftKey,kept,"过期","A")).toThrow();
  writeDraft(draftKey,updated,updated.text,"A",false);
  expect(stored.size).toBe(0);
  temporary.clear();
  expect(readDraft(draftKey).text).toBe("");
});

test("接续摘要只包含用户填入的非空条目，不带隐藏的角色资料或授权",()=>{
  const entries=new FormData();
  entries.append("目标"," 播放器 ");
  entries.append("已完成","  ");
  entries.append("未完成","预览");
  entries.append("target","other");
  entries.append("authorization","ignored");
  expect(composeSummary(entries)).toBe("目标 · 播放器\n未完成 · 预览");
});
