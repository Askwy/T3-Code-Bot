import * as Option from "effect/Option";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { discuss, discussionKey, observeDiscussion, type DiscussionInput } from "./discussion";
import type { BotThreadScope } from "./host";

const api=vi.hoisted(()=>({
  command:vi.fn(), verify:vi.fn(), lookup:vi.fn(), listener:vi.fn(), release:vi.fn(),
  archive:vi.fn(), vault:vi.fn()
}));
vi.mock("@t3tools/client-runtime/state/runtime",()=>({runAtomCommand:api.command}));
vi.mock("../lib/utils",()=>({newThreadId:()=>"fresh",newMessageId:()=>"question"}));
vi.mock("../rpc/atomRegistry",()=>({appAtomRegistry:{get:api.lookup,subscribe:api.listener}}));
vi.mock("../state/server",()=>({providersIgnoringCheckedAtAtom:()=>"catalog"}));
vi.mock("../state/threads",()=>({
  environmentThreadDetails:{stateAtom:()=>"detail"},startComposerTurn:"post",threadEnvironment:{interruptTurn:"stop"},
}));
vi.mock("./storage",()=>({loadVault:api.vault}));
vi.mock("./archive",()=>({verifyArchive:api.archive}));
vi.mock("./host",()=>({
  verified:api.verify, botSelection:(_:unknown,model:unknown)=>model,
  validBotTarget:(scope:BotThreadScope,thread:{id:string})=>thread.id===scope.threadId,
}));
const place={environmentId:"e",projectId:"a",root:"/project",project:"样例",mainThreadId:"owner"};
const model={instanceId:"studio",model:"base"};
const operationId="3c3a6903-0691-46e8-84c0-495767a5e2a7";
const scope={...place,roleId:"lan",roomId:operationId,threadId:"fresh",binding:{key:"key",threadId:"fresh",
  instanceId:"studio",firstMessageId:"question",latestMessageId:"question",roomId:operationId}};
const turn=(type:string,text:string,source="fresh",run="run")=>({
  visibility:"local",sourceThreadId:source,item:{type,threadId:"fresh",runId:run,
    messageId:type==="user_message"?"question":"response",text,status:"completed",streaming:false,attachments:[]},
});
const projection=(status:string)=>({
  thread:{id:"fresh",modelSelection:model},
  runs:[{ordinal:1,id:"run",activeAttemptId:"attempt",providerInstanceId:"studio",threadId:"fresh",userMessageId:"question",modelSelection:model,status}],
  attempts:[{id:"attempt",runId:"run",providerInstanceId:"studio",providerTurnId:"provider-turn"}],
  providerTurns:[{id:"provider-turn",runAttemptId:"attempt",model:undefined as string|undefined}],
  visibleTurnItems:[turn("user_message","只选这句"),turn("assistant_message","正确回答"),
    turn("assistant_message","其他会话","other"),turn("assistant_message","其他回合","fresh","other"),
    turn("reasoning","不应显示"),{...turn("assistant_message","其他来源"),visibility:"inherited"}],
  messages:[],
});
const values=new Map<string,string>();
let signal:AbortController,send:DiscussionInput;
let notify:()=>void;
let state="completed";
let active:string|null;
beforeEach(()=>{
  values.clear();vi.clearAllMocks();
  state="completed";active=null;
  signal=new AbortController();
  send={place,roleId:"lan",model,text:"只选这句",operationId,signal:signal.signal,readOnly:false,expectedRevision:"v1"};
  api.vault.mockReturnValue({roles:[{id:"lan",name:"小岚",soul:"私人资料"}],revision:"v1"});
  api.lookup.mockImplementation(key=>key==="catalog" ? [{instanceId:"studio",models:[{slug:"base"}]}] :
    {status:"live",data:Option.some(projection(state)),error:Option.none()});
  api.listener.mockImplementation((_atom,listen)=>{notify=listen;listen();return api.release});
  api.verify.mockImplementation((s:BotThreadScope)=>s.threadId?{busy:!!active,pending:false,sh:{source:{activeRunId:active}}}:null);
  api.command.mockResolvedValue({_tag:"Success"});
  vi.stubGlobal("navigator",{locks:{request:(_key:string,_options:unknown,fn:(lock:object)=>unknown)=>fn({})}});
  vi.stubGlobal("localStorage",{getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>values.set(key,value)});
});
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers()});

it("C03 监督模式必须逐次同意，只提交审核过的文本，独立线程不带任何原始历史",async()=>{
  await expect(discuss({...send,readOnly:true})).rejects.toMatchObject({code:"NOT_SENT"});
  const noConsent={...send}; delete noConsent.readOnly;
  await expect(discuss(noConsent)).rejects.toMatchObject({code:"NOT_SENT"});
  expect(api.command).not.toHaveBeenCalled();
  expect(await discuss(send)).toBe("正确回答");
  const request=api.command.mock.calls[0]![2].input;
  expect(request.message.text).toBe("只选这句");
  expect(request.runtimeMode).toBe("approval-required");
  expect(request.bootstrap.createThread.projectId).toBe("a");
  expect(request.resendAfterSocketLoss).toBe(false);
  expect(JSON.stringify(request)).not.toContain("私人资料");
  expect(values.get(discussionKey(place,operationId))).not.toMatch(/正确回答|只选这句|私人资料/);
  expect(api.release).toHaveBeenCalledTimes(1);
  await expect(discuss(send)).rejects.toMatchObject({code:"UNKNOWN"});
  expect(api.command).toHaveBeenCalledTimes(1);
});
it("C02 丢回执的操作禁止跨窗口重复发送，未知结果不等于失败",async()=>{
  api.command.mockResolvedValue({_tag:"Failure"});state="running";active="run";
  await expect(discuss(send)).rejects.toMatchObject({code:"UNKNOWN"});
  await expect(discuss(send)).rejects.toMatchObject({code:"UNKNOWN"});
  expect(api.command).toHaveBeenCalledTimes(1);
});
it("C05 只中断与本次投递匹配的活动回合，得到实际停止状态才算已停",async()=>{
  active="run";state="running";
  const outcome=discuss(send);
  await vi.waitFor(()=>expect(api.listener).toHaveBeenCalled());
  signal.abort();notify();
  await vi.waitFor(()=>expect(api.command).toHaveBeenCalledTimes(2));
  expect(api.command.mock.calls[1]![2].input).toEqual({threadId:"fresh",runId:"run"});
  active=null;state="interrupted";notify();
  await expect(outcome).rejects.toMatchObject({code:"STOPPED"});
});
it("C05 后续回合不能代替目标回合被停止，超时仅提示核实",async()=>{
  vi.useFakeTimers();
  active="another";state="running";
  const pending=expect(discuss(send)).rejects.toMatchObject({code:"UNKNOWN"});
  await vi.advanceTimersByTimeAsync(30);
  signal.abort();
  await vi.advanceTimersByTimeAsync(13000);
  await pending;
  expect(api.command).toHaveBeenCalledTimes(1);
});
it("C03 已过期的档案、错误项目、未确认身份不能触发调度",async()=>{
  await expect(discuss({...send,expectedRevision:"v0"})).rejects.toMatchObject({code:"NOT_SENT"});
  await expect(discuss({...send,roleId:"missing"})).rejects.toMatchObject({code:"NOT_SENT"});
  api.verify.mockImplementation(()=>{throw Error("project changed")});
  await expect(discuss(send)).rejects.toMatchObject({code:"NOT_SENT"});
  expect(api.command).not.toHaveBeenCalled();
});
it("C03 核对原始消息和回合归属，排除其他发言人的回答",()=>{
  const wrong=projection("completed");
  wrong.runs[0]!.userMessageId="mismatched";
  expect(observeDiscussion(scope,wrong as unknown as Parameters<typeof observeDiscussion>[1])).toBeNull();
});

it("自动群聊等候本机档案返回期间失去会议写入权，不能再提交原生回合", async()=>{
  let allowed=true;
  api.archive.mockImplementationOnce(async()=>{allowed=false});
  await expect(discuss({...send,canSend:()=>allowed})).rejects.toMatchObject({code:"NOT_SENT"});
  expect(api.command).not.toHaveBeenCalled();
  expect(values.size).toBe(0);
});

it.each(["追加输入","仅消息列表追加","替换原文","提供方模型变化","模型参数变化","服务商改派","多次执行中改派",
  "执行模式变化","过程说明","部分回答","异步通知"])(
  "原生对话出现%s时不向会议转交结果",async change=>{
    const data=projection("completed");
    const first=data.visibleTurnItems[0]!.item,reply=data.visibleTurnItems[1]!.item;
    if(change==="追加输入")data.visibleTurnItems.push(turn("user_message","另一个窗口的资料"));
    if(change==="仅消息列表追加")Object.assign(data,{messages:[{id:"extra",threadId:"fresh",runId:"run",role:"user",text:"会外输入"}]});
    if(change==="替换原文")first.text="改写后";
    if(change==="提供方模型变化")data.runs[0]!.modelSelection={...model,model:"unapproved"};
    if(change==="模型参数变化")data.runs[0]!.modelSelection=Object.assign({...model},{options:[{id:"quality",value:"high"}]});
    if(change==="服务商改派")data.providerTurns[0]!.model="different";
    if(change==="多次执行中改派")data.providerTurns.push({runAttemptId:"attempt",id:"additional",model:"another"});
    if(change==="执行模式变化")Object.assign(data.attempts[0]!,{startedModes:{runtimeMode:"full-access"}});
    if(change==="过程说明")Object.assign(reply,{phase:"commentary"});
    if(change==="部分回答")Object.assign(reply,{phase:"partial_answer"});
    if(change==="异步通知")Object.assign(reply,{delivery:"async"});
    api.lookup.mockImplementation(key=>key==="catalog"?[{instanceId:"studio",models:[{slug:"base"}]}]:
      {status:"live",data:Option.some(data),error:Option.none()});
    await expect(discuss(send)).rejects.toMatchObject({code:"UNKNOWN"});
    expect(JSON.parse(values.get(discussionKey(place,operationId))!).state).toBe("unknown");
    expect(api.command).toHaveBeenCalledTimes(1);
  });
it("只交付首轮本地正式回答，后到的过程与通知不替代它",()=>{
  const data=projection("completed");
  Object.assign(data.visibleTurnItems[1]!.item,{phase:"final_answer"});
  for(const extra of [{phase:"commentary"},{phase:"partial_answer"},{delivery:"async"},{}]){
    const line=turn("assistant_message","其他文本");Object.assign(line.item,extra);
    data.visibleTurnItems.push(line);
  }
  expect(observeDiscussion(scope,data as unknown as Parameters<typeof observeDiscussion>[1],send)?.answer).toBe("正确回答");
});
it("紧凑回执仅从同一回合的原消息还原正文",()=>{
  const data=projection("completed");
  for(const {item} of data.visibleTurnItems.slice(0,2))Object.assign(item,{text:"",textOmitted:true});
  Object.assign(data,{messages:[
    {id:"question",threadId:"fresh",runId:"run",role:"user",text:send.text,attachments:[]},
    {id:"response",threadId:"fresh",runId:"other",role:"assistant",text:"其他回合"},
    {id:"response",threadId:"fresh",runId:"run",role:"assistant",text:"原文",streaming:false},
  ]});
  expect(observeDiscussion(scope,data as unknown as Parameters<typeof observeDiscussion>[1],send)?.answer).toBe("原文");
});

it("只核对当前执行及本轮发言对应的服务商记录，兼容未上报型号的回执",()=>{
  const data=projection("completed");
  const observe=()=>observeDiscussion(scope,data as unknown as Parameters<typeof observeDiscussion>[1],send);
  data.providerTurns.push({id:"unrelated",runAttemptId:"different",model:"other"});
  expect(observe()?.answer).toBe("正确回答");
  data.providerTurns[0]!.model="base";
  expect(observe()?.answer).toBe("正确回答");
  Object.assign(data.visibleTurnItems[1]!.item,{providerTurnId:"unrelated"});
  expect(observe).toThrow(/待核实/);
});
