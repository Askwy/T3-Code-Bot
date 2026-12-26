import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Brain, Check, Download, FileUp, Folder, Layers, Pencil, Pin, Plus, Trash2, X } from "lucide-react";
import { Avatar } from "./Avatar";
import { commitArchive, linked, refreshArchive } from "./archive";
import { memoryKeyId, parseMemories, validateRoleText } from "./core/role-memory.mjs";
import { KnowledgeEditor, NoteInfo, expired, type Candidate } from "./KnowledgeEditor";
import {
  exportNotes, importKnowledge, removePersona, saveKnowledge, savePersona,
  loadVault, type MemoryNote, type Persona, type Vault, type VaultScope,
} from "./storage";
import "./inspector.css";

type SharedProps = {
  scope: VaultScope;
  vault: Vault;
  onVault: (next: Vault, selectId?: string) => void;
  onClose: () => void;
};
type InspectorProps = SharedProps & {
  role: Persona;
  project: string;
  onEdit: () => void;
  seed?: string;
  seedSource?: string;
  bindOnce?: () => (note: MemoryNote) => void;
  onSeedConsumed: () => void;
};
type EditorProps = SharedProps & { role: Persona | null };
type Layer = MemoryNote["scope"];
type Editor =
  | { kind: "candidate"; draft: Candidate; sequence: number; accept?: (note: MemoryNote) => void }
  | { kind: "delete"; note: MemoryNote; revision: string; maskShared: boolean }
  | { kind: "import"; raw: string; titles: string[]; layer: Layer; revision: string; confirmed: boolean };
const layerLabels = { project: "本项目", shared: "跨项目" };
const avatars = [
  ["bot", "机器人"], ["lan", "紫色短发"], ["ze", "绿色卫衣"],
  ["orange", "橙色卷发"], ["chen", "蓝色外套"], ["he", "棕色马尾"],
] as const;

function failure(error: unknown) {
  // The storage and memory modules deliberately return static, localized errors.
  return error instanceof Error && !(error instanceof DOMException) && /[\p{Script=Han}]/u.test(error.message)
    ? error.message
    : "操作未完成，请检查本机存储或文件格式。";
}

function Tool({ title, children, onClick }: { title: string; children: ReactNode; onClick: () => void }) {
  return (
    <button type="button" className="t3bi-tool" title={title} aria-label={title} onClick={onClick}>
      {children}
    </button>
  );
}

function download(name: "SOUL.md" | "MEMORY.md", text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

// Never scan a project or a profile directory. Selecting a Markdown file only
// fills a local editor / preview. A separate, explicit action persists it.
function ImportFile({ kind, onText, onError }: {
  kind: "SOUL" | "MEMORY";
  onText: (text: string) => void;
  onError: (message: string) => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);
  async function preview(file: File) {
    setReading(true);
    try {
      const max = kind === "SOUL" ? 16 : 256;
      if (!/\.md$/i.test(file.name) || file.size > max * 1024) {
        throw new Error("请选择不超过 " + max + " KiB 的 Markdown 文件。");
      }
      const bytes = await file.arrayBuffer();
      if (!fileInput.current) return;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      onText(text);
    } catch (error) {
      if (fileInput.current) onError(failure(error));
    } finally {
      setReading(false);
    }
  }
  return (
    <>
      <input
        hidden
        type="file"
        accept=".md,text/markdown"
        aria-label={"选择 " + kind + ".md"}
        ref={fileInput}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void preview(file);
        }}
      />
      <button type="button" className="t3bi-link" disabled={reading} onClick={() => fileInput.current?.click()}>
        <FileUp />{reading ? "读取中…" : "导入 " + kind + ".md"}
      </button>
    </>
  );
}

// A drawer can stay open past a grant's deadline. Refresh the visible list
// at the next expiry even if the archive revision itself hasn't changed.
function useExpiryClock(entries: MemoryNote[]) {
  const [at, tick] = useState(() => Date.now());
  useEffect(() => {
    const next = Math.min(...entries.map(n => Date.parse(n.meta?.expiresAt ?? "")).filter(t => t > at));
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => tick(Date.now()), Math.max(1, Math.min(2147483647, next - Date.now())));
    return () => window.clearTimeout(timer);
  }, [entries, at]);
  return at;
}

function Panel({ scope, role, vault, onVault, project, onClose, onEdit, seed, seedSource,
  onSeedConsumed, bindOnce }: InspectorProps) {
  const [layer, setLayer] = useState<Layer>("project");
  const [editor, setEditor] = useState<Editor | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [writing, setWriting] = useState(false);
  const busy = useRef(false);
  const sequence = useRef(0);
  const actionArea = useRef<HTMLDivElement>(null);
  const entries = vault.notes[role.id] ?? [];
  const at = useExpiryClock(entries);
  const notes = useMemo(() => entries.filter(note => !note.receivedFrom || !expired(note, at)), [entries, at]);
  const shown = useMemo(() => notes.filter(note => note.scope === layer).reverse()
    .sort((a, b) => Number(b.pinned) - Number(a.pinned)), [notes, layer]);
  const owned = useMemo(() => notes.filter(note => !note.receivedFrom), [notes]);
  const projectKeys = useMemo(() => new Set(notes.filter(n => n.scope === "project" && !expired(n, at))
    .map(n => memoryKeyId(n.key))), [notes, at]);
  const original = editor?.kind === "candidate" ? editor.draft.original :
    editor?.kind === "delete" ? editor.note : undefined;
  const removed = original && !owned.some(n => n.scope === original.scope && memoryKeyId(n.key) === memoryKeyId(original.key));
  const fallback = editor?.kind === "delete" && editor.note.scope === "project" ?
    owned.find(n => n.scope === "shared" && memoryKeyId(n.key) === memoryKeyId(editor.note.key)) : undefined;
  const grants = editor?.kind === "delete" && editor.note.scope === "project" ?
    notes.filter(n => n.receivedFrom && memoryKeyId(n.key) === memoryKeyId(editor.note.key)) : [];

  function edit(next: Editor | null) {
    setEditor(next);
    setError("");
    setStatus("");
  }
  function propose(draft: Candidate) {
    // A pinned drawer can predate a role or room change. Resolve the
    // one-turn destination for each new candidate, never for the drawer.
    const accept = bindOnce?.();
    edit({ kind: "candidate", draft, sequence: ++sequence.current, ...(accept && { accept }) });
  }
  useEffect(() => {
    if (!seed || writing) return;
    // A selected message never inherits the sharing scope of an earlier edit.
    setLayer("project");
    propose({ scope: "project", seed, revision: vault.revision, ...(seedSource && { seedSource }) });
    onSeedConsumed();
  }, [seed, seedSource, onSeedConsumed, vault.revision, writing]);

  useEffect(() => {
    if (removed) {
      edit(null);
      setStatus("原记录已移除，已清除旧草稿。");
    }
  }, [removed]);
  const editing = editor?.kind === "candidate" ? editor.sequence : editor?.kind;
  useEffect(() => {
    if (editing || status) actionArea.current?.scrollIntoView({ block: "start" });
  }, [editing, status]);

  async function mutate(fn: () => Promise<Vault>, detail: string, nextLayer = layer) {
    if (busy.current) return;
    busy.current = true;
    setWriting(true);
    setError("");
    try {
      const next = await fn();
      onVault(next);
      setLayer(nextLayer);
      edit(null);
      setStatus(detail);
    } catch (cause) { setError(failure(cause)); }
    finally { busy.current = false; setWriting(false); }
  }
  const conflict = editor && editor.kind !== "candidate" && editor.revision !== vault.revision;
  function apply() {
    if (!editor || editor.kind === "candidate" || conflict || removed) return;
    const { revision } = editor;
    if (editor.kind === "import") {
      if (editor.layer === "shared" && !editor.confirmed) return;
      void mutate(() => importKnowledge(scope, role.id, editor.raw, editor.layer, revision),
        "已合并，重复条目未复制。");
    } else {
      const { key, scope: target } = editor.note;
      const maskShared = editor.maskShared || !!fallback?.masked;
      void mutate(() => saveKnowledge(scope, role.id, { op: "forget", key, scope: target,
        ...(fallback && { maskShared }) }, revision),
        maskShared ? "已永久遗忘，跨项目项在这里继续屏蔽。" : "已永久遗忘指定记忆。");
    }
  }
  return (
    <div className="t3bi-panel" inert={writing} aria-busy={writing}>
      <div className="t3bi-row t3bi-header">
        <strong className="t3bi-grow">角色资料</strong>
        <Tool title="编辑角色" onClick={onEdit}><Pencil /></Tool>
        <Tool title="关闭角色资料" onClick={onClose}><X /></Tool>
      </div>
      <div className="t3bi-scroll">
        <section className="t3bi-bio">
          <Avatar avatar={role.avatar} size={62} />
          <h3>{role.name}</h3>
          <span>{role.job}</span>
          <p>{role.soul}</p>
        </section>
        <div className="t3bi-row t3bi-heading">
          <Brain /><strong className="t3bi-grow">角色记忆</strong><span>{notes.length}</span>
          {!editor && <Tool title="添加记忆" onClick={() => {
            setLayer("project");
            propose({ scope: "project", revision: vault.revision });
          }}><Plus /></Tool>}
        </div>
        {editor?.kind !== "candidate" && <>
          <div className="t3bi-tabs" role="group" aria-label="记忆范围">
            {(["project", "shared"] as const).map(scopeId => (
              <button type="button" key={scopeId} disabled={!!editor} aria-pressed={layer === scopeId}
                onClick={() => { setLayer(scopeId); edit(null); }}>
                {scopeId === "shared" ? <Layers /> : <Folder />}
                {layerLabels[scopeId]} {notes.filter(n => n.scope === scopeId).length}
              </button>
            ))}
          </div>
          <p className="t3bi-hint">{layer === "project" ? "仅在「" + project + "」内使用。授权记录标明来源角色。" :
            "仅供" + role.name + "在此环境的所有项目使用。本项目同名记忆优先。"}</p>
        </>}
        <div ref={actionArea}>
          {!removed && editor?.kind === "candidate" && <KnowledgeEditor
            key={editor.sequence} role={role} project={project} candidate={editor.draft} vault={vault}
            onMerge={original => setEditor({ ...editor, draft: { ...editor.draft, original } })}
            onSave={(change, revision) => void mutate(
              () => saveKnowledge(scope, role.id, change, revision),
              "已保存到" + layerLabels[change.scope] + "记忆。", change.scope)}
            onOnce={editor.accept && (note => { editor.accept!(note); edit(null); })}
            dismiss={() => edit(null)} />}
          {!removed && editor && editor.kind !== "candidate" && (
            <div className="t3bi-note t3bi-edit">
              {conflict && <p className="t3bi-notice" role="status">资料已更新，请取消后重新核对内容。</p>}
              {editor.kind === "delete" ? <>
                <strong>永久遗忘「{editor.note.key}」？</strong>
                <p>{editor.note.scope === "shared" ? "将从这个角色的所有项目移除。" :
                  "将从「" + project + "」移除，并撤销这条记录的角色授权。"}正文和替代历史不可恢复。</p>
                {!!grants.length && <p>其他角色授权的同名项目记录仍可用，将优先于跨项目记忆。</p>}
                {fallback && <div className="t3bi-prior">
                  <strong>{expired(fallback, at) ? "同名跨项目记忆已过期" : editor.maskShared || fallback.masked ?
                    "同名跨项目记忆继续屏蔽" : grants.length ? "项目记录失效后将使用" : "将重新生效的跨项目记忆"}</strong>
                  <p>{fallback.text}</p>
                  {!fallback.masked && !expired(fallback, at) && <label className="t3bi-check t3bi-permit">
                    <input type="checkbox" checked={editor.maskShared}
                      onChange={event => setEditor({ ...editor, maskShared: event.target.checked })} />
                    在本项目继续屏蔽这条跨项目记忆
                  </label>}
                </div>}
                <small>已发送的 T3 历史、离线备份和他人已接收的摘录不会随之删除。</small>
              </> : <>
                <strong>导入 {editor.titles.length} 条{layerLabels[editor.layer]}记忆</strong>
                <p>{editor.titles.slice(0, 4).join("、")}{editor.titles.length > 4 ? "…" : ""}</p>
                <details className="t3bi-preview">
                  <summary>核对完整内容</summary>
                  <pre>{editor.raw}</pre>
                </details>
                <p className="t3bi-hint">不向其他角色分享。同名内容冲突时取消整次导入。</p>
                {editor.layer === "shared" && <label className="t3bi-check t3bi-permit">
                  <input type="checkbox" checked={editor.confirmed}
                    onChange={event => setEditor({ ...editor, confirmed: event.target.checked })} />
                  确认仅供{role.name}跨项目使用
                </label>}
              </>}
              <div className="t3bi-row t3bi-end">
                <button type="button" className="t3bi-btn" onClick={() => edit(null)}>取消</button>
                <button type="button" onClick={apply}
                  disabled={!!conflict || (editor.kind === "import" && editor.layer === "shared" && !editor.confirmed)}
                  className={"t3bi-btn " + (editor.kind === "delete" ? "t3bi-danger" : "t3bi-primary")}>
                  {editor.kind === "delete" ? "确认永久遗忘" : "确认合并"}
                </button>
              </div>
            </div>
          )}
          {error && <div className="t3bi-error" role="alert">{error}</div>}
          {status && <div className="t3bi-notice" role="status">{status}</div>}
        </div>
        {!editor && <>
          {!shown.length && <button className="t3bi-empty" type="button" onClick={() =>
            propose({ scope: layer, revision: vault.revision })}>
            <Plus />添加{layerLabels[layer]}记忆
          </button>}
          {shown.map(note => (
            <article className="t3bi-note" aria-label={note.key} key={JSON.stringify([note.scope, note.receivedFrom, note.key])}>
              <div className="t3bi-row">
                <strong className="t3bi-grow">{note.key}</strong>
                {!note.receivedFrom && <>
                  <Tool title={note.pinned ? "取消置顶" : "置顶"} onClick={() => void mutate(
                    () => saveKnowledge(scope, role.id, { op: "correct", scope: note.scope, key: note.key,
                      text: note.text, pinned: !note.pinned }, vault.revision),
                    note.pinned ? "已取消置顶。" : "已置顶。",
                  )}>
                    <Pin className={note.pinned ? "t3bi-pinned" : ""} />
                  </Tool>
                  <Tool title="修改记忆" onClick={() => propose({ scope: layer, revision: vault.revision, original: note })}>
                    <Pencil />
                  </Tool>
                  <Tool title="忘记记忆" onClick={() => edit({
                    kind: "delete", note, revision: vault.revision, maskShared: false,
                  })}><Trash2 /></Tool>
                </>}
              </div>
              <p>{note.text}</p>
              <NoteInfo note={note} roles={vault.roles} at={at} />
              {layer === "shared" && projectKeys.has(memoryKeyId(note.key)) &&
                <small>此项目有同名项目记忆，优先使用项目记录。</small>}
              {note.masked && <button type="button" className="t3bi-link" onClick={() => void mutate(
                () => saveKnowledge(scope, role.id, { op: "unmask", scope: "shared", key: note.key }, vault.revision),
                "已在此项目解除屏蔽。")}>在本项目解除屏蔽</button>}
            </article>
          ))}
          <div className="t3bi-row t3bi-files">
            <ImportFile key={layer} kind="MEMORY" onText={raw => {
              const entries = parseMemories(raw);
              if (!entries.length) throw new Error("文件中没有记忆。");
              edit({ kind: "import", raw, layer, titles: entries.map(n => n.key),
                revision: vault.revision, confirmed: false });
            }} onError={setError} />
            <button type="button" className="t3bi-link" disabled={!owned.some(n => n.scope === layer)}
              onClick={() => {
                try { download("MEMORY.md", exportNotes(owned, layer)); }
                catch (cause) { setError(failure(cause)); }
              }}
            ><Download />导出</button>
          </div>
          <small className="t3bi-hint">Markdown 只导出自己的正文和置顶状态，请妥善保管。</small>
        </>}
        <p className="t3bi-hint t3bi-foot">{linked(scope) ? "本机统一档案" : "仅当前客户端"} · 发送时，相关记忆会随消息提供给所选模型。</p>
      </div>
    </div>
  );
}

export function Inspector(props: InspectorProps) {
  const { environmentId, projectId, root } = props.scope;
  return <Panel key={JSON.stringify([environmentId, projectId, root, props.role.id])} {...props} />;
}

function EditorCard({ role, scope, vault, onVault, onClose }: EditorProps) {
  // Bind edits to the revision seen when opening. Another T3 window can
  // update its copy of the role while this editor is open.
  const [revision,adopt] = useState(vault.revision);
  const [writing,setWriting]=useState(false);
  const current=role?vault.roles.find(r=>r.id===role.id):null;
  const conflict=revision!==vault.revision;
  const [name, setName] = useState(role?.name ?? "");
  const [job, setJob] = useState(role?.job ?? "");
  const [avatar, setAvatar] = useState(role?.avatar ?? "he");
  const [soul, setSoul] = useState(role?.soul ?? "");
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  const [imported, setImported] = useState(false);

  async function submit() {
    if (deleting||writing||conflict) return;
    setWriting(true);
    try {
      const id = role?.id ?? "r-" + Array.from(crypto.getRandomValues(new Uint8Array(16)),
        byte => byte.toString(16).padStart(2, "0")).join("");
      const profile={ id, name, job, avatar, soul };
      const next = await commitArchive(scope,revision,{kind:"profile",profile},
        ()=>savePersona(scope, profile, revision));
      onVault(next, id);
      onClose();
    } catch (cause) { setError(failure(cause)); }
    finally { setWriting(false); }
  }
  async function remove() {
    if (!role || !deleting||writing||conflict) return;
    setWriting(true);
    try {
      const next = await commitArchive(scope,revision,{kind:"remove",id:role.id},()=>removePersona(scope, role.id, revision));
      onVault(next, next.roles[0]?.id);
      onClose();
    } catch (cause) { setError(failure(cause)); }
    finally { setWriting(false); }
  }
  const title = !role ? "新建角色" : deleting ? "删除角色" : "编辑角色";
  return (
    <form
      role="dialog" aria-modal="true" aria-label={title} className="t3bi-dialog" inert={writing} aria-busy={writing}
      onSubmit={event => { event.preventDefault(); submit(); }}
      onKeyDown={event => {
        if (event.key === "Tab") {
          const list = event.currentTarget.querySelectorAll<HTMLElement>(
            "button:not(:disabled),input:not([hidden]),textarea",
          );
          const first = list[0], last = list[list.length - 1];
          if (first && last && event.target === (event.shiftKey ? first : last)) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus();
          }
        }
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          if (deleting) setDeleting(false);
          else onClose();
        }
      }}
    >
      <div className="t3bi-row t3bi-title">
        <strong className="t3bi-grow">{title}</strong>
        <Tool title="关闭" onClick={onClose}><X /></Tool>
      </div>
      {error&&<button type="button" className="t3bi-btn" onClick={async()=>{
        try {onVault(linked(scope)?await refreshArchive(scope):loadVault(scope));}
        catch(cause){setError(failure(cause))}
      }}>刷新并保留草稿</button>}
      {conflict&&<div className="t3bi-notice" role="status">
        {current?<p>最新 · {current.name} · {current.job} · {current.soul}</p>:
          <p>{role?"原角色已移除，请复制草稿并重新创建。":"档案已有变化。"}</p>}
        {!deleting&&(!role||current)&&<button type="button" className="t3bi-btn"
          onClick={()=>{adopt(vault.revision);setError("")}}>核对后保留我的草稿</button>}
        {deleting&&<p>请关闭后重新确认要删除的角色。</p>}
      </div>}
      {deleting && role ? (
        <div className="t3bi-confirm">
          <div className="t3bi-row"><Avatar avatar={role.avatar} size={40} /><strong>{role.name}</strong></div>
          <p>将删除这个角色的人设，以及当前环境中所有项目的记忆和跨项目共享记忆。此操作无法撤销。</p>
          <p>原有的 T3 聊天记录仍会保留。</p>
          <div className="t3bi-row t3bi-end">
            <button type="button" autoFocus className="t3bi-btn" onClick={() => setDeleting(false)}>取消</button>
            <button type="button" className="t3bi-btn t3bi-danger" onClick={remove}>确认删除</button>
          </div>
        </div>
      ) : (
        <>
          <div className="t3bi-faces" role="group" aria-label="选择头像">
            {avatars.map(([id, label]) => (
              <button type="button" key={id} title={label} aria-label={label} aria-pressed={avatar === id}
                onClick={() => setAvatar(id)}>
                <Avatar avatar={id} size={42} />
                {avatar === id && <span className="t3bi-tag"><Check /></span>}
              </button>
            ))}
          </div>
          <label>名字
            <input required autoFocus value={name} placeholder="例如，小夏" onChange={event => setName(event.target.value)} />
          </label>
          <label>角色职责
            <input required value={job} placeholder="例如，独立审查员" onChange={event => setJob(event.target.value)} />
          </label>
          <label>人设与习惯
            <textarea required value={soul} rows={5} placeholder="这个角色擅长什么，希望它如何和你交流？"
              onChange={event => { setSoul(event.target.value); setImported(false); }} />
          </label>
          <div className="t3bi-row t3bi-files">
            <ImportFile kind="SOUL" onText={raw => {
              const next = validateRoleText(raw);
              setSoul(next);
              setImported(true);
              setError("");
            }} onError={setError} />
            <button type="button" className="t3bi-link" disabled={!soul.trim()}
              onClick={() => {
                try { download("SOUL.md", validateRoleText(soul)); }
                catch (cause) { setError(failure(cause)); }
              }}
            ><Download />导出人设</button>
          </div>
          {imported && <p role="status" className="t3bi-notice">已载入人设。核对后请保存。</p>}
          <p className="t3bi-hint">人设适用于此环境中的所有项目。请勿写入凭据或项目私密资料。</p>
          <div className="t3bi-row t3bi-end">
            {role && vault.roles.length > 1 && <button type="button" className="t3bi-link t3bi-remove"
              onClick={() => { setDeleting(true); setError(""); }}><Trash2 />删除角色</button>}
            <button type="button" className="t3bi-btn" onClick={onClose}>取消</button>
            <button type="submit" className="t3bi-btn t3bi-primary">{role ? "保存" : "创建并聊天"}</button>
          </div>
        </>
      )}
      {error && <div className="t3bi-error" role="alert">{error}</div>}
    </form>
  );
}

export function PersonaEditor(props: EditorProps) {
  const { environmentId, projectId, root } = props.scope;
  return <EditorCard key={JSON.stringify([environmentId, projectId, root, props.role?.id])} {...props} />;
}
