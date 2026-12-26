import { useMemo, useState } from "react";
import { editMemories, memoryKeyId, validateRoleText } from "./core/role-memory.mjs";
import type { KnowledgeChange, MemoryNote, NoteMeta, Persona, Vault } from "./storage";

const types = {
  preference: "用户偏好", knowledge: "项目知识", decision: "项目决策",
  experience: "工作经验", progress: "会话进度",
};
type Kind = keyof typeof types;
type Layer = MemoryNote["scope"];
type Confirmation = "replace" | "shared" | "recipients" | "reviewed";
type Draft = {
  scope: Layer;
  kind: Kind;
  key: string;
  text: string;
  pinned: boolean;
  source: string;
  version: string;
  expires: string;
  recipients: string[];
  reason: string;
};
export type Candidate = {
  scope: Layer;
  revision: string;
  original?: MemoryNote;
  seed?: string;
  seedSource?: string;
};
type Props = {
  role: Persona;
  project: string;
  candidate: Candidate;
  vault: Vault;
  onMerge: (note: MemoryNote) => void;
  onSave: (change: KnowledgeChange & { scope: Layer }, revision: string) => void;
  onOnce?: ((note: MemoryNote) => void) | undefined;
  dismiss: () => void;
};

const date = (iso: string) => new Date(iso).toLocaleString("zh-CN", { hour12: false });
function asInput(iso?: string) {
  if (!iso) return "";
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
const roleName = (roles: Persona[], id: string) => roles.find(r => r.id === id)?.name ?? "已移除的角色";
const names = (roles: Persona[], ids: string[]) => ids.map(id => roleName(roles, id)).join("、");
export const expired = (note: MemoryNote, at = Date.now()) => !!note.meta?.expiresAt && Date.parse(note.meta.expiresAt) <= at;

export function NoteInfo({ note, roles, at }: { note: MemoryNote; roles: Persona[]; at: number }) {
  const { meta, receivedFrom } = note;
  return <>
    <div className="t3bi-note-info">
      <span>{meta ? types[meta.kind] : "记忆"}</span>
      {receivedFrom && <span>{roleName(roles, receivedFrom)}授权 · 只读</span>}
      {note.masked && <span>在此项目已屏蔽</span>}
      {expired(note, at) && <span>已过期</span>}
    </div>
    {meta && <>
      <small>{meta.source}{meta.version && " · " + meta.version}</small>
      {meta.confirmedAt && <small>{meta.confirmedBy}确认 · {date(meta.confirmedAt)} 生效</small>}
      {meta.expiresAt && <small>有效至 {date(meta.expiresAt)}</small>}
      {!receivedFrom && !!meta.recipients?.length && <small>本项目还可见 · {names(roles, meta.recipients)}</small>}
      {!receivedFrom && !!meta.history?.length &&
        <details className="t3bi-preview">
          <summary>已替代的记录 · {meta.history.length}</summary>
          {meta.history.slice().reverse().map((item, i) => <div className="t3bi-prior" key={i}>
            <small>{date(item.endedAt)} 失效 · {item.reason}</small>
            <p>{item.text}</p>
          </div>)}
        </details>}
    </>}
  </>;
}

// Treat selected text as a suggestion only. Splitting a short heading from
// its value never changes recipients, lifetime or the target project.
function suggest(raw: string) {
  const text = raw.trim();
  const pair = /^([^：:\n]{1,48})[：:]\s*([\s\S]+)$/u.exec(text);
  return pair ? { key: pair[1]!.trim(), text: pair[2]!.trim() } : { key: "", text };
}

function draft(candidate: Candidate, source: string): Draft {
  const original = candidate.original;
  const meta = original?.meta;
  const fields = original ?? suggest(candidate.seed ?? "");
  return {
    key: fields.key, text: fields.text, scope: candidate.scope, pinned: original?.pinned ?? false,
    kind: meta?.kind ?? "preference", source: meta?.source ?? source, version: meta?.version ?? "",
    expires: asInput(meta?.expiresAt), recipients: meta?.recipients ?? [], reason: "",
  };
}

export function KnowledgeEditor({ role, project, candidate, vault, onMerge, onSave, onOnce, dismiss }: Props) {
  const { original, seed } = candidate;
  const [revision, setRevision] = useState(candidate.revision);
  const [origin, setOrigin] = useState(seed ? "选中消息" : original ? "用户纠正" : "手动添加");
  const [excerpt, setExcerpt] = useState(seed ?? "");
  const [form, setForm] = useState(() => draft(candidate, candidate.seedSource ?? origin));
  const [confirmed, confirm] = useState<Partial<Record<Confirmation, boolean>>>({});
  const [error, setError] = useState("");
  const { scope, kind, key, text, pinned, source, version, expires, recipients, reason } = form;
  const shared = scope === "shared";
  const temporary = kind === "progress";
  const file = kind === "knowledge";
  const supportsTeam = !shared && !temporary && kind !== "preference";
  const supportsShared = kind === "preference" || kind === "experience";
  const team = supportsTeam && recipients.length > 0;
  const needsReview = kind === "experience" && (team || shared);
  const stale = revision !== vault.revision;
  const normalized = key.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
  const entries = vault.notes[role.id];
  const titles = useMemo(() => (entries ?? []).filter(n => memoryKeyId(n.key) === normalized),
    [entries, normalized]);
  const current = titles.find(n => !n.receivedFrom && n.scope === scope);
  const other = titles.find(n => !n.receivedFrom && n.scope !== scope && !n.masked && !expired(n));
  const incoming = titles.filter(n => n.receivedFrom && !expired(n));
  const copy = shared && original?.scope === "project";
  const canCopy = original?.scope === "project" && (!original.meta || original.meta.kind === kind) &&
    !titles.some(n => n.scope === "shared");
  const oldGrants = current?.meta?.recipients ?? [];
  const revoked = oldGrants.filter(id => !recipients.includes(id));
  const changed = current && current.text !== text.trim();
  const canSave = !stale && !temporary && (!original || (copy ? canCopy : current)) && (!current || confirmed.replace) &&
    (!changed || !!reason.trim()) && (!shared || confirmed.shared) && (!team || confirmed.recipients) &&
    (!needsReview || confirmed.reviewed);

  // Each approval belongs to the exact reviewed content and scope. Revising
  // even one of those fields requires a fresh, explicit choice.
  function amend(patch: Partial<Draft>) {
    setForm(prev => ({ ...prev, ...patch }));
    confirm({});
    setError("");
  }
  function permission(id: Confirmation, label: string) {
    return <label className="t3bi-check t3bi-permit">
      <input type="checkbox" checked={!!confirmed[id]}
        onChange={event => confirm({ ...confirmed, [id]: event.target.checked })} />
      {label}
    </label>;
  }
  function changeKind(next: Kind) {
    const fixed = next === "knowledge" || next === "decision" || next === "progress";
    amend({
      kind: next, scope: original?.scope ?? (fixed ? "project" : scope), recipients: [],
      source: next === "knowledge" ? "" : file ? candidate.seedSource ?? origin : source,
    });
  }
  function expiry() {
    if (!expires) return "";
    const previous = current?.meta?.expiresAt;
    return previous && asInput(previous) === expires ? previous : new Date(expires).toISOString();
  }
  function stageOnce() {
    if (!onOnce || !text.trim() || stale) return;
    try {
      const [entry] = editMemories([], { op: "remember", key: key.trim() || types[kind], text, pinned: false });
      if (!entry) return;
      const label = validateRoleText(source.trim() || origin);
      if (/\n/u.test(label) || [...label].length > 160) throw Error("来源限单行 160 字。");
      const expiresAt = temporary ? "" : expiry();
      if (expiresAt && Date.parse(expiresAt) <= Date.now()) throw Error("这条记录已过期，请先核对有效期。");
      onOnce({ ...entry, scope: "project", ...(!temporary ? { meta: {
        kind, source: label, ...(expiresAt && { expiresAt }),
      } } : {}) });
    } catch (cause) {
      setError(cause instanceof Error && /[\p{Script=Han}]/u.test(cause.message) ?
        cause.message : "请核对这条临时记忆。");
    }
  }
  function save() {
    if (!canSave || temporary) return;
    const expiresAt = expiry();
    if (expiresAt && !(Date.parse(expiresAt) > Date.now())) {
      setError("请选择未来的时间，或留空让它长期有效。");
      return;
    }
    const meta: NoteMeta = {
      kind, source: source.trim(),
      ...(version.trim() && { version: version.trim() }),
      ...(expiresAt && { expiresAt }),
      ...(team && { recipients }),
      ...(needsReview && { reviewed: true }),
    };
    onSave({
      op: current ? "correct" : "remember", key: current?.key ?? key, scope, text, pinned, meta,
      ...(changed && { reason: reason.trim() }),
      ...(shared && { confirmShared: true }),
      ...(team && { confirmRecipients: true }),
    }, revision);
  }

  return <form className="t3bi-note t3bi-edit t3bi-candidate"
    onKeyDown={event => {
      if (event.key === "Enter" && event.target instanceof HTMLInputElement && !event.nativeEvent.isComposing)
        event.preventDefault();
    }}
    onSubmit={event => { event.preventDefault(); save(); }}>
    <div className="t3bi-row">
      <strong className="t3bi-grow">{copy ? "另存跨项目记忆" : original ? "更正记忆" : "记忆候选"}</strong>
      <span className="t3bi-hint">尚未保存</span>
    </div>
    {stale && <div role="status" className="t3bi-notice">
      <strong>资料已更新，请核对最新内容。</strong>
      {original && current && <><p>原值 · {original.text}</p><p>最新 · {current.text}</p></>}
      {(!original || current) && <button type="button" className="t3bi-btn"
        onClick={() => { setRevision(vault.revision); amend({ recipients: [] }); }}>
        核对后保留我的草稿
      </button>}
    </div>}
    <div className="t3bi-pair">
      <label>资料类型
        <select value={kind} onChange={e => changeKind(e.target.value as Kind)}>
          {Object.entries(types).map(([id, name]) => <option key={id} value={id}
            disabled={original?.scope === "shared" && (id === "knowledge" || id === "decision")}>{name}</option>)}
        </select>
      </label>
      <label>候选来源
        <select value={origin} onChange={e => {
          const value = e.target.value;
          setOrigin(value);
          amend(file ? {} : { source: value === "选中消息" ? candidate.seedSource ?? value : value });
        }}>
          {seed && <option>选中消息</option>}
          <option>手动添加</option><option>用户纠正</option><option>验收结论</option><option>主动复盘</option>
        </select>
      </label>
    </div>
    {seed ? <details className="t3bi-preview">
      <summary>查看原文 · {candidate.seedSource ?? "选中消息"}</summary>
      <pre>{seed}</pre>
    </details> : origin !== "手动添加" && <details className="t3bi-preview">
      <summary>从{origin}摘录候选</summary>
      <label>原文摘录（仅供对照）
        <textarea rows={3} value={excerpt} onChange={event => setExcerpt(event.target.value)} />
      </label>
      <button type="button" className="t3bi-btn" disabled={!excerpt.trim()} onClick={() => {
        const suggestion = suggest(excerpt);
        amend({ key: key || suggestion.key, text: suggestion.text });
      }}>用摘录填写候选</button>
    </details>}
    <label>标题
      <input autoFocus={!original} required readOnly={!!original} value={key} placeholder="例如，回答习惯"
        onChange={event => amend({ key: event.target.value })} />
    </label>
    <label>内容
      <textarea aria-label="内容" autoFocus={!!original} rows={4} required value={text} placeholder="记下一条具体的约定"
        onChange={event => amend({ text: event.target.value })} />
    </label>
    <div className="t3bi-row">
      {!temporary && <label className="t3bi-check t3bi-grow">
        <input type="checkbox" checked={pinned} onChange={event => amend({ pinned: event.target.checked })} />
        置顶
      </label>}
      <span className="t3bi-hint">{[...text].length} / 1000</span>
    </div>
    {!temporary && <>
      <label>{file ? "来源文件" : "来源说明"}
        <input required value={source} placeholder={file ? "例如，src/Player.tsx" : "单行，最多 160 字"}
          onChange={event => amend({ source: event.target.value })} />
      </label>
      {file && <small>填写文件名或项目内相对路径。</small>}
      {(file || kind === "decision" || version) && <label>适用版本{!file && "（选填）"}
        <input required={file} value={version} placeholder="例如，v2.0"
          onChange={event => amend({ version: event.target.value })} />
      </label>}
      <label>有效至（本地时间，留空长期有效）
        <input type="datetime-local" value={expires} onChange={event => amend({ expires: event.target.value })} />
      </label>
      <fieldset className="t3bi-scope">
        <legend>可见范围</legend>
        {(!original || canCopy) && supportsShared && <label className="t3bi-check">
          <input type="checkbox" checked={shared}
            onChange={e => amend({ scope: e.target.checked ? "shared" : "project", recipients: [] })} />
          让{role.name}跨项目使用
        </label>}
        {copy && <p>保留原项目记忆和授权，另存一条跨项目记忆。两条独立，更正或遗忘时需要分别操作。</p>}
        <p className="t3bi-hint">{shared ? "此环境所有项目 · 仅" + role.name :
          "仅「" + project + "」 · " + role.name + (team ? "、" + names(vault.roles, recipients) : "")}</p>
        {supportsTeam && vault.roles.length > 1 && <details className="t3bi-preview">
          <summary>在本项目授权给其他角色 · {recipients.length} 人</summary>
          <div className="t3bi-recipients">
            {vault.roles.filter(r => r.id !== role.id).map(r =>
              <label className="t3bi-check" key={r.id}>
                <input type="checkbox" checked={recipients.includes(r.id)} onChange={e =>
                  amend({ recipients: e.target.checked ? [...recipients, r.id] : recipients.filter(id => id !== r.id) })} />
                {r.name}
              </label>)}
          </div>
        </details>}
        {!!revoked.length && <p>保存后撤销授权 · {names(vault.roles, revoked)}</p>}
        {team && <small>只分享这条记录及来源，不附带其他记忆、旧版本和对话。</small>}
      </fieldset>
      {other && <p className="t3bi-hint">{shared ? "本项目仍优先使用" : "将覆盖本项目中同名的跨项目记忆"} · {other.text}</p>}
      {!!incoming.length && <p className="t3bi-hint">还有获准的同名项目记录，发送前请核对。</p>}
      {current && <div className="t3bi-compare">
        <strong>{original ? "核对更正" : "已有同名记录"}</strong>
        <div className="t3bi-pair">
          <div><b>原值</b><p>{current.text}</p></div>
          <div><b>候选</b><p>{text}</p></div>
        </div>
        {current.meta && <small>原记录 · {types[current.meta.kind]} · {current.meta.source}
          {current.meta.version && " · " + current.meta.version}
          {current.meta.expiresAt && " · 有效至 " + date(current.meta.expiresAt)}</small>}
        {changed && <button type="button" className="t3bi-link"
          disabled={stale || text.startsWith(current.text + "\n")} onClick={() => {
            // A merge contains a copy of the old value. Bind it to that
            // record so a subsequent deletion also clears the open draft.
            onMerge(current);
            amend({ key: current.key, text: current.text + "\n" + text });
          }}>
          合并原值与候选
        </button>}
        {changed && <label>更正原因
          <input required placeholder="说明原值为什么失效" value={reason}
            onChange={event => amend({ reason: event.target.value })} />
        </label>}
      </div>}
      {current && permission("replace", "确认用候选替代原记录")}
      {needsReview && permission("reviewed", "已复核并去除项目细节")}
      {shared && permission("shared", "确认仅供" + role.name + "跨项目使用")}
      {team && permission("recipients", "确认仅在本项目分享给" + names(vault.roles, recipients))}
    </>}
    {onOnce && <small>{temporary && "会话进度不写入长期记忆。"}仅本次使用会放入{role.name}的发送预览，不会自动发送。</small>}
    {temporary && !onOnce && <small>会话进度只能用于本次发送，请先打开可用的对话。</small>}
    {error && <p className="t3bi-error" role="alert">{error}</p>}
    <div className="t3bi-row t3bi-end">
      <button type="button" className="t3bi-link" onClick={dismiss}>{original ? "取消" : "忽略"}</button>
      {onOnce && <button type="button" className="t3bi-btn" disabled={stale || !text.trim()} onClick={stageOnce}>
        仅本次使用
      </button>}
      {!temporary && <button type="submit" disabled={!canSave} className="t3bi-btn t3bi-primary">
        {copy ? "另存跨项目记忆" : current ? "保存更正" : "保存记忆"}
      </button>}
    </div>
  </form>;
}
