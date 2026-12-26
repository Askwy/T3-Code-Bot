import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { assert, beforeEach, expect, test, vi } from "vite-plus/test";
import { useBotHost, useBotThread, type BotSend, type BotThreadScope } from "./host";
import { roomKey } from "./rooms";

// No connection, no provider and no actual user data. The adapter still builds
// the same typed T3 commands and uses the same registry lookups as in production.
const mock = vi.hoisted(() => ({
  start: vi.fn(), interrupt: vi.fn(), navigate: vi.fn(), projection: vi.fn(),
  get: vi.fn(), granted: true, state: "live", providers: [] as unknown[],
}));
vi.mock("react", () => ({
  useState: () => [null, () => {}],
  useMemo: (compute: () => unknown) => compute(),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => mock.providers }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mock.navigate }));
vi.mock("../threadRoutes", () => ({ buildThreadRouteParams: (ref: unknown) => ref }));
vi.mock("../lib/utils", () => ({ newMessageId: () => "msg-1", newThreadId: () => "new-thread" }));
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: { get: mock.get } }));
vi.mock("../state/session", () => ({
  useEnvironmentScope: () => mock.granted, readEnvironmentScope: () => mock.granted,
}));
vi.mock("../state/projects", () => ({ environmentProjects: { projectAtom: () => "project" } }));
vi.mock("../state/server", () => ({ providersIgnoringCheckedAtAtom: () => "providers" }));
vi.mock("../state/shell", () => ({
  useEnvironmentShellStatus: () => mock.state, environmentShell: { statusAtom: () => "shell" },
}));
vi.mock("../state/entities", () => ({
  useProject: () => mock.get("project"),
  useThreadShell: (ref: { threadId: string } | null) => ref && mock.get(ref.threadId),
}));
vi.mock("../state/threads", () => ({
  useEnvironmentThread: mock.projection,
  environmentThreadShells: { threadShellAtom: (ref: { threadId: string }) => ref.threadId },
  environmentThreadDetails: { stateAtom: () => "detail" },
  threadEnvironment: { startTurn: mock.start, interruptTurn: mock.interrupt },
  startComposerTurn: mock.start,
}));
vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand: (command: unknown) => command,
}));

const projectScope = { environmentId: "local", projectId: "work", root: "/project" };
const binding = { key: roomKey(projectScope, "lan"), roomId: "room", threadId: "role-thread", instanceId: "fixture",
  firstMessageId: "user_message", latestMessageId: "user_message" };
const scope: BotThreadScope = {
  ...projectScope, mainThreadId: "manager", threadId: "role-thread", roleId: "lan", roomId: "room", binding,
};
const modelSelection = { instanceId: "fixture", model: "v1" };
const start: BotSend = { text: "仅演练", title: "灯塔", modelSelection, onReserve: vi.fn() };
function records() {
  const source = {
    id: "role-thread", projectId: "work", title: "[bot:lan] 灯塔", runtimeMode: "approval-required",
    lineage: { rootThreadId: "role-thread", parentThreadId: null, relationshipToParent: null },
    worktreePath: null, status: "idle", activeRunId: null as string | null,
    modelSelection, archivedAt: null, deletedAt: null,
  };
  const updatedAt = DateTime.makeUnsafe(0);
  const turn = (type: string, text: string, sourceThreadId = source.id, visibility = "local") => ({
    sourceThreadId, visibility, item: { type, text, messageId: type, updatedAt, threadId: sourceThreadId, runId: "run-1" },
  });
  const shell = { ...source, source, environmentId: "local", pendingBackgroundTasks: [],
    hasPendingApprovals: false, hasPendingUserInput: false };
  const data = {
    thread: { ...source }, messages: [] as {threadId:string; id:string; text:string}[],
    runs: [{ id:"run-1", threadId: source.id, status:"completed", ordinal:1,
      userMessageId:"user_message", providerInstanceId:"fixture" }], runtimeRequests: [],
    visibleTurnItems: [
      turn("user_message", "你好"), turn("assistant_message", "欢迎"),
      turn("reasoning", "private"), turn("command_execution", "private"),
      turn("user_message", "private", "manager"), turn("assistant_message", "private", source.id, "inherited"),
    ],
  };
  const detail = { data: Option.some(data), status: "live", error: Option.none() };
  const provider = {
    instanceId: "fixture", displayName: "测试", enabled: true, installed: true, status: "ready",
    auth: { status: "authenticated" }, models: [
      { slug: "v1", name: "选择一" },
      { slug: "v2", name: "选择二", capabilities: { optionDescriptors: [
        { type: "select", id: "effort", options: [{ id: "high" }] },
        { type: "select", id: "agentMode", role: "mode", options: [{ id: "unsafe" }] },
      ] } },
    ],
  };
  const project = { id: "work", environmentId: "local", workspaceRoot: "/project", defaultModelSelection: modelSelection };
  const main = { ...shell, id: "manager" };
  const atoms: Record<string, unknown> = { "role-thread": shell, detail, project, manager: main };
  mock.providers = [provider, { ...provider, instanceId: "second" }, { ...provider, instanceId: "off", enabled: false }];
  mock.get.mockImplementation((key: string) => {
    if (key === "providers") return mock.providers;
    if (key === "shell") return mock.state;
    return atoms[key];
  });
  mock.projection.mockImplementation((env, id) =>
    env === "local" && id === source.id ? detail : { data: Option.none(), status: "empty", error: Option.none() });
  return { shell, data, provider, project, detail, main };
}

beforeEach(() => {
  vi.clearAllMocks();
  mock.granted = true;
  mock.state = "live";
  mock.start.mockResolvedValue({ _tag: "Success" });
  mock.interrupt.mockResolvedValue({ _tag: "Success" });
});

test("模型目录来自当前环境，停用实例不可用，切换项目不能复用原选择", () => {
  const { main } = records();
  const host = useBotHost(scope);
  assert.equal(host.ready, true);
  assert.equal(host.models.length, 6);
  assert.equal(host.models[2]?.selection.instanceId, "second");
  assert.ok(host.models[4]?.disabled);
  assert.deepEqual(host.defaultModel, modelSelection);
  assert.deepEqual(host.currentModel, modelSelection);
  assert.equal(useBotHost({ ...scope, root: "/other" }).ready, false);
  main.projectId = "elsewhere";
  assert.equal(useBotHost(scope).ready, false);
});

test("首次明确发送才创建受监督的项目根对话，先绑定且不请求自动标题", async () => {
  records();
  const draft = { ...scope, mainThreadId: "", threadId: null, binding: undefined };
  const role = useBotThread(draft);
  assert.equal(useBotHost(draft).ready, true);
  expect(mock.start).not.toHaveBeenCalled();
  assert.deepEqual(role.messages, []);
  const bind = vi.fn((threadId) => {
    assert.equal(threadId, "new-thread");
    expect(mock.start).not.toHaveBeenCalled();
  });
  await role.send({ ...start, onReserve: bind });
  expect(bind).toHaveBeenCalledWith("new-thread", "msg-1", "fixture");
  expect(bind).toHaveBeenCalledTimes(1);
  expect(mock.start).toHaveBeenCalledTimes(1);
  const request = mock.start.mock.calls[0]![0];
  assert.equal(request.environmentId, "local");
  const { input } = request;
  assert.equal(input.threadId, "new-thread");
  assert.equal(input.titleSeed, undefined);
  assert.equal(input.runtimeMode, "approval-required");
  assert.equal(input.resendAfterSocketLoss, false);
  assert.equal(input.bootstrap.createThread.title, "[bot:lan] 灯塔");
  assert.equal(input.bootstrap.createThread.projectId, "work");
  assert.equal(input.bootstrap.createThread.worktreePath, null);
  assert.deepEqual(input.message.attachments, []);
  assert.equal(input.message.text, start.text);
});

test("绑定失败、断线、失去授权或模型目录改变时没有新动作", async () => {
  const { provider } = records();
  const role = useBotThread({ ...scope, threadId: null, binding: undefined });
  await expect(role.send({ ...start, onReserve: () => { throw new Error("已切换"); } })).rejects.toThrow();
  mock.state = "cached";
  await expect(role.send(start)).rejects.toThrow();
  mock.state = "live";
  mock.granted = false;
  await expect(role.send(start)).rejects.toThrow();
  mock.granted = true;
  provider.enabled = false;
  await expect(role.send(start)).rejects.toThrow();
  expect(mock.start).not.toHaveBeenCalled();
});

test("已有会话只投递到原角色，按真实选项换型并拒绝跨服务商转发或提升权限", async () => {
  records();
  const role = useBotThread(scope);
  const selection = { instanceId: "fixture", model: "v2", options: { effort: "high" } };
  await role.send({ ...start, modelSelection: selection });
  expect(start.onReserve).toHaveBeenCalledWith("role-thread", "msg-1", "fixture");
  const { input } = mock.start.mock.calls[0]![0];
  assert.equal(input.bootstrap, undefined);
  assert.equal(input.threadId, "role-thread");
  assert.equal(input.dispatchMode, "start");
  assert.deepEqual(input.modelSelection.options, [{ id: "effort", value: "high" }]);
  for (const change of [{ instanceId: "second" }, { options: { agentMode: "unsafe" } },
    { model: "removed" }, { options: { effort: "bad" } }]) {
    await expect(role.send({ ...start, modelSelection: { ...selection, ...change } })).rejects.toThrow();
  }
  expect(mock.start).toHaveBeenCalledTimes(1);
});

test("只投影当前角色的可见消息，审批必须回 T3，不能被下一条文本回答", async () => {
  const { shell } = records();
  shell.hasPendingApprovals = true;
  const role = useBotThread(scope);
  assert.deepEqual(role.messages.map((m) => m.text), ["你好", "欢迎"]);
  assert.equal(role.pending, true);
  await expect(role.send(start)).rejects.toThrow();
  role.openNative();
  expect(mock.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId", params: { environmentId: "local", threadId: "role-thread" },
  });
  expect(mock.start).not.toHaveBeenCalled();
});

test("同一消息的正文、时间和可见性随投影更新，缺省正文只从当前对话补齐", () => {
  const {data} = records();
  const answer = data.visibleTurnItems[1]!;
  const first = useBotThread(scope).messages[1]!;
  answer.item = {...answer.item, text:"更新", updatedAt:DateTime.makeUnsafe(60_000)};
  const changed = useBotThread(scope).messages[1]!;
  expect(changed.text).toBe("更新");
  expect(changed.time).not.toBe(first.time);
  const local = {threadId:scope.threadId!, id:answer.item.messageId, text:"回退正文"};
  data.messages = [local, {...local, threadId:"manager", text:"其他会话"}];
  expect(useBotThread(scope).messages[1]?.text).toBe("更新");
  answer.item = {...answer.item, text:""};
  expect(useBotThread(scope).messages[1]?.text).toBe("回退正文");
  data.messages = [{...local, text:"补齐更新"}];
  expect(useBotThread(scope).messages[1]?.text).toBe("补齐更新");
  answer.visibility = "inherited";
  expect(useBotThread(scope).messages.map(m => m.text)).toEqual(["你好"]);
  data.visibleTurnItems = [];
  expect(useBotThread(scope).messages).toEqual([]);
});

test("非角色对话、其他项目、归档、工作树及更高权限会话均不可读取或误发", async () => {
  for (const patch of [{ guestShare: {} }, { handoff: {} }, { forkedFrom: {} },
    { archivedAt: 1 }, { deletedAt: 1 }, { worktreePath: "elsewhere" }, { runtimeMode: "full-access" },
    { projectId: "other" }, { lineage: { parentThreadId: "manager" } }, { delegatedFrom: {} }]) {
    const { shell } = records();
    Object.assign(shell.source, patch);
    const role = useBotThread(scope);
    assert.deepEqual(role.messages, []);
    assert.ok(role.error);
    await expect(role.send(start)).rejects.toThrow();
    await expect(role.stop()).rejects.toThrow();
    role.openNative();
  }
  records();
  const own = useBotThread({ ...scope, mainThreadId: scope.threadId! });
  assert.ok(own.error);
  await expect(own.send(start)).rejects.toThrow();
  expect(mock.start).not.toHaveBeenCalled();
  expect(mock.interrupt).not.toHaveBeenCalled();
  expect(mock.navigate).not.toHaveBeenCalled();
});

test("双窗连续提交不重复发送，断线时不自动重发", async () => {
  records();
  const first = useBotThread(scope), second = useBotThread(scope);
  const pending = Promise.withResolvers<unknown>();
  mock.start.mockReturnValueOnce(pending.promise);
  const submit = first.send(start);
  await expect(second.send(start)).rejects.toThrow();
  pending.resolve({ _tag: "Failure" });
  await expect(submit).rejects.toThrow(/核实发送/);
  expect(mock.start).toHaveBeenCalledTimes(1);
});

test("简要记录未标来宾共享时仍须检查详情", async () => {
  const {data}=records();
  Object.assign(data.thread,{guestShare:{messages:[]}});
  const role=useBotThread(scope);
  expect(role.messages).toEqual([]);
  expect(role.error).toBeTruthy();
  role.openNative();
  await expect(role.send(start)).rejects.toThrow();
  await expect(role.stop()).rejects.toThrow();
  expect(mock.navigate).not.toHaveBeenCalled();
  expect(mock.start).not.toHaveBeenCalled();
  expect(mock.interrupt).not.toHaveBeenCalled();
});

test("仅中断按钮当时对应的运行，后续回合不会被旧按钮停止", async () => {
  const { shell, data } = records();
  shell.source.activeRunId = "run-1";
  data.runs[0]!.status = "running";
  const role = useBotThread(scope);
  assert.equal(role.busy, true);
  await expect(role.send(start)).rejects.toThrow();
  await role.stop();
  expect(mock.interrupt).toHaveBeenCalledWith({
    environmentId: "local", input: { threadId: "role-thread", runId: "run-1" },
  });
  shell.source = { ...shell.source, activeRunId: "run-2" };
  data.runs.push({ ...data.runs[0]!, id: "run-2", status: "running", ordinal: 2, userMessageId:"native-message" });
  await expect(role.stop()).rejects.toThrow();
  await expect(useBotThread(scope).stop()).rejects.toThrow();
  expect(mock.interrupt).toHaveBeenCalledTimes(1);
});

test("改名后只用同项目、角色、房间和首条消息的真实关联恢复", async () => {
  const { shell, data } = records();
  shell.source.title = data.thread.title = "我改过的名字";
  const role = useBotThread(scope);
  expect(role.messages.map(m=>m.text)).toEqual(["你好","欢迎"]);
  expect(role.error).toBeNull();
  role.openNative();
  expect(mock.navigate).toHaveBeenCalledOnce();
  expect(mock.start).not.toHaveBeenCalled();
  shell.source.title = data.thread.title = "[bot:lan] 伪造的相同标题";
  for (const override of [
    {binding: undefined}, {roleId:"ze"}, {roomId:"other"},
    {binding:{...binding,firstMessageId:"other"}}, {binding:{...binding,threadId:"different"}},
    {binding:{...binding,instanceId:"second"}}, {binding:{...binding,key:roomKey({...scope,root:"/old"},"lan")}},
  ]) {
    const mismatched = useBotThread({...scope,...override});
    expect(mismatched.messages).toEqual([]);
    await expect(mismatched.send(start)).rejects.toThrow();
    mismatched.openNative();
  }
  data.runs[0]!.ordinal=2;
  await expect(useBotThread(scope).send(start)).rejects.toThrow();
  expect(mock.navigate).toHaveBeenCalledOnce();
  expect(mock.start).not.toHaveBeenCalled();
});

test("待核实的发送不会重发，隐藏、其他线程或不匹配的回执无法确认", async () => {
  const { data } = records();
  const first = { ...scope, awaiting:"user_message" };
  expect(useBotThread(first).confirmedMessageId).toBe("user_message");
  const pending = { ...scope, awaiting:"follow", binding:{...binding,latestMessageId:"follow"} };
  expect(useBotThread(pending).confirmedMessageId).toBeNull();
  await expect(useBotThread(pending).send(start)).rejects.toThrow();
  const turn = { ...data.visibleTurnItems[0]!, visibility:"inherited",
    item:{...data.visibleTurnItems[0]!.item, runId:"run-2", messageId:"follow"} };
  data.runs.push({...data.runs[0]!,ordinal:2,id:"run-2",userMessageId:"follow"});
  data.visibleTurnItems.push(turn);
  expect(useBotThread(pending).confirmedMessageId).toBeNull();
  turn.visibility="local"; turn.sourceThreadId="elsewhere";
  expect(useBotThread(pending).confirmedMessageId).toBeNull();
  turn.sourceThreadId="role-thread";
  expect(useBotThread(pending).confirmedMessageId).toBe("follow");
  await expect(useBotThread(pending).send(start)).rejects.toThrow();
  mock.granted=false;
  expect(useBotThread(pending).messages).toEqual([]);
  expect(useBotThread(pending).confirmedMessageId).toBeNull();
  expect(mock.start).not.toHaveBeenCalled();
});
