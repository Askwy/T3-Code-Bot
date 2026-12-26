import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { explainRecall, recallWords, type MemoryNote, type Persona } from "./storage";
import { prepareRecall, type RecallPlan } from "./core/knowledge.mjs";

type Destination = { room: string; instance: string | undefined; thread: string | null };
type Stage = { destination: Destination; accept: (note: MemoryNote) => void };
export type OneTurnTargets = Map<string, Stage>;
const changed = "本次资料已变化或有分歧，请重新核对后再发送。";
const noInstance = "创建候选时尚未确定模型实例。请为当前对话选择可用模型，再重新创建候选。";

// Capture only the destination object. The live handler must be looked up
// again at acceptance, since the same room may now be busy or disconnected.
export function bindOneTurn(targets: OneTurnTargets, role: string) {
  const original = targets.get(role)?.destination;
  return (note: MemoryNote) => {
    if (!original?.instance) throw Error(noInstance);
    const target = targets.get(role);
    if (target?.destination !== original)
      throw Error("目标对话或模型实例已切换。候选仍在，请核对当前对话并重新创建候选。");
    target.accept(note);
  };
}

type Source = {
  id: string;
  room: string;
  thread?: string | null;
  revision: string;
  instance: string | undefined;
  notes: MemoryNote[];
  query: string;
  enabled: boolean;
  pending: boolean;
  sending?: { readonly current: boolean };
  targets?: OneTurnTargets | undefined;
};

// A candidate belongs to one mounted room. Never put it in the draft, room
// index, migration data, another provider's context, or a persistent cache.
export function useRecall(s: Source) {
  const destination = useMemo(() => ({ room: s.room, instance: s.instance, thread: s.thread ?? null }),
    [s.id, s.room, s.instance, s.thread]);
  const identity = JSON.stringify([s.id, s.room, s.instance, s.thread, s.revision, s.enabled]);
  type Selection = { once?: MemoryNote; choices?: Record<string, string> };
  const [selection, choose] = useState<Selection & { identity: string }>({ identity });
  const [tick, update] = useState(0);
  const { once, choices } = selection.identity === identity ? selection : {};
  // A send may be waiting for an archive response. Invalidate the old
  // selection synchronously, even before React commits the next preview.
  const preview = useMemo(() => ({ identity, selection, query: s.query }), [identity, selection, s.query]);
  const live = useRef<{ preview: typeof preview; pending: boolean } | null>(null);
  useLayoutEffect(() => {
    live.current = { preview, pending: s.pending };
    return () => { live.current = null; };
  }, [preview, s.pending]);
  function replace(next: Selection) {
    live.current = null;
    choose({ identity, ...next });
  }
  function editable() {
    return live.current?.preview === preview && !live.current.pending && !s.sending?.current;
  }
  useLayoutEffect(() => {
    if (selection.identity !== identity) replace({});
  }, [identity, selection.identity]);
  useLayoutEffect(() => {
    const target = {
      destination,
      accept(note: MemoryNote) {
        if (!destination.instance) throw Error(noInstance);
        if (!s.enabled) throw Error("请先开启本对话记忆。交接首条消息不能附带记忆。");
        if (!editable()) throw Error("请先核实当前回合的发送结果。");
        if (once) throw Error("本次已有一条临时资料，请先移除它或完成发送。");
        replace({ once: note, ...(choices && { choices }) });
      },
    };
    s.targets?.set(s.id, target);
    return () => { if (s.targets?.get(s.id) === target) s.targets.delete(s.id); };
  }, [s.id, s.targets, s.enabled, s.sending, destination, preview, once, choices]);
  useEffect(() => {
    if (!s.enabled) return;
    const now = Date.now();
    if (once?.meta?.expiresAt && Date.parse(once.meta.expiresAt) <= now) replace(choices ? { choices } : {});
    const deadlines = (once ? [...s.notes, once] : s.notes).flatMap(n => n.meta?.expiresAt ? [Date.parse(n.meta.expiresAt)] : [])
      .filter(x => x > now);
    if (!deadlines.length) return;
    const refresh = () => update(t => t + 1);
    const timer = window.setTimeout(refresh, Math.min(2_147_483_647, Math.min(...deadlines) - now + 1));
    window.addEventListener("focus", refresh);
    return () => { window.clearTimeout(timer); window.removeEventListener("focus", refresh); };
  }, [s.notes, s.enabled, tick, once, choices]);
  const options = useMemo(() => ({ ...(once && { once }), ...(choices && { choices }) }), [once, choices]);
  const previewSearch = useMemo(
    () => s.enabled && !once && !choices ? prepareRecall(s.notes) : null,
    [s.enabled, s.notes, identity, once, choices],
  );
  const plan = useMemo(() => previewSearch ? previewSearch(recallWords(s.query)) :
    explainRecall(s.enabled ? s.notes : [], s.query, options),
    [previewSearch, s.enabled, s.notes, s.query, options, tick]);
  function assertCurrent() {
    const now = Date.now();
    if (live.current?.preview !== preview ||
        plan.hits.some(({ note }) => note.meta?.expiresAt && Date.parse(note.meta.expiresAt) <= now)) {
      throw Error(changed);
    }
  }
  function verify(current: MemoryNote[]) {
    assertCurrent();
    const fresh = explainRecall(s.enabled ? current : [], s.query, options);
    if (fresh.conflicts.length || JSON.stringify(fresh) !== JSON.stringify(plan)) {
      update(t => t + 1);
      throw Error(changed);
    }
    return fresh.hits.map(hit => hit.note);
  }
  function resolve(key: string, selected: MemoryNote) {
    if (editable()) replace({ ...(once && { once }), choices: { ...choices, [key]: selected.receivedFrom ?? "" } });
  }
  function reset() { if (editable()) replace(once ? { once } : {}); }
  function removeOnce() { if (editable()) replace(choices ? { choices } : {}); }
  return { plan, verify, assertCurrent, once, removeOnce, resolve, reset, hasChoices: !!choices,
    consume: () => replace({}) };
}

export function RecallDetails({ plan, project, roles, recipient, choose, reset, removeOnce, locked = false }: {
  plan: RecallPlan;
  project: string;
  roles: Persona[];
  recipient: string;
  choose: (key: string, note: MemoryNote) => void;
  reset?: (() => void) | undefined;
  removeOnce?: (() => void) | undefined;
  locked?: boolean;
}) {
  const origin = (n: MemoryNote) => n.receivedFrom ?
    (roles.find(r => r.id === n.receivedFrom)?.name ?? "原角色") + "授权" : recipient;
  return <section className="t3b-recall" aria-label="本次召回">
    {plan.conflicts.map(({ key, choices }) => <fieldset key={key}>
      <legend>「{choices[0]!.key}」存在分歧，请为本次选择一项</legend>
      {choices.map(n => <button type="button" disabled={locked} key={n.receivedFrom ?? ""}
        onClick={() => choose(key, n)}>{origin(n)} · {n.text}<small>{n.meta?.source ?? "旧版记忆"}</small></button>)}
    </fieldset>)}
    {reset && <button type="button" className="t3b-textbutton" disabled={locked} onClick={reset}>重新选择同名规则</button>}
    {removeOnce && <button type="button" className="t3b-textbutton" disabled={locked} onClick={removeOnce}>移除本次临时资料</button>}
    {plan.hits.map(({ note: n, reason, once }) =>
      <div className="t3b-hit" key={n.scope + "/" + n.key}>
        <b>{n.key}</b><span>{n.text}</span>
        <small>{reason} · {n.meta?.source ?? (once ? "临时候选" : "旧版记忆")}
          {n.meta?.version && " · " + n.meta.version}</small>
        <small>{origin(n)} · {n.scope === "shared" ? "同一角色跨项目" : project} → {recipient}
          {n.meta?.expiresAt && " · 有效至 " + new Date(n.meta.expiresAt).toLocaleString("zh-CN")}</small>
      </div>)}
    <small>{plan.hits.length} 条将附带 · {plan.omitted ?
      "受条数或字数限制，已省略 " + plan.omitted + " 条完整记录" : "未截断"}</small>
  </section>;
}
