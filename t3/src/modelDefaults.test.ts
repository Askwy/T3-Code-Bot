import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vite-plus/test";
import type { BotChoice, BotHost, BotModel } from "./host";
import { defaultKey, loadDefaults, resolveDefault, saveDefault, startsWithMemory } from "./modelDefaults";

const scope = { environmentId: "desk", projectId: "player", root: "D:\\Player" };
const alternate = { ...scope, projectId: "other", root: "D:\\Other" };
const a = { instanceId: "studio", model: "base" };
const b = { instanceId: "studio", model: "plus" };
const c = { instanceId: "remote", model: "plus" };
const room = { thread: null, model: null };
const descriptors: BotChoice["descriptors"] = [
  { type: "select", id: "effort", label: "思考", options: [{ id: "high", label: "高" }] },
  { type: "boolean", id: "fast", label: "快速" },
  { type: "boolean", id: "unsafe", label: "会话模式", role: "mode" },
  { type: "boolean", id: "approvalPolicy", label: "审批" },
  { type: "select", id: "style", label: "风格", promptInjectedValues: ["write"],
    options: [{ id: "write", label: "额外指令" }] },
];
const host: BotHost = {
  ready: true, error: null, currentModel: b, defaultModel: a,
  models: [a, b, c].map(selection => ({
    provider: selection.instanceId, label: selection.model, selection,
    ...(selection === b ? { descriptors } : {}),
  })),
};
const data = new Map<string, string>();
beforeEach(() => {
  data.clear();
  vi.stubGlobal("localStorage", {
    getItem(key: string) { return data.get(key) ?? null; },
    setItem(key: string, value: string) { data.set(key, value); },
  });
});
afterEach(() => vi.unstubAllGlobals());

function defaults(roleId = "lan") {
  return loadDefaults(scope, roleId);
}
const save = (model: BotModel | "project" | null, layer: "environment" | "project" = "project") =>
  saveDefault(scope, "lan", layer, defaults()[layer], model, host);

test("P01 · 角色、环境、项目和真实目录范围隔离，临时选择不写入偏好", async () => {
  assert.deepEqual(resolveDefault(host, "bot", defaults("bot"), room, null).model, b);
  assert.equal(data.size, 0);
  const selection = { ...b, options: { effort: "high", fast: false } };
  await save(selection);
  assert.deepEqual(resolveDefault(host, "lan", defaults(), room, null).model, selection);
  assert.deepEqual(resolveDefault(host, "lan", defaults(), { ...room, model: a }, null).model, a);
  assert.deepEqual(resolveDefault(host, "ze", defaults("ze"), room, null).model, a);
  assert.deepEqual(defaults().project.value, selection);
  for (const change of [{ root: "D:/Other" }, { projectId: "beta" }, { environmentId: "test" }]) {
    assert.equal(loadDefaults({ ...scope, ...change }, "lan").project.value, null);
  }
  assert.deepEqual(loadDefaults({ ...scope, root: "d:/player/" }, "lan").project.value, selection);
  assert.equal(data.size, 1);
});

test("P02 · 目录失效、截断或参数变化时停止，不改投同名型号", async () => {
  await save({ ...b, options: { effort: "high" } });
  const selected = host.models[1]!;
  for (const models of [
    [host.models[0]!, host.models[2]!],
    [{ ...selected, disabled: "模型目录不完整" }],
    [{ ...selected, descriptors: [] }],
    [selected, selected],
  ]) {
    const result = resolveDefault({ ...host, models }, "lan", defaults(), room, null);
    assert.equal(result.model, null);
    assert.ok(result.error);
    assert.equal(result.planned?.instanceId, b.instanceId);
  }
  for (const options of [
    { unsafe: true }, { approvalPolicy: true }, { effort: "other" }, { fast: "true" },
    { style: "write" }, { unknown: false }, { constructor: "x" },
  ] as Record<string, string | boolean>[]) {
    await assert.rejects(save({ ...b, options }), /参数/);
  }
  assert.deepEqual(defaults().project.value, { ...b, options: { effort: "high" } });
});

test("P03 · 切换服务商默认值不带入上次记忆，也不能重定向已有对话", async () => {
  await save(c);
  assert.equal(startsWithMemory(scope, "lan", host, true), false);
  assert.equal(startsWithMemory(scope, "ze", host, true), true);
  assert.equal(startsWithMemory(scope, "ze", host, false), false);
  const bound = { thread: "linked", model: null };
  assert.deepEqual(resolveDefault(host, "lan", defaults(), bound, a).model, a);
  assert.equal(resolveDefault(host, "lan", defaults(), { ...bound, model: c }, a).model, null);
  assert.equal(resolveDefault(host, "lan", defaults(), bound, null).model, null);
});

test("P04 · 已绑定会话读宿主配置，下一回合临时选择不能覆盖默认值", async () => {
  await save(c);
  const bound = { thread: "linked", model: null };
  assert.equal(resolveDefault(host, "lan", defaults(), bound, a).source, "T3 会话配置");
  assert.deepEqual(resolveDefault(host, "lan", defaults(), { ...bound, model: b }, a).model, b);
  assert.deepEqual(resolveDefault(host, "lan", defaults(), room, null).model, c);
});

test("P05 · 项目覆盖、跟随项目、清除覆盖及回到环境继承", async () => {
  const fresh = () => resolveDefault(host, "lan", defaults(), room, null).model;
  await save(c, "environment");
  assert.deepEqual(fresh(), c);
  await save(b);
  assert.deepEqual(fresh(), b);
  assert.deepEqual(resolveDefault(host, "lan", loadDefaults(alternate, "lan"), room, null).model, c);
  await save("project");
  assert.deepEqual(fresh(), a);
  await save(null);
  assert.deepEqual(fresh(), c);
  await save(null, "environment");
  assert.deepEqual(fresh(), a);
});

test("修订冲突和损坏的本机记录不会悄悄改用其他服务商", async () => {
  const stale = defaults().project;
  await save(b);
  await save(null);
  await assert.rejects(saveDefault(scope, "lan", "project", stale, c, host), /其他窗口/);
  data.set(defaultKey(scope, "lan", "project"), "{");
  const result = resolveDefault(host, "lan", defaults(), room, null);
  assert.ok(result.error);
  assert.equal(result.model, null);
  await save(null);
  assert.deepEqual(resolveDefault(host, "lan", defaults(), room, null).model, a);
});
