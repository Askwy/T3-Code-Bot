import { useEffect, useRef, useState } from "react";
import { Database, X } from "lucide-react";
import { beginMigration, checkStore, connect, connection, exchange, linked, prepareExchange,
  rollbackMigration, withProfileLock, type Fallback, type Preview } from "./archive";
import { loadVault, type Vault, type VaultScope } from "./storage";
import { portableNotes } from "./core/knowledge.mjs";

type Props = { scope: VaultScope; onClose: () => void; onReady: (data: Vault) => void };
type Choice = "keep" | "incoming" | "mask" | {rename: string};
type Plan = { data: Vault; remote: Vault; preview: Preview; operationId: string };
const label = (value: unknown) => {
  if (!value || typeof value !== "object") return "无";
  if ("key" in value && "text" in value) {
    const meta = "meta" in value && value.meta && typeof value.meta === "object" ? value.meta : undefined;
    return [value.key, value.text, "pinned" in value && value.pinned && "置顶",
      "masked" in value && value.masked && "本项目已屏蔽",
      meta && "source" in meta && meta.source, meta && "version" in meta && meta.version,
      meta && "confirmedBy" in meta && meta.confirmedBy,
      meta && "confirmedAt" in meta && typeof meta.confirmedAt === "string" &&
        ("确认于 " + new Date(meta.confirmedAt).toLocaleString("zh-CN")),
      meta && "history" in meta && Array.isArray(meta.history) &&
        meta.history.map(row=>"旧值 " + row.text + " · " + row.reason +
          "（" + new Date(row.endedAt).toLocaleString("zh-CN") + "）").join("、"),
      meta && "expiresAt" in meta && typeof meta.expiresAt === "string" &&
        ("有效至 " + new Date(meta.expiresAt).toLocaleString("zh-CN"))].filter(Boolean).join(" · ");
  }
  return "name" in value && "soul" in value ? [value.name,"job" in value?value.job:"",
    "avatar" in value?"头像 "+String(value.avatar):"",value.soul].join(" · ") : "";
};

export function bindingFor(scope: VaultScope) {
  const bytes = new TextEncoder().encode(JSON.stringify([scope.environmentId,scope.projectId]));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"");
}
export function ArchiveDialog({scope,onClose,onReady}: Props) {
  const [code, setCode] = useState(connection(scope)?.code ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<Plan>();
  const [choices, setChoices] = useState<Record<string,Choice>>({});
  const [confirmErasures, confirm] = useState(false);
  const [fallbacks, setFallbacks] = useState<Fallback[]>([]);
  const open=useRef(true);
  useEffect(()=>{open.current=true;return ()=>{open.current=false}},[]);
  const bound=linked(scope);
  async function run(action:()=>Promise<void>) {
    if(busy) return;
    setBusy(true);setError("");
    try {await action()}
    catch(e) { setError(e instanceof Error && /[\u4e00-\u9fa5]/u.test(e.message) ? e.message : "档案未连接，请核对本机服务和连接码。") }
    finally {setBusy(false)}
  }
  function accept(remote:Vault) {
    if (!open.current) return;
    connect(scope,code,remote);
    onReady(remote);
  }
  async function inspect() {
    const remote=await exchange<Vault>(scope,code,{op:"read"});
    checkStore(scope,remote);
    if (bound) {accept(remote);return}
    const source=loadVault(scope);
    const data={...source, notes:portableNotes(source.notes)};
    const preview=await exchange<Preview>(scope,code,{op:"preview",data});
    if (remote.revision!==preview.revision) throw Error("资料已变化，请重新连接。");
    setChoices({});
    confirm(false);
    setFallbacks([]);
    setPlan({data,remote,preview,operationId:crypto.randomUUID()});
  }
  async function apply(prepared:Plan,onlyExisting=false) {
    if (prepared.data.erasures?.length && (!confirmErasures || onlyExisting)) {
      throw Error("请先核对永久遗忘记录，处理冲突后再合并。");
    }
    await withProfileLock(scope,async()=>{
      const checkSource=()=>{
        checkStore(scope,prepared.remote);
        if (!open.current||linked(scope)||loadVault(scope).revision!==prepared.data.revision)
          throw Error("原资料已变化，请关闭后重新预览。");
      };
      checkSource();
      const expectedRevision=prepared.preview.revision;
      if(!onlyExisting && prepared.preview.conflicts.length) {
        const check=await exchange<Preview>(scope,code,{op:"preview",data:prepared.data,choices});
        if(check.revision!==expectedRevision||check.conflicts.length)throw Error("资料已变化，请重新预览。");
        checkSource();
        if (JSON.stringify(check.fallbacks ?? []) !== JSON.stringify(fallbacks)) {
          setFallbacks(check.fallbacks ?? []);
          confirm(false);
          return;
        }
      }
      const send=await prepareExchange<Vault>(scope,code,onlyExisting?{op:"bind",expectedRevision}:
        {op:"merge",data:prepared.data,choices,operationId:prepared.operationId,expectedRevision,
          ...(confirmErasures && { confirmErasures: true })});
      checkSource();
      const pending=beginMigration(scope,prepared.remote);
      let remote:Vault;
      try {
        remote=await send();
      } catch(error) {
        rollbackMigration(scope,pending,error);
        throw error;
      }
      checkSource();
      accept(remote);
    });
  }
  const unresolved = plan?.preview.conflicts.some(c=>{
    const v=choices[c.index]; return !v || (typeof v==="object"&&!v.rename.trim());
  });
  return <div className="t3b-modal" onKeyDown={e=>{
    e.stopPropagation();if(e.key==="Escape"&&!busy)onClose();
  }}>
    <section role="dialog" aria-label="本机统一档案" className="t3b-archive">
      <header><Database size={17}/><strong>本机统一档案</strong>
        <button className="t3b-tool" disabled={busy} onClick={onClose} aria-label="关闭档案连接"><X size={16}/></button>
      </header>
      <p>在本机运行与面板配套的 1.4.1 命令行。将下方参数用于当前项目的 <code>bot archive serve</code> 和 <code>bot role</code> 命令。项目目录必须与这里一致。</p>
      <code className="t3b-binding">{scope.root}</code>
      <input aria-label="项目绑定参数" readOnly value={"--binding "+bindingFor(scope)} onFocus={e=>e.target.select()}/>
      <p>连接码仅在服务运行期间有效，不要粘贴到聊天中。关闭客户端后需重新连接。</p>
      <input type="password" aria-label="本机连接码" autoComplete="off" placeholder="粘贴本机连接码"
        value={code} onChange={e=>{setCode(e.target.value);setPlan(undefined);setError("")}} disabled={busy}/>
      {!plan && <button className="t3b-primary" disabled={busy||!code.trim()} onClick={()=>void run(inspect)}>
        {bound?"重新连接":"连接并预览迁移"}</button>}
      {plan && <>
        <p>当前面板 {plan.data.roles.length} 个角色 · 统一档案 {plan.remote.roles.length} 个角色。
          新增 {plan.preview.added} 项，相同 {plan.preview.same} 项，冲突 {plan.preview.conflicts.length} 项。</p>
        <details><summary>查看准备迁入的角色和记忆范围</summary>
          {plan.data.roles.map(r=><p key={r.id}>{r.name} · 项目 {plan.data.notes[r.id]?.filter(n=>n.scope==="project").length}
            {" / "}跨项目 {plan.data.notes[r.id]?.filter(n=>n.scope==="shared").length}</p>)}
        </details>
        {plan.preview.conflicts.map(c=>{
          const v=choices[c.index];
          const choose=(item:Choice)=>{confirm(false);setFallbacks([]);setChoices(s=>({...s,[c.index]:item}))};
          return <fieldset key={c.index} disabled={busy}>
            <legend>{c.role} · {c.layer==="project"?"项目":c.layer==="shared"?"跨项目":"人设"}</legend>
            <p>{c.kind==="forgotten"?"此项已被遗忘":c.kind==="identity"?"同名角色身份不同或标识已停用，请跳过并核对源资料。":"现有 · "+label(c.before)}</p>
            <p>迁入 · {label(c.after)}</p>
            <select aria-label={c.role+"的冲突处理"} value={typeof v==="object"?"rename":v??""}
              onChange={e=>choose(e.target.value==="rename"?{rename:""}:e.target.value as Choice)}>
              <option value="" disabled>选择处理方式</option>
              <option value="keep">{c.kind==="erasure"?"保留统一档案的值，重新使用此条":"保留现有，跳过迁入项"}</option>
              {c.kind!=="identity"&&c.kind!=="erased"&&<option value="incoming">
                {c.kind==="forgotten"?"明确恢复此条":c.kind==="erasure"?"同步永久遗忘，清理此条及受管备份":"采用迁入项"}
              </option>}
              {c.kind==="erasure"&&c.layer==="project"&&<option value="mask">同步永久遗忘并继续屏蔽同名跨项目值</option>}
              {(c.kind==="note"||c.kind==="forgotten")&&<option value="rename">改名并存</option>}
            </select>
            {typeof v==="object"&&<input aria-label="新记忆键名" value={v.rename} onChange={e=>choose({rename:e.target.value})}/>}
          </fieldset>;
        })}
        <p>迁移含当前项目记忆、角色人设与同一角色的跨项目记忆。切换后本环境旧面板资料只读，其他项目也需分别连接。不会导入聊天、草稿或角色间授权。请在目标档案重新确认接收人。</p>
        {fallbacks.length>0 && <fieldset role="status">
          <legend>请核对删除项目项后的跨项目值</legend>
          {fallbacks.map((n,i)=><p key={i}>{n.role} · {n.key} · {n.text} ·
            {n.masked?"在本项目继续屏蔽":n.expiresAt && Date.parse(n.expiresAt)<=Date.now()?"已过期":
              n.projectRules?"仍有 "+n.projectRules+" 条获准的同名项目记录，项目规则优先":"将重新生效"}</p>)}
          <p>需要继续屏蔽时，请在上方对应的冲突处理中选择屏蔽，再核对一次。</p>
        </fieldset>}
        {!!plan.data.erasures?.length && <label>
          <input type="checkbox" disabled={busy||unresolved} checked={confirmErasures}
            onChange={e=>confirm(e.target.checked)}/>
          已核对 {plan.data.erasures.length} 条永久遗忘标记。按上面的选择同步遗忘并清理对应受管备份，保留的冲突项除外。
        </label>}
        <footer>
          <button onClick={()=>setPlan(undefined)} disabled={busy}>重新核对</button>
          {!!plan.remote.roles.length && !plan.data.erasures?.length &&
            <button disabled={busy} onClick={()=>void run(()=>apply(plan,true))}>仅使用已有档案</button>}
          <button className="t3b-primary" disabled={busy||unresolved||!!plan.data.erasures?.length&&!confirmErasures}
            onClick={()=>void run(()=>apply(plan))}>备份并合并</button>
        </footer>
      </>}
      {busy&&<p role="status">正在核对本机档案…</p>}
      {error&&<p role="alert">{error}</p>}
    </section>
  </div>;
}
