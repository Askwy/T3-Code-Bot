import { useState } from "react";
import type { BotChoice, BotHost, BotModel } from "./host";
import { namespace, type Room } from "./rooms";
import type { VaultScope } from "./storage";
import "./modelDefaults.css";

type Layer = "project" | "environment";
type Default = BotModel | "project" | null;
type Entry = { raw: string | null; value: Default; error: string };
type Saved = Record<Layer, Entry>;
type Options = NonNullable<BotModel["options"]>;
type Descriptor = NonNullable<BotChoice["descriptors"]>[number];
const corrupt = "角色模型偏好不可读，请重新指定或清除该范围的覆盖。";
const conflict = "角色模型偏好已在其他窗口更新，请重新打开菜单核对。";
const invalid = "模型参数已失效或无法安全沿用，请重新选择。";
const safeId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= 300 && id.trim() === id &&
  !/[\p{Cc}\p{Cf}\u2028\u2029]|\b(?:bearer\s+|gh[pousr]_|github_pat_|sk-[\w-]{8,})/iu.test(id);
const safeOption = (id: string) => safeId(id) && !(id in Object.prototype) &&
  !/^(?:agent|session|security|tool)?mode$|permission|sandbox|approval|authorization|token$|secret|runtime|apikey|password|credential|prototype|bypass|accesslevel/iu
    .test(id.normalize("NFKC").replace(/[-_.\s]/gu, ""));
const pair = (model: BotModel) => JSON.stringify([model.instanceId, model.model]);
const label = (model: BotModel | null) => model ? model.instanceId + " · " + model.model : "未指定";

// Do not persist arbitrary host options, user-entered JSON, credentials or runtime controls.
function validShape(value: unknown): value is BotModel {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const model = value as BotModel;
  if (!Object.keys(model).every(k => ["instanceId", "model", "options"].includes(k)) ||
      !safeId(model.instanceId) || !safeId(model.model)) return false;
  const fields = model.options;
  return fields === undefined || (!!fields && typeof fields === "object" && !Array.isArray(fields) &&
    Object.entries(fields).every(([k, v]) => safeOption(k) && (typeof v === "boolean" || safeId(v))));
}
function fieldsFor(choice: BotChoice | null) {
  const rows = choice?.descriptors ?? [];
  return rows.filter(d => d.role !== "mode" && safeOption(d.id) &&
    rows.filter(other => other.id === d.id).length === 1 &&
    (d.type === "boolean" || (d.options.length > 0 &&
      d.options.every(o => safeId(o.id) && !d.promptInjectedValues?.includes(o.id)))));
}
function accepts(descriptor: Descriptor, value: string | boolean) {
  return descriptor.type === "boolean" ? typeof value === "boolean"
    : descriptor.options.some(option => option.id === value);
}
function check(models: BotChoice[], model: BotModel) {
  const matches = models.filter(({selection}) =>
    selection.instanceId === model.instanceId && selection.model === model.model);
  const chosen = matches.length === 1 ? matches[0]! : null;
  if (!chosen) return { chosen, error: "指定的模型不在当前目录中或匹配不唯一，请重新选择。" };
  if (chosen.disabled) return { chosen, error: "指定的模型" + chosen.disabled + "。" };
  const descriptors = fieldsFor(chosen);
  if (!validShape(model) || !Object.entries(model.options ?? {}).every(([key, value]) =>
      descriptors.some(d => d.id === key && accepts(d, value)))) {
    return { chosen, error: invalid };
  }
  return { chosen, error: "" };
}

// Separate keys prevent one project's edits from replacing another's layer.
// A project-level "project" record explicitly skips any environment override.
export function defaultKey(scope: VaultScope, roleId: string, layer: Layer) {
  return "bot:model-defaults:1:" + JSON.stringify([
    scope.environmentId, roleId, layer, layer === "project" ? namespace(scope) : null,
  ]);
}
function read(key: string): Entry {
  let raw: string | null = null;
  try {
    raw = globalThis.localStorage.getItem(key);
    if (raw === null) return { raw, value: null, error: "" };
    const record = JSON.parse(raw);
    if (record?.version === 1 && record.key === key && safeId(record.revision) &&
        (record.value === null || record.value === "project" || validShape(record.value))) {
      return { raw, value: record.value, error: "" };
    }
  } catch { /* Storage denied or corrupt. Do not silently inherit another instance. */ }
  return { raw, value: null, error: corrupt };
}
export function loadDefaults(scope: VaultScope, roleId: string): Saved {
  return {
    project: read(defaultKey(scope, roleId, "project")),
    environment: read(defaultKey(scope, roleId, "environment")),
  };
}
export async function saveDefault(scope: VaultScope, roleId: string, layer: Layer,
    prior: Entry, value: Default, host: BotHost) {
  const key = defaultKey(scope, roleId, layer);
  if (value && value !== "project") {
    if (!host.ready || !validShape(value)) throw Error(invalid);
    const { error } = check(host.models, value);
    if (error) throw Error(error);
  }
  // A clear also changes the revision, even if the resulting selection is empty.
  const commit = () => {
    if (globalThis.localStorage.getItem(key) !== prior.raw) throw Error(conflict);
    const raw = JSON.stringify({ version: 1, key, revision: crypto.randomUUID(), value });
    globalThis.localStorage.setItem(key, raw);
    if (globalThis.localStorage.getItem(key) !== raw) throw Error(conflict);
  };
  if (globalThis.navigator?.locks) await navigator.locks.request(key, async () => commit());
  else commit();
}

function defaultFor(host: BotHost, roleId: string, saved: Saved) {
  const project = !!(saved.project.value || saved.project.error);
  const entry = project ? saved.project : saved.environment;
  if (entry.error) return { planned: null, source: "角色偏好", error: entry.error };
  if (entry.value === "project") return { planned: host.defaultModel, source: "跟随项目", error: "" };
  if (entry.value) return { planned: entry.value, source: project ? "项目角色偏好" : "环境角色默认", error: "" };
  if (roleId === "bot" && host.currentModel) {
    return { planned: host.currentModel, source: "跟随主对话", error: "" };
  }
  return { planned: host.defaultModel, source: "跟随项目", error: "" };
}
export function startsWithMemory(scope: VaultScope, roleId: string, host: BotHost, prior: boolean) {
  if (!prior) return false;
  const saved = loadDefaults(scope, roleId);
  const next = defaultFor(host, roleId, saved);
  const inherited = roleId === "bot" ? host.currentModel ?? host.defaultModel : host.defaultModel;
  if (next.error) return false;
  if (!saved.project.value && !saved.environment.value) return true;
  return !!next.planned && !!inherited && next.planned.instanceId === inherited.instanceId;
}
export function resolveDefault(host: BotHost, roleId: string, saved: Saved,
    room: Pick<Room, "thread" | "model" | "binding">, current: BotModel | null) {
  const base = defaultFor(host, roleId, saved);
  const planned = room.model ?? (room.thread ? current : base.planned);
  const source = room.model ? "本次选择" : room.thread ? "T3 会话配置" : base.source;
  const match = planned ? check(host.models, planned) : { chosen: null, error: "" };
  const error = room.thread && (!current || current.instanceId !== planned?.instanceId ||
    (room.binding && room.binding.instanceId !== current.instanceId))
    ? "请先核对已绑定会话的模型实例，切换实例需另开对话。"
    : !room.thread && !room.model && base.error ? base.error : match.error;
  return { planned, chosen: match.chosen, model: error ? null : planned, source, error };
}

export function useModelDefaults(scope: VaultScope, roleId: string, host: BotHost,
    room: Room, current: BotModel | null, draft: string, draftInstanceId: string | null) {
  // Snapshot only this room's preference. Saving settings must never retarget an
  // existing turn. The editor reads live settings again whenever it opens.
  const [initial] = useState(() => loadDefaults(scope, roleId));
  const result = resolveDefault(host, roleId, initial, room, current);
  const stale = draft.trim() && draftInstanceId && draftInstanceId !== result.planned?.instanceId;
  const error = stale ? "草稿所属实例已变更。请选择原实例，或另开空白对话。" : result.error;
  function verify() {
    if (error || !result.model) throw Error(error || "模型目标已变化，请重新核对。");
    // The host performs the final capability/permission check on the live catalog.
    const issue = check(host.models, result.model).error;
    if (issue) throw Error(issue);
  }
  const options = Object.entries(result.model?.options ?? {}).map(([key, value]) =>
    key + "=" + String(value)).join(" · ");
  const summary = [result.source + " · " + label(result.planned), options,
    "宿主配置 · " + (room.thread ? label(current) : "发送时新建"),
    "实际执行型号未确认 · 费用未知"].filter(Boolean).join(" / ");
  return { ...result, error, verify, summary, roleId, scope, host };
}

type Settings = ReturnType<typeof useModelDefaults>;
const layerNames = { project: "本项目", environment: "当前环境" } as const;
function describe(entry: Entry) {
  return entry.error || (entry.value === "project" ? "跟随项目"
    : entry.value ? label(entry.value) : "未覆盖");
}
function initialModel(entry: Entry, planned: BotModel | null) {
  return entry.value === "project" ? null : entry.value ?? planned;
}

export function ModelDefaults({ state }: { state: Settings }) {
  const { scope, roleId, host, planned } = state;
  const [saved, replace] = useState(() => loadDefaults(scope, roleId));
  const [layer, setLayer] = useState<Layer>("project");
  const [model, choose] = useState(() => initialModel(saved.project, planned));
  const [status, notify] = useState("");
  const [busy, setBusy] = useState(false);
  const match = model ? check(host.models, model) : null;
  const active = match?.chosen ?? null;
  const options = model?.options ?? {};
  const next = defaultFor(host, roleId, saved);
  const issue = next.error || (next.planned && check(host.models, next.planned).error);
  function switchLayer(target: Layer) {
    setLayer(target);
    choose(initialModel(saved[target], planned));
    notify("");
  }
  function changeOption(id: string, encoded: string) {
    if (!model) return;
    const revised: Options = { ...options };
    if (encoded) revised[id] = JSON.parse(encoded) as boolean | string;
    else delete revised[id];
    choose({ ...model, options: revised });
    notify("");
  }
  async function save(value: Default) {
    setBusy(true);
    try {
      await saveDefault(scope, roleId, layer, saved[layer], value, host);
      const updated = loadDefaults(scope, roleId);
      replace(updated);
      choose(initialModel(updated[layer], planned));
      notify(layerNames[layer] + (value === null ? "覆盖已清除。" : "默认值已保存。") +
        "新建对话后生效，当前对话保持原选择。");
    } catch (e) {
      notify(e instanceof Error && [conflict, invalid].includes(e.message) ? e.message
        : "默认值保存失败，请检查本机存储和模型目录。");
    } finally { setBusy(false); }
  }
  return <details className="t3b-defaults" data-testid={"t3b-defaults-" + roleId}>
    <summary>角色默认模型 <span>{next.source}</span></summary>
    <div className="t3b-defaults-body">
      <div className="t3b-defaults-info">{state.summary}</div>
      <div className="t3b-defaults-info">新对话 · {label(next.planned)}{issue ? " · " + issue : ""}</div>
      <div className="t3b-defaults-layers" role="group" aria-label="偏好保存范围">
        {(["project", "environment"] as const).map(key =>
          <button key={key} type="button" aria-pressed={key === layer}
            onClick={() => switchLayer(key)} disabled={busy}>{layerNames[key]}</button>)}
      </div>
      <div className="t3b-defaults-info">{layerNames[layer]} · {describe(saved[layer])}</div>
      {layer === "environment" && (saved.project.value || saved.project.error) &&
        <div className="t3b-defaults-info">本项目有单独设置，清除项目覆盖后才会采用环境默认值。</div>}
      <label>指定模型
        <select disabled={busy} value={model ? pair(model) : ""} onChange={e => {
          const value = e.currentTarget.value;
          choose(host.models.find(c => pair(c.selection) === value)?.selection ?? null);
          notify("");
        }}>
          <option value="">请选择实例和模型</option>
          {model && !active && <option value={pair(model)} disabled>已不可用 · {label(model)}</option>}
          {host.models.map((item, index) =>
            <option key={index} value={pair(item.selection)} disabled={!!item.disabled}>
              {item.provider} · {item.selection.instanceId} / {item.label}{item.disabled ? " · " + item.disabled : ""}
            </option>)}
        </select>
      </label>
      {fieldsFor(active).map(d => <label key={d.id}>{d.label || d.id}
        <select value={JSON.stringify(options[d.id]) ?? ""} disabled={busy}
          onChange={e => changeOption(d.id, e.currentTarget.value)}>
          <option value="">跟随模型</option>
          {d.type === "boolean" ? <><option value="true">开启</option><option value="false">关闭</option></> :
            d.options.map(value => <option key={value.id} value={JSON.stringify(value.id)}>
              {value.label || value.id}</option>)}
        </select>
      </label>)}
      {match?.error && <div className="t3b-defaults-info" role="alert">{match.error}</div>}
      <div className="t3b-defaults-actions">
        <button type="button" disabled={busy || !model || !!match?.error || !host.ready}
          onClick={() => void save(model)}>保存默认</button>
        <button type="button" disabled={busy} onClick={() => void save("project")}>跟随项目</button>
        <button type="button" disabled={busy || (!saved[layer].value && !saved[layer].error)}
          onClick={() => void save(null)}>清除覆盖</button>
      </div>
      <div className="t3b-defaults-info" role="status">{status ||
        "仅影响该角色下次新建的对话。下方列表用于本次选择。"}</div>
    </div>
  </details>;
}
