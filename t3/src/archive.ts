import type { Vault, VaultScope } from "./storage";
import { archiveScope, endpoint, maxPacket, seal, unseal } from "./core/archive-wire.mjs";
import { namespace } from "./rooms";

type Link = { code: string; cache: Vault; checked: number };
export type Conflict = { index: string; role: string; kind: "profile"|"identity"|"note"|"forgotten"|"erased"|"erasure";
  before: unknown; after: unknown; layer: string };
export type Fallback = { role: string; key: string; text: string; masked: boolean; expiresAt?: string;
  projectRules: number };
export type Preview = { revision: string; added: number; same: number; skipped: number; conflicts: Conflict[];
  fallbacks?: Fallback[] };
const links = new Map<string, Link>();
export const archiveKey = (scope: VaultScope) => "bot:archive:1:" + scope.environmentId;
function marker(scope: VaultScope): { store: string; projects: string[] } | null {
  try {
    const raw=localStorage.getItem(archiveKey(scope));
    if(raw===null)return null;
    const parsed=JSON.parse(raw);
    if(!parsed.store || !Array.isArray(parsed.projects))throw Error();
    return parsed;
  }
  catch { throw Error("本机存储不可用，请允许 T3 使用本地存储。"); }
}
export const frozen=(scope:VaultScope)=>marker(scope)!==null;
export const linked=(scope:VaultScope)=>marker(scope)?.projects.includes(namespace(scope))??false;
export const connection = (scope: VaultScope) => links.get(namespace(scope));
export function withProfileLock<T>(scope:VaultScope,run:()=>Promise<T>) {
  if(!navigator.locks)throw Error("当前客户端不支持跨窗口协调，已停止修改。");
  return navigator.locks.request("bot:profiles:" + scope.environmentId,run);
}
export function checkStore(scope:VaultScope,cache:Vault) {
  const prior=marker(scope);
  if(!cache.archiveId || (prior && prior.store!==cache.archiveId))
    throw Error("当前连接对应另一份档案，请重新选择原档案。");
}
// Freeze the old environment before the first network mutation. If the
// acknowledgement is lost, the next connection offers a fresh preview.
export function beginMigration(scope:VaultScope, remote:Vault) {
  checkStore(scope,remote);
  if(!frozen(scope)) {
    const pending=JSON.stringify({store:remote.archiveId,projects:[],pending:crypto.randomUUID()});
    localStorage.setItem(archiveKey(scope),pending);
    return pending;
  }
  return undefined;
}
// Only a confirmed transaction rollback can release a marker installed by
// this exact attempt. Lost replies and pre-existing bindings stay frozen.
export function rollbackMigration(scope:VaultScope, pending:string|undefined, error:unknown) {
  if(pending && error instanceof Error && "code" in error && error.code==="REJECTED" &&
    localStorage.getItem(archiveKey(scope))===pending) localStorage.removeItem(archiveKey(scope));
}
const offline = "未连接本机档案，已暂停写入与发送。请重新连接并刷新。";
const stale = "本机档案已更新。请刷新档案，核对变更后再操作。";

// Retain the pairing only. A stale body cannot be used by another mounted
// project after a shared correction or deletion in this client.
function clearProjection(link: Link) {
  link.cache = { ...link.cache, notes: {}, revision: "stale" };
}

export async function exchange<T>(scope: VaultScope, code: string, message: object): Promise<T> {
  const send = await prepareExchange<T>(scope, code, message);
  return send();
}

// Construct and size-check the exact request before freezing the first
// client. Encryption can reject a merge even if the smaller preview fit.
export async function prepareExchange<T>(scope: VaultScope, code: string, message: object) {
  const parts = /^([1-9]\d{3,4})\.([a-f0-9]{64})$/.exec(code.trim());
  if (!parts || Number(parts[1]) > 65535 || Number(parts[1]) < 1024) throw Error("请完整粘贴本机连接码。");
  const key = parts[2]!;
  const requestId = crypto.randomUUID();
  const binding = await archiveScope(scope);
  const body = await seal(key, "request", { requestId, binding, message });
  return async (): Promise<T> => {
    let result: unknown;
    try {
      const response = await fetch("http://127.0.0.1:" + parts[1] + endpoint, {
        method: "POST", credentials: "omit", cache: "no-store", redirect: "error",
        headers: { "Content-Type": "application/octet-stream" }, body, signal: AbortSignal.timeout(5000)
      });
      if (!response.ok || Number(response.headers.get("Content-Length")) > maxPacket) throw Error();
      result = await unseal(key, "reply:" + requestId, new Uint8Array(await response.arrayBuffer()));
    } catch { throw Error(offline); }
    if (!result || typeof result !== "object") throw Error(offline);
    if ("error" in result) {
      const error=Error(typeof result.error === "string" ? result.error : offline);
      if ("code" in result && result.code==="REJECTED") throw Object.assign(error,{code:"REJECTED"});
      throw error;
    }
    return result as T;
  };
}

export function connect(scope: VaultScope, code: string, cache: Vault) {
  if (!cache.roles.length) throw Error("请先迁入角色。");
  checkStore(scope,cache);
  const key=namespace(scope);
  if(!linked(scope)){
    const projects=[...(marker(scope)?.projects??[]),key];
    localStorage.setItem(archiveKey(scope),JSON.stringify({store:cache.archiveId,projects}));
  }
  links.set(key, { code, cache, checked: Date.now() });
}
export function disconnect(scope: VaultScope) {
  // Keep the marker so a reload cannot silently switch back to a stale source.
  links.delete(namespace(scope));
}

export async function refreshArchive(scope: VaultScope): Promise<Vault> {
  const link = connection(scope);
  if (!link) throw Error(offline);
  const cache = await exchange<Vault>(scope, link.code, { op: "read" });
  if (link !== connection(scope)) throw Error(stale);
  connect(scope, link.code, cache);
  return cache;
}
export async function verifyArchive(scope: VaultScope, expected: string) {
  if (!linked(scope)) {
    if (frozen(scope) || !expected.includes(":")) throw Error(offline);
    return;
  }
  const link = connection(scope);
  if (!link) throw Error(offline);
  const result = await exchange<{ revision: string }>(scope, link.code, { op: "check" });
  if (connection(scope) !== link) throw Error(stale);
  if (result.revision !== expected) {
    clearProjection(link);
    throw Object.assign(Error(stale), { code: "ARCHIVE_STALE" });
  }
  link.checked = Date.now();
}
export async function commitArchive(scope: VaultScope, expectedRevision: string, edit: object,
  local: () => Vault): Promise<Vault> {
  if (!linked(scope)) {
    const run = async () => {
      if (linked(scope)) throw Error(stale);
      return local();
    };
    return withProfileLock(scope,run);
  }
  const link = connection(scope);
  if (!link) throw Error(offline);
  const cache = await exchange<Vault>(scope, link.code, { op: "apply", operationId: crypto.randomUUID(),
    expectedRevision, edit });
  if (connection(scope) !== link) throw Error(stale);
  for (const other of links.values()) {
    if (other !== link && other.cache.archiveId === cache.archiveId) clearProjection(other);
  }
  connect(scope, link.code, cache);
  return cache;
}
