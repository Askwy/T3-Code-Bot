import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "vite-plus/test";
import {
  editNote,
  exportNotes,
  importNotes,
  loadVault,
  recall,
  removePersona,
  savePersona,
  vaultStorageKey,
  type VaultScope,
} from "./storage.ts";

const one: VaultScope = { environmentId: "local", projectId: "alpha", root: "D:\\Example A" };
const two = { ...one, projectId: "beta" };
const sibling = { ...one, root: "D:\\Example B" };
const remote = { ...one, environmentId: "remote" };
const role = { id: "r-11", name: "白桦", job: "剧本顾问", avatar: "he", soul: "先说人物动作。" };
const local = { op: "remember", scope: "project", key: "主角", text: "小满修表。" } as const;
const shared = { ...local, scope: "shared", key: "格式", text: "先给两条建议。", pinned: true } as const;
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const data = new Map<string, string>();
let writes = 0;

beforeEach(() => {
  writes = 0;
  data.clear();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem(key: string) { return data.get(key) ?? null; },
      setItem(key: string, value: string) {
        data.set(key, value);
        writes++;
      },
    },
  });
});
afterEach(() => {
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

test("bot · 初次进入无需写入，也不创建演示聊天或个人记忆", () => {
  const first = loadVault(one);
  assert.deepEqual(first.roles.map((r) => r.id), ["bot", "lan", "ze", "orange", "chen", "he"]);
  assert.ok(Object.values(first.notes).every((entries) => !entries.length));
  first.roles[0]!.soul = "未保存";
  assert.notEqual(loadVault(one).roles[0]!.soul, "未保存");
  assert.equal(writes, 0);
});

test("bot · 角色与共享记忆跟随环境，本项目记忆不跟随项目名、兄弟目录或角色", () => {
  const initial = savePersona(one, role, loadVault(one).revision);
  const changed = editNote(one, role.id, local, initial.revision);
  const saved = editNote(one, role.id, shared, changed.revision);
  assert.deepEqual(loadVault(one), saved);
  assert.deepEqual(loadVault({ ...one, root: "d:/EXAMPLE A/./" }), saved);
  for (const scope of [two, sibling]) {
    const other = loadVault(scope);
    assert.equal(other.roles.at(-1)?.name, role.name);
    assert.deepEqual(other.notes[role.id]?.map((n) => n.key), ["格式"]);
    assert.deepEqual(other.notes.lan, []);
    assert.ok(!JSON.stringify(other).includes(local.text));
  }
  assert.ok(!JSON.stringify(loadVault(remote)).includes(role.name));
  assert.equal(data.size, 1);
});

test("bot · 不能用不同工程或环境的空版本写入，Linux 根目录区分大小写", () => {
  const first = loadVault(one);
  for (const other of [two, sibling, remote]) {
    assert.throws(() => savePersona(other, role, first.revision), /重新载入/u);
  }
  for (const root of ["", "relative", "D:/A/../B"]) {
    assert.throws(() => loadVault({ ...one, root }), /有效的项目/u);
  }
  assert.equal(writes, 0);
  const scope = { ...one, root: "/Work/Project" };
  editNote(scope, "ze", local, loadVault(scope).revision);
  assert.deepEqual(loadVault({ ...scope, root: "/work/project" }).notes.ze, []);
});

test("bot · 一条记忆只修改一个角色，项目记忆遮蔽同键共享记忆", () => {
  const created = editNote(one, "lan", shared, loadVault(one).revision);
  const changed = editNote(one, "lan", { ...local, key: "格式" }, created.revision);
  const recalled = recall(changed.notes.lan!, "格式是什么？");
  assert.deepEqual(recalled, [{ key: "格式", text: local.text, scope: "project", pinned: false }]);
  assert.equal(recall(loadVault(two).notes.lan!, "")[0]?.text, shared.text);
  const forgotten = editNote(one, "lan", { op: "forget", scope: "project", key: "格式" }, changed.revision);
  assert.equal(recall(forgotten.notes.lan!, "")[0]?.scope, "shared");
  assert.throws(() => editNote(one, "lan", local, created.revision), /重新载入/u);
  assert.deepEqual(loadVault(one), forgotten);
});

test("bot · 支持手改 Markdown、置顶、按范围导出，重复导入幂等，冲突不能部分保存", () => {
  const markdown = "\uFEFF## ! Style\r\n喜欢短句。\r\n\r\n## 场景\r\n钟表店。\r\n第二层。\r\n";
  const first = importNotes(one, "lan", markdown, "project", loadVault(one).revision);
  assert.deepEqual(importNotes(one, "lan", markdown, "project", first.revision), first);
  assert.equal(writes, 1);
  assert.throws(() => importNotes(one, "lan", "## 新的\n不会保存。\n\n## ＳＴＹＬＥ\n新写法。", "project", first.revision), /同名/u);
  assert.equal(writes, 1);
  const next = editNote(one, "lan", shared, first.revision);
  assert.equal(exportNotes(next.notes.lan!, "project"), "## ! Style\n喜欢短句。\n\n## 场景\n钟表店。\n第二层。\n");
  assert.equal(exportNotes(next.notes.lan!, "shared"), "## ! 格式\n先给两条建议。\n");
  const before = JSON.stringify([...data]);
  assert.equal(recall(next.notes.lan!, "场景\tPRIVATE-query " + "长".repeat(7000))[0]?.key, "场景");
  assert.equal(JSON.stringify([...data]), before);
});

test("bot · 删除角色清除同环境所有项目的该角色记忆，最后一位受保护", () => {
  const added = savePersona(one, role, loadVault(one).revision);
  editNote(one, role.id, local, added.revision);
  const fromTwo = editNote(two, role.id, local, loadVault(two).revision);
  editNote(two, role.id, shared, fromTwo.revision);
  const stale = loadVault(one);
  const gone = removePersona(one, role.id, stale.revision);
  assert.ok(!JSON.stringify([...data]).includes(local.text));
  assert.ok(!JSON.stringify([...data]).includes(shared.text));
  assert.throws(() => savePersona(one, role, stale.revision), /重新载入/u);
  let result = savePersona(one, role, gone.revision);
  assert.deepEqual(loadVault(two).notes[role.id], []);
  for (const profile of gone.roles) result = removePersona(one, profile.id, result.revision);
  assert.throws(() => removePersona(one, role.id, result.revision), /至少保留/u);
  assert.deepEqual(result, loadVault(one));
});

test("bot · 拒绝无效角色字段、未授权范围及敏感档案，不回显或保存原文", () => {
  const rev = loadVault(one).revision;
  for (const patch of [{ id: "__proto__" }, { id: "abc/def" }, { id: "ghp_" + "PRIVATE-example" }, { name: "小岚" },
    { avatar: "https://example.test/secret" }, { soul: "密码=PRIVATE-value" }, { job: "C:\\PRIVATE-sample" }]) {
    assert.throws(() => savePersona(one, { ...role, ...patch }, rev),
      (e) => e instanceof Error && !e.message.includes("PRIVATE"));
  }
  assert.throws(() => importNotes(one, "lan", "## 令牌\nPRIVATE-value", "project", rev));
  assert.throws(() => editNote(one, "lan", { ...local, scope: "unknown" as "project" }, rev));
  assert.equal(writes, 0);
});

test("bot · 存储损坏、只读或空间不足不会退回默认值覆盖资料", () => {
  const first = editNote(one, "lan", shared, loadVault(one).revision);
  const snapshot = data.get(vaultStorageKey(one));
  localStorage.setItem = () => { throw new Error("PRIVATE-quota"); };
  assert.throws(() => editNote(one, "lan", local, first.revision), /空间与权限/u);
  assert.equal(data.get(vaultStorageKey(one)), snapshot);
  data.set(vaultStorageKey(one), JSON.stringify({ ...JSON.parse(snapshot!), messages: ["PRIVATE-other"] }));
  assert.throws(() => loadVault(one), /已保留原记录/u);
  data.set(vaultStorageKey(one), "{PRIVATE-corrupt");
  assert.throws(() => loadVault(one), /已保留原记录/u);
  assert.throws(() => removePersona(one, "lan", first.revision), /已保留原记录/u);
  assert.equal(data.get(vaultStorageKey(one)), "{PRIVATE-corrupt");
  localStorage.getItem = () => { throw new Error("PRIVATE-no-access"); };
  assert.throws(() => loadVault(one), /本机存储不可用/u);
});
