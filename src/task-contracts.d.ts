import type { ModelRef } from './contracts.js'

/** bot task - 的 JSON 协议。项目、目录、主控和用户身份由宿主提供。 */
export type RequestState = 'queued' | 'active' | 'waiting' | 'completed' | 'cancelled'
type Risk = 'normal' | 'high' | 'weak'
type Role = 'implement' | 'review' | 'other'
type Channel = 't3' | 'native' | 'local'
type Agent = {
  id: string
  name?: string
  threadId?: string
  state: 'active' | 'waiting' | 'blocked' | 'done' | 'planned' | 'stopped'
  work: string
} & ({ id: 'main'; role?: string } | { role: string })
type Report = {
  stage: string
  agents?: Agent[]
  handoff?: { to: string | string[]; task: string; when?: string }
}
type Progress = { done: string[]; pending: string[]; locations: string[]; next: string }
type RecordedReport = {
  stage: string
  agents: (Agent & { name: string; role: string })[]
  handoff: { to: string[]; task: string; when: string | null } | null
  revision: number
  at: string
}

type AttemptInput = { attemptId: string; summary?: string } & (
  | { state: 'not_sent'; checked: string }
  | ({ workerId?: string; taskId?: string; actual?: ModelRef } & (
    | { state: 'failed' | 'stopped'; checked: string }
    | { state: 'running' | 'unknown' | 'succeeded'; checked?: string }
  ))
)
type DecisionInput = { question: string } & (
  | { purpose?: 'question'; choices: string[]; artifact?: string; criterion?: string }
  | { purpose: 'gap'; choices?: ['accept', 'reject']; artifact: string; criterion: string }
)
type EvidenceInput = { artifact: string; criterion: string; summary: string; location?: string } & (
  | { kind: 'note' | 'gap' }
  | { kind: 'review'; attemptId: string; passed: boolean }
  | { kind: 'tool'; command: string; location: string; exitCode: number; passed?: boolean; attemptId?: string }
)

export type TaskInputs = {
  'request.start': { goal: string; risk?: Risk; paths: string[]; criteria: string[] }
  'attempt.reserve': {
    step: string; attempt: number; artifact: string; role?: Role; channel?: Channel; requested?: ModelRef
  }
  'attempt.record': AttemptInput
  'decision.open': DecisionInput
  'decision.answer': { decisionId: string; answer: string }
  'evidence.add': EvidenceInput
  'request.report': Report
  'request.checkpoint': Progress & { report?: Report }
  'request.cancel': { reason: string; stopped?: true } // 仅排队期间可省略 stopped
  'request.takeover': { checked: string; stopped: true; confirmedByUser?: boolean; mergeId?: string }
  'request.finish': {
    artifact: string; result: string; stopped: true
    highRisk?: boolean; weakEvidence?: boolean; limits?: string[]; retro?: string
  }
}

type ReadOp = 'request.status' | 'delivery.check'
type WriteOp = keyof TaskInputs
type Op = ReadOp | WriteOp

/** 只读消息不带操作标识。除登记外，变更必须携带最新需求版本。 */
export type TaskMessage<K extends Op = Op> = {
  [P in K]: { v: 1; op: P } & (P extends ReadOp
    ? { requestId: string }
    : P extends WriteOp
      ? { operationId: string; input: TaskInputs[P] } &
        (P extends 'request.start' ? {} : { requestId: string; expectedRevision: number })
      : never)
}[K]

type Entry = { id: string; requestId: string; owner: string; revision: number; created: string }
export type TaskAttempt = Entry & {
  step: string; attempt: number; artifact: string; role: Role; channel: Channel
  reservedRevision: number; settledRevision: number | null
  state: 'reserved' | AttemptInput['state']
  requested: ModelRef | null; actual: ModelRef | null
  workerId: string | null; taskId: string | null
  checked: string | null; summary: string | null; updated: string
}
export type TaskDecision = Entry & {
  project: string; userId: string; state: 'open' | 'answered' | 'invalidated'
  question: string; purpose: 'question' | 'gap'; choices: string[]; answer: string | null
  artifact: string | null; criterion: string | null
  consumed: string | null; invalidated: string | null; reason: string | null
}
export type PendingMerge = { mergeId: string; revision: number; base: string; tree: string; unchangedBytes: number; files: string[]
  target: { ref: string; identity: string }; controller: string; environmentId: string; projectId: string
  previewId: string; reviewId: string; commit: string }
export type TaskEvidence = Entry & {
  kind: EvidenceInput['kind']; artifact: string; criterion: string; summary: string
  location: string | null; command: string | null; exitCode: number | null
  attemptId: string | null; reviewer: string | null; passed: boolean | null
}

type Verification = {
  verified: string[]; gaps: string[]; userDecision: string | null
  review: { by: string; independent: true; conclusion: string } | null
}
type Completion = Verification & {
  result: string; limits: string[]; retro: string | null
  artifact: string; items: DeliveryCheck['items']; evidenceIds: string[]
}
type Blocker = { code: string; message: string; criterion?: string; attemptId?: string }
export type DeliveryCheck = Verification & {
  ready: boolean; artifact: string; blockers: Blocker[]
  items: Array<{
    criterion: string; evidenceId: string | null; reviewEvidenceId?: string; decisionId?: string
    status: 'missing' | 'failed' | 'stale' | 'passed' | 'accepted_gap' | 'pending_gap'
  }>
}

type Snapshot = { artifact: null; artifactError: string } | {
  artifact: string
  files: Array<{ path: string } & ({ state: 'missing' } | { state: 'file'; size: number; sha256: string })>
}
export type TaskStatus = Snapshot & {
  goal: string; risk: Risk; criteria: string[]; paths: string[]
  changedSinceDelivery: boolean | null
  pendingMerge: PendingMerge | null
  pendingSwitch: { requestId: string; planId: string } | null
  progress: Progress | null; report: RecordedReport | null; outcome: Completion | { reason: string } | null
  waitingFor?: string; needsNewDecision: boolean; ahead?: number; blockedByOtherProject?: boolean
  attempts: TaskAttempt[]; decisions: TaskDecision[]; evidence: TaskEvidence[]
  recovery: Array<{
    attemptId: string; step: string; state: 'reserved' | 'running' | 'unknown'
    next: 'verify_worker' | 'verify_effect'; mayDispatch: false
  }>
}

type Results = {
  'request.start': { artifact: string }
  'request.status': TaskStatus
  'attempt.reserve': { attempt: TaskAttempt; validatedTree?: string }
  'attempt.record': { attempt: TaskAttempt; validatedTree?: string }
  'decision.open': { decision: TaskDecision }
  'decision.answer': { decision: TaskDecision }
  'evidence.add': { evidence: TaskEvidence; validatedTree?: string }
  'request.report': { report: RecordedReport }
  'request.checkpoint': { progress: Progress }
  'request.cancel': { outcome: { reason: string } }
  'request.takeover': { needsNewDecision: boolean }
  'request.finish': { artifact: string; outcome: Completion }
  'delivery.check': { artifact: string; delivery: DeliveryCheck }
}

/** revision 是需求当前版本，重取回执时 appliedRevision 标明原操作提交的版本。 */
export type TaskReceipt<K extends Op = Op> = {
  [P in K]: Results[P] & {
    v: 1; op: P; requestId: string; revision: number; state: RequestState; mine: boolean
  } & (P extends ReadOp ? { reused: false; mayDispatch: false } :
    { operationId: string } & (
      | { reused: true; mayDispatch: false; appliedRevision?: number }
      | { reused: false; mayDispatch: P extends 'attempt.reserve' ? true : false }
    ))
}[K]

export type TaskError = {
  error: string; message: string; recoverable: boolean; revision?: number; blockers?: Blocker[]
}
