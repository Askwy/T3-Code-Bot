import { getSession, setSession } from "./rooms";

// The base key includes the environment, project ID, real root, role and room.
// Keep drafts separate from both the room index and the role archive. Only a
// deliberate user opt-in places draft text in localStorage.
export type Draft = {
  text: string;
  instanceId: string | null;
  saved: string | null;
};

const unavailable = "草稿存储不可用，请先复制未发送的文字。";
const changed = "其他窗口已修改持久草稿。请先复制自己的文字，再载入最新草稿。";

export function readDraft(key: string): Draft {
  try {
    const saved = localStorage.getItem(key);
    if (saved === null) {
      return {text: getSession(key), instanceId: getSession(key + ":instance") || null, saved};
    }
    const value = JSON.parse(saved);
    if (typeof value?.text !== "string" || !(value.instanceId === null ||
        (typeof value.instanceId === "string" && value.instanceId.trim()))) throw Error();
    return {text: value.text, instanceId: value.instanceId, saved};
  } catch { throw new Error(unavailable); }
}

export function checkDraft(key: string, draft: Draft) {
  let current;
  try { current = localStorage.getItem(key); } catch { throw new Error(unavailable); }
  if (current !== draft.saved) throw new Error(changed);
}

export function writeDraft(key: string, prior: Draft, text: string, provider: string | null,
  persist = prior.saved !== null): Draft {
  checkDraft(key, prior);
  const instanceId = text ? prior.instanceId ?? provider : null;
  const saved = persist ? JSON.stringify({text, instanceId}) : null;
  try {
    if (saved !== null) {
      localStorage.setItem(key, saved);
      setSession(key, "");
      setSession(key + ":instance", "");
    } else {
      if (!setSession(key + ":instance", instanceId ?? "") || !setSession(key, text)) throw Error();
      if (prior.saved !== null) localStorage.removeItem(key);
    }
  } catch { throw new Error(unavailable); }
  const result = {text, instanceId, saved};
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
