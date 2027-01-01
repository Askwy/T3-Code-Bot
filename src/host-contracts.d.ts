import type { Access, Capabilities, HostSelection, ModelRef, Option, T3Snapshot } from './contracts.js'
import type { DeliveryCheck, PendingMerge, RequestState, TaskAttempt } from './task-contracts.js'

export type ParallelJob = { step: string; writes: string[]; model: ModelRef; after: string[] }
export type ParallelPlan = { base: string; integrator: string; read: 'project'; jobs: ParallelJob[] }
export type WorkspaceResult = { step: string; dispatchId: string; taskId: string; workerId: string
  base: string; worktree: string; commit: string }
type Checkout = { location: string; base: string; commit: string | null }
type WorkspaceGrant = Omit<ParallelPlan, 'jobs'> & Omit<ParallelJob, 'model'> & { planId: string }
type Measurement = Partial<Record<'tokens' | 'costUsd' | 'queueMs' | 'waitMs' | 'runMs', number>>
export type Meter = Measurement & { source: 'reported' | 'estimated'; taskId: string; runId: string }
type UsageLimits = Partial<Record<'calls' | 'tokens' | 'costUsd', number>>
type UsageWarning = { scope: string; key: string; limit: number; reason: 'threshold' | 'incomplete'; missing: number }
type Totals = { reservations: number; calls: number; reserved: number; unknown: number; running: number
  failed: number; stopped: number; notSent: number; completed: number; rework: number; observedMs: number | null
  reported: Record<keyof Measurement, number | null>; estimated: Record<keyof Measurement, number | null>
  missing: Record<keyof Measurement, number> }
export type UsageReport = { project: Totals; task: Totals; roles: Array<Totals & { name: string }>
  taskRoles: Array<Totals & { name: string }>; executions: Array<{ attemptId: string; role: string; state: string
    instance: string | null; model: string | null; meter: Omit<Meter, 'taskId' | 'runId'> | null; observedMs: number }> }
type MergePreview = { ready: boolean; base: string; tree: string | null; files: string[]
  changes: Array<{ id: string; worker: string; commit: string; files: string[] }>
  conflicts: Array<{ kind: string; path: string; workers: string[]; message: string }> }

export type MergeApproval = {
  approved: true; stopped: true; operationId: string; previewId: string; revision: number
  branch: string; base: string; tree: string
}
export type HostRoute = 'delegate' | 'thread'
export type RuntimeMode = 'approval-required' | 'auto-accept-edits' | 'auto' | 'full-access'
type Binding<R extends HostRoute> = { route: R; environmentId: string; projectId: string; threadId: string }

/** 由主控保管的独立 --policy 文件。delegate 绑定主控线程，thread 绑定另一条独立线程。 */
export type HostPolicy<R extends HostRoute = HostRoute> = Binding<R> & {
  v: 1
  requestId: string
  controllerId: string
  approvedModels: ModelRef[]
  allowedInstances: string[]
  access: Record<string, Access>
  maxCalls: number
  maxReviewRounds: number
  maxConcurrentChildren: number
  merge?: MergeApproval
  parallel?: ParallelPlan
  results?: WorkspaceResult[]
  warn?: Partial<Record<'project' | 'implement' | 'review', UsageLimits>>
  maxTokens?: number
  maxCost?: number // 当前提供硬金额上限时会拒绝派工
  allowHistory?: boolean
  allowSwitch?: boolean
  runtimeMode?: RuntimeMode
}

type Catalog = Capabilities & {
  environmentId?: string
  features?: { appOwnedSubagents?: boolean; cancellation?: boolean; threadManagement?: boolean }
}
export type HostSnapshot = T3Snapshot & {
  environmentId: string
  capabilities: Catalog
  thread: { threadId: string; modelSelection: HostSelection; runtimeMode: RuntimeMode }
  project?: { id: string; defaultModelSelection?: HostSelection | null }
}

type Terminal = 'completed' | 'failed' | 'cancelled' | 'interrupted'
type JobState = 'queued' | 'starting' | 'running' | 'waiting' | Terminal
type WorkState = 'working' | 'waiting_for_children' | 'result_available'
type TopLevelThread = {
  threadId: string; projectId: string; parentThreadId: null; providerInstanceId: string
  environmentId?: string; model?: string; worktreePath?: string | null; runtimeMode?: RuntimeMode
  status: JobState | 'preparing' | 'idle' | 'stopped'
  activeRunId: string | null; pendingRequestCount: number
  pendingBackgroundTasks?: unknown[]; pendingQuestionRequestIds?: string[]
  hasPendingChildRuns?: boolean; hasPendingQuestion?: boolean; blockedOnThreadWait?: boolean
  pendingApproval?: unknown; workState?: WorkState | null; waitTimedOut?: boolean
  runCount?: number; itemCount?: number; latestRunId?: string | null
}
export type HostDestination = {
  worktree?: { isolated: true; base: string; read: 'project'; enforced: true; writes: string[] }
  environmentId: string
  project: { id: string; workspaceRoot: string; trackedFolders?: Array<{ path: string }>; environmentId?: string }
  thread: TopLevelThread & { model: string; runtimeMode: RuntimeMode }
  selection: { threadId: string; modelSelection: HostSelection; runtimeMode: RuntimeMode
    projectId?: string; environmentId?: string }
  capabilities?: Catalog
}

/** 保留 T3 原始标识。model 是请求值，只有 executedModel 可用于确认实际执行。 */
export type DelegateReceipt = {
  worktreePath?: string | null; headCommit?: string
  taskId: string; childNodeId?: string; childThreadId: string | null; childRunId: string | null
  providerInstanceId: string; model: string | null; executedModel?: string | null
  status: JobState; workState: WorkState; hasPendingChildRuns: boolean; hasPendingQuestion: boolean
  pendingApproval: unknown; waitTimedOut: boolean
  latestTerminalRunId: string | null; latestTerminalStatus: Terminal | null
  clientRequestId?: string
  [metadata: string]: unknown
}
export type ThreadStarted = {
  threadId: string; runId: string; delivery: 'started' | 'queued'; status: JobState | 'preparing'
  projectId?: string; clientRequestId?: string; parentThreadId?: null; taskId?: null
}
export type ThreadObservation = {
  thread: TopLevelThread & { latestRunId: string }
  recentRuns: Array<{
    runId: string; ordinal?: number; status: JobState | 'preparing' | 'rolled_back'; threadId?: string; projectId?: string
    providerInstanceId?: string; model?: string | null; executedModel?: string | null
  }>
}

export type ChildObservation = {
  thread: { threadId: string; projectId: string; relationshipToParent: 'subagent'; parentThreadId: string
    model: string; providerInstanceId: string; archived: false; settled: boolean; status: JobState | 'preparing'
    runCount: number; latestRunId: string; activeRunId: string | null; pendingRequestCount: number
    worktreePath: string | null; [metadata: string]: unknown }
  recentRuns: Array<{ runId: string; ordinal: number; model: string; providerInstanceId: string
    executedModel?: string | null; status: JobState | 'preparing'; [metadata: string]: unknown }>
}
type DispatchLink = { dispatchId: string }
export type HostInputs = {
  'host.dispatch': { step: string; attempt: number; role: 'implement' | 'review'; artifact: string; brief: string }
  'host.integrate': Record<string, never>
  'host.merge': { previewId: string; tree: string }
  'host.abortMerge': { mergeId: string; stopped: true; checked: string }
  'host.accept': { previewId: string; tree: string; mergeId?: string }
  'host.usage': DispatchLink & { meter: Meter }
  'host.bind': DispatchLink & { clientRequestId: string }
  'host.observe': DispatchLink
  'host.lost': DispatchLink
  'host.cancel': DispatchLink
  'host.cancelAck': DispatchLink & { cancelId: string; clientRequestId: string }
  'host.resolve': DispatchLink & { state: 'not_sent' | 'stopped'; checked: string }
  'host.switch': { target: ModelRef }
  'host.verify': { planId: string }
  'host.settle': { planId: string; stopped: true; checked: string }
}
export type HostOp = keyof HostInputs
export type HostMessage<K extends HostOp = HostOp> = {
  [P in K]: { v: 1; op: P; requestId: string; operationId: string; expectedRevision: number; input: HostInputs[P] }
}[K]

type Observation<R extends HostRoute> = {
  'host.bind': R extends 'delegate' ? DelegateReceipt : ThreadStarted
  'host.observe': R extends 'delegate' ? DelegateReceipt : ThreadObservation
  'host.cancelAck': R extends 'delegate'
    ? { taskId: string; status: 'cancel_requested' | Terminal }
    : { threadId: string; runId: string; status: 'interrupt_requested' | Terminal }
}
type DispatchDestination<R extends HostRoute> = HostDestination & (R extends 'thread'
  ? { thread: { runCount: number; itemCount: number } } : {})

/** bot host - 的标准输入。授权不从消息、快照或回执中读取。 */
export type HostEnvelope<K extends HostOp = HostOp, R extends HostRoute = HostRoute> = {
  [P in K]: { message: HostMessage<P>; policy?: never; approval?: never } & (
    P extends 'host.dispatch'
      ? { snapshot: HostSnapshot & (R extends 'delegate' ? { project: { id: string } } : {})
          destination: DispatchDestination<R>; receipt?: never }
      : P extends 'host.switch' | 'host.verify'
        ? { destination: HostDestination & { capabilities: Catalog }; snapshot?: never; receipt?: never }
        : { snapshot?: never; destination?: never } & (P extends keyof Observation<R>
          ? { receipt: Observation<R>[P]; child?: P extends 'host.bind' | 'host.observe' ? R extends 'delegate' ? ChildObservation : never : never; meter?: P extends 'host.bind' | 'host.observe' ? Meter : never } : { receipt?: never })
  )
}[K]

type DispatchAction<R extends HostRoute> = R extends 'delegate'
  ? { method: 'delegate_task'; args: { clientRequestId: string; task: string; mode: 'async'; isolation: 'shared' | 'worktree'
      role: 'review' | 'implementation'; target: { providerInstanceId: string; model: string; options: Record<string, Option> } } }
  : { method: 't3_thread_send'; args: { clientRequestId: string; threadId: string; freshContext: true
      mode: 'queue'; message: string } }
type CancelAction<R extends HostRoute> = R extends 'delegate'
  ? { method: 'task_cancel'; args: { clientRequestId: string; taskId: string } }
  : { method: 't3_thread_interrupt'; args: { clientRequestId: string; threadId: string; runId: string } }
type ConfigureAction = { method: 't3_thread_configure'; args: { threadId: string; modelSelection: ModelRef } }
export type HostAction<R extends HostRoute = HostRoute> = DispatchAction<R> | CancelAction<R> | ConfigureAction

type Extensible<T extends string> = T | (string & {})
type VerificationState = 'confirmed' | 'unverified' | 'mismatch'
export type HostVerification = Extensible<VerificationState>
export type HostNext = Extensible<'dispatch' | 'wait' | 'verify' | 'settled' | 'recover' | 'cancel_pending' |
  'configure' | 'unchanged' | 'resume' | 'merge' | 'resolve' | 'retest' | 'merge_pending' | 'plan' | 'preview' | 'verify_effect' | 'verify_stopped' | 'verify_model'>
export type SwitchPlan = {
  state: 'ready' | 'unchanged' | 'wait'; timing: 'none' | 'after_idle' | 'next_turn'; code: string; reason: string
  requestId: string; revision: number; artifact: string; environmentId: string; threadId: string
  current: ModelRef; target: ModelRef; binding: string; hostBinding: string
  priorRunBinding?: string
  resume: { source: 'request.status'; hasCheckpoint: boolean; doneCount: number; pendingCount: number }
}
export type SwitchCheck = { state: 'confirmed' | 'unchanged' | 'superseded' | 'stale'; code: string; reason: string }
/** 配置操作已人工核实停止，不表示已成功切换。 */
export type SwitchSettlement = { state: 'resolved'; code: 'SWITCH_RESOLVED'; reason: string }

type Recorded = { validatedTree?: string; checkout?: Checkout; meter?: Omit<Meter, 'taskId' | 'runId'>; attempt: TaskAttempt; hostRunId?: string | null; verification: HostVerification; reason: string }
type HostResults<R extends HostRoute> = {
  'host.dispatch': {
    workspace?: WorkspaceGrant; requireChild?: true; validatedTree?: string; warnings: UsageWarning[]
    attempt: TaskAttempt; clientRequestId: string; binding: Binding<R>
    before: R extends 'thread' ? { runCount: number; latestRunId: string | null } : null
  }
  'host.merge': { merge: Omit<PendingMerge, 'revision' | 'mergeId'>; artifact?: string }
  'host.abortMerge': { mergeId: string }
  'host.integrate': { preview: MergePreview; target: PendingMerge['target'] | null; sourceArtifact: string; planId: string; integrator: string; projectId: string; environmentId: string; workspaces: Array<{ step: string; location: string }> }
  'host.accept': { tree: string; base: string; artifact: string; previewId: string; target: PendingMerge['target'] | null; commit: string; mergeId?: string; merged?: PendingMerge }
  'host.usage': { attemptId: string; meter: Omit<Meter, 'taskId' | 'runId'> }
  'host.bind': Recorded
  'host.observe': Recorded
  'host.lost': { attempt: TaskAttempt }
  'host.cancel': { attemptId: string; clientRequestId: string }
  'host.cancelAck': { attemptId: string; reason: string }
  'host.resolve': { attempt: TaskAttempt }
  'host.switch': { plan: SwitchPlan; binding: Binding<R> }
  'host.verify': { planId: string; check: SwitchCheck }
  'host.settle': { planId: string; check: SwitchSettlement }
}

type Passive = { mayDispatch: false; action: null; next: HostNext }
type Effect<P extends HostOp, R extends HostRoute> =
  P extends 'host.dispatch' ? { mayDispatch: true; action: DispatchAction<R>; next: 'dispatch' }
  : P extends 'host.cancel' ? { mayDispatch: false; action: CancelAction<R>; next: 'cancel_pending' }
  : P extends 'host.switch' ? { mayDispatch: false; action: ConfigureAction; next: 'configure' } | Passive
  : P extends 'host.settle' ? Passive & { next: 'settled' }
  : Passive

export type PlanOnly = ParallelPlan & {
  requestId: string; mayDispatch: false; action: null; next: 'plan'; issue: 'ISOLATION_UNAVAILABLE'
  budget: { calls: number; concurrency: number; reviews: number; unsupportedHardLimit: boolean }
}

/** 重放不能再次触发任何宿主动作。mayDispatch 只表示派工许可，取消与配置另看 action。 */
export type HostReceipt<K extends HostOp = HostOp, R extends HostRoute = HostRoute> = {
  [P in K]: HostResults<R>[P] & {
    v: 1; op: P; requestId: string; operationId: string; revision: number; state: RequestState; mine: boolean
  } & ({ reused: true; appliedRevision?: number } & Passive | { reused: false } & Effect<P, R>)
}[K] | ('host.dispatch' extends K ? PlanOnly : never)

export type HostRecovery = {
  requestId: string; revision: number; state: RequestState; artifact: string | null
  action: null; mayDispatch: false
  usage: UsageReport
  quality: Array<{ artifact: string; current: boolean; delivered: DeliveryCheck['items'] | null; failed: string[]
    retests: number; uncovered: string[]; evidence: string[] }>
  pendingMerge: PendingMerge | null
  integration: null | { id: string; op: 'host.integrate' | 'host.accept' | 'host.merge' | 'host.abortMerge'; data: HostResults<HostRoute>['host.integrate' | 'host.accept' | 'host.merge' | 'host.abortMerge'] }
  attempts: Array<Pick<TaskAttempt, 'taskId' | 'workerId' | 'state' | 'requested' | 'actual' | 'artifact'> & {
    workspace?: WorkspaceGrant; checkout?: Checkout | null; updated: string
    dispatchId: string; attemptId: string; route: HostRoute; clientRequestId: string; hostRunId?: string | null
    verification?: VerificationState
    next: HostNext; mayDispatch: false; artifactCurrent: boolean
  }>
  handoff: {
    planId: string; state: SwitchPlan['state'] | SwitchCheck['state'] | SwitchSettlement['state']; current: boolean
  } | null
}
export type HostError = { error: string; message: string; revision?: number; action: null; mayDispatch: false }
