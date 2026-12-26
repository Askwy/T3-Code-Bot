// Local profile storage remains intact when users explicitly link an archive.
import { commitArchive, connection, frozen, linked } from "./archive";
import {
  changeKnowledge, checkSharedCapacity, knowledgeView, recallPlan, retireKnowledge,
  type KnowledgeChange, type KnowledgeState, type Layer, type MemoryNote, type RecallOptions,
} from "./core/knowledge.mjs";
export type { KnowledgeChange, MemoryNote, NoteMeta } from "./core/knowledge.mjs";
// Each environment is one document: a role deletion or an import is one setItem.
import {
  encodeMemories,
  memoryKeyId,
  parseMemories,
  validateRoleText,
  type MemoryChange,
  type MemoryEntry,
} from "./core/role-memory.mjs";

export type VaultScope = { environmentId: string; projectId: string; root: string };
export type Persona = {
  id: string;
  name: string;
  job: string;
  avatar: string;
  soul: string;
  revision: string;
};
type Profile = Omit<Persona, "revision">;
type Erasure = { id: string; scope: Layer; digest: string };
export type Vault = { roles: Persona[]; notes: Record<string, MemoryNote[]>; revision: string; archiveId?: string;
  erasures?: Erasure[] };

type Stored = Omit<KnowledgeState, "roles"> & {
  erasure?: string;
  forgotten?: Record<string, Erasure & { place: string | null }>;
  version: 1;
  environmentId: string;
  revision: string;
  roles: Persona[];
};

const defaults = [
  ["bot", "项目管家", "全局统筹", "把目标拆成可执行的步骤，跟踪进度、依赖和风险。交接时分清已验证的结果与未完成的工作。"],
  ["lan", "小岚", "产品设计师", "先理解用户要完成的任务，再给出具体的界面和交互方案。兼顾信息层级、无障碍和窄窗口体验。"],
  ["ze", "阿泽", "前端开发", "结合现有组件和数据流提出实现方案，说明最小改动、性能影响和验证方法。不把未执行的操作当作结果。"],
  ["orange", "橙子", "文案编辑", "用自然、简短的中文讲清用户下一步能做什么。给出可直接使用的文案，必要时提供不同语气的备选。"],
  ["chen", "北辰", "测试工程师", "从可复现步骤入手，核对边界、异常和回归场景。报告问题时说明影响、复现条件和可验证的预期。"],
  ["he", "青禾", "研究助理", "整理已有资料，标清来源、时间和证据边界。区分事实、推断与尚需验证的假设。"],
] as const;

const conflict = "角色资料已在其他位置更新，请重新载入后再修改。";
const corrupt = "本机角色资料无法核验，已保留原记录。请检查本地存储或恢复备份。";
const invalidScope = "无法确定当前环境或项目，请先打开一个有效的项目。";
const bindings = new Map<string, string>();

function required(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function validText(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.trim() === value &&
    !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value);
}

// The host supplies an absolute project root. Ignore drive-letter case, slash
// direction and trailing separators on Windows, but keep distinct Unix roots.
function canonicalRoot(path: string) {
  required(validText(path), invalidScope);
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(path);
  const normalized = windows ? path.replaceAll("\\", "/").toLowerCase() : path;
  required(windows || normalized.startsWith("/"), invalidScope);
  const parts = normalized.split("/").filter((part) => part && part !== ".");
  required(parts.length && !parts.includes(".."), invalidScope);
  return (windows ? "win:" : "posix:") + parts.join("/");
}

export function vaultStorageKey(scope: VaultScope) {
  required(validText(scope.environmentId), invalidScope);
  return "t3code:bot:roles:v1:" + scope.environmentId;
}

export function erasureStorageKey(scope: VaultScope) {
  return "t3code:bot:erasure:v1:" + scope.environmentId;
}

function projectKey(scope: VaultScope) {
  required(validText(scope.projectId), invalidScope);
  return JSON.stringify([scope.projectId, canonicalRoot(scope.root)]);
}

function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// A revision observed in project A cannot be used to update project B, even
// when their underlying environment document is identical. No paths in receipts.
function revision(scope: VaultScope, state: Stored) {
  const key = JSON.stringify([state.environmentId, projectKey(scope)]);
  const nonce = bindings.get(key) ?? newId();
  bindings.set(key, nonce);
  return nonce + ":" + state.revision;
}

function fresh(scope: VaultScope): Stored {
  return {
    version: 1,
    environmentId: scope.environmentId,
    revision: "initial",
    roles: defaults.map(([id, name, job, soul]) => ({
      id, name, job, avatar: id, soul, revision: "initial",
    })),
    shared: {},
    projects: {},
  };
}

function profileFields(raw: Profile): Profile {
  required(raw && typeof raw === "object", "请核对角色资料。");
  const { id, avatar } = raw;
  required(typeof id === "string" && /^[a-zA-Z0-9_-]{1,64}$/u.test(id) &&
    !(id in Object.prototype) && id !== "prototype" && validateRoleText(id) === id, "角色标识无效。");
  required(defaults.some(([key]) => avatar === key), "请选择可用的角色头像。");
  const name = validateRoleText(raw.name);
  const job = validateRoleText(raw.job);
  required(!name.includes("\n") && [...name].length <= 32 && !job.includes("\n") &&
    [...job].length <= 80, "名称限 32 字，角色职责限 80 字，请使用单行文本。");
  return { id, name, job, avatar, soul: validateRoleText(raw.soul) };
}

const nameKey = (name: string) => name.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
const isMap = (value: unknown) => !!value && typeof value === "object" && !Array.isArray(value);

function readRaw(key: string) {
  try {
    return globalThis.localStorage.getItem(key);
  } catch {
    throw new Error("本机存储不可用，请允许 T3 使用本地存储。");
  }
}

function decode(raw: string | null, scope: VaultScope): Stored {
  const stamp = readRaw(erasureStorageKey(scope));
  if (raw === null) {
    required(stamp === null, corrupt);
    return fresh(scope);
  }
  try {
    const state: Stored = JSON.parse(raw);
    required(state.version === 1 && state.environmentId === scope.environmentId &&
      Object.keys(state).every((key) => ["version", "environmentId", "revision", "roles", "shared", "projects", "knowledge", "masked", "erasure", "forgotten"].includes(key)) &&
      validText(state.revision) && Array.isArray(state.roles) && state.roles.length &&
      isMap(state.shared) && isMap(state.projects), corrupt);
    required((state.erasure ?? null) === stamp &&
      (state.erasure === undefined ? state.forgotten === undefined :
        validText(state.erasure) && isMap(state.forgotten) &&
        Object.entries(state.forgotten!).every(([key, value]) => /^[a-f0-9]{64}$/u.test(value.digest) &&
          (value.scope === "shared" ? value.place === null : value.scope === "project" && validText(value.place)) &&
          key === JSON.stringify([value.place, value.scope, value.id, value.digest]))), corrupt);
    required((state.knowledge === undefined || isMap(state.knowledge)) &&
      (state.masked === undefined || (isMap(state.masked) && Object.values(state.masked).every(v => v === true))), corrupt);
    const ids = new Set<string>();
    const names = new Set<string>();
    state.roles = state.roles.map((r) => {
      const profile = profileFields(r);
      const alias = nameKey(profile.name);
      required(Object.keys(r).every((key) => ["id", "name", "avatar", "job", "soul", "revision"].includes(key)) &&
        validText(r.revision) && !ids.has(profile.id) && !names.has(alias), corrupt);
      ids.add(profile.id);
      names.add(alias);
      return { ...profile, revision: r.revision };
    });
    for (const [key, docs] of Object.entries(state.projects)) {
      required(key.startsWith("[") && isMap(docs), corrupt);
    }
    for (const docs of [state.shared, ...Object.values(state.projects)]) {
      required(Object.entries(docs).every(([id, text]) => ids.has(id) && typeof text === "string"), corrupt);
    }
    return state;
  } catch {
    throw new Error(corrupt);
  }
}

function project(scope: VaultScope, state: Stored): Vault {
  const binding = projectKey(scope);
  const erasures = Object.values(state.forgotten ?? {}).filter(marker =>
    marker.place === null || marker.place === binding)
    .map(({ id, scope, digest }) => ({ id, scope, digest }));
  return { roles: state.roles, notes: knowledgeView(state, binding), revision: revision(scope, state),
    ...(erasures.length ? { erasures } : {}) };
}

export function loadVault(scope: VaultScope): Vault {
  if (linked(scope)) {
    const link = connection(scope);
    if (link) return link.cache;
    // Placeholder only. Workspace renders a reconnect screen, never the old profile.
    return project(scope, fresh(scope));
  }
  return project(scope, decode(readRaw(vaultStorageKey(scope)), scope));
}

function update(
  scope: VaultScope,
  expectedRevision: string,
  change: (state: Stored) => boolean,
): Vault {
  const key = vaultStorageKey(scope);
  required(!frozen(scope), "此环境已使用本机档案，旧资料仅供备份。");
  const raw = readRaw(key);
  const state = decode(raw, scope);
  required(revision(scope, state) === expectedRevision, conflict);
  const priorStamp = state.erasure;
  const shared = JSON.stringify(state.shared);
  const changed = change(state);
  if (shared !== JSON.stringify(state.shared)) checkSharedCapacity(state, projectKey(scope));
  if (changed) state.revision = newId();
  const next = project(scope, state);
  // The synchronous UI API uses optimistic conflict detection. A stale tab
  // must refresh rather than silently replacing another window's edits.
  required(readRaw(key) === raw, conflict);
  if (!changed) return next;
  const value = JSON.stringify(state);
  const guard = erasureStorageKey(scope);
  const erasing = state.erasure && state.erasure !== priorStamp;
  // Keep the erasure generation outside the restorable document. A crash
  // between the two writes must fail closed, never load the older body.
  try {
    if (erasing) globalThis.localStorage.setItem(guard, state.erasure!);
    globalThis.localStorage.setItem(key, value);
  } catch {
    if (erasing && readRaw(key) === raw && readRaw(guard) === state.erasure) {
      if (priorStamp) globalThis.localStorage.setItem(guard, priorStamp);
      else globalThis.localStorage.removeItem(guard);
    }
    throw new Error("未能保存角色资料，请检查本机存储空间与权限。");
  }
  required(readRaw(key) === value && readRaw(guard) === (state.erasure ?? null), conflict);
  return next;
}

export function savePersona(scope: VaultScope, profile: Profile, expectedRevision: string): Vault {
  const fields = profileFields(profile);
  return update(scope, expectedRevision, (state) => {
    required(!state.roles.some((r) => r.id !== fields.id && nameKey(r.name) === nameKey(fields.name)),
      "已有同名角色，请更换名字。");
    const at = state.roles.findIndex((r) => r.id === fields.id);
    const next = { ...fields, revision: newId() };
    if (at < 0) state.roles.push(next);
    else state.roles[at] = next;
    return true;
  });
}

export function removePersona(scope: VaultScope, id: string, expectedRevision: string): Vault {
  return update(scope, expectedRevision, (state) => {
    required(state.roles.some((r) => r.id === id), "未找到该角色。");
    required(state.roles.length > 1, "请至少保留一个角色。");
    retireKnowledge(state, id);
    state.roles = state.roles.filter((role) => role.id !== id);
    delete state.shared[id];
    for (const [key, docs] of Object.entries(state.projects)) {
      delete docs[id];
      if (!Object.keys(docs).length) delete state.projects[key];
    }
    return true;
  });
}

export function editNote(
  scope: VaultScope, id: string, change: MemoryChange & { scope: Layer }, expectedRevision: string,
): Vault {
  const { scope: layer, ...op } = change;
  return update(scope, expectedRevision, state => {
    changeKnowledge(state, projectKey(scope), id, layer, op, true);
    return true;
  });
}

async function marker(scope: VaultScope, id: string, layer: Layer, key: string) {
  const place = layer === "shared" ? null : projectKey(scope);
  const bytes = new TextEncoder().encode(JSON.stringify([layer, id, memoryKeyId(key)]));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const digest = Array.from(new Uint8Array(hash), v => v.toString(16).padStart(2, "0")).join("");
  return { key: JSON.stringify([place, layer, id, digest]), value: { place, id, scope: layer, digest } };
}

export async function saveKnowledge(
  scope: VaultScope, id: string, change: KnowledgeChange & { scope: Layer }, expectedRevision: string,
): Promise<Vault> {
  const { scope: layer, ...op } = change;
  const deleted = (op.op === "forget" || op.op === "remember") && !linked(scope) ?
    await marker(scope, id, layer, op.key) : undefined;
  return commitArchive(scope, expectedRevision, { kind: "knowledge", id, scope: layer, change: op },
    () => update(scope, expectedRevision, state => {
      changeKnowledge(state, projectKey(scope), id, layer, op);
      if (op.op === "forget") {
        required(deleted, conflict);
        (state.forgotten ??= {})[deleted.key] = deleted.value;
        state.erasure = newId();
      } else if (op.op === "remember" && deleted && state.forgotten) delete state.forgotten[deleted.key];
      return true;
    }));
}

function mergeLocal(
  scope: VaultScope, id: string, incoming: MemoryEntry[], layer: Layer, revision: string, markers?: string[],
) {
  required(layer === "shared" || layer === "project", "记忆范围无效。");
  return update(scope, revision, state => {
    required(state.roles.some(r => r.id === id), "未找到该角色。");
    if (state.forgotten) required(markers && !markers.some(m => state.forgotten![m]),
      "导入内容包含已遗忘的键，请删除对应项后再导入。");
    const docs = layer === "shared" ? state.shared : (state.projects[projectKey(scope)] ??= {});
    const before = docs[id] ?? "";
    const entries = parseMemories(before);
    const existing = new Map(entries.map((entry) => [memoryKeyId(entry.key), entry]));
    for (const item of incoming) {
      const current = existing.get(memoryKeyId(item.key));
      if (!current) entries.push(item);
      else required(current.text === item.text && current.pinned === item.pinned,
        "同名记忆的内容或置顶状态有差异，请先核对。");
    }
    const after = encodeMemories(entries);
    if (after === before) return false;
    docs[id] = after;
    return true;
  });
}

export function importNotes(
  scope: VaultScope, id: string, text: string, layer: Layer, expectedRevision: string,
): Vault {
  return mergeLocal(scope, id, parseMemories(text), layer, expectedRevision);
}

export async function importKnowledge(
  scope: VaultScope, id: string, text: string, layer: Layer, expectedRevision: string,
): Promise<Vault> {
  const entries = parseMemories(text);
  const markers = await Promise.all(entries.map(async item => (await marker(scope, id, layer, item.key)).key));
  return commitArchive(scope, expectedRevision, { kind: "import", id, scope: layer, markdown: text },
    () => mergeLocal(scope, id, entries, layer, expectedRevision, markers));
}

function layerEntries(notes: MemoryNote[], layer: Layer) {
  return notes.filter((item) => item.scope === layer && !item.receivedFrom).map(({ key, text, pinned }) => ({ key, text, pinned }));
}

export function exportNotes(notes: MemoryNote[], layer: Layer) {
  required(layer === "shared" || layer === "project", "记忆范围无效。");
  return encodeMemories(layerEntries(notes, layer));
}

export function recallWords(query: string) {
  return Array.from(query.slice(0, 8192).replace(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, " "))
    .slice(0, 4096).join("");
}

export function explainRecall(notes: MemoryNote[], query: string, options: RecallOptions = {}) {
  return recallPlan(notes, recallWords(query), options);
}

export function recall(notes: MemoryNote[], query: string): MemoryNote[] {
  return explainRecall(notes, query).hits.map(({ note }) => note);
}
