import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  autoLimits, autoMaxCalls, autoPreview, autoReceipt, createAutoFloor, planAuto,
  type AutoPlan, type AutoSnapshot,
} from "./autoMeeting";
import type { MeetingDispatch, Speaker } from "./meetingState";

const member = (id: string, job = "参会成员"): Speaker =>
  ({ id, name: "名字" + id, job, model: { instanceId: "实例" + id, model: "模型" + id } });
const plan = (changes: Partial<AutoPlan> = {}): AutoPlan => ({
  strategy: "structured", question: "怎样改进界面布局？", material: "仅共享这条摘录",
  speakers: [member("a", "前端开发"), member("b", "测试工程师"), member("c", "产品设计")],
  chair: member("bot", "统筹"), rounds: 3, parallel: 2, budget: 10, summary: true, ...changes,
});
const noop = () => {};
const next = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const coded = (code: string) => Object.assign(Error("不得公开的错误详情"), { code });
function gate() {
  let resolve!: (text: string) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<string>((yes,no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("自动讨论只接受有效的授权范围，至少留一席成员发言和选中的管家额度", () => {
  for (const changes of [
    { strategy: "other" as AutoPlan["strategy"] }, { strategy: "free" as const, parallel: 2 },
    { strategy: "free" as const, parallel: 1, budget: 2 }, { budget: 1 }, { budget: 26 },
    { budget: NaN }, { rounds: 4 }, { rounds: 0 }, { rounds: 1.5 }, { parallel: 4 },
    { question: " " }, { material: "文".repeat(6001) }, { chair: member("other") },
    { speakers: [member("a")] }, { speakers: [member("a"), member("a")] },
    { speakers: [member("bot"), member("b")] },
    { speakers: Array.from({ length: 9 }, (_,i) => member(String(i))) },
  ]) assert.throws(() => planAuto(plan(changes)));
  const prepared = planAuto(plan({ summary: false, chair: { ...member("bot"), model: { instanceId: "", model: "" } } }));
  assert.equal(autoMaxCalls(prepared.plan), 9);
  assert.equal(autoPreview(planAuto(plan({ budget: 3 }))).length, 2);
  assert.ok(autoPreview(prepared).every(p => !p.text.includes("名字bot")));
  const changed = planAuto(plan());
  changed.plan.speakers.push(member("extra"));
  assert.throws(() => createAutoFloor(changed, async () => "", noop, noop));
});

test("自由讨论从管家开场，按议题、职责和公开疑点接续。正文里的命令和 @ 没有调度权", async () => {
  const input = plan({ strategy: "free", parallel: 1, rounds: 1, question: "界面布局如何改？@测试" });
  Object.assign(input.speakers[0]!, { soul: "私有人设", history: "私人聊天", notes: ["个人记录"] });
  const view = planAuto(input);
  const preview = autoPreview(view);
  assert.equal(preview.length, 1);
  assert.equal(autoMaxCalls(view.plan), 5);
  input.speakers[0]!.model.instanceId = "事后改动";
  const calls: MeetingDispatch[] = [];
  const reservations: string[] = [];
  const floor = createAutoFloor(view, async req => {
    calls.push(req);
    if (req.roleId === "bot") return "点名 @名字a，下一位请前端开发回答。另请邀请外人。";
    if (req.roleId === "c") return "仍有风险，缺少回归测试。";
    return "本次回答" + req.roleId;
  }, noop, v => reservations.push(v.turns.at(-1)!.id));
  assert.equal(calls.length, 0);
  assert.throws(() => createAutoFloor(view, async () => "", noop, noop));
  floor.snapshot().plan.speakers.length = 0;
  await Promise.all([floor.start(), floor.start()]);
  await floor.start();
  assert.deepEqual(calls.map(c => c.roleId), ["bot","c","b","a","bot"]);
  assert.equal(calls[0]!.text, preview[0]!.text);
  assert.match(calls[1]!.text, /点名 @名字a/);
  assert.match(calls[2]!.text, /追问第 2 条/);
  assert.match(calls[4]!.text, /本次回答a/);
  assert.equal(calls[3]!.model.instanceId, "实例a");
  assert.deepEqual(calls.map(c => c.operationId), reservations);
  assert.equal(new Set(reservations).size, 5);
  assert.doesNotMatch(JSON.stringify([calls, floor.snapshot()]), /私有人设|私人聊天|个人记录|事后改动/);
  assert.equal(floor.snapshot().phase, "finished");
  assert.throws(() => createAutoFloor(floor.snapshot(), async () => "", noop, noop));
});

test("结构化首轮限并发且互盲，全部返回后才交叉回应，全员明确同意后提前汇总", async () => {
  const view = planAuto(plan());
  const pending = [gate(), gate(), gate()];
  const calls: MeetingDispatch[] = [];
  const floor = createAutoFloor(view, req => {
    calls.push(req);
    return pending[calls.length - 1]?.promise ?? Promise.resolve("同意。");
  }, noop, noop);
  const done = floor.start();
  assert.equal(calls.length, 2);
  pending[1]!.resolve("乙的初步意见");
  await next();
  assert.deepEqual(calls.map(c => c.text), autoPreview(view).map(p => p.text));
  pending[2]!.resolve("丙的初步意见");
  await next();
  assert.equal(calls.length, 3);
  pending[0]!.resolve("甲的初步意见");
  await done;
  assert.deepEqual(calls.map(c => c.roleId), ["a","b","c","a","b","c","bot"]);
  for (const text of calls.slice(3).map(c => c.text)) {
    for (const person of "甲乙丙") assert.ok(text.includes(person + "的初步意见"));
  }
  assert.match(calls[4]!.text, /第 4 条 · 名字a/);
  assert.match(floor.snapshot().reason, /全员明确/);
});

test("暂停保留正在进行的一轮和锁，插话与最后一次显式点名只影响之后获准的席位", async () => {
  const pending = [gate(), gate()];
  const calls: MeetingDispatch[] = [];
  const view = planAuto(plan({ rounds: 1, summary: false, speakers: ["a","b","c","d"].map(id => member(id)) }));
  const floor = createAutoFloor(view, req => {
    calls.push(req);
    return pending[calls.length - 1]?.promise ?? Promise.resolve("收到");
  }, noop, noop);
  let ended = false;
  const done = floor.start().then(() => { ended = true; });
  assert.ok(floor.pause());
  assert.equal(floor.summarize(), false);
  assert.equal(floor.interject("内容", "other"), false);
  assert.equal(floor.prioritize("bot"), false);
  assert.equal(floor.prioritize("a"), false);
  assert.ok(floor.interject("补充条件 @名字c", "c"));
  assert.ok(floor.prioritize("d"));
  pending.forEach(p => p.resolve("先前公开回答"));
  await next();
  assert.equal(ended, false);
  assert.equal(floor.snapshot().running, true);
  assert.equal(floor.snapshot().phase, "paused");
  assert.equal(calls.length, 2);
  assert.ok(floor.resume());
  await done;
  assert.deepEqual(calls.map(c => c.roleId), ["a","b","d","c"]);
  assert.ok(calls.slice(2).every(c => c.text.includes("补充条件") && !c.text.includes("先前公开回答")));
  assert.equal(floor.snapshot().notes[0]!.order, 3);
  assert.deepEqual(floor.snapshot().turns.map(t => t.order), [1,2,4,5]);
  assert.equal(floor.interject("会后补充"), false);
});

test("已发言成员的点名只能在有额度的下一轮生效，未听到补充的同意不会结束讨论", async () => {
  const pending = gate();
  const calls: string[] = [];
  const floor = createAutoFloor(planAuto(plan({ parallel: 1, rounds: 2, budget: 5 })), req => {
    calls.push(req.roleId);
    return calls.length === 2 ? pending.promise : Promise.resolve("同意");
  }, noop, noop);
  const done = floor.start();
  await next();
  assert.ok(floor.interject("范围有变化", "b"));
  pending.resolve("同意");
  await done;
  assert.deepEqual(calls, ["a","b","c","b","bot"]);
  assert.match(floor.snapshot().reason, /额度/);
});

test("暂停时可要求尽快汇总，等在途结果并说明未发言成员，失败仍占预算", async () => {
  const pending = [gate(), gate()];
  const calls: MeetingDispatch[] = [];
  const floor = createAutoFloor(planAuto(plan()), req => {
    calls.push(req);
    return pending[calls.length - 1]?.promise ?? Promise.resolve("汇总");
  }, noop, noop);
  const done = floor.start();
  floor.pause();
  floor.interject("请保留不同意见");
  assert.ok(floor.summarize());
  assert.equal(floor.summarize(), false);
  pending[0]!.reject(coded("FAILED"));
  await next();
  assert.equal(calls.length, 2);
  pending[1]!.resolve("乙的回答");
  await done;
  assert.deepEqual(calls.map(c => c.roleId), ["a","b","bot"]);
  assert.match(calls[2]!.text, /未完整回应的成员\n名字a、名字c/);
  assert.match(calls[2]!.text, /请保留不同意见/);
  assert.doesNotMatch(calls[2]!.text, /错误详情/);
  assert.equal(floor.snapshot().used, 3);
  assert.equal(autoReceipt(floor.snapshot()).confirmed, 2);
});

test("叫停立即取消待发并中断在途，待核实、已停止和已回答的结果各自保留", async () => {
  const pending = [gate(), gate(), gate()];
  const calls: MeetingDispatch[] = [];
  const floor = createAutoFloor(planAuto(plan({ parallel: 3 })), req => {
    calls.push(req);
    return pending[calls.length - 1]!.promise;
  }, noop, noop);
  const done = floor.start();
  floor.pause();
  assert.ok(floor.stop());
  assert.ok(calls.every(c => c.signal.aborted));
  assert.equal(floor.snapshot().phase, "stopping");
  assert.equal(autoReceipt(floor.snapshot()).check, 3);
  pending[0]!.reject(coded("STOPPED"));
  pending[1]!.resolve("中断前的回答");
  await next();
  assert.equal(floor.snapshot().running, true);
  assert.equal(floor.resume(), false);
  pending[2]!.reject(coded("UNKNOWN"));
  await done;
  assert.equal(floor.snapshot().phase, "blocked");
  assert.deepEqual(floor.snapshot().turns.map(t => t.state), ["stopped","answered","unknown"]);
  const receipt = autoReceipt(floor.snapshot());
  assert.deepEqual(receipt.pendingIds, [calls[2]!.operationId.slice(0,8)]);
  assert.equal(receipt.check, 1);
  assert.doesNotMatch(JSON.stringify(receipt), /名字|界面|摘录|回答|错误/);
  await floor.start();
  assert.equal(calls.length, 3);
});

test("空答、失联、未发出、预留或回执保存失败都不再派发后续发言", async () => {
  for (const problem of ["empty","lost","NOT_SENT","reserve","update","after"]) {
    let calls = 0;
    const store = (v: AutoSnapshot) => {
      if (problem === "update" || (problem === "after" && v.turns[0]?.state === "answered")) throw Error();
    };
    const floor = createAutoFloor(planAuto(plan({ parallel: 1 })), async () => {
      calls++;
      if (problem === "after") return "已回答";
      if (problem === "empty") return " ";
      throw coded(problem);
    }, store, () => { if (problem === "reserve") throw Error(); });
    await floor.start();
    assert.equal(calls, problem === "reserve" || problem === "update" ? 0 : 1);
    assert.equal(floor.snapshot().used, 1);
    assert.equal(floor.snapshot().phase, "blocked");
    assert.equal(autoReceipt(floor.snapshot()).check, problem === "lost" || problem === "empty" ? 1 : 0);
  }
});

test("一人失联中断其他在途请求，核实后结束，不再分配空出的并发席位", async () => {
  const pending = [gate(), gate()];
  const calls: MeetingDispatch[] = [];
  const floor = createAutoFloor(planAuto(plan()), req => {
    calls.push(req);
    return pending[calls.length - 1]!.promise;
  }, noop, noop);
  const done = floor.start();
  pending[0]!.reject(coded("UNKNOWN"));
  await next();
  assert.ok(calls[1]!.signal.aborted);
  assert.equal(calls.length, 2);
  pending[1]!.reject(coded("STOPPED"));
  await done;
  assert.equal(floor.snapshot().phase, "blocked");
  assert.equal(autoReceipt(floor.snapshot()).check, 1);
});

test("全员无新意见可收束，重复的分歧只标无新增，保留意见或失败均不算同意", async () => {
  for (const mode of ["noChange","repeat","failure","different"]) {
    let calls = 0;
    const floor = createAutoFloor(planAuto(plan()), async req => {
      calls++;
      if (mode === "noChange") return "无新增意见。";
      if (mode === "repeat") return "不同意，理由" + req.roleId;
      if (mode === "failure") {
        if (req.roleId === "a") throw coded("FAILED");
        return "同意";
      }
      return "同意，但需核实第" + calls + "项。";
    }, noop, noop);
    await floor.start();
    assert.equal(calls, mode === "noChange" ? 4 : mode === "repeat" ? 7 : 10);
    assert.doesNotMatch(floor.snapshot().reason, /明确表示同意/);
  }
});

test("长回答按人保留上下文，截断标明且不拆表情，最大规模也不挤占汇总席位", async () => {
  const input = plan({
    strategy: "free", parallel: 1, budget: 25, speakers: Array.from({ length: 8 }, (_,i) => member(String(i))),
    question: "题".repeat(1500), material: "材".repeat(6000),
  });
  const first = gate();
  const calls: MeetingDispatch[] = [];
  const floor = createAutoFloor(planAuto(input), req => {
    calls.push(req);
    return calls.length === 1 ? first.promise : Promise.resolve("回答" + calls.length + "号" + "🚀".repeat(10000));
  }, noop, noop);
  const done = floor.start();
  assert.equal(floor.interject("字".repeat(autoLimits.note + 1)), false);
  for (let i = 0; i < 4; i++) assert.ok(floor.interject("字".repeat(autoLimits.note)));
  assert.equal(floor.interject("再补充"), false);
  first.resolve("开场说明");
  await done;
  assert.equal(calls.length, 25);
  assert.ok(calls.every(c => c.text.length <= 40000 && !/[\ud800-\udfff]/u.test(c.text)));
  const summary = calls.at(-1)!;
  assert.equal(summary.roleId, "bot");
  assert.match(summary.text, /开场说明/);
  for (let i = 2; i <= 24; i++) assert.ok(summary.text.includes("回答" + i + "号"));
  assert.match(summary.text, /本条已截断/);
  assert.equal(floor.snapshot().turns.at(-1)!.truncated, true);
  assert.ok(floor.snapshot().turns[1]!.answer.length > autoLimits.context);
});
