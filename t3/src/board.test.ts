import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { attemptLabel, boardEvents, boardKey, emptyBoard, parseSnapshot, updateBoard, verdict,
  type BoardTask, type NativeAlert } from "./boardState";

const place={environmentId:"desk",projectId:"player",root:"D:\\Player"};
const key=boardKey(place);
const storeId="1".repeat(64);
const ledgerId="3".repeat(64);
const draft={id:"a".repeat(32),title:"字幕调整",detail:"拖动时预览字号",source:"小岚"};
const task:BoardTask={id:"t1",title:"预览",state:"active",updated:12,
  attempts:[{id:"a1",state:"succeeded",updated:10}]};

test("W04 · 用量缺失保持未知，非法金额及可验收标记无法通过解析",()=>{
  const usage={calls:1,unknown:1,tokens:null,costUsd:null};
  const snapshot=(row:unknown)=>parseSnapshot({storeId,ledgerId,updated:12,tasks:[row]});
  assert.equal(snapshot({...task,usage}).tasks[0]?.usage?.costUsd,null);
  assert.throws(()=>snapshot({...task,ready:1}));
  assert.throws(()=>snapshot({...task,usage:{...usage,costUsd:-1}}));
  assert.throws(()=>snapshot({...task,roleUsage:[{role:"implement"}]}));
});

test("C02 · 同一草案不能重复登记，丢回执恢复后仍保持原编号与内容",()=>{
  const edit={op:"reserve" as const,draft,expected:null,storeId,ledgerId};
  const reserved=updateBoard(emptyBoard(key),edit);
  assert.equal(reserved.drafts[0]?.pending,true);
  assert.throws(()=>updateBoard(reserved,edit));
  assert.throws(()=>updateBoard(reserved,{op:"drop",id:draft.id,expected:reserved.drafts[0]!.revision}));
  const ack={op:"ack" as const,id:draft.id,task:"task-1",storeId,ledgerId};
  assert.throws(()=>updateBoard(reserved,{...ack,ledgerId:"4".repeat(64)}));
  assert.throws(()=>updateBoard(reserved,{...ack,storeId:"2".repeat(64)}));
  const done=updateBoard(reserved,ack);
  assert.equal(done.drafts.length,0);
  assert.equal(updateBoard(done,ack),done);
  assert.throws(()=>updateBoard(done,{...ack,task:"task-2"}));
  assert.throws(()=>updateBoard(done,edit));
  assert.deepEqual(done.receipts,[{id:draft.id,task:"task-1",storeId,ledgerId}]);
  assert.ok(!JSON.stringify(done).includes(draft.detail));
});

test("C04 · 执行成功与验收分开；旧版检查结果不能使新成果变为已核验",()=>{
  assert.equal(verdict(task),"pending");
  const failed:BoardTask={...task,acceptance:"failed",artifact:"A"};
  const updated:BoardTask={...failed,artifact:"B",acceptance:"pending",state:"completed",
    evidence:["旧版本，不适用于当前成果 · 未通过"]};
  assert.equal(verdict(failed),"failed");
  assert.equal(verdict(updated),"pending");
  assert.equal(verdict({...task,acceptance:"verified"}),"pending");
  assert.equal(verdict({...task,artifact:"A",acceptance:"verified"}),"pending");
  assert.deepEqual(boardEvents([failed],[]).map(e=>e.kind),["failure"]);
  assert.deepEqual(boardEvents([updated],[]).map(e=>e.kind),["unknown"]);
  assert.deepEqual(boardEvents([{...updated,acceptance:"gap"}],[]).map(e=>e.detail),["存在已接受缺口"]);
  assert.deepEqual(boardEvents([{...updated,acceptance:"verified"}],[]).map(e=>e.kind),["delivered"]);
});

test("C06 · 各环境、项目与工作区隔离，其他窗口的旧修改不能覆盖草案",()=>{
  assert.equal(key,boardKey({...place,root:"d:/player/"}));
  for(const change of [{environmentId:"other"},{projectId:"other"},{root:"D:\\Else"}])
    assert.notEqual(key,boardKey({...place,...change}));
  const save={op:"save" as const,draft,expected:null};
  const data=updateBoard(emptyBoard(key),save);
  assert.throws(()=>updateBoard(data,save));
  assert.throws(()=>updateBoard(data,{...save,expected:"previous"}));
  const next=updateBoard(data,{...save,expected:data.drafts[0]!.revision,draft:{...draft,detail:"新版本"}});
  assert.equal(next.drafts[0]?.detail,"新版本");
  assert.equal(data.drafts[0]?.detail,draft.detail);
  assert.throws(()=>updateBoard(emptyBoard(key),{...save,draft:{...draft,title:" "}}));
  assert.deepEqual(parseSnapshot({storeId,ledgerId,updated:11,tasks:[task]}).tasks,[task]);
  assert.equal(parseSnapshot({storeId,ledgerId:null,updated:11,tasks:[]}).ledgerId,null);
  assert.throws(()=>parseSnapshot({updated:11,tasks:[task]}));
  assert.throws(()=>parseSnapshot({storeId,ledgerId,updated:11,tasks:[task,task]}));
  assert.throws(()=>parseSnapshot({storeId,ledgerId,updated:11,tasks:[{...task,acceptance:"ok"}]}));
  assert.throws(()=>parseSnapshot({storeId,ledgerId,updated:11,tasks:[{...task,attempts:[null]}]}));
});

test("C07 · 重复提醒只保留最近一条，已读不触碰原审批或任何尝试状态",()=>{
  const approval:NativeAlert={id:"same",title:"请核对",kind:"approval",detail:"未审批",updated:5};
  const item={...task,id:"same",attempts:[{id:"a",state:"failed"},{id:"b",state:"failed"}]};
  const alerts=boardEvents([item],[approval,{...approval,updated:10},approval,{...approval,kind:"question"}]);
  assert.equal(alerts.length,4);
  const event=alerts.find(e=>e.kind==="approval")!;
  assert.equal(event.updated,10);
  assert.equal(event.channel,"native");
  const data=updateBoard(emptyBoard(key),{op:"read",keys:[event.key,event.key]});
  assert.deepEqual(data.read,[event.key]);
  assert.equal(approval.detail,"未审批");
  assert.deepEqual(item.attempts.map(a=>a.state),["failed","failed"]);
});

test("C02/C03 · 私人路径、连接码或超长内容不进入跨窗口存储和登记队列",()=>{
  const data=emptyBoard(key);
  for(const detail of ["C:\\Users\\example\\test","42124."+"a".repeat(64),"a".repeat(2001),"授权码：example"]){
    for(const op of ["save","reserve"] as const)
      assert.throws(()=>updateBoard(data,{op,draft:{...draft,detail},expected:null,storeId,ledgerId}));
  }
  assert.deepEqual(data,emptyBoard(key));
});

test("C07 · 同任务的新问题或另一库同编号事件不继承已读",()=>{
  const event=(decisionId:string,source=storeId)=>boardEvents([{...task,state:"waiting",decisionId}],[],source)[0]!.key;
  const saved=updateBoard(emptyBoard(key),{op:"read",keys:[event("first")]});
  assert.ok(saved.read.includes(event("first")));
  assert.ok(!saved.read.includes(event("second")));
  assert.ok(!saved.read.includes(event("first","2".repeat(64))));
});

test("1.5.2 · 整合待核实和停止请求不能展示为交付或停止成功",()=>{
  const pending={...task,state:"completed",artifact:"v2",acceptance:"verified",integration:"pending",
    attempts:[{id:"a",state:"running",stopPending:true}]} as const;
  const parse=(row:unknown)=>parseSnapshot({storeId,ledgerId,updated:123,tasks:[row]}).tasks[0]!;
  assert.equal(verdict(parse(pending)),"pending");
  assert.equal(attemptLabel(parse(pending).attempts![0]!),"已请求停止");
  assert.equal(verdict(parse({...pending,integration:"verified",attempts:[]})),"verified");
  assert.throws(()=>parse({...pending,integration:"merged"}));
  assert.throws(()=>parse({...pending,attempts:[{id:"a",state:"running",stopPending:1}]}));
});

test("1.5.2 · 接受缺口与验证通过分别显示",()=>{
  assert.equal(verdict({...task,state:"completed",artifact:"A",integration:"gap",acceptance:"gap"}),"gap");
  assert.equal(verdict({...task,state:"completed",artifact:"A",integration:"gap",acceptance:"verified"}),"pending");
});
