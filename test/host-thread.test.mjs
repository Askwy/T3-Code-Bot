import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeReceipt } from '../src/host-receipt.mjs'
import { threadReceipt, threadStarted } from '../src/host-thread.mjs'

const binding = Object.freeze({
  threadId: 'thread:isolated%3A1', projectId: 'project-A', runId: 'run:2',
  providerInstanceId: 'lab', model: '["lab","model-a"]',
})
const { threadId, projectId, runId, providerInstanceId, model } = binding
const reserved = { id: 'attempt', state: 'reserved', channel: 't3', requested: { instanceId: providerInstanceId, model } }
const running = { ...reserved, state: 'running', taskId: runId, workerId: threadId }
const sent = { threadId, runId, status: 'starting', delivery: 'started' }
const secret = 'PRIVATE-field'

function read(thread = {}, run = {}) {
  return {
    thread: {
      threadId, projectId, parentThreadId: null, providerInstanceId, model,
      status: 'completed', activeRunId: null, latestRunId: runId, pendingRequestCount: 0,
      worktreePath: secret, title: secret, ...thread,
    },
    recentRuns: [{ runId, providerInstanceId, model, status: 'completed', executedModel: model, ...run }],
    items: [{ runId, text: secret, commandInput: secret, commandOutput: secret }],
  }
}

function checkError(fn, code) {
  assert.throws(fn, error => {
    assert.match(error.code, /^[A-Z_]+$/)
    if (code) assert.equal(error.code, code)
    assert.match(error.message, /[\u4e00-\u9fff]/u)
    assert.doesNotMatch(String(error) + JSON.stringify(error), /PRIVATE-/)
    return true
  })
}

test('发送结果只绑定新回合，快速结束、排队或伪造的终态均须等待读回', () => {
  const unbound = { threadId, projectId, providerInstanceId, model }
  for (const status of ['preparing', 'queued', 'starting', 'running', 'waiting', 'completed', 'cancelled', 'interrupted', 'failed']) {
    const response = Object.freeze({
      ...sent, status, delivery: status === 'queued' ? 'queued' : 'started',
      executedModel: model, workState: 'result_available', message: secret, link: secret,
    })
    const receipt = threadStarted(unbound, response)
    assert.deepEqual(receipt, threadStarted(binding, response))
    assert.equal(receipt.executedModel, null)
    assert.equal(receipt.workState, 'working')
    assert.equal(receipt.latestTerminalRunId, null)
    assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE-/)
    const result = normalizeReceipt(reserved, receipt)
    assert.equal(result.next, 'wait')
    assert.equal(result.verification, 'unverified')
    assert.deepEqual(result.input, { attemptId: reserved.id, state: 'running', taskId: runId, workerId: threadId })
  }
})

test('错线程、错误回合、子任务、插话、重启与不明投递不能冒充新回合', () => {
  for (const patch of [
    { threadId: secret }, { runId: secret }, { runId: null }, { runId: ' ' }, { runId: 'bad\n' },
    { projectId: secret }, { parentThreadId: secret },
    { delivery: 'steered' }, { delivery: 'restarted' }, { delivery: undefined }, { delivery: secret },
    { status: undefined }, { status: 'rolled_back' }, { status: 'COMPLETED' }, { taskId: secret },
  ]) checkError(() => threadStarted(binding, { ...sent, ...patch }), 'INVALID_THREAD_SEND')
  for (const key of ['threadId', 'projectId', 'providerInstanceId', 'model']) {
    checkError(() => threadStarted({ ...binding, [key]: null }, sent), 'INVALID_THREAD_BINDING')
  }
  for (const runId of ['\ud800', 'D:\\PRIVATE-path', '/PRIVATE-path', 'a'.repeat(301)]) {
    checkError(() => threadStarted({ ...binding, runId: null }, { ...sent, runId }))
  }
  checkError(() => threadReceipt({ ...binding, runId: null }, read()), 'INVALID_THREAD_BINDING')
})

test('换实例和换模后只认绑定回合，即使另一回合排在前面也不串用结果', () => {
  const metadata = read({ providerInstanceId: 'other', model: 'new', latestRunId: 'run:3', status: 'failed' })
  metadata.recentRuns.unshift({ runId: 'run:3', providerInstanceId: 'other', model: 'new', executedModel: 'new', status: 'failed' })
  const before = structuredClone(metadata)
  const receipt = threadReceipt(binding, metadata)
  assert.deepEqual(receipt, {
    taskId: runId, childThreadId: threadId, childRunId: runId, providerInstanceId, model, executedModel: model,
    status: 'completed', workState: 'result_available', hasPendingChildRuns: false,
    hasPendingQuestion: false, pendingApproval: null, waitTimedOut: false,
    latestTerminalRunId: runId, latestTerminalStatus: 'completed',
  })
  assert.deepEqual(metadata, before)
  assert.deepEqual(receipt, threadReceipt(binding, { ...metadata, recentRuns: metadata.recentRuns.toReversed() }))
  const result = normalizeReceipt(running, receipt)
  assert.equal(result.next, 'settled')
  assert.equal(result.input.state, 'succeeded')
  assert.deepEqual(result.input.actual, { instanceId: providerInstanceId, model, options: {} })
})

test('当前配置、消息内容、上一次观察和请求模型都不能填补本回合缺失的执行模型', () => {
  const previous = { ...running, actual: { instanceId: providerInstanceId, model, options: {} } }
  for (const executedModel of [null, undefined, 'other-model']) {
    const metadata = read({ executedModel: model }, { executedModel })
    metadata.executedModel = model
    metadata.items.push({ runId, executedModel: model, status: 'completed' })
    const receipt = threadReceipt(binding, metadata)
    assert.equal(receipt.executedModel, executedModel ?? null)
    const result = normalizeReceipt(previous, receipt)
    assert.equal(result.next, 'verify')
    assert.equal(result.input.state, 'unknown')
    assert.equal(result.verification, executedModel ? 'mismatch' : 'unverified')
    assert.equal(result.input.actual, undefined)
  }
})

test('准备、排队、运行、等待、取消及迟到消息均按同一回合的最新状态处理', () => {
  for (const status of ['preparing', 'queued', 'starting', 'running', 'waiting']) {
    const receipt = threadReceipt(binding, read({ status, activeRunId: runId }, { status, executedModel: null }))
    assert.equal(receipt.status, status === 'preparing' ? 'starting' : status)
    const result = normalizeReceipt(running, receipt)
    assert.equal(result.next, 'wait')
    assert.equal(result.input, null)
  }
  for (const status of ['cancelled', 'interrupted', 'failed']) {
    const receipt = threadReceipt(binding, read({ status }, { status, executedModel: null }))
    const result = normalizeReceipt(running, receipt)
    assert.equal(result.next, 'settled')
    assert.equal(result.input.state, status === 'failed' ? 'failed' : 'stopped')
    assert.ok(result.input.checked)
    const late = normalizeReceipt({ ...running, ...result.input }, threadReceipt(binding, read()))
    assert.equal(late.input, null)
  }
})

test('发送绑定后先读到不明结果，迟到的发送通知不能替代后续的完整核实', () => {
  const started = threadStarted({ ...binding, runId: null }, sent)
  const bound = { ...reserved, ...normalizeReceipt(reserved, started).input }
  const uncertain = normalizeReceipt(bound, threadReceipt(binding, read({}, { executedModel: null })))
  assert.equal(uncertain.input.state, 'unknown')
  const unresolved = { ...bound, ...uncertain.input }
  assert.equal(normalizeReceipt(unresolved, started).input, null)
  const settled = normalizeReceipt(unresolved, threadReceipt(binding, read()))
  assert.equal(settled.input.state, 'succeeded')
  assert.ok(settled.input.checked)
  assert.equal(normalizeReceipt({ ...unresolved, ...settled.input }, started).input, null)
})

test('即使回合报告了终态，线程活动、请求、审批、子任务或后台命令仍会阻止结算', () => {
  for (const status of ['completed', 'cancelled', 'interrupted', 'failed']) {
    for (const patch of [
      { activeRunId: runId }, { status: 'waiting' }, { status: 'running' }, { pendingRequestCount: 1 },
      { pendingQuestionRequestIds: [secret] }, { pendingRequestCount: 2, pendingQuestionRequestIds: [secret] },
      { hasPendingChildRuns: true }, { pendingApproval: { requestId: secret } }, { hasPendingQuestion: true },
      { waitTimedOut: true }, { workState: 'working' }, { workState: 'waiting_for_children' },
      { blockedOnThreadWait: true }, { pendingBackgroundTasks: [{ taskId: secret, kind: 'command', description: secret }] },
      { pendingBackgroundTasks: [{ taskId: secret, kind: 'subagent', childThreadId: secret }] },
    ]) {
      const receipt = threadReceipt(binding, read({ status, ...patch }, { status }))
      assert.notEqual(receipt.workState, 'result_available')
      assert.equal(normalizeReceipt(running, receipt).next, 'wait')
      assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE-/)
    }
  }
  const clear = read({ status: 'idle', pendingBackgroundTasks: [], pendingQuestionRequestIds: [], blockedOnThreadWait: false })
  assert.equal(normalizeReceipt(running, threadReceipt(binding, clear)).next, 'settled')
})

test('仅输出问题、审批和后台工作的阻塞标记，清空可选列表后方可结束', () => {
  const question = { pendingRequestCount: 1, pendingQuestionRequestIds: [secret] }
  const waiting = threadReceipt(binding, read(question))
  assert.equal(waiting.hasPendingQuestion, true)
  assert.equal(waiting.pendingApproval, null)
  const blocked = threadReceipt(binding, read({
    ...question, pendingRequestCount: 2, pendingBackgroundTasks: [{ taskId: secret, description: secret }],
  }))
  assert.equal(blocked.hasPendingQuestion, true)
  assert.equal(blocked.pendingApproval, true)
  assert.equal(blocked.hasPendingChildRuns, true)
  assert.equal(blocked.workState, 'waiting_for_children')
  assert.doesNotMatch(JSON.stringify(blocked), /PRIVATE-/)
  const clear = read({ pendingBackgroundTasks: null, pendingQuestionRequestIds: null, blockedOnThreadWait: null })
  assert.equal(normalizeReceipt(running, threadReceipt(binding, clear)).next, 'settled')
})

test('拒绝异项目、子线程、已换身份的回合、缺失或重复的目标以及其他活动回合', () => {
  checkError(() => threadReceipt(binding, read({ projectId: secret })), 'PROJECT_MISMATCH')
  checkError(() => threadReceipt(binding, read({ threadId: secret })), 'THREAD_MISMATCH')
  for (const patch of [{ projectId: secret }, { threadId: secret }]) {
    checkError(() => threadReceipt(binding, read({}, patch)), 'RUN_MISMATCH')
  }
  for (const patch of [{ parentThreadId: secret }, { parentThreadId: undefined }, { relationshipToParent: 'fork' },
    { relationshipToParent: 'subagent' }, { readOnly: true }, { delegatedFrom: { threadId: secret } }]) {
    checkError(() => threadReceipt(binding, read(patch)), 'THREAD_NOT_ISOLATED')
  }
  for (const patch of [{ providerInstanceId: secret }, { model: secret }]) {
    checkError(() => threadReceipt(binding, read({}, patch)), 'RUN_SELECTION_MISMATCH')
  }
  checkError(() => threadReceipt(binding, read({ activeRunId: secret })), 'OTHER_RUN_ACTIVE')
  checkError(() => threadReceipt(binding, read({}, { runId: secret })), 'RUN_NOT_FOUND')
  const metadata = read()
  const [run] = metadata.recentRuns
  metadata.recentRuns.push({ ...run, runId: secret, status: 'queued' })
  checkError(() => threadReceipt(binding, metadata), 'OTHER_RUN_ACTIVE')
  metadata.recentRuns[1] = { ...run }
  checkError(() => threadReceipt(binding, metadata), 'INVALID_THREAD_METADATA')
})

test('不完整、类型错误、回滚或互相矛盾的读回一律不结算', () => {
  for (const patch of [
    { activeRunId: undefined }, { latestRunId: null }, { latestRunId: secret }, { providerInstanceId: undefined },
    { pendingRequestCount: undefined }, { pendingRequestCount: -1 }, { pendingRequestCount: 0.5 },
    { pendingRequestCount: '0' }, { pendingBackgroundTasks: {} }, { pendingQuestionRequestIds: false },
    { blockedOnThreadWait: 'false' }, { status: undefined }, { status: 'cancelled' }, { status: 'rolled_back' },
    { hasPendingChildRuns: 0 }, { hasPendingQuestion: 'false' }, { waitTimedOut: 0 }, { workState: secret },
  ]) checkError(() => threadReceipt(binding, read(patch)), 'INVALID_THREAD_METADATA')
  for (const patch of [{ status: undefined }, { status: secret }, { status: 'rolled_back' },
    { executedModel: {} }, { executedModel: ' ' }, { executedModel: secret + '\n' }]) {
    checkError(() => threadReceipt(binding, read({}, patch)))
  }
  for (const fake of [null, [], 'json', {}, { ...read(), recentRuns: {} }, { ...read(), recentRuns: Array(1) },
    { structuredContent: read() }, threadStarted(binding, sent)]) checkError(() => threadReceipt(binding, fake))
})

test('只读自有数据属性，忽略正文、命令、路径及凭据，拒绝代理、继承字段和访问器', () => {
  let reads = 0
  const get = () => { reads++; throw new Error(secret) }
  const metadata = read()
  Object.defineProperty(metadata, 'items', { get })
  Object.defineProperty(metadata.thread, 'model', { get })
  Object.defineProperty(metadata.recentRuns[0], 'options', { get })
  assert.doesNotMatch(JSON.stringify(threadReceipt(binding, metadata)), /PRIVATE-/)
  for (const record of [Object.create(read()), new Proxy(read(), { get }), { ...read(), recentRuns: new Proxy([], { get }) },
    Object.defineProperty(read(), 'recentRuns', { get })]) checkError(() => threadReceipt(binding, record))
  Object.defineProperty(metadata.recentRuns[0], 'executedModel', { get })
  checkError(() => threadReceipt(binding, metadata))
  Object.defineProperty(metadata.recentRuns, 0, { get })
  checkError(() => threadReceipt(binding, metadata))
  checkError(() => threadStarted(binding, Object.defineProperty({ ...sent }, 'status', { get })))
  assert.equal(reads, 0)
})
