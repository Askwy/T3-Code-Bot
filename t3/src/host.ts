// T3 web overlay. Only this adapter talks to the current T3 session.
import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject, EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { useMemo, useState } from "react";
import { newMessageId, newThreadId } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useProject, useThreadShell } from "../state/entities";
import { environmentProjects } from "../state/projects";
import { providersIgnoringCheckedAtAtom } from "../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { environmentShell, useEnvironmentShellStatus } from "../state/shell";
import {
  environmentThreadDetails,
  environmentThreadShells,
  startComposerTurn,
  threadEnvironment,
  useEnvironmentThread,
} from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { roomKey, type Binding } from "./rooms";

export type BotScope = { environmentId: string; projectId: string; mainThreadId: string; root?: string };
export type BotModel = { instanceId: string; model: string; options?: Record<string, string | boolean> };
export type BotChoice = {
  selection: BotModel; label: string; provider: string; disabled?: string;
  descriptors?: NonNullable<NonNullable<ServerProvider["models"][number]["capabilities"]>["optionDescriptors"]> | undefined;
};
export type BotMessage = { id: string; role: "user" | "assistant"; text: string; time?: string };
export type BotThreadScope = BotScope & {
  root: string; roomId: string; threadId: string | null; roleId: string;
  binding?: Binding | undefined;
  awaiting?: string | undefined;
};
export type BotSend = {
  text: string;
  title: string;
  modelSelection: BotModel;
  onReserve: (threadId: string, messageId: string, instanceId: string) => void;
};
export type BotHost = {
  models: BotChoice[];
  defaultModel: BotModel | null;
  currentModel: BotModel | null;
  ready: boolean;
  error: string | null;
};
export type BotThread = {
  messages: BotMessage[];
  confirmedMessageId: string | null;
  busy: boolean;
  pending: boolean;
  error: string | null;
  loading: boolean;
  /** The T3 thread selection may differ from the model running a particular turn. */
  currentModel: BotModel | null;
  send: (input: BotSend) => Promise<void>;
  stop: () => Promise<void>;
  openNative: () => void;
};

const supervision = "approval-required";
const working = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const identifier = (id: string) => typeof id === "string" && id.length > 0 && id.trim() === id &&
  id.length <= 300 && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(id);
const isRole = (id: string) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,64}$/u.test(id)
  && !(id in Object.prototype) && id !== "prototype";
const prefix = (roleId: string) => "[bot:" + roleId + "] ";

function providerIssue(provider: ServerProvider): string | null {
  if (provider.modelsIncomplete) return "模型目录不完整，请在 T3 刷新";
  if (!provider.enabled || provider.status === "disabled") return "已停用";
  if (!provider.installed || provider.availability === "unavailable") return "当前环境不可用";
  if (provider.auth.status === "unauthenticated") return "需要登录";
  if (provider.status === "error" || provider.modelsRetained) return "请先在 T3 中核实模型";
  if (provider.supportedRuntimeModes && !provider.supportedRuntimeModes.includes(supervision)) {
    return "不支持监督模式";
  }
  return null;
}

function selected(model: ModelSelection | null | undefined): BotModel | null {
  if (!model) return null;
  const options = Object.fromEntries((model.options ?? []).map(({ id, value }) => [id, value]));
  return { instanceId: model.instanceId, model: model.model, ...(model.options ? { options } : {}) };
}

export function botChoices(providers: readonly ServerProvider[]): BotChoice[] {
  return providers.flatMap((p) => {
    const disabled = providerIssue(p);
    return p.models.map((model) => ({
      selection: { instanceId: p.instanceId, model: model.slug },
      label: model.name || model.slug,
      provider: p.displayName || p.instanceId,
      ...(model.capabilities?.optionDescriptors ? { descriptors: model.capabilities.optionDescriptors } : {}),
      ...(disabled ? { disabled } : {}),
    }));
  });
}

// Resolve the exact pair again at dispatch. Stored preferences cannot inject
// permissions, provider session modes or options not present in this catalog.
export function botSelection(providers: readonly ServerProvider[], choice: BotModel): ModelSelection {
  const p = providers.find((entry) => entry.instanceId === choice.instanceId);
  const model = p?.models.find((item) => item.slug === choice.model);
  if (!p || !model || providerIssue(p)) throw new Error("模型已不可用，请重新选择。");
  const options = Object.entries(choice.options ?? {}).map(([id, value]) => {
    const descriptor = model.capabilities?.optionDescriptors?.find((item) => item.id === id);
    const unsafe = /(?:^mode$|permission|sandbox|approval|authorization|token$|secret|runtime|apikey|password)/iu;
    if (!descriptor || descriptor.role === "mode" || unsafe.test(id.normalize("NFKC").replace(/[-_.\s]/gu, "")) ||
        (descriptor.type === "boolean" ? typeof value !== "boolean" :
          !descriptor.options.some((item) => item.id === value))) {
      throw new Error("模型参数无法安全沿用，请重新选择模型。");
    }
    return { id, value };
  });
  return { instanceId: p.instanceId, model: model.slug, ...(options.length ? { options } : {}) };
}

function refs(scope: BotScope) {
  const environment = EnvironmentId.make(scope.environmentId);
  return {
    environment,
    project: scopeProjectRef(environment, ProjectId.make(scope.projectId)),
    main: scope.mainThreadId ? scopeThreadRef(environment, ThreadId.make(scope.mainThreadId)) : null,
  };
}

function projectMatches(scope: BotScope, project: EnvironmentProject | null) {
  return !!project && project.environmentId === scope.environmentId && project.id === scope.projectId &&
    !project.archivedAt && !project.isScratch &&
    (scope.root === undefined || scope.root === project.workspaceRoot);
}

function scopeError(scope: BotScope, project: EnvironmentProject | null, main: EnvironmentThreadShell | null,
  live: boolean, canOperate: boolean): string | null {
  if (!live) return "正在连接 T3，请稍后再试。";
  if (!canOperate) return "当前环境没有对话操作权限。";
  if (!projectMatches(scope, project)) return "请选择当前环境中可用的项目。";
  if (scope.mainThreadId && (!main || main.id !== scope.mainThreadId ||
      main.environmentId !== scope.environmentId || main.projectId !== scope.projectId ||
      main.archivedAt || main.deletedAt)) return "请核对 T3 主对话所属项目。";
  return null;
}

export function useBotHost(scope: BotScope): BotHost {
  const { environment, project, main } = refs(scope);
  const workspace = useProject(project);
  const primary = useThreadShell(main);
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environment));
  const error = scopeError(scope, workspace, primary, useEnvironmentShellStatus(environment) === "live",
    useEnvironmentScope(environment, AuthOrchestrationOperateScope));
  return {
    models: botChoices(providers),
    defaultModel: error ? null : selected(workspace?.defaultModelSelection),
    currentModel: error ? null : selected(primary?.modelSelection),
    ready: error === null, error,
  };
}

type RoleTarget = Pick<OrchestrationV2ThreadProjection["thread"],
  "id" | "projectId" | "title" | "runtimeMode" | "worktreePath" | "lineage" |
  "forkedFrom" | "archivedAt" | "deletedAt" | "delegatedFrom" | "workflowRun" |
  "handoff" | "historyOrigin" | "linkOrigin"> & {
    // A compact shell can omit this field. The full projection is checked
    // independently before showing content, sending, navigating or interrupting.
    readonly guestShare?: unknown;
  };

export function validBotTarget(scope: BotThreadScope, thread: RoleTarget): boolean {
  const binding = scope.binding;
  return isRole(scope.roleId) && !!scope.threadId && scope.threadId !== scope.mainThreadId &&
    !!binding && binding.key === roomKey(scope, scope.roleId) && binding.roomId === scope.roomId &&
    binding.threadId === scope.threadId && identifier(binding.firstMessageId) &&
    identifier(binding.latestMessageId) && identifier(binding.instanceId) &&
    thread.id === scope.threadId && thread.projectId === scope.projectId &&
    thread.runtimeMode === supervision &&
    thread.archivedAt == null && thread.deletedAt == null && thread.worktreePath === null &&
    thread.lineage.rootThreadId === thread.id && thread.lineage.parentThreadId === null &&
    thread.lineage.relationshipToParent === null && !thread.lineage.sideChat &&
    !thread.lineage.workflowStep && !thread.forkedFrom && !thread.delegatedFrom &&
    !thread.workflowRun && !thread.handoff && thread.guestShare == null && !thread.historyOrigin && !thread.linkOrigin;
}

function roleShell(scope: BotThreadScope, sh: EnvironmentThreadShell | null) {
  return sh && sh.environmentId === scope.environmentId && sh.id === scope.threadId &&
    sh.modelSelection.instanceId === scope.binding?.instanceId && validBotTarget(scope, sh.source) ? sh : null;
}

// Even a perfectly matching display name is not proof. A new binding must be
// corroborated by the first T3 run and its locally visible user message.
function received(scope: BotThreadScope, data: OrchestrationV2ThreadProjection, id: string, first = false) {
  const run = data.runs.find(r => r.threadId === scope.threadId && r.userMessageId === id &&
    r.providerInstanceId === scope.binding?.instanceId && (!first || r.ordinal === 1));
  return !!run && data.visibleTurnItems.some(({visibility, sourceThreadId, item}) =>
    visibility === "local" && sourceThreadId === scope.threadId && item.type === "user_message" &&
    item.threadId === scope.threadId && item.runId === run.id && item.messageId === id);
}
function matchesProjection(scope: BotThreadScope, data: OrchestrationV2ThreadProjection) {
  return !!scope.binding && validBotTarget(scope, data.thread) &&
    data.thread.modelSelection.instanceId === scope.binding.instanceId &&
    received(scope, data, scope.binding.firstMessageId, true);
}

const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
// Streaming snapshots share the immutable timestamps of earlier rows. Keep
// only the formatted time, with no strong reference to a thread or its text.
const times = new WeakMap<DateTime.Utc, string>();
function messageTime(at: DateTime.Utc) {
  let time = times.get(at);
  if (time === undefined) {
    time = clock.format(DateTime.toEpochMillis(at));
    times.set(at, time);
  }
  return time;
}

export function botMessages(scope: BotThreadScope, data: OrchestrationV2ThreadProjection): BotMessage[] {
  if (!matchesProjection(scope, data)) return [];
  return visibleMessages(data.thread.id, data.visibleTurnItems, data.messages);
}

function visibleMessages(threadId: string, rows: OrchestrationV2ThreadProjection["visibleTurnItems"],
  records: OrchestrationV2ThreadProjection["messages"]): BotMessage[] {
  let texts: Map<string, string> | undefined;
  // The visible projection already handles rollbacks. Never render hidden tool
  // output, reasoning, inherited rows or another thread's content.
  const messages: BotMessage[] = [];
  for (const { sourceThreadId, visibility, item } of rows) {
    if (visibility !== "local" || sourceThreadId !== threadId ||
        (item.type !== "user_message" && item.type !== "assistant_message") || item.threadId !== threadId) continue;
    if (!item.text && !texts) {
      texts = new Map();
      for (const m of records) if (m.threadId === threadId) texts.set(m.id, m.text);
    }
    const text = item.text || texts?.get(item.messageId);
    if (!text?.trim()) continue;
    messages.push({
      id: item.messageId,
      role: item.type === "user_message" ? "user" : "assistant",
      text,
      time: messageTime(item.startedAt ?? item.updatedAt),
    });
  }
  return messages;
}

function targetRef(scope: BotThreadScope) {
  return scope.threadId && identifier(scope.threadId) && scope.threadId !== scope.mainThreadId && isRole(scope.roleId)
    ? scopeThreadRef(EnvironmentId.make(scope.environmentId), ThreadId.make(scope.threadId))
    : null;
}

function flags(sh: EnvironmentThreadShell, data: OrchestrationV2ThreadProjection | null) {
  const pending = sh.hasPendingApprovals || sh.hasPendingUserInput || !!sh.pendingSubagentRequest ||
    !!sh.source.pendingRuntimeRequest || !!sh.pendingGuestMessageCount ||
    !!data?.runtimeRequests.some((request) => request.status === "pending");
  const busy = !!sh.source.activeRunId || working.has(sh.source.status) || !!sh.blockedOnThreadWait ||
    !!sh.pendingBackgroundTasks.length || !!sh.runningSubagentCount ||
    !!data?.runs.some((run) => working.has(run.status));
  return { pending, busy };
}

const lostScope = "无法核实角色对话。请在 T3 中核对消息归属、项目和权限，或另开对话。";
const unconfirmed = "尚未核实发送结果，请先在 T3 原生对话中查看，避免重复发送。";

// A send may originate from a handler awaiting a role-memory read. Recheck the
// live host, not just the React snapshot captured when typing began.
export function verified(scope: BotThreadScope) {
  const { environment, project, main } = refs(scope);
  const mismatch = scopeError(scope,
    appAtomRegistry.get(environmentProjects.projectAtom(project)),
    main && appAtomRegistry.get(environmentThreadShells.threadShellAtom(main)),
    appAtomRegistry.get(environmentShell.statusAtom(environment)) === "live",
    readEnvironmentScope(environment, AuthOrchestrationOperateScope),
  );
  if (mismatch) throw new Error(mismatch);
  if (!isRole(scope.roleId)) throw new Error(lostScope);
  if (scope.threadId === null) {
    if (scope.binding || scope.awaiting) throw new Error(lostScope);
    return null;
  }
  const ref = targetRef(scope);
  if (!ref) throw new Error(lostScope);
  const sh = roleShell(scope, appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref)));
  if (!sh) throw new Error(lostScope);
  const detail = appAtomRegistry.get(environmentThreadDetails.stateAtom(ref));
  const data = Option.getOrNull(detail.data);
  if (detail.status !== "live" || Option.isSome(detail.error) || !data ||
      !matchesProjection(scope, data) || data.thread.modelSelection.instanceId !== sh.modelSelection.instanceId) {
    throw new Error("请等角色对话同步完成后再操作。");
  }
  return { ...flags(sh, data), sh, data };
}

// Multiple panes may briefly coexist during a layout change. The app's registry
// shares the stream, while this set closes the double-click gap before a rerender.
const sending = new Set<string>();
const sendKey = (scope: BotThreadScope) =>
  JSON.stringify([scope.environmentId, scope.projectId, scope.roleId, scope.threadId]);

export function useBotThread(scope: BotThreadScope): BotThread {
  const { environment, project } = refs(scope);
  const ref = targetRef(scope);
  const shell = useThreadShell(ref);
  const sh = roleShell(scope, shell);
  const live = useEnvironmentShellStatus(environment) === "live";
  const workspace = useProject(project);
  const allowed = useEnvironmentScope(environment, AuthOrchestrationOperateScope);
  const validProject = projectMatches(scope, workspace);
  const detail = useEnvironmentThread(sh && validProject ? environment : null, sh && validProject ? sh.id : null);
  const raw = Option.getOrNull(detail.data);
  const data = allowed && live && validProject && sh && raw && matchesProjection(scope, raw) ? raw : null;
  // Check ownership and permissions on every render. Only reuse the display
  // projection after those checks, while both T3 input arrays are unchanged.
  const rows = data?.visibleTurnItems, records = data?.messages, threadId = data?.thread.id;
  const messages = useMemo(() => threadId && rows && records ? visibleMessages(threadId, rows, records) : [],
    [threadId, rows, records, detail.sequence]);
  const state = sh ? flags(sh, data) : { busy: false, pending: false };
  const key = sendKey(scope);
  const [posting, setPosting] = useState<string | null>(null);
  const start = useOrchestrationCommand(startComposerTurn, { reportFailure: false });
  const interrupt = useOrchestrationCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const navigate = useNavigate();
  const error = !validProject || !isRole(scope.roleId) ? lostScope
    : !live ? "未连接到 T3，暂时无法发送。"
    : !allowed ? "当前环境没有对话操作权限。"
    : scope.threadId && !scope.binding ? "旧对话缺少首条消息关联。请从 T3 项目列表查看历史，或新建角色对话。"
    : scope.threadId !== null && (!sh || (raw && !data) || detail.status === "deleted") ? lostScope
    : Option.isSome(detail.error) ? "角色对话同步失败，请在 T3 中查看。"
    : null;
  const loading = scope.threadId !== null && !error && (!data || detail.status !== "live");

  async function send(input: BotSend) {
    if (!input.text.trim()) throw new Error("请先输入消息。");
    if (scope.awaiting) throw new Error(unconfirmed);
    if (sending.has(key)) throw new Error("该对话正在发送，请勿重复操作。");
    const existing = verified(scope);
    if (existing?.pending) throw new Error("请先在 T3 原生对话中处理待答问题或审批。");
    if (existing?.busy) throw new Error("当前回合尚未结束，请稍后发送。");
    const selection = botSelection(appAtomRegistry.get(providersIgnoringCheckedAtAtom(environment)),
      input.modelSelection);
    if (existing && selection.instanceId !== existing.sh.modelSelection.instanceId) {
      throw new Error("切换服务商请新建角色对话。已有历史不会自动转发。");
    }
    const threadId = existing?.sh.id ?? newThreadId();
    if (threadId === scope.mainThreadId) throw new Error(lostScope);
    const marker = prefix(scope.roleId);
    const title = marker + (input.title.startsWith(marker) ? input.title.slice(marker.length) : input.title)
      .replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 100);
    const createdAt = new Date().toISOString();
    const message = { messageId: newMessageId(), role: "user" as const, text: input.text, attachments: [] };
    sending.add(key);
    setPosting(key);
    try {
      // Persist the operation before *every* dispatch. A callback failure must
      // prevent any host request, including follow-ups on an existing thread.
      input.onReserve(threadId, message.messageId, selection.instanceId);
      const result = await start({
        environmentId: environment,
        input: {
          threadId, message, modelSelection: selection, createdAt,
          runtimeMode: supervision, interactionMode: "default",
          dispatchMode: "start", resendAfterSocketLoss: false,
          // The initial role prefix is a visual aid, not an ownership check.
          ...(existing ? {} : {
            bootstrap: {
              createThread: {
                projectId: project.projectId, title, modelSelection: selection,
                runtimeMode: supervision, interactionMode: "default",
                branch: null, worktreePath: null, createdAt,
              },
            },
          }),
        },
      });
      if (result._tag === "Failure") throw new Error(unconfirmed);
    } finally {
      sending.delete(key);
      setPosting(null);
    }
  }

  const runId = sh?.source.activeRunId;
  async function stop() {
    const current = verified(scope);
    // A stale stop must not hit a later turn, even inside the same role thread.
    if (!current || !runId || current.sh.source.activeRunId !== runId ||
        !current.data.runs.some((run) => run.id === runId && run.threadId === scope.threadId &&
          run.userMessageId === scope.binding?.latestMessageId && working.has(run.status))) {
      throw new Error("没有可核实的当前回合，请在 T3 中查看运行状态。");
    }
    const result = await interrupt({ environmentId: environment, input: { threadId: current.sh.id, runId } });
    if (result._tag === "Failure") throw new Error("未确认停止，请在原生对话中核实。");
  }

  function openNative() {
    if (!ref) return;
    try { if (!verified(scope)) return; } catch { return; }
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  }

  return {
    messages,
    confirmedMessageId: data && !error && !loading && scope.awaiting &&
      scope.awaiting === scope.binding?.latestMessageId && received(scope, data, scope.awaiting)
      ? scope.awaiting : null,
    busy: posting === key || state.busy,
    pending: state.pending,
    currentModel: selected(sh?.modelSelection),
    loading, error, send, stop, openNative,
  };
}
