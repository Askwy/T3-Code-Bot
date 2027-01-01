import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import type { BoardTask } from "./boardState";
import { dailyReport, filterRows, portfolioRows, usageText, type PortfolioProject } from "./portfolio";

const now=new Date(2026,11,26,10).getTime();
const start=new Date(2026,11,26).getTime();
const task=(id:string,fields:Partial<BoardTask>={}):BoardTask=>({id,title:id,updated:now,state:"active",...fields});
const project=(key:string,tasks:BoardTask[],offline=false):PortfolioProject=>({
  key,name:"同名项目",loading:false,offline,snapshot:{updated:now,storeId:"a".repeat(64),ledgerId:null,tasks},
});

test("W05 · 仅对明确的待答问题、阻塞和当前版本的可验收状态提级",()=>{
  const tasks=[
    task("已执行",{artifact:"a",attempts:[{id:"x",state:"succeeded"}]}),
    task("无版本",{ready:true}),
    task("未核实",{artifact:"a",ready:true,attempts:[{id:"x",state:"unknown"}]}),
    task("问题已过期",{state:"waiting",blocker:"由主控重新提问"}),
    task("可验收",{artifact:"v2",ready:true}),
    task("请决定",{state:"waiting",blocker:"确认范围",decisionId:"decision"}),
    task("无效交付",{state:"completed",acceptance:"verified"}),
    task("失败",{artifact:"v2",acceptance:"failed",ready:true}),
    task("已取消",{state:"cancelled",blocker:"历史阻塞"}),
  ];
  const rows=portfolioRows([project("a",tasks)]);
  assert.deepEqual(rows.slice(0,4).map(r=>r.task.title),["请决定","问题已过期","失败","可验收"]);
  assert.deepEqual(filterRows(rows,"","可验收").map(r=>r.task.title),["可验收"]);
  assert.deepEqual(filterRows(rows,"","待核实").map(r=>r.task.title),["未核实","无效交付"]);
  assert.equal(tasks[0]?.title,"已执行");
});

test("W05 · 同名、同任务编号不混合，失联和撤权后不再进入搜索、日报或证据",()=>{
  const a=project("a",[task("t",{title:"撤回项",owner:"Ali",evidence:["撤回证据"]})]);
  const b=project("b",[task("t",{title:"离线项",evidence:["旧记录"]})],true);
  const c=project("c",[task("t",{title:"在线项",step:"检查文件"})]);
  const all=portfolioRows([a,b,c]);
  assert.equal(filterRows(all,"同名项目","全部").length,2);
  assert.equal(filterRows(all," aLI ","全部")[0]?.project.key,"a");
  assert.equal(filterRows(all,"检查文件","进行中")[0]?.project.key,"c");
  const remaining=portfolioRows([b,c]);
  for(const term of ["撤回项","离线项"])assert.equal(filterRows(remaining,term,"全部").length,0);
  const report=JSON.stringify(dailyReport(remaining,now));
  assert.match(report,/在线项/u);
  assert.doesNotMatch(report,/撤回项|撤回证据|离线项|旧记录/u);
});

test("日报按本机日界区分更新和交付，保留此前未解决的风险与决定",()=>{
  const rows=portfolioRows([project("a",[
    task("旧交付",{state:"completed",artifact:"a",acceptance:"verified",updated:start-1}),
    task("带缺口交付",{state:"completed",artifact:"b",acceptance:"gap",updated:start}),
    task("旧版依据",{state:"completed",artifact:"c",acceptance:"pending",evidence:["旧版本"]}),
    task("新执行",{updated:start-1,attempts:[{id:"x",state:"running",updated:now}]}),
    task("旧阻塞",{updated:start-1,blocker:"等待资源"}),
    task("旧决定",{updated:start-1,state:"waiting",decisionId:"d"}),
    task("次日",{updated:new Date(2026,11,27).getTime()}),
  ])]);
  const sections=dailyReport(rows,now);
  assert.deepEqual(sections.map(s=>s.rows.map(r=>r.task.title).sort()),[
    ["带缺口交付"],["旧版依据","新执行"].sort(),["旧阻塞","带缺口交付","旧版依据"].sort(),["旧决定"],
  ]);
});

test("用量只显示实报，费用和 Token 缺失时保留未知",()=>{
  assert.equal(usageText(task("t")),"用量未提供");
  const usage={calls:3,unknown:1,tokens:null,costUsd:null};
  assert.equal(usageText(task("t",{usage})),"调用 3 次 · 待核实 1 次 · Token 未提供 · 费用未知");
  assert.equal(usageText(task("t",{usage:{...usage,unknown:0,tokens:0,costUsd:0}})),"调用 3 次 · 0 Token · US$0");
});

test("1.5.2 · 待核实和冲突优先于旧验收结果",()=>{
  const items=portfolioRows([project("x",[
    task("已合入",{integration:"retest",ready:true,artifact:"a"}),
    task("失去关联",{integration:"changed",ready:true,artifact:"b"}),
    task("待核实",{integration:"pending",state:"completed",acceptance:"verified",artifact:"c"}),
    task("完成复验",{integration:"verified",ready:true,artifact:"d"}),
  ])]);
  assert.deepEqual(filterRows(items,"","可验收").map(r=>r.task.title),["完成复验"]);
  assert.equal(filterRows(items,"","已交付").length,0);
  assert.equal(filterRows(items,"","待核实")[0]?.task.title,"待核实");
  assert.equal(filterRows(items,"","被阻塞")[0]?.task.title,"失去关联");
});
