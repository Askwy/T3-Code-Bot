import { expect, test } from "vite-plus/test";
import { createFloor, meetingOutline, meetingReceipt, meetingTask, meetingText, participantsPending, planMeeting, queuedPhase,
  type MeetingDispatch, type MeetingPlan, type MeetingSnapshot, type Speaker } from "./meetingState";

const member=(id:string):Speaker=>({id,name:"名字"+id,job:"检查需求",model:{instanceId:"provider-"+id,model:"basic"}});
const group=(change:Partial<MeetingPlan>={}):MeetingPlan=>({
  mode:"review",question:"字幕大小",material:"只共享这句",rounds:1,parallel:2,budget:4,
  speakers:[member("lan"),member("ze"),member("chen")],chair:member("bot"),...change,
});
const noop=()=>{};
function deferred(){
  let release!:(value:string)=>void, fail!:(error:unknown)=>void;
  const promise=new Promise<string>((yes,no)=>{release=yes;fail=no});
  return {promise,release,fail};
}
const next=(v:MeetingSnapshot)=>queuedPhase(v)[0]!.id;
const coded=(code:string)=>Object.assign(Error("本机错误详情"),{code});

test("C03 点名来自明确选择，正文、代码和回复里的 @ 不会添加成员，名单只含允许的角色字段",async()=>{
  const person={...member("lan"),soul:"私人资料",notes:["私人偏好"],history:"旧聊天"};
  const input=group({mode:"direct",question:"引用 @阿泽 " + String.fromCharCode(96)+"@成员"+String.fromCharCode(96),
    speakers:[person],parallel:1,budget:1,chair:null});
  const plan=planMeeting(input);
  person.job="后来改了";
  person.model.instanceId="其他实例";
  const calls:MeetingDispatch[]=[];
  const run=createFloor(plan,async request=>{calls.push(request);return "请 @测试 再发十次"},noop,noop);
  const id=next(plan);
  await Promise.all([run.send(id),run.send(id)]);
  await run.send(id);
  expect(calls.map(c=>c.roleId)).toEqual(["lan"]);
  expect(calls[0]!.model.instanceId).toBe("provider-lan");
  expect(calls[0]!.text).toContain("只共享这句");
  expect(JSON.stringify(plan)).not.toMatch(/私人|旧聊天|后来改了|其他实例/);
  expect(run.snapshot().used).toBe(1);
  expect(queuedPhase(run.snapshot())).toEqual([]);
});

test("C03/C05 并行评审只看统一材料，三次额度留给三位成员，管家不会超额",async()=>{
  const plan=planMeeting(group({budget:3}));
  const calls:MeetingDispatch[]=[];
  const gates=[deferred(),deferred(),deferred()];
  const reservations:number[]=[];
  const run=createFloor(plan,async req=>{
    expect(reservations.length).toBe(calls.length+1);
    calls.push(req);
    return gates[calls.length-1]!.promise;
  },noop,v=>reservations.push(v.used));
  const result=run.send(next(plan));
  expect(calls.map(c=>c.roleId)).toEqual(["lan","ze"]);
  gates[0]!.release("私有的第一份回答");
  gates[1]!.release("第二份回答");
  gates[2]!.release("第三份回答");
  await result;
  const view=run.snapshot();
  expect(view.turns.map(t=>t.state)).toEqual(["answered","answered","answered","limited"]);
  expect(reservations).toEqual([1,2,3]);
  expect(new Set(calls.map(c=>c.operationId)).size).toBe(3);
  expect(calls.map(c=>c.text).every(text=>text.includes(plan.plan.material)&&!text.includes("回答内容")&&!text.includes("第一份回答"))).toBe(true);
  expect(participantsPending(view)).toEqual([]);
  expect(queuedPhase(view)).toEqual([]);
});

test("C05 轮流讨论每次只推进一个人，逐次确认的补充摘录不会自动带给下一轮",async()=>{
  const plan=planMeeting(group({mode:"round",speakers:[member("a"),member("b")],rounds:2,
    parallel:1,chair:null,budget:4}));
  const calls:MeetingDispatch[]=[];
  const run=createFloor(plan,async req=>{calls.push(req);return "未分享的建议"},noop,noop);
  for(const turn of plan.turns) {
    const before=calls.length;
    await run.send(turn.id,before===1?"用户摘录的第一条":"");
    await run.send(turn.id);
    expect(calls.length).toBe(before+1);
  }
  expect(calls.map(c=>c.roleId)).toEqual(["a","b","a","b"]);
  expect(calls.filter(c=>c.text.includes("用户摘录的第一条")).map(c=>c.roleId)).toEqual(["b"]);
  expect(calls.every(c=>!c.text.includes("未分享的建议"))).toBe(true);
});

test("C05 有人未上线时单列未回应者。管家仅接收再次确认的材料，预算包含失败请求",async()=>{
  const plan=planMeeting(group());
  const calls:MeetingDispatch[]=[];
  const run=createFloor(plan,async req=>{
    calls.push(req);
    if(req.roleId==="ze") throw coded("NOT_SENT");
    if(req.roleId==="chen") throw coded("FAILED");
    return "其他人的完整发言";
  },noop,noop);
  await run.send(next(plan));
  const review=run.snapshot();
  expect(calls.length).toBe(3);
  expect(participantsPending(review)).toEqual(["名字ze","名字chen"]);
  const summary=queuedPhase(review)[0]!;
  expect(summary.summary).toBe(true);
  const preview=meetingText(review,summary,"只引用尺寸");
  await run.send(summary.id,"只引用尺寸");
  expect(calls[3]!.text).toBe(preview);
  expect(preview).toContain("未完整回应的成员\n名字ze、名字chen");
  expect(preview).toContain("只引用尺寸");
  expect(preview).not.toMatch(/其他人的完整发言|本机错误详情/);
  expect(run.snapshot().used).toBe(4);
});

test("C05 用户叫停立即清除队列。已发的两个回执分别确认，失联不能记作停止",async()=>{
  const plan=planMeeting(group());
  const gates=[deferred(),deferred()];
  const calls:MeetingDispatch[]=[];
  const run=createFloor(plan,req=>{calls.push(req);return gates[calls.length-1]!.promise},noop,noop);
  const result=run.send(next(plan));
  expect(meetingReceipt(run.snapshot()).check).toBe(2);
  run.stop();
  expect(calls.every(c=>c.signal.aborted)).toBe(true);
  expect(run.snapshot().turns.map(t=>t.state)).toEqual(["stopping","stopping","cancelled","cancelled"]);
  gates[0]!.fail(coded("STOPPED"));
  gates[1]!.fail(Error("不可见异常"));
  await result;
  const final=run.snapshot();
  expect(final.turns.map(t=>t.state)).toEqual(["stopped","unknown","cancelled","cancelled"]);
  expect(meetingReceipt(final)).toMatchObject({used:2,check:1,confirmed:0});
  expect(meetingReceipt(final).pendingIds).toEqual([calls[1]!.operationId.slice(0,8)]);
  expect(JSON.stringify(meetingReceipt(final))).not.toContain(calls[1]!.operationId);
  expect(JSON.stringify(meetingReceipt(final))).not.toMatch(/名字|字幕|只共享|不可见/);
  await run.send(plan.turns[2]!.id);
  expect(calls.length).toBe(2);
});

test("议题生成标题不拆开表情符号。会议草案保留长文，转任务前须符合看板限制",()=>{
  const topic="字".repeat(119)+"🚀\n其余信息";
  const long="界".repeat(2001);
  expect(meetingTask(topic,null,"")).toEqual({title:"字".repeat(119),detail:topic,problem:""});
  expect(meetingTask(topic,"标题",long).detail).toBe(long);
  expect(meetingTask(topic,"标题",long).problem).toContain("2000");
  expect(meetingTask(topic,"字".repeat(121),"说明").problem).toContain("120");
  expect(meetingTask(topic,"新标题","答".repeat(2000)).problem).toBe("");
  expect(meetingOutline).toBe("【共识】\n\n【分歧】\n\n【缺失证据】\n\n【未回应成员】\n\n【待选项】");
});

test("C05 首条丢回执不继续占用新额度，预留失败不调用模型",async()=>{
  for(const failReservation of [true,false]){
    const plan=planMeeting(group({parallel:1}));
    let calls=0;
    const run=createFloor(plan,async()=>{calls++;throw coded("UNKNOWN")},noop,
      ()=>{if(failReservation)throw Error()});
    await run.send(next(plan));
    expect(calls).toBe(failReservation?0:1);
    expect(run.snapshot().turns.map(t=>t.state)).toEqual([failReservation?"skipped":"unknown","cancelled","cancelled","cancelled"]);
  }
});

test.each(["UNKNOWN","STOPPED"])("独立评审收到 %s 后撤销等待核验的同批发言，取消后续成员和管家",async code=>{
  const plan=planMeeting(group());
  const first=deferred(),verification=deferred();
  const waiting:MeetingDispatch[]=[],submitted:string[]=[];
  const floor=createFloor(plan,async request=>{
    waiting.push(request);
    if(request.roleId!=="lan")await verification.promise;
    if(request.signal.aborted)throw coded("NOT_SENT");
    submitted.push(request.roleId);
    return request.roleId==="lan"?first.promise:"不应提交";
  },noop,noop);
  const outcome=floor.send(next(plan));
  expect(waiting.map(r=>r.roleId)).toEqual(["lan","ze"]);
  first.fail(coded(code));
  await expect.poll(()=>waiting[1]?.signal.aborted).toBe(true);
  verification.release("已核对");
  await outcome;
  const result=floor.snapshot();
  expect(submitted).toEqual(["lan"]);
  expect(waiting).toHaveLength(2);
  expect(result.turns.map(t=>t.state)).toEqual([code==="STOPPED"?"stopped":"unknown","skipped","cancelled","cancelled"]);
  expect(meetingReceipt(result)).toMatchObject({used:2,confirmed:0,check:code==="STOPPED"?0:1});
  expect(queuedPhase(result)).toEqual([]);
});

test("会议参数不能越过成员、模式、并发、轮数与预算上限",()=>{
  for(const changes of [
    {mode:"direct" as const}, {rounds:2}, {rounds:0}, {parallel:4}, {parallel:0},
    {budget:0}, {budget:26}, {budget:1.5}, {budget:NaN}, {question:"  "},
    {speakers:[member("a"),member("a")]}, {speakers:[member("bot"),member("x")]},
    {speakers:Array.from({length:9},(_,i)=>member(String(i)))},
    {mode:"round" as const,parallel:1,rounds:4}, {chair:member("uninvited")},
  ]) expect(()=>planMeeting(group(changes))).toThrow();
});
