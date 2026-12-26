import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../test/render";
import { Inspector } from "./Inspector";
import { editNote, erasureStorageKey, loadVault, recall, saveKnowledge, vaultStorageKey,
  type MemoryNote, type VaultScope } from "./storage";

const options = { router: false, locale: false } as const;
const fixture = (name: string) => ({
  environmentId: "knowledge-ui-" + name, projectId: "player", root: "C:\\Example\\Player",
});
function reset(scope: VaultScope) {
  localStorage.removeItem(vaultStorageKey(scope));
  localStorage.removeItem(erasureStorageKey(scope));
}
function Drawer({ scope, id = "lan", seed: initial, once }: {
  scope: VaultScope;
  id?: string;
  seed?: string;
  once?: (note: MemoryNote) => void;
}) {
  const [vault, save] = useState(() => loadVault(scope));
  const [seed, select] = useState(initial);
  return <>
    <button onClick={() => save(loadVault(scope))}>刷新测试档案</button>
    <div className="t3b" style={{ width: 268, height: 580 }}>
      <Inspector scope={scope} project="播放器" vault={vault} role={vault.roles.find(r => r.id === id)!}
        onClose={() => {}} onEdit={() => {}} onVault={save}
        {...(seed && { seed, seedSource: "已选消息 · 小岚" })} onSeedConsumed={() => select(undefined)}
        {...(once && { bindOnce: () => once })} />
    </div>
  </>;
}

it("K01 · 忽略与仅本次都不写入，修改临时候选不会保留正文或授权", async () => {
  const scope = fixture("temporary");
  const storage = vaultStorageKey(scope);
  reset(scope);
  const once = vi.fn<(note: MemoryNote) => void>();
  try {
    const seed = "字幕顺序：中文在上";
    await using ui = await render(<Drawer key="ignore" scope={scope} seed={seed} once={once} />, options);
    await userEvent.click(ui.getByText("查看原文 · 已选消息 · 小岚"));
    await expect.element(ui.getByText(seed, { exact: true })).toBeVisible();
    await expect.element(ui.getByLabelText("标题", { exact: true })).toHaveValue("字幕顺序");
    await userEvent.click(ui.getByRole("button", { name: "忽略" }));
    expect(once).not.toHaveBeenCalled();
    expect(localStorage.getItem(storage)).toBeNull();
    await ui.rerender(<Drawer key="once" scope={scope} seed={seed} once={once} />);
    await userEvent.selectOptions(ui.getByRole("combobox", { name: "资料类型" }), "项目决策");
    await userEvent.click(ui.getByText(/在本项目授权给其他角色/u));
    await userEvent.click(ui.getByRole("checkbox", { name: "阿泽", exact: true }));
    await userEvent.fill(ui.getByLabelText("内容", { exact: true }), "跟随主语言");
    const use = ui.getByRole("button", { name: "仅本次使用" });
    once.mockImplementationOnce(() => { throw Error("请先处理交接。"); });
    await userEvent.click(use);
    await expect.element(ui.getByRole("alert")).toHaveTextContent("请先处理交接。");
    await userEvent.click(use);
    expect(once).toHaveBeenLastCalledWith({
      key: "字幕顺序", text: "跟随主语言", scope: "project", pinned: false,
      meta: { kind: "decision", source: "已选消息 · 小岚" },
    });
    await ui.rerender(<Drawer key="progress" scope={scope} seed="等待复测" once={once} />);
    await userEvent.selectOptions(ui.getByRole("combobox", { name: "资料类型" }), "会话进度");
    await expect.element(ui.getByRole("button", { name: "保存记忆" })).not.toBeInTheDocument();
    await userEvent.click(use);
    expect(once).toHaveBeenLastCalledWith({ scope: "project", key: "会话进度", text: "等待复测", pinned: false });
    await ui.rerender(<Drawer key="restart" scope={scope} />);
    expect(localStorage.getItem(storage)).toBeNull();
    expect(loadVault(scope).notes.lan).toEqual([]);
    await expect.element(ui.getByText("跟随主语言")).not.toBeInTheDocument();
  } finally { reset(scope); }
});

for (const mask of [false, true]) {
  it("K02 · 删除前核对跨项目值，" + (mask ? "屏蔽后可解除" : "明确保留回退"), async () => {
    const scope = fixture(mask ? "mask" : "fallback");
    const storage = vaultStorageKey(scope);
    reset(scope);
    try {
      const first = editNote(scope, "lan", { op: "remember", scope: "shared", key: "Style", text: "使用紧凑布局" },
        loadVault(scope).revision);
      editNote(scope, "lan", { op: "remember", scope: "project", key: "ＳＴＹＬＥ", text: "播放器改用宽行距" }, first.revision);
      const read = (where = scope) => recall(loadVault(where).notes.lan!, "Style");
      expect(read()[0]?.text).toBe("播放器改用宽行距");
      await using ui = await render(<Drawer scope={scope} />, options);
      await userEvent.click(ui.getByRole("button", { name: "忘记记忆" }));
      await expect.element(ui.getByText("将重新生效的跨项目记忆")).toBeVisible();
      await expect.element(ui.getByText("使用紧凑布局")).toBeVisible();
      await expect.element(ui.getByText(/离线备份和他人/u)).toBeVisible();
      if (mask) await userEvent.click(ui.getByRole("checkbox", { name: /继续屏蔽/u }));
      await userEvent.click(ui.getByRole("button", { name: "确认永久遗忘" }));
      await vi.waitFor(() => expect(localStorage.getItem(storage)).not.toContain("播放器改用宽行距"));
      expect(read().map(n => n.text)).toEqual(mask ? [] : ["使用紧凑布局"]);
      expect(read({ ...scope, root: "C:\\Other\\Player" })[0]?.text).toBe("使用紧凑布局");
      if (mask) {
        await ui.rerender(<Drawer key="restart" scope={scope} />);
        await userEvent.click(ui.getByRole("button", { name: /跨项目 1/u }));
        await userEvent.click(ui.getByRole("button", { name: "在本项目解除屏蔽" }));
        await vi.waitFor(() => expect(read()[0]?.text).toBe("使用紧凑布局"));
      }
    } finally { reset(scope); }
  });
}

it("K03/K05 · 审批的项目决策可更正、追溯和撤回，接收方只读且看不到旧值", async () => {
  const scope = fixture("decisions");
  const storage = vaultStorageKey(scope);
  reset(scope);
  try {
    await using ui = await render(<Drawer key="owner" scope={scope} />, options);
    const add = ui.getByRole("button", { name: "添加记忆", exact: true });
    const team = ui.getByText(/在本项目授权给其他角色/u);
    const ze = ui.getByRole("checkbox", { name: "阿泽", exact: true });
    const agree = ui.getByRole("checkbox", { name: "确认仅在本项目分享给阿泽" });
    const edit = ui.getByRole("button", { name: "修改记忆", exact: true });
    const approve = ui.getByRole("checkbox", { name: "确认用候选替代原记录" });
    const correct = ui.getByRole("button", { name: "保存更正" });
    await userEvent.click(add);
    await userEvent.selectOptions(ui.getByRole("combobox", { name: "资料类型" }), "项目决策");
    await userEvent.selectOptions(ui.getByRole("combobox", { name: "候选来源" }), "验收结论");
    await userEvent.click(ui.getByText("从验收结论摘录候选"));
    await userEvent.fill(ui.getByLabelText(/原文摘录/u), "字幕顺序：中文在上");
    await userEvent.click(ui.getByRole("button", { name: "用摘录填写候选" }));
    await userEvent.click(team);
    await userEvent.click(ze);
    const save = ui.getByRole("button", { name: "保存记忆" });
    await expect.element(save).toBeDisabled();
    await userEvent.click(agree);
    await userEvent.fill(ui.getByLabelText("内容", { exact: true }), "中文固定在上");
    await expect.element(save).toBeDisabled();
    await userEvent.click(agree);
    await userEvent.click(save);
    await vi.waitFor(() => expect(loadVault(scope).notes.ze?.[0]?.text).toBe("中文固定在上"));
    await userEvent.click(ui.getByRole("button", { name: "置顶", exact: true }));
    await vi.waitFor(() => expect(loadVault(scope).notes.ze?.[0]?.pinned).toBe(true));
    await userEvent.click(edit);
    await userEvent.fill(ui.getByLabelText("内容", { exact: true }), "跟随用户选择的主语言");
    await expect.element(ui.getByText("中文固定在上", { exact: true })).toBeVisible();
    await userEvent.fill(ui.getByLabelText("更正原因"), "已通过多语言验收");
    await userEvent.click(approve);
    await expect.element(correct).toBeDisabled();
    await userEvent.click(agree);
    await userEvent.click(correct);
    await userEvent.click(ui.getByText(/已替代的记录/u));
    await expect.element(ui.getByText(/已通过多语言验收/u)).toBeVisible();
    const now = loadVault(scope);
    expect(recall(now.notes.lan!, "字幕顺序").map(n => n.text)).toEqual(["跟随用户选择的主语言"]);
    expect(now.notes.ze?.[0]?.receivedFrom).toBe("lan");
    expect(JSON.stringify(now.notes.ze)).not.toContain("中文固定在上");
    expect(loadVault({ ...scope, root: "C:\\Other\\Player" }).notes.ze).toEqual([]);
    await ui.rerender(<Drawer key="recipient" id="ze" scope={scope} />);
    await expect.element(ui.getByText("小岚授权 · 只读")).toBeVisible();
    await expect.element(edit).not.toBeInTheDocument();
    await expect.element(ui.getByRole("button", { name: "导出", exact: true })).toBeDisabled();
    await ui.rerender(<Drawer key="revoke" scope={scope} />);
    await userEvent.click(edit);
    await userEvent.click(team);
    await userEvent.click(ze);
    await expect.element(ui.getByText("保存后撤销授权 · 阿泽")).toBeVisible();
    await userEvent.click(approve);
    await userEvent.click(correct);
    await vi.waitFor(() => expect(loadVault(scope).notes.ze).toEqual([]));
    await userEvent.click(ui.getByRole("button", { name: "忘记记忆" }));
    await userEvent.click(ui.getByRole("button", { name: "确认永久遗忘" }));
    await vi.waitFor(() => expect(loadVault(scope).notes.lan).toEqual([]));
    for (const text of ["中文固定在上", "已通过多语言验收", "跟随用户选择的主语言"]) {
      expect(localStorage.getItem(storage)).not.toContain(text);
    }
  } finally { reset(scope); }
}, 30000);

it("K04 · 另一个窗口遗忘时清除原值和编辑草稿，禁止重发旧内容", async () => {
  const scope = fixture("conflict");
  reset(scope);
  try {
    const saved = editNote(scope, "lan", { op: "remember", key: "字幕", text: "旧约定", scope: "project" },
      loadVault(scope).revision);
    await using ui = await render(<Drawer scope={scope} />, options);
    await userEvent.click(ui.getByRole("button", { name: "修改记忆" }));
    await userEvent.fill(ui.getByLabelText("内容", { exact: true }), "未保存的纠正");
    await saveKnowledge(scope, "lan", { op: "forget", key: "字幕", scope: "project" }, saved.revision);
    await userEvent.click(ui.getByRole("button", { name: "刷新测试档案" }));
    await expect.element(ui.getByText(/已清除旧草稿/u)).toBeVisible();
    await expect.element(ui.getByLabelText("内容", { exact: true })).not.toBeInTheDocument();
    expect(loadVault(scope).notes.lan).toEqual([]);
  } finally { reset(scope); }
});

it("K04 · 合并到候选的旧值随原记录一同清除", async () => {
  const scope = fixture("merge");
  reset(scope);
  try {
    const saved = editNote(scope, "lan", { op: "remember", key: "字幕", text: "旧值", scope: "project" },
      loadVault(scope).revision);
    await using ui = await render(<Drawer scope={scope} seed="字幕：新值" />, options);
    await expect.element(ui.getByText("已有同名记录")).toBeVisible();
    await expect.element(ui.getByRole("button", { name: "保存更正" })).toBeDisabled();
    await userEvent.click(ui.getByRole("button", { name: "合并原值与候选" }));
    await expect.element(ui.getByLabelText("内容", { exact: true })).toHaveValue("旧值\n新值");
    await saveKnowledge(scope, "lan", { op: "forget", key: "字幕", scope: "project" }, saved.revision);
    await userEvent.click(ui.getByRole("button", { name: "刷新测试档案" }));
    await expect.element(ui.getByText(/已清除旧草稿/u)).toBeVisible();
    expect(ui.container.textContent).not.toContain("旧值");
  } finally { reset(scope); }
});

it("K04/K05 · 跨项目 Markdown 单独确认，不能带入旧的遗忘记录", async () => {
  const scope = fixture("file");
  reset(scope);
  try {
    await using ui = await render(<Drawer scope={scope} />, options);
    await userEvent.click(ui.getByRole("button", { name: /跨项目 0/u }));
    const file = new File(["## 排版\n紧凑布局"], "MEMORY.md", { type: "text/markdown" });
    const input = ui.getByLabelText("选择 MEMORY.md");
    const confirm = ui.getByRole("checkbox", { name: "确认仅供小岚跨项目使用" });
    const submit = ui.getByRole("button", { name: "确认合并" });
    await userEvent.upload(input, file);
    await expect.element(submit).toBeDisabled();
    await userEvent.click(confirm);
    await userEvent.click(submit);
    await vi.waitFor(() => expect(loadVault({ ...scope, projectId: "other" }).notes.lan?.[0]?.text).toBe("紧凑布局"));
    expect(loadVault(scope).notes.ze).toEqual([]);
    await userEvent.click(ui.getByRole("button", { name: "忘记记忆" }));
    await userEvent.click(ui.getByRole("button", { name: "确认永久遗忘" }));
    await userEvent.upload(input, file);
    await expect.element(submit).toBeDisabled();
    await userEvent.click(confirm);
    await userEvent.click(submit);
    await expect.element(ui.getByRole("alert")).toHaveTextContent("导入内容包含已遗忘的键，请删除对应项后再导入。");
    expect(loadVault(scope).notes.lan).toEqual([]);
    expect(localStorage.getItem(vaultStorageKey(scope))).not.toContain("紧凑布局");
  } finally { reset(scope); }
});

it("K05 · 接收方抽屉已打开，授权到期后自动移除条目", async () => {
  const scope = fixture("expiry");
  reset(scope);
  try {
    using _timers = fakeTimers({ now: Date.parse("2026-12-24T12:00:00.000Z") });
    const vault = loadVault(scope);
    vault.notes.ze = [{ scope: "project", key: "字幕顺序", text: "临时决定", pinned: false, receivedFrom: "lan",
      meta: { kind: "decision", source: "验收结论", expiresAt: new Date(Date.now() + 1000).toISOString() } }];
    await using ui = await render(<Inspector scope={scope} project="播放器" vault={vault}
      role={vault.roles.find(r => r.id === "ze")!} onClose={() => {}} onEdit={() => {}}
      onVault={() => {}} onSeedConsumed={() => {}} />, options);
    expect(ui.container.textContent).toContain("临时决定");
    await act(() => vi.advanceTimersByTime(1000));
    expect(ui.container.textContent).not.toContain("临时决定");
  } finally { reset(scope); }
});

it("经验跨项目共享需要复核，切换为项目知识时不继承任何授权", async () => {
  const scope = fixture("experience");
  reset(scope);
  try {
    await using ui = await render(<Drawer scope={scope} seed="拖动：先验证丢帧" />, options);
    const type = ui.getByRole("combobox", { name: "资料类型" });
    const save = ui.getByRole("button", { name: "保存记忆" });
    await userEvent.selectOptions(type, "工作经验");
    await userEvent.click(ui.getByRole("checkbox", { name: "让小岚跨项目使用" }));
    await userEvent.click(ui.getByRole("checkbox", { name: "确认仅供小岚跨项目使用" }));
    await expect.element(save).toBeDisabled();
    await userEvent.click(ui.getByRole("checkbox", { name: "已复核并去除项目细节" }));
    await expect.element(save).toBeEnabled();
    await userEvent.selectOptions(type, "项目知识");
    await expect.element(ui.getByRole("checkbox", { name: /跨项目使用/u })).not.toBeInTheDocument();
    await userEvent.fill(ui.getByLabelText("来源文件"), "src/Player.tsx");
    await userEvent.fill(ui.getByLabelText("适用版本"), "2.0");
    await userEvent.click(save);
    await vi.waitFor(() => expect(loadVault(scope).notes.lan?.[0]).toMatchObject({
      scope: "project", meta: { kind: "knowledge", source: "src/Player.tsx", version: "2.0" },
    }));
    expect(loadVault(scope).notes.ze).toEqual([]);
    expect(loadVault({ ...scope, projectId: "other" }).notes.lan).toEqual([]);
  } finally { reset(scope); }
});

it("K02/K05 · 现有经验另存为跨项目记忆，项目授权留在原项目，遗忘各自独立", async () => {
  const scope = fixture("copy");
  const other = { ...scope, projectId: "other" };
  reset(scope);
  try {
    await saveKnowledge(scope, "lan", { op: "remember", scope: "project", key: "快速拖动",
      text: "检查预览丢帧", meta: { kind: "experience", source: "复盘", reviewed: true, recipients: ["ze"] },
      confirmRecipients: true }, loadVault(scope).revision);
    await using ui = await render(<Drawer scope={scope} />, options);
    await userEvent.click(ui.getByRole("button", { name: "修改记忆" }));
    await userEvent.click(ui.getByRole("checkbox", { name: "让小岚跨项目使用" }));
    await expect.element(ui.getByText(/两条独立/u)).toBeVisible();
    await userEvent.fill(ui.getByLabelText("内容", { exact: true }), "检查交互流畅度");
    const save = ui.getByRole("button", { name: "另存跨项目记忆" });
    await userEvent.click(ui.getByRole("checkbox", { name: "确认仅供小岚跨项目使用" }));
    await expect.element(save).toBeDisabled();
    await userEvent.click(ui.getByRole("checkbox", { name: "已复核并去除项目细节" }));
    await userEvent.click(save);
    await vi.waitFor(() => expect(loadVault(other).notes.lan?.[0]?.text).toBe("检查交互流畅度"));
    expect(loadVault(other).notes.ze).toEqual([]);
    expect(loadVault(scope).notes.ze?.[0]?.text).toBe("检查预览丢帧");
    await userEvent.click(ui.getByRole("button", { name: "忘记记忆" }));
    await userEvent.click(ui.getByRole("button", { name: "确认永久遗忘" }));
    await vi.waitFor(() => expect(loadVault(other).notes.lan).toEqual([]));
    expect(loadVault(scope).notes.lan?.[0]?.text).toBe("检查预览丢帧");
    expect(loadVault(scope).notes.ze?.[0]?.text).toBe("检查预览丢帧");
  } finally { reset(scope); }
});
