import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "vite-plus/test";
import { changeKnowledge, knowledgeView, portableNotes, type KnowledgeState } from "./core/knowledge.mjs";
import { editNote, erasureStorageKey, explainRecall, exportNotes, importKnowledge, loadVault, recall,
  removePersona, saveKnowledge, savePersona, vaultStorageKey, type MemoryNote, type VaultScope } from "./storage";
import { makeTurn } from "./rooms";

const scope = { environmentId: "isolated", projectId: "播放器", root: "C:\\one\\播放器" };
const sibling = { ...scope, root: "C:\\two\\播放器" };
const key = "字幕布局";
const decision = { op: "remember", scope: "project", key, text: "中文在上", pinned: true,
  meta: { kind: "decision", source: "验收复盘", recipients: ["ze"] }, confirmRecipients: true } as const;
const initial = () => loadVault(scope).revision;
const data = new Map<string, string>();
const saved = ["localStorage", "navigator"].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
const store = { getItem: (k: string) => data.get(k) ?? null, removeItem: (k: string) => data.delete(k),
  setItem: (k: string, v: string) => { data.set(k, v); } };
const value = (where: VaultScope) => data.get(vaultStorageKey(where))!;
const body = () => JSON.stringify([...data]);
beforeEach(() => {
  data.clear();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { ...store } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    locks: { request: (_name: string, run: () => Promise<unknown>) => run() },
  } });
});
afterEach(() => {
  for (const [name, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

test("K01/K03 · 临时资料只覆盖本次，过期的置顶决策和旧值不进入实际发送文本", () => {
  const note: MemoryNote = { key, text: "选择主语言", scope: "project", pinned: true, meta: {
    kind: "decision", source: "合成验收", expiresAt: "2026-01-01T00:00:00.000Z",
    history: [{ text: "中文在上", reason: "旧规则", endedAt: "2025-01-01T00:00:00.000Z" }],
  } };
  const now = Date.parse(note.meta!.expiresAt!);
  const once: MemoryNote = { key, text: "仅一次", scope: "project", pinned: false };
  const visible = explainRecall([note], key, { now: now - 1, once });
  assert.deepEqual(visible.hits.map(h => h.note.text), [once.text]);
  const next = explainRecall([note], key, { now: now - 1 });
  assert.deepEqual(next.hits.map(h => h.note.text), [note.text]);
  const prompt = makeTurn(loadVault(scope).roles[0]!, next.hits.map(h => h.note), "请确认");
  assert.doesNotMatch(prompt, /仅一次|旧规则|中文在上|合成验收|expiresAt/u);
  assert.equal(explainRecall([note], key, { now }).hits.length, 0);
  assert.equal(data.size, 0);
});

test("K02/K05 · 两类共享分别确认，当前项目同键优先，删除时保护共享选项和相邻项目", async () => {
  const share = { op: "remember", key, scope: "shared", text: "原文排在上面",
    meta: { kind: "preference", source: "手动输入" } } as const;
  await assert.rejects(saveKnowledge(scope, "lan", share, initial()), /确认/);
  const saved = await saveKnowledge(scope, "lan", { ...share, confirmShared: true }, initial());
  const local = await saveKnowledge(scope, "lan", { ...decision, meta: { ...decision.meta, recipients: ["ze"] } }, saved.revision);
  assert.equal(recall(local.notes.lan!, key)[0]?.text, decision.text);
  assert.equal(recall(local.notes.ze!, key)[0]?.text, decision.text);
  const del = { op: "forget", scope: "project", key } as const;
  await assert.rejects(saveKnowledge(scope, "lan", del, local.revision), /屏蔽/);
  const gone = await saveKnowledge(scope, "lan", { ...del, maskShared: true }, local.revision);
  assert.deepEqual(recall(gone.notes.lan!, key), []);
  assert.deepEqual(gone.notes.ze, []);
  assert.equal(recall(loadVault(sibling).notes.lan!, key)[0]?.text, share.text);
  assert.deepEqual(loadVault(sibling).notes.ze, []);
  const next = await saveKnowledge(scope, "lan", { op: "unmask", scope: "shared", key }, gone.revision);
  assert.equal(recall(next.notes.lan!, key)[0]?.text, share.text);
});

test("K03/K05 · 多个授权方的同键分歧须显式选择，导出和迁移不复制授权", async () => {
  const initialNote = { ...decision, meta: { ...decision.meta, recipients: ["ze"] } };
  const a = await saveKnowledge(scope, "lan", initialNote, initial());
  const b = await saveKnowledge(scope, "chen", { ...initialNote, text: "跟随主语言" }, a.revision);
  const plan = explainRecall(b.notes.ze!, key);
  assert.equal(plan.conflicts.length, 1);
  assert.deepEqual(plan.hits, []);
  assert.equal(explainRecall(b.notes.ze!, key, { choices: { [key]: "chen" } }).hits[0]?.note.text, "跟随主语言");
  assert.equal(exportNotes(b.notes.ze!, "project"), "");
  assert.deepEqual(portableNotes(b.notes).ze, []);
  const old = b.roles.find(r => r.id === "ze")!;
  const removed = removePersona(scope, old.id, b.revision);
  const recreated = savePersona(scope, old, removed.revision);
  assert.deepEqual(recreated.notes.ze, []);
});

test("K04 · 清空旧值和更正原因后重放、还原旧客户端文档和 Markdown 都不能静默复活", async () => {
  const change = { ...decision, meta: { ...decision.meta, recipients: ["ze"] } };
  const first = await saveKnowledge(scope, "lan", change, initial());
  const next = await saveKnowledge(scope, "lan", { ...change, op: "correct", text: "跟随主语言", reason: "原选择失效" }, first.revision);
  const backup = value(scope);
  const gone = await saveKnowledge(scope, "lan", { op: "forget", scope: "project", key }, next.revision);
  assert.doesNotMatch(body(), /中文在上|跟随主语言|原选择失效|字幕布局|验收复盘/u);
  assert.ok(data.get(erasureStorageKey(scope)));
  await assert.rejects(saveKnowledge(scope, "lan", change, first.revision), /重新载入/);
  await assert.rejects(importKnowledge(scope, "lan", "## 字幕布局\n中文在上", "project", gone.revision), /遗忘/);
  assert.deepEqual(loadVault(scope), gone);
  const unrelated = await importKnowledge(scope, "lan", "## 字体\n黑体", "project", gone.revision);
  assert.equal(unrelated.notes.lan?.[0]?.text, "黑体");
  data.set(vaultStorageKey(scope), backup);
  assert.throws(() => loadVault(scope), /保留原记录/);
  assert.equal(value(scope), backup);
});

test("K04 · 写入失败不宣称已遗忘，保留旧资料及此前的遗忘标记", async () => {
  const change = { ...decision, meta: { ...decision.meta, recipients: ["ze"] } };
  const first = await saveKnowledge(scope, "lan", change, initial());
  const old = value(scope);
  localStorage.setItem = (name, text) => {
    if (name === vaultStorageKey(scope)) throw Error("private fault");
    data.set(name, text);
  };
  await assert.rejects(saveKnowledge(scope, "lan", { op: "forget", scope: "project", key }, first.revision), /存储空间/);
  assert.equal(value(scope), old);
  assert.deepEqual(loadVault(scope), first);
  assert.equal(data.has(erasureStorageKey(scope)), false);
});

test("过期授权从角色视图剔除，旧修订和伪造的接收人不能覆盖项目内容", () => {
  const state: KnowledgeState = { shared: {}, projects: {}, roles: [{ id: "lan" }, { id: "ze" }] };
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const change = { key, op: "remember", text: "测试", confirmRecipients: true,
    meta: { ...decision.meta, recipients: ["ze"], expiresAt } } as const;
  changeKnowledge(state, "a", "lan", "project", { ...change, meta: { ...change.meta, recipients: ["ze"] } });
  assert.equal(knowledgeView(state, "a").ze?.length, 1);
  assert.deepEqual(knowledgeView(state, "a", Date.parse(expiresAt)).ze, []);
  assert.deepEqual(knowledgeView(state, "b").ze, []);
  const saved = editNote(scope, "lan", { op: "remember", scope: "project", key, text: "旧任务" }, initial());
  assert.throws(() => editNote(sibling, "lan", { op: "forget", scope: "project", key }, saved.revision));
  assert.equal(data.size, 1);
});
