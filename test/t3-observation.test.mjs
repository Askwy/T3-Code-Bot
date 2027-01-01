import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeReceipt } from '../src/host-receipt.mjs'
import { projectChild, projectDelegate } from '../src/t3-observation.mjs'

const scope = { environmentId: 'local', projectId: 'project', controllerId: 'main' }
const model = '["provider", "opaque/model"]'
const taskId = 'node:delegated-task:command%3Afixture'
const childThreadId = 'thread:delegated-task:command%3Afixture'
const childRunId = 'run:fixture:1'
const providerInstanceId = 'provider-a'
const path = 'C:\\fixture workspace\\child'
const hidden = 'PRIVATE-OBSERVATION'
const attempt = { id: 'attempt', channel: 't3', state: 'reserved', requested: { instanceId: providerInstanceId, model } }
const first = { taskId, childNodeId: taskId, childThreadId, childRunId, providerInstanceId, model,
  status: 'starting', workState: 'working', executedModel: null, latestTerminalRunId: null, latestTerminalStatus: null,
  hasPendingChildRuns: false, hasPendingQuestion: false, pendingApproval: null, waitTimedOut: false }
const final = { ...first, status: 'completed', workState: 'result_available', executedModel: model,
  latestTerminalRunId: childRunId, latestTerminalStatus: 'completed' }

function snapshot(status = 'completed') {
  const settled = status !== 'running'
  return {
    thread: { threadId: childThreadId, projectId: scope.projectId, parentThreadId: scope.controllerId,
      relationshipToParent: 'subagent', model, providerInstanceId, status, archived: false, settled,
      latestRunId: childRunId, activeRunId: settled ? null : childRunId, runCount: 1, pendingRequestCount: 0,
      worktreePath: path },
    recentRuns: [{ runId: childRunId, ordinal: 1, providerInstanceId, model, status,
      executedModel: status === 'completed' ? model : null }],
  }
}

function rejects(callback, code) {
  assert.throws(callback, error => {
    assert.doesNotMatch(error.message, /PRIVATE-OBSERVATION/)
    return code ? error.code === code : /^T3_(METADATA_INVALID|SCOPE_MISMATCH|RUN_MISMATCH)$/.test(error.code)
  })
}

test('T3 只投影回执白名单，保留原始模型和身份，不取委派消息、路径、提交及审批内容', () => {
  const expected = { ...first, clientRequestId: 'call', environmentId: 'local', projectId: 'project',
    parentThreadId: 'main', pendingApproval: true }
  const data = Object.freeze({ ...expected, pendingApproval: { requestId: hidden }, options: [{ value: hidden }],
    raw: hidden, next: hidden, tokens: 101, latestTerminalSummary: hidden, summary: hidden, link: hidden,
    worktreePath: 'C:\\spoof', headCommit: 'a'.repeat(40), logs: [hidden], remoteChild: null })
  for (const result of [data, { isError: false, structuredContent: data, content: [{ text: hidden }] }]) {
    const receipt = projectDelegate(result)
    assert.deepEqual(receipt, expected)
    assert.deepEqual(projectDelegate(receipt), expected)
    assert.equal(normalizeReceipt(attempt, receipt).next, 'wait')
  }
  const queued = projectDelegate({ ...first, childThreadId: null, childRunId: null, model: null })
  assert.equal(normalizeReceipt(attempt, queued).input.taskId, taskId)
  rejects(() => projectChild(snapshot('running'), queued, scope))
})

test('T3 同源活动回执可以绑定工作树，只有同一已结束回合可确认实际执行模型', () => {
  const live = snapshot('running')
  live.thread.delegatedFrom = { environmentId: 'local', threadId: 'main', title: hidden }
  const early = projectChild({ structuredContent: live }, projectDelegate(first), scope)
  assert.deepEqual(early, { ...first, parentThreadId: 'main', projectId: 'project', environmentId: 'local', worktreePath: path })
  assert.equal(normalizeReceipt(attempt, early).input.state, 'running')
  const data = snapshot()
  data.thread.title = hidden
  data.thread.headCommit = hidden
  data.recentRuns[0].summary = hidden
  data.items = [{ text: hidden, worktreePath: hidden }]
  const result = projectChild(data, { ...final, worktreePath: hidden, headCommit: hidden }, scope)
  assert.deepEqual(result, { ...final, parentThreadId: 'main', projectId: 'project', environmentId: 'local', worktreePath: path })
  assert.equal(normalizeReceipt(attempt, result).input.state, 'succeeded')
  data.thread.worktreePath = null
  assert.equal(projectChild(data, final, scope).worktreePath, null)
  for (const status of ['failed', 'cancelled', 'interrupted']) {
    const stopped = { ...final, status, latestTerminalStatus: status, executedModel: null }
    const response = projectChild(snapshot(status), stopped, scope)
    assert.equal(normalizeReceipt(attempt, response).input.state, status === 'failed' ? 'failed' : 'stopped')
  }
})

test('T3 拒绝错误封装、错用远端回执、无效必填值与不一致终态', () => {
  for (const result of [null, [], Object.create(final), { isError: true, structuredContent: final },
    { structuredContent: null, ...final }, { content: [{ text: JSON.stringify(final) }] },
    { ...final, remoteChild: false }, { ...final, remoteChild: { threadId: hidden } }]) rejects(() => projectDelegate(result))
  for (const patch of [{ taskId: 'bad/id' }, { childThreadId: ' ' }, { model: '' }, { childRunId: null },
    { latestTerminalRunId: 'old' }, { latestTerminalStatus: 'failed' }, { clientRequestId: [] },
    { hasPendingChildRuns: 0 }, { workState: 'done' }, { waitTimedOut: undefined }, { executedModel: {} },
    { status: 'starting' }, { pendingApproval: false }, { providerInstanceId: '\u202e' }, { projectId: '\ud800' }]) {
    rejects(() => projectDelegate({ ...final, ...patch }))
  }
})

test('T3 核实派工者、本地项目、子线程、服务商实例及模型，拒绝错配、移动和归档', () => {
  for (const patch of [{ parentThreadId: 'someone' }, { threadId: 'main' }, { relationshipToParent: 'fork' },
    { projectId: 'elsewhere' }, { environmentId: 'away' }, { archived: true }, { movedTo: { threadId: hidden } },
    { readOnly: true }, { delegatedFrom: { environmentId: 'remote', threadId: 'main' } },
    { delegatedFrom: { environmentId: 'local', threadId: 'else' } }, { providerInstanceId: 'other' }, { model: 'other' }]) {
    const data = snapshot()
    Object.assign(data.thread, patch)
    rejects(() => projectChild(data, final, scope), 'T3_SCOPE_MISMATCH')
  }
  for (const patch of [{ projectId: 'other' }, { environmentId: 'other' }, { parentThreadId: 'other' }]) {
    rejects(() => projectChild(snapshot(), { ...final, ...patch }, scope), 'T3_SCOPE_MISMATCH')
  }
  for (const worktreePath of [undefined, true, 'relative', 'C:\\work\\..\\other', '//share/path', '/dir\npath']) {
    const data = snapshot()
    data.thread.worktreePath = worktreePath
    rejects(() => projectChild(data, final, scope), 'T3_METADATA_INVALID')
  }
})

test('T3 旧回合、冲突记录、未决后台工作和缺失执行模型均不产生成功凭据', () => {
  for (const patch of [{ latestRunId: 'other' }, { activeRunId: childRunId }, { status: 'running' }, { runCount: 2 },
    { settled: false }, { pendingRequestCount: 1 }, { pendingRequestCount: undefined }, { pendingQuestionRequestIds: ['q'] },
    { pendingBackgroundTasks: [{}] }, { pendingApproval: {} }, { blockedOnThreadWait: true }, { workState: 'working' }]) {
    const data = snapshot()
    Object.assign(data.thread, patch)
    rejects(() => projectChild(data, final, scope))
  }
  for (const patch of [{ status: 'rolled_back' }, { ordinal: 2 }, { model: 'different' }, { providerInstanceId: 'other' },
    { executedModel: 'other' }, { executedModel: undefined }, { runId: 'old' }, { threadId: 'another' }]) {
    const data = snapshot()
    Object.assign(data.recentRuns[0], patch)
    rejects(() => projectChild(data, final, scope))
  }
  for (const patch of [{ workState: 'waiting_for_children' }, { hasPendingChildRuns: true }, { hasPendingQuestion: true },
    { pendingApproval: {} }, { waitTimedOut: true }, { executedModel: null }]) {
    rejects(() => projectChild(snapshot(), { ...final, ...patch }, scope))
  }
  const live = snapshot('running')
  live.thread.activeRunId = 'other'
  rejects(() => projectChild(live, first, scope))
  const data = snapshot()
  data.thread.runCount = data.recentRuns[0].ordinal = 2
  for (const run of [{ runId: 'other', status: 'running' }, { runId: childRunId, status: 'completed' }]) {
    data.recentRuns[1] = { ...run, ordinal: 1 }
    rejects(() => projectChild(data, final, scope))
  }
})

test('T3 成功确认不能省略必要的任务、线程或当前回合字段', () => {
  const required = {
    receipt: Object.keys(final).filter(key => key !== 'childNodeId'),
    thread: Object.keys(snapshot().thread),
    run: Object.keys(snapshot().recentRuns[0]),
  }
  for (const [section, keys] of Object.entries(required)) {
    for (const key of keys) {
      const data = snapshot()
      const receipt = { ...final }
      const parts = { receipt, thread: data.thread, run: data.recentRuns[0] }
      delete parts[section][key]
      rejects(() => projectChild(data, receipt, scope))
    }
  }
})

test('T3 对象、回合索引和可选字段的访问器及代理均不执行，未知字段不读取', () => {
  let touched = 0
  function trap() { touched++; return hidden }
  const getter = (value, key) => Object.defineProperty(value, key, { enumerable: true, get: trap })
  const proxy = value => new Proxy(value, { get: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap, ownKeys: trap })
  assert.deepEqual(projectDelegate(getter({ ...final }, 'summary')), final)
  assert.equal(projectChild(getter(snapshot(), 'items'), final, scope).worktreePath, path)
  for (const value of [getter({}, 'structuredContent'), getter({ ...final }, 'taskId'), proxy(final),
    { structuredContent: proxy(final) }, { ...first, pendingApproval: proxy({}) }]) rejects(() => projectDelegate(value))
  const data = snapshot()
  for (const thread of [proxy(data.thread), getter({ ...data.thread }, 'worktreePath')]) {
    rejects(() => projectChild({ ...data, thread }, final, scope))
  }
  for (const recentRuns of [proxy(data.recentRuns), [proxy(data.recentRuns[0])], getter([], 0), new Array(1)]) {
    rejects(() => projectChild({ ...data, recentRuns }, final, scope))
  }
  rejects(() => projectChild(data, final, proxy(scope)))
  assert.equal(touched, 0)
})
