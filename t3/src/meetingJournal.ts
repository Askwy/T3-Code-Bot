import type { AutoSnapshot, AutoTurn } from "./autoMeeting";
import { meetingLimits, meetingModes, meetingStates, participantsPending, type MeetingSnapshot, type TurnState } from "./meetingState";
import { namespace } from "./rooms";
import type { VaultScope } from "./storage";

export type Session = AutoSnapshot | MeetingSnapshot;
export function automatic(value: Session): value is AutoSnapshot { return "phase" in value; }
export type Participant = { id: string; name: string; job: string; avatar: string };
export type Statement = {
  id: string;
  author: string | null;
  target: string | null;
  text: string;
  state: TurnState;
  phase: "opening" | "member" | "summary" | "user";
  order: number;
  round: number;
  truncated: boolean;
};
export type Minutes = {
  id: string;
  question: string;
  material: string;
  mode: string;
  people: Participant[];
  lines: Statement[];
  created: number;
  used: number;
  budget: number;
  choice: string;
  pins: string[];
  outcome: string;
  incomplete: string[];
};

export const modeName = (view: Session) => automatic(view)
  ? view.plan.strategy === "free" ? "自由讨论" : "结构化讨论"
  : meetingModes[view.plan.mode];

export function isBlind(view: Session) {
  if (view.closed && !view.running) return false;
  if (!automatic(view)) return view.plan.mode === "review" && view.running && view.turns.some(t =>
    !t.summary && ["running","stopping","queued"].includes(t.state));
  if (view.plan.strategy !== "structured" || view.turns.some(t => t.round > 1 || t.summary)) return false;
  return view.turns.length < Math.min(view.plan.speakers.length, view.plan.budget - Number(view.plan.summary)) ||
    view.turns.some(t => t.state === "running" || t.state === "stopping");
}

// Only build a transcript of material already visible in this meeting.
// No provider configuration, thread address, role profile or dispatch authority.
export function statements(view: Session): Statement[] {
  const hidden = isBlind(view);
  const lines: Statement[] = [];
  for (const [index, turn] of view.turns.entries()) {
    if (!turn.attempted) continue;
    const auto = "order" in turn ? turn as AutoTurn : undefined;
    lines.push({
      id: turn.id, author: turn.speaker.id, target: null, state: turn.state,
      text: turn.state === "answered" && !(hidden && !turn.summary) ? turn.answer : "",
      order: auto?.order ?? index, round: turn.round, truncated: auto?.truncated ?? false,
      phase: turn.summary ? "summary" : auto?.opening ? "opening" : "member",
    });
  }
  if (automatic(view)) {
    for (const n of view.notes) lines.push({ id: "note-" + n.order, author: null, target: n.targetId,
      text: n.text, phase: "user", state: "answered", order: n.order, round: 0, truncated: false });
  }
  return lines.sort((a,b) => a.order - b.order);
}

export function describeLine(line: Statement, people: Participant[]) {
  const label = (id: string) => people.find(p => p.id === id)?.name ?? "成员";
  return (line.author === null ? "我" : label(line.author)) +
    (line.target ? " → " + label(line.target) : "") +
    (line.phase === "summary" ? " · 汇总" : line.phase === "opening" ? " · 主持" : "");
}

export function minutesText(data: Minutes) {
  const summary = data.lines.find(l => l.phase === "summary" && l.text);
  const marked = data.lines.filter(l => data.pins.includes(l.id) && l.text);
  const notes = data.lines.filter(l => l.author === null && !data.pins.includes(l.id));
  const missing = data.incomplete;
  return [data.question, summary?.text, data.choice && "已选方案\n" + data.choice,
    marked.length ? "标记的发言\n" + marked.map(l => describeLine(l, data.people) + " · " + l.text).join("\n") : "",
    notes.length ? "我的补充\n"+notes.map(l => describeLine(l, data.people)+" · "+l.text).join("\n") : "",
    missing.length ? "未完整回应 · "+missing.join("、")+"。未回应不代表同意。" : ""].filter(Boolean).join("\n\n");
}

export function incompleteMembers(view: Session) {
  if (!automatic(view)) return participantsPending(view);
  // Match the chair's summary. Automatic meetings may legitimately settle
  // early, but everyone owes a reply for each round that has begun.
  const rounds = Math.max(1,...view.turns.filter(t => !t.summary).map(t => t.round));
  return view.plan.speakers.filter(s => view.turns.filter(t => t.speaker.id === s.id &&
    t.state === "answered").length < rounds).map(s => s.name);
}

// Scope by environment + project + normalized root, and distinguish a newly
// bound archive from the client-only vault. History never grants send access.
export const journalKey = (place: VaultScope, archiveId?: string) =>
  "bot:meeting:history:1:" + JSON.stringify([namespace(place), archiveId ?? null]);
const memory = new Map<string, Minutes[]>();
const keepCount = 12;
const invalid = "本地会议记录无法核对，已保留原数据。";
const row = (x: unknown): x is Record<string,unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const string = (x: unknown, max: number): x is string => typeof x === "string" && x.length <= max;
const natural = (x: unknown, max: number) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0 && x <= max;
function valid(data: unknown): data is Minutes {
  if (!row(data) || !string(data.id,64) || !data.id || !string(data.mode,32) || !string(data.question,meetingLimits.topic) ||
    !string(data.material,meetingLimits.material) || !natural(data.created,8.64e15) ||
    !natural(data.used,meetingLimits.calls) || !natural(data.budget,meetingLimits.calls) ||
    !string(data.outcome,512) || !string(data.choice,80000) || !Array.isArray(data.incomplete) ||
    data.incomplete.length > meetingLimits.participants || !data.incomplete.every(name => string(name,128)) ||
    !Array.isArray(data.people) || data.people.length>9 || !data.people.every(p => row(p) &&
      string(p.id,64) && string(p.name,128) && string(p.job,256) && string(p.avatar,64)) ||
    !Array.isArray(data.lines) || data.lines.length > 60 || !Array.isArray(data.pins) ||
    data.pins.length > 60 || !data.pins.every(id => string(id,96))) return false;
  const ids = new Set(data.people.map(p => p.id));
  return data.lines.every(l => row(l) && string(l.id,96) && (l.author === null || ids.has(l.author)) &&
    (l.target === null || ids.has(l.target)) && string(l.text,80000) && string(l.state,24) &&
    Object.hasOwn(meetingStates,l.state) && string(l.phase,16) && ["member","opening","user","summary"].includes(l.phase) &&
    natural(l.order,200) && natural(l.round,5) && typeof l.truncated === "boolean");
}

function fromDisk(key: string) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return [] as Minutes[];
    const parsed: unknown = JSON.parse(raw);
    if (row(parsed) && parsed.key === key && Array.isArray(parsed.items) &&
        parsed.items.length <= keepCount && parsed.items.every(valid)) return parsed.items as Minutes[];
  } catch { /* Never overwrite a document that could not be checked. */ }
  throw Error(invalid);
}
export function windowMeetings(key: string) {
  return (memory.get(key)??[]).map(data=>({data,saved:false}));
}
export function readMeetings(key: string) {
  const saved = fromDisk(key);
  return [...saved.map(m => ({ data:m, saved:true })), ...windowMeetings(key)
    .filter(m => !saved.some(r => r.id === m.data.id))]
    .sort((a,b) => b.data.created - a.data.created);
}
function prepend(list: Minutes[], next: Minutes) {
  return [next,...list.filter(m => m.id !== next.id)].slice(0,keepCount);
}

export async function keepMeeting(key: string, data: Minutes, save: boolean, previous?: Minutes) {
  if (!data.used) return;
  if (!save || memory.get(key)?.some(item=>item.id===data.id)) {
    memory.set(key,prepend(memory.get(key) ?? [],data));
    return;
  }
  try {
    if (!navigator.locks || !valid(data)) throw Error();
    const written=await navigator.locks.request(key, () => {
      const saved=fromDisk(key);
      // First write requires absence. Later edits require our exact last
      // version, so deletion or eviction in another window stays effective.
      if (JSON.stringify(saved.find(item=>item.id===data.id))!==JSON.stringify(previous)) return false;
      const items = prepend(saved,data);
      localStorage.setItem(key, JSON.stringify({ key, items }));
      return true;
    });
    if(!written)return false;
  } catch {
    if(previous)throw Error("未能更新本机会议记录。");
    memory.set(key,prepend(memory.get(key) ?? [],data));
    throw Error("未能写入本机会议记录，本场内容仅在当前窗口保留。");
  }
  return true;
}
export async function forgetMeeting(key: string, id: string) {
  if(memory.get(key)?.some(item=>item.id===id)){
    memory.set(key,memory.get(key)!.filter(item=>item.id!==id));
    return;
  }
  if (!navigator.locks) throw Error("无法锁定会议记录，未删除。");
  await navigator.locks.request(key, () => {
    const saved = fromDisk(key);
    const items = saved.filter(item => item.id !== id);
    if (items.length !== saved.length) {
      if (items.length) localStorage.setItem(key,JSON.stringify({ key, items }));
      else localStorage.removeItem(key);
    }
  });
}
