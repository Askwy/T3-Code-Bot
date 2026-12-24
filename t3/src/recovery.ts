import { getSession, setSession, type Room } from "./rooms";

// The base key includes the environment, project ID, real root, role and room.
// Keep drafts separate from both the room index and the role archive. Only a
// deliberate user opt-in places draft text in localStorage.
export type Draft = {
  text: string;
  instanceId: string | null;
  saved: string | null;
  // Only a fresh draft started after an observed reservation may be a
  // follow-up. Copies staged before that send have no such provenance.
  afterHandoff?: string;
};

const unavailable = "草稿存储不可用，请先复制未发送的文字。";
const changed = "草稿已在其他位置更新。请先复制自己的文字，再载入最新草稿。";

export function readDraft(key: string): Draft {
  try {
    const saved = localStorage.getItem(key);
    if (saved === null) {
      const afterHandoff=getSession(key+":afterHandoff");
      return {text: getSession(key), instanceId: getSession(key + ":instance") || null, saved,
        ...(afterHandoff?{afterHandoff}:{})};
    }
    const value = JSON.parse(saved);
    if (typeof value?.text !== "string" || !(value.instanceId === null ||
        (typeof value.instanceId === "string" && value.instanceId.trim()))) throw Error();
    if (value.afterHandoff!==undefined && (typeof value.afterHandoff!=="string" ||
        !value.afterHandoff.trim() || value.afterHandoff.length>320)) throw Error();
    return {text: value.text, instanceId: value.instanceId, saved,
      ...(value.afterHandoff?{afterHandoff:value.afterHandoff}:{})};
  } catch { throw new Error(unavailable); }
}

export function checkDraft(key: string, draft: Draft) {
  let current;
  try { current = localStorage.getItem(key); } catch { throw new Error(unavailable); }
  if (current !== draft.saved) throw new Error(changed);
  if (current === null && (getSession(key) !== draft.text ||
      (getSession(key + ":instance") || null) !== draft.instanceId ||
      getSession(key + ":afterHandoff") !== (draft.afterHandoff??""))) throw new Error(changed);
}

export function deliveredCopy(room:Room,draft:Draft):boolean {
  return !!(draft.text && room.handoff?.messageId && room.handoff.messageId!==draft.afterHandoff);
}

export function writeDraft(key: string, prior: Draft, text: string, provider: string | null,
  persist = prior.saved !== null, handoffMessage?:string): Draft {
  checkDraft(key, prior);
  const instanceId = text ? prior.instanceId ?? provider : null;
  // Editing an outstanding copy must not promote it to a follow-up. If a
  // receipt arrives meanwhile, preserve those edits but require a fresh draft.
  const afterHandoff = text ? (prior.text ? prior.afterHandoff : handoffMessage) : undefined;
  const fields = {text, instanceId,...(afterHandoff?{afterHandoff}:{})};
  const saved = persist ? JSON.stringify(fields) : null;
  try {
    if (saved !== null) {
      localStorage.setItem(key, saved);
      setSession(key, "");
      setSession(key + ":instance", "");
      setSession(key + ":afterHandoff", "");
    } else {
      if (!setSession(key + ":instance", instanceId ?? "") ||
          !setSession(key + ":afterHandoff",afterHandoff??"") || !setSession(key, text)) throw Error();
      if (prior.saved !== null) localStorage.removeItem(key);
    }
  } catch { throw new Error(unavailable); }
  const result = {...fields, saved};
  checkDraft(key, result);
  return result;
}

export const summaryFields = ["目标", "已完成", "未完成", "证据位置", "下一步"] as const;

export function composeSummary(values: FormData) {
  return summaryFields.flatMap(label => {
    const text = String(values.get(label) ?? "").trim();
    return text ? [label + " · " + text] : [];
  }).join("\n");
}
