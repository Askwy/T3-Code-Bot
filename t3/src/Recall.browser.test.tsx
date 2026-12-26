import { useLayoutEffect } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../test/render";
import { bindOneTurn, useRecall, RecallDetails, type OneTurnTargets } from "./Recall";
import { editNote, erasureStorageKey, loadVault, saveKnowledge, vaultStorageKey, type MemoryNote } from "./storage";
import { makeTurn, namespace, roomKey } from "./rooms";
import type { BotHost, BotSend } from "./host";
import Workspace from "./Workspace";

const fake = vi.hoisted(() => {
  const selection = { instanceId: "one", model: "basic" };
  const host: BotHost = { ready: true, error: null, currentModel: null, defaultModel: selection,
    models: [{ label: "Basic", provider: "Demo", selection }] };
  return {
    host,
    check: vi.fn(async () => {}),
    dispatch: vi.fn(async (request: BotSend) => request.onReserve("fixture-thread", "message", "one")),
  };
});
vi.mock("./host", () => ({
  useBotHost: () => fake.host,
  useBotThread: () => ({ messages: [], currentModel: null, busy: false, pending: false, error: null,
    loading: false, confirmedMessageId: null, send: fake.dispatch }),
}));
vi.mock("./archive", async original => ({
  ...await original<typeof import("./archive")>(), verifyArchive: fake.check,
}));
vi.mock("../components/ChatMarkdown", () => ({ default: () => null }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("../state/primaryEnvironment", () => ({ localEnvironmentIdAtom: null }));
vi.mock("./Meeting", () => ({ Meeting: () => null }));
vi.mock("./Board", () => ({ Board: () => null, useBoardInbox: () => 0 }));
vi.mock("./collaboration", () => ({ directOnly: false, useProjectInbox: () => ({ alerts: [] }) }));

const scope = { environmentId: "test-synthetic-recall", projectId: "player", root: "C:\\sample\\Player" };
const roles = loadVault(scope).roles;
const recipient = roles.find(r => r.id === "ze")!;
const key = "布局密度";
const owner: MemoryNote = { key, text: "宽行距", scope: "project", pinned: true };
const team: MemoryNote = { ...owner, text: "紧凑", receivedFrom: "lan",
  meta: { kind: "decision", source: "播放器验收", version: "v2.0" } };
const ephemeral: MemoryNote = { ...owner, text: "临时布局" };
const options = { router: false, locale: false } as const;

function Harness({ targets, notes, room = "first", instance = "one", enabled = true, revision = "r1", pending = false,
  submit, latest, capture }: {
  targets: OneTurnTargets; notes: MemoryNote[]; room?: string; instance?: string | null; enabled?: boolean; revision?: string;
  pending?: boolean; submit: (body: string) => void; latest?: MemoryNote[];
  capture?: (current: ReturnType<typeof useRecall>) => void;
}) {
  const r = useRecall({ id: recipient.id, room, instance: instance ?? undefined, revision, enabled, pending, notes, query: key, targets });
  useLayoutEffect(() => { capture?.(r); });
  return <>
    <RecallDetails plan={r.plan} project="播放器" roles={roles} recipient={recipient.name}
      locked={pending} choose={r.resolve} reset={r.hasChoices ? r.reset : undefined}
      removeOnce={r.once ? r.removeOnce : undefined}/>
    <button disabled={!!r.plan.conflicts.length} onClick={() => {
      try {
        const checked = r.verify(latest ?? notes);
        submit(makeTurn(recipient, checked, "核对布局"));
        r.consume();
      } catch { submit("checked-again"); }
    }}>发送测试回合</button>
  </>;
}

it("K01 · 临时值仅进入当前回合，发出后清理，切换实例、修订或对话不沿用", async () => {
  const targets: OneTurnTargets = new Map();
  const submit = vi.fn<(body: string) => void>();
  const props = { targets, submit, notes: [owner] };
  await using ui = await render(<Harness {...props}/>, options);
  const stage = () => act(() => { targets.get("ze")!.accept(ephemeral); });
  await stage();
  expect(ui.container.textContent).toContain("临时布局");
  expect(ui.container.textContent).not.toContain("宽行距");
  expect(() => targets.get("ze")!.accept(ephemeral)).toThrow(/已有/);
  await userEvent.click(ui.getByRole("button", { name: "发送测试回合" }));
  expect(submit).toHaveBeenCalledTimes(1);
  const sent = submit.mock.calls[0]![0];
  expect(sent).toContain("临时布局");
  expect(sent).not.toContain("宽行距");
  expect(ui.container.textContent).toContain("宽行距");
  for (const changed of [{ room: "another" }, { instance: "another" }, { revision: "r2" }, { enabled: false }]) {
    await stage();
    await ui.rerender(<Harness {...props} {...changed}/>);
    expect(ui.container.textContent).not.toContain("临时布局");
    await ui.rerender(<Harness {...props}/>);
    expect(ui.container.textContent).not.toContain("临时布局");
  }
  await ui.rerender(<Harness {...props} enabled={false}/>);
  expect(() => targets.get("ze")!.accept(ephemeral)).toThrow(/开启/);
  await ui.rerender(<Harness {...props} pending/>);
  expect(() => targets.get("ze")!.accept(ephemeral)).toThrow(/核实/);
  expect(submit).toHaveBeenCalledTimes(1);
});

it("K03/K05 · 分歧不自动发送，复核项目、来源、原因与目标，消息只含用户选择的正文", async () => {
  const targets: OneTurnTargets = new Map();
  const submit = vi.fn<(body: string) => void>();
  const props = { targets, submit, notes: [owner, team] };
  await using ui = await render(<Harness {...props}/>, options);
  const send = ui.getByRole("button", { name: "发送测试回合" });
  await expect.element(send).toBeDisabled();
  await userEvent.click(ui.getByRole("button", { name: /小岚授权/u }));
  expect(ui.container.textContent).toContain("键名完全匹配");
  expect(ui.container.textContent).toContain("播放器验收");
  expect(ui.container.textContent).toContain("播放器 → 阿泽");
  expect(ui.container.textContent).toContain("未截断");
  expect(ui.container.textContent).not.toContain("宽行距");
  await userEvent.click(send);
  const body = submit.mock.calls[0]![0];
  expect(body).toContain("紧凑");
  expect(body).not.toMatch(/宽行距|小岚|播放器验收|receivedFrom|v2\.0/u);
  await expect.element(send).toBeDisabled();
  await userEvent.click(ui.getByRole("button", { name: /小岚授权/u }));
  await ui.rerender(<Harness {...props} latest={[owner]}/>);
  await userEvent.click(send);
  expect(submit.mock.calls[1]![0]).toBe("checked-again");
});

it("K03 · 发送前主动移除临时与授权到期项，显示条数预算造成的省略", async () => {
  using _clock = fakeTimers({ now: Date.parse("2026-12-24T12:00:00.000Z") });
  const targets: OneTurnTargets = new Map();
  const expiring = { ...team, meta: { ...team.meta!, expiresAt: new Date(Date.now() + 2000).toISOString() } };
  const oneTurn = { ...ephemeral, meta: { ...team.meta!, expiresAt: new Date(Date.now() + 1000).toISOString() } };
  const notes = [expiring, ...Array.from({length: 9}, (_, i) => ({ ...owner, key: "一般约定" + i }))];
  let view!: ReturnType<typeof useRecall>;
  await using ui = await render(<Harness targets={targets} notes={notes} submit={vi.fn()} capture={r => { view = r; }}/>, options);
  expect(ui.container.textContent).toContain("已省略 2 条");
  await act(() => { targets.get("ze")!.accept(oneTurn); });
  expect(ui.container.textContent).toContain("临时布局");
  const pending = view;
  await act(() => vi.advanceTimersByTime(1002));
  expect(() => pending.verify(notes)).toThrow(/重新核对/u);
  expect(() => pending.assertCurrent()).toThrow(/重新核对/u);
  expect(ui.container.textContent).not.toContain("临时布局");
  expect(ui.container.textContent).toContain("紧凑");
  await act(() => vi.advanceTimersByTime(1002));
  expect(ui.container.textContent).not.toContain("紧凑");
  expect(ui.container.textContent).toContain("已省略 1 条");
});

it("K01/K03 · 核验尚未返回时，旧发送回调不能使用已移除的临时资料或重新选择前的规则", async () => {
  const targets: OneTurnTargets = new Map();
  const notes = [owner, team];
  let view!: ReturnType<typeof useRecall>;
  const props = { targets, notes, submit: vi.fn(), capture: (r: ReturnType<typeof useRecall>) => { view = r; } };
  await using ui = await render(<Harness {...props}/>, options);
  await userEvent.click(ui.getByRole("button", { name: /小岚授权/u }));
  const selected = view;
  await act(() => {
    selected.reset();
    expect(() => selected.verify(notes)).toThrow(/重新核对/u);
  });
  await ui.rerender(<Harness {...props} pending/>);
  await expect.element(ui.getByRole("button", { name: /小岚授权/u })).toBeDisabled();
  await ui.rerender(<Harness {...props}/>);
  await userEvent.click(ui.getByRole("button", { name: /小岚授权/u }));
  expect(() => selected.verify(notes)).toThrow(/重新核对/u);
  await act(() => targets.get("ze")!.accept(ephemeral));
  const waiting = view;
  await act(() => waiting.removeOnce());
  expect(() => waiting.verify(notes)).toThrow(/重新核对/u);
  await act(() => targets.get("ze")!.accept(ephemeral));
  expect(() => waiting.assertCurrent()).toThrow(/重新核对/u);
  expect(view.verify(notes)[0]?.text).toBe(ephemeral.text);
});

it("K01 · 候选锚定编辑时的模型实例，未选择实例或切换后又返回都要求重核", async () => {
  const targets: OneTurnTargets = new Map();
  const props = { targets, notes: [owner], submit: vi.fn() };
  await using ui = await render(<Harness {...props} instance={null}/>, options);
  const missing = bindOneTurn(targets, "ze");
  await ui.rerender(<Harness {...props}/>);
  expect(() => missing(ephemeral)).toThrow(/尚未确定模型实例/u);
  const first = bindOneTurn(targets, "ze");
  await ui.rerender(<Harness {...props} instance="two"/>);
  expect(() => first(ephemeral)).toThrow(/已切换/u);
  await ui.rerender(<Harness {...props}/>);
  expect(() => first(ephemeral)).toThrow(/已切换/u);
  const ready = bindOneTurn(targets, "ze");
  await ui.rerender(<Harness {...props} pending/>);
  expect(() => ready(ephemeral)).toThrow(/核实/u);
  await ui.rerender(<Harness {...props}/>);
  await act(() => ready(ephemeral));
  expect(ui.container.textContent).toContain("临时布局");
});

function desk() {
  const place = { ...scope, environmentId: "recall-desk-" + crypto.randomUUID(), project: "播放器", mainThreadId: "main" };
  const book = roomKey(place, "ze");
  fake.dispatch.mockClear();
  fake.check.mockClear();
  return {
    place,
    view: <div style={{ width: 1260, height: 825, display: "flex" }}>
      <Workspace place={place} layout="desk" change={() => {}} quote={() => ""}/>
    </div>,
    cleanup() {
      localStorage.removeItem(book);
      localStorage.removeItem(vaultStorageKey(place));
      localStorage.removeItem(erasureStorageKey(place));
      sessionStorage.removeItem("bot:focused:" + namespace(place));
      for (const id of Object.keys(sessionStorage)) if (id.startsWith(book)) sessionStorage.removeItem(id);
    },
  };
}

function notifyStorage(key: string, newValue = localStorage.getItem(key)) {
  return act(() => {
    window.dispatchEvent(new StorageEvent("storage", { key, newValue, storageArea: localStorage }));
  });
}

it("K05 · 另一窗口撤权后，已打开和重新切入的接收方都不能再查看原决定", async () => {
  const test = desk();
  const { place } = test;
  const storage = vaultStorageKey(place);
  try {
    const decision = { key, scope: "project", text: "仅播放器采用紧凑双栏", pinned: true } as const;
    const first = await saveKnowledge(place, "lan", { ...decision, op: "remember", confirmRecipients: true,
      meta: { ...team.meta!, recipients: ["ze"] } }, loadVault(place).revision);
    const oldValue = localStorage.getItem(storage);
    await page.viewport(1450, 940);
    await using ui = await render(test.view, options);
    await userEvent.click(ui.getByTestId("t3b-role-ze"));
    const draft = ui.getByTestId("t3b-draft-ze");
    await userEvent.fill(draft, "帮我确认布局密度");
    await userEvent.click(ui.getByTestId("t3b-memory-ze"));
    await expect.element(ui.getByText(decision.text)).toBeVisible();
    await expect.element(ui.getByRole("button", { name: "核对本次召回" })).toBeVisible();
    await saveKnowledge(place, "lan", { ...decision, op: "correct", meta: team.meta! }, first.revision);
    // A delayed event can still carry the pre-revocation value.
    await notifyStorage(storage, oldValue);
    expect(ui.container.textContent).not.toContain(decision.text);
    await expect.element(ui.getByRole("button", { name: "核对本次召回" })).not.toBeInTheDocument();
    await expect.element(draft).toHaveValue("帮我确认布局密度");
    await userEvent.click(ui.getByTestId("t3b-role-bot"));
    await userEvent.click(ui.getByTestId("t3b-role-ze"));
    await expect.element(ui.getByRole("button", { name: "添加本项目记忆" })).toBeVisible();
    expect(ui.container.textContent).not.toContain(decision.text);
    expect(fake.dispatch).not.toHaveBeenCalled();
  } finally { test.cleanup(); }
});

it("K03 · 普通本地更新保留聊天和编辑草稿，显示另一窗口的新值供核对", async () => {
  const test = desk();
  const { place } = test;
  try {
    const first = editNote(place, "ze", { op: "remember", ...owner }, loadVault(place).revision);
    await page.viewport(1450, 940);
    await using ui = await render(test.view, options);
    await userEvent.click(ui.getByTestId("t3b-role-ze"));
    const draft = ui.getByTestId("t3b-draft-ze");
    await userEvent.fill(draft, "保留聊天草稿");
    await userEvent.click(ui.getByTestId("t3b-memory-ze"));
    await userEvent.click(ui.getByRole("button", { name: "修改记忆" }));
    const content = ui.getByLabelText("内容", { exact: true });
    await userEvent.fill(content, "尚未确认的更正");
    editNote(place, "ze", { ...owner, op: "correct", text: "另一窗口修改的行距" }, first.revision);
    await notifyStorage(vaultStorageKey(place));
    await expect.element(draft).toHaveValue("保留聊天草稿");
    await expect.element(content).toHaveValue("尚未确认的更正");
    await expect.element(ui.getByText("最新 · 另一窗口修改的行距")).toBeVisible();
    await expect.element(ui.getByRole("button", { name: "保存更正" })).toBeDisabled();
  } finally { test.cleanup(); }
});

it("K04 · 另一窗口永久遗忘时清旧抽屉和临时候选，普通聊天草稿仍在", async () => {
  const test = desk();
  const { place } = test;
  try {
    const first = editNote(place, "ze", { op: "remember", ...owner }, loadVault(place).revision);
    await page.viewport(1450, 940);
    await using ui = await render(test.view, options);
    await userEvent.click(ui.getByTestId("t3b-role-ze"));
    const draft = ui.getByTestId("t3b-draft-ze");
    await userEvent.fill(draft, "保留聊天草稿");
    const open = ui.getByTestId("t3b-memory-ze");
    await userEvent.click(open);
    await userEvent.click(ui.getByRole("button", { name: "修改记忆" }));
    await userEvent.click(ui.getByRole("button", { name: "仅本次使用" }));
    await expect.element(ui.getByRole("button", { name: "移除临时资料" })).toBeVisible();
    await userEvent.click(open);
    await expect.element(ui.getByText(owner.text)).toBeVisible();
    await saveKnowledge(place, "ze", { op: "forget", key, scope: "project" }, first.revision);
    await notifyStorage(erasureStorageKey(place));
    await expect.element(ui.getByRole("button", { name: "关闭角色资料" })).not.toBeInTheDocument();
    await expect.element(ui.getByRole("button", { name: "移除临时资料" })).not.toBeInTheDocument();
    await notifyStorage(vaultStorageKey(place));
    await expect.element(draft).toHaveValue("保留聊天草稿");
    await userEvent.click(open);
    expect(ui.container.textContent).not.toContain(owner.text);
  } finally { test.cleanup(); }
});

it("K04/K05 · 跨窗口读失败暂停聊天，恢复同一份档案后也不放行等待中的旧发送", async () => {
  const test = desk();
  const { place } = test;
  const storage = vaultStorageKey(place);
  const gate = Promise.withResolvers<void>();
  try {
    editNote(place, "ze", { op: "remember", ...owner }, loadVault(place).revision);
    const original = localStorage.getItem(storage)!;
    await page.viewport(1450, 940);
    await using ui = await render(test.view, options);
    await userEvent.click(ui.getByTestId("t3b-role-ze"));
    const field = ui.getByTestId("t3b-draft-ze");
    const textarea = field.element();
    await userEvent.fill(field, key);
    await userEvent.click(ui.getByTestId("t3b-memory-ze"));
    await expect.element(ui.getByText(owner.text)).toBeVisible();
    fake.check.mockImplementationOnce(() => gate.promise);
    await userEvent.click(ui.getByTestId("t3b-send-ze"));
    await vi.waitFor(() => expect(fake.check).toHaveBeenCalledOnce());
    localStorage.setItem(storage, "{broken");
    await notifyStorage(storage);
    await expect.element(ui.getByText(/本机角色资料无法核验/u)).toBeVisible();
    expect(ui.container.querySelector(".t3b-content")?.hasAttribute("inert")).toBe(true);
    expect(ui.container.textContent).not.toContain(owner.text);
    localStorage.setItem(storage, original);
    await userEvent.click(ui.getByRole("button", { name: "重新载入", exact: true }));
    expect(ui.container.querySelector(".t3b-content")?.hasAttribute("inert")).toBe(false);
    expect(field.element() === textarea).toBe(true);
    gate.resolve();
    await expect.element(ui.getByText(/本次资料已变化或有分歧/u)).toBeVisible();
    await expect.element(field).toHaveValue(key);
    expect(fake.dispatch).not.toHaveBeenCalled();
  } finally { gate.resolve(); test.cleanup(); }
});

it("K01 · 固定抽屉跟随角色后，编辑期间新建或切换历史对话均拒绝转送候选", async () => {
  const test = desk();
  try {
    await page.viewport(1450, 940);
    await using ui = await render(test.view, options);
    await userEvent.click(ui.getByTestId("t3b-memory-bot"));
    await vi.waitFor(() => expect(ui.container.querySelector(".t3b-inspector.is-wide")).toBeTruthy());
    await userEvent.click(ui.getByTestId("t3b-role-ze"));
    const draft = async () => {
      await userEvent.click(ui.getByRole("button", { name: "添加记忆", exact: true }));
      await userEvent.fill(ui.getByLabelText("内容", { exact: true }), "专属临时内容");
    };
    const stage = ui.getByRole("button", { name: "仅本次使用" });
    const rejected = async () => {
      await userEvent.click(stage);
      await expect.element(ui.getByRole("alert")).toHaveTextContent("目标对话或模型实例已切换。候选仍在，请核对当前对话并重新创建候选。");
      await expect.element(ui.getByLabelText("内容", { exact: true })).toHaveValue("专属临时内容");
      await expect.element(ui.getByRole("button", { name: "移除临时资料" })).not.toBeInTheDocument();
      await userEvent.click(ui.getByRole("button", { name: "忽略" }));
    };
    await draft();
    await userEvent.click(ui.getByTestId("t3b-new-ze"));
    await rejected();
    await draft();
    await userEvent.click(ui.getByRole("button", { name: "历史对话" }));
    await userEvent.click(ui.getByRole("button", { name: /新对话.*未发送/u }));
    await rejected();
    await draft();
    await userEvent.click(stage);
    await expect.element(ui.getByRole("button", { name: "移除临时资料" })).toBeVisible();
    expect(fake.dispatch).not.toHaveBeenCalled();
    expect(localStorage.getItem(vaultStorageKey(test.place))).toBeNull();
  } finally { test.cleanup(); }
});

it("K01/K03 · 统一档案延迟核验期间锁定详情和移除入口，最终只提交原预览一次", async () => {
  const test = desk();
  const { place } = test;
  const gate = Promise.withResolvers<void>();
  try {
    const edited = editNote(place, "ze", { op: "remember", ...owner }, loadVault(place).revision);
    await saveKnowledge(place, "lan", { op: "remember", key, text: team.text, scope: "project", pinned: true,
      meta: { ...team.meta!, recipients: ["ze"] }, confirmRecipients: true }, edited.revision);
    await page.viewport(1450, 940);
    await using ui = await render(test.view, options);
    await userEvent.click(ui.getByTestId("t3b-role-ze"));
    await userEvent.fill(ui.getByTestId("t3b-draft-ze"), key);
    await userEvent.click(ui.getByRole("button", { name: "核对本次召回" }));
    await userEvent.click(ui.getByRole("button", { name: /小岚授权/u }));
    await userEvent.click(ui.getByRole("button", { name: "关闭菜单" }));
    await userEvent.click(ui.getByTestId("t3b-memory-ze"));
    await userEvent.click(ui.getByRole("button", { name: "添加记忆", exact: true }));
    await userEvent.fill(ui.getByLabelText("内容", { exact: true }), "临时核对窄屏");
    await userEvent.click(ui.getByRole("button", { name: "仅本次使用" }));
    fake.check.mockImplementationOnce(() => gate.promise);
    await userEvent.click(ui.getByTestId("t3b-send-ze"));
    await vi.waitFor(() => expect(fake.check).toHaveBeenCalledOnce());
    await expect.element(ui.getByRole("button", { name: "移除临时资料" })).toBeDisabled();
    await userEvent.click(ui.getByRole("button", { name: "检查人设与本次记忆" }));
    for (const name of ["移除本次临时资料", "重新选择同名规则", "本对话停用记忆"]) {
      await expect.element(ui.getByRole("button", { name })).toBeDisabled();
    }
    expect(fake.dispatch).not.toHaveBeenCalled();
    gate.resolve();
    await vi.waitFor(() => expect(fake.dispatch).toHaveBeenCalledOnce());
    const sent = fake.dispatch.mock.calls[0]![0].text;
    expect(sent).toContain("临时核对窄屏");
    expect(sent).toContain(team.text);
    expect(sent).not.toContain(owner.text);
    await expect.element(ui.getByRole("button", { name: "移除本次临时资料" })).not.toBeInTheDocument();
  } finally { gate.resolve(); test.cleanup(); }
});
