import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { executeWithHost } from '../src/host-driver.mjs'
import { runHost, recoverHost } from '../src/host.mjs'
import { identify } from '../src/projects.mjs'
import { openStore, write } from '../src/store.mjs'
import { installTaskSchema } from '../src/task-store.mjs'
import { runTask } from '../src/tasks.mjs'
import { loadPreferences } from '../src/preferences.mjs'
import { writePreference } from '../src/preference-store.mjs'

const source = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)))
const example = JSON.parse(readFileSync(new URL('../examples/host-fixture.json', import.meta.url), 'utf8'))
const hidden = 'PRIVATE-driver-payload'

function fixture(t, route = 'delegate', root = source) {
  const db = openStore(':memory:')
  t.after(() => { if (db.isOpen) db.close() })
  write(db, () => {
    installTaskSchema(db)
    db.exec('PRAGMA user_version=4')
  })
  const { policy, snapshot, destination, receipt, final } = structuredClone(example)
  const project = identify(db, { root, identity: null, repository: null }).tag
  const ctx = { project, root, owner: policy.controllerId, userId: 'test-user' }
  const task = message => runTask(db, ctx, message)
  const { requestId, artifact } = task({ v: 1, op: 'request.start', operationId: 'start',
    input: { goal: '本地宿主回调演练', criteria: ['仅执行一次'], paths: ['examples/host-fixture.json'] } })
  policy.requestId = requestId
  destination.project.workspaceRoot = root
  if (route === 'thread') {
    const threadId = 'fixture-independent'
    const { instanceId, model } = snapshot.selected
    Object.assign(policy, { route, threadId })
    Object.assign(destination.selection, { threadId, modelSelection: snapshot.selected })
    Object.assign(destination.thread, { threadId, status: 'idle', activeRunId: null, providerInstanceId: instanceId,
      model, runCount: 0, itemCount: 0, latestRunId: null })
  }
  const status = () => task({ v: 1, op: 'request.status', requestId })
  const message = (op, operationId, input) => ({ v: 1, op, operationId, requestId, input,
    expectedRevision: status().revision })
  const dispatch = { snapshot, destination, message: message('host.dispatch', 'send',
    { artifact, step: 'audit', attempt: 1, role: 'review', brief: hidden }) }
  const ack = route === 'thread'
    ? { threadId: policy.threadId, runId: receipt.childRunId, status: 'starting', delivery: 'started' }
    : receipt
  const execute = (req, tools) => executeWithHost(db, ctx, policy, req, tools)
  const checkpoint = () => task(message('request.checkpoint', 'progress',
    { done: ['已经准备'], pending: ['下一步'], locations: [], next: '读取宿主' }))
  return { db, ctx, policy, snapshot, destination, status, message, dispatch, ack, final, execute, checkpoint,
    recover: () => recoverHost(db, ctx, requestId),
    record: envelope => runHost(db, ctx, policy, envelope) }
}

function redacted(f, result) {
  const stored = f.db.prepare('SELECT receipt FROM bot_operations').all()
  for (const value of [result, stored]) {
    assert.doesNotMatch(JSON.stringify(value), /PRIVATE-|t3-thread:\/\/|"brief":|"method":|"args":|"summary":"机密"/)
  }
}

for (const route of ['delegate', 'thread']) {
  const isThread = route === 'thread'
  const send = isThread ? 't3_thread_send' : 'delegate_task'
  const cancel = isThread ? 't3_thread_interrupt' : 'task_cancel'
  test(route + ' · 仅首次许可调用命名回调，异步未返回前的重复投递也不会重发', async t => {
    const f = fixture(t, route)
    const wait = Promise.withResolvers()
    let count = 0
    const tools = {
      [send]: async args => {
        count++
        assert.equal(f.db.isTransaction, false)
        assert.equal(f.status().attempts.at(-1).state, 'reserved')
        assert.equal(args.clientRequestId, f.recover().attempts[0].clientRequestId)
        assert.ok((args.message ?? args.task).endsWith(hidden))
        if (isThread) {
          assert.equal(args.threadId, f.policy.threadId)
          assert.equal(args.freshContext, true)
          assert.equal(args.mode, 'queue')
        } else {
          assert.equal(args.target.providerInstanceId, f.snapshot.selected.instanceId)
          assert.equal(args.target.model, f.snapshot.selected.model)
          assert.equal(args.mode, 'async')
        }
        await wait.promise
        const data = { ...f.ack, summary: hidden, link: 't3-thread://private', next: 'run PRIVATE-again' }
        Object.defineProperty(data, 'logs', { enumerable: true, get: () => assert.fail('不应读取日志') })
        return isThread ? data : { structuredContent: data, content: [{ text: hidden }] }
      },
      task_status() { assert.fail('不得轮询') },
    }
    const first = f.execute(f.dispatch, tools)
    const dup = await f.execute(f.dispatch, tools)
    assert.equal(dup.operation.reused, true)
    assert.equal(dup.invoked, false)
    assert.equal(dup.next, 'recover')
    assert.equal(dup.receipt, null)
    wait.resolve()
    const response = await first
    assert.equal(response.invoked, true)
    assert.equal(response.operation.operationId, 'send')
    assert.equal(response.operation.action, null)
    assert.equal(response.operation.mayDispatch, false)
    assert.equal(response.receipt.op, 'host.bind')
    assert.equal(response.receipt.attemptState, 'running')
    assert.equal(response.receipt.runId, f.ack.runId ?? f.ack.childRunId)
    assert.equal(response.receipt.workerId, f.ack.threadId ?? f.ack.childThreadId)
    assert.equal(response.receipt.taskId, f.ack.taskId ?? f.ack.runId)
    assert.equal(response.next, 'wait')
    assert.equal(f.status().revision, response.receipt.revision)
    assert.equal((await f.execute(f.dispatch, tools)).invoked, false)
    assert.equal(count, 1)
    redacted(f, response)
  })

  test(route + ' · 取消走原通道，只登记简报，不代替终态', async t => {
    const f = fixture(t, route)
    const dispatched = await f.execute(f.dispatch, { [send]: () => f.ack })
    const request = { message: f.message('host.cancel', 'cancel', { dispatchId: 'send' }) }
    let count = 0
    const tools = { [cancel](args) {
      count++
      assert.equal(f.db.isTransaction, false)
      const taskId = dispatched.receipt.taskId
      if (isThread) {
        assert.equal(args.threadId, f.policy.threadId)
        assert.equal(args.runId, taskId)
      } else assert.equal(args.taskId, taskId)
      return { structuredContent: { ...args, status: isThread ? 'interrupt_requested' : 'cancel_requested' } }
    } }
    const result = await f.execute(request, tools)
    assert.equal(result.operation.taskId, dispatched.receipt.taskId)
    assert.equal(result.receipt.op, 'host.cancelAck')
    assert.equal(result.next, 'cancel_pending')
    assert.equal(f.status().attempts[0].state, 'running')
    assert.equal(f.recover().attempts[0].next, 'verify_stopped')
    assert.equal((await f.execute(request, tools)).invoked, false)
    assert.equal(count, 1)
    redacted(f, result)
  })

  test(route + ' · 只绑定同一次授权的回执，明确的异环境和远端均拒绝', async t => {
    for (const extra of [
      { clientRequestId: 'different' }, { environmentId: 'other-host' }, { projectId: 'other-project' },
      { parentThreadId: 'someone-else' }, { remoteChild: { environmentId: 'remote', threadId: hidden, label: hidden } },
      { remoteChild: {} }, { remoteChild: false },
    ]) {
      const f = fixture(t, route)
      let count = 0
      const tools = { [send]() { count++; return { structuredContent: { ...f.ack, ...extra } } } }
      const result = await f.execute(f.dispatch, tools)
      assert.equal(result.issue, 'HOST_SCOPE_MISMATCH')
      assert.equal(result.receipt.op, 'host.lost')
      assert.equal(result.receipt.attemptState, 'unknown')
      assert.equal(f.recover().attempts[0].taskId, null)
      assert.equal((await f.execute(f.dispatch, tools)).invoked, false)
      assert.equal(count, 1)
      redacted(f, result)
    }
    const f = fixture(t, route)
    const reply = { ...f.ack, environmentId: f.policy.environmentId, projectId: f.policy.projectId,
      parentThreadId: isThread ? null : f.policy.controllerId, remoteChild: null }
    const bound = await f.execute(f.dispatch, { [send]: args => ({ ...reply, clientRequestId: args.clientRequestId }) })
    assert.equal(bound.receipt.attemptState, 'running')
    const cancelReq = { message: f.message('host.cancel', 'stop', { dispatchId: 'send' }) }
    const rejected = await f.execute(cancelReq, { [cancel]: args => ({
      ...args, status: 'cancel_requested', environmentId: 'other-host',
    }) })
    assert.equal(rejected.issue, 'HOST_SCOPE_MISMATCH')
    assert.equal(rejected.receipt, null)
    assert.equal(rejected.next, 'verify_stopped')
    assert.equal(f.status().attempts[0].state, 'running')
  })

  test(route + ' · 宿主返回前修订号变化，只交回关联索引，不代写新版本', async t => {
    const f = fixture(t, route)
    let count = 0
    const tools = { [send]() {
      count++
      f.checkpoint()
      return { ...f.ack, summary: hidden }
    } }
    const result = await f.execute(f.dispatch, tools)
    assert.equal(result.issue, 'REVISION_CONFLICT')
    assert.equal(result.receipt, null)
    assert.equal(result.next, 'recover')
    assert.equal(result.recovery.taskId, f.ack.taskId ?? f.ack.runId)
    assert.equal(result.recovery.workerId, f.ack.threadId ?? f.ack.childThreadId)
    assert.equal(result.recovery.runId, f.ack.runId ?? f.ack.childRunId)
    assert.equal(f.status().attempts[0].state, 'reserved')
    assert.equal((await f.execute(f.dispatch, tools)).invoked, false)
    assert.equal(count, 1)
    redacted(f, result)
  })
}

test('拒绝未授权操作、外部动作、缺失或继承的回调，不能消耗许可', async t => {
  const f = fixture(t)
  const before = f.status()
  let calls = 0
  const tools = { delegate_task() { calls++ } }
  const getter = Object.defineProperty({}, 'delegate_task', { get() { calls++; return tools.delegate_task } })
  for (const bad of [undefined, {}, Object.create(tools), getter, { delegate_task: true }]) {
    await assert.rejects(f.execute(f.dispatch, bad))
  }
  await assert.rejects(f.execute({ ...f.dispatch, action: { method: 'remove', args: {} } }, tools))
  for (const op of ['host.observe', 'host.bind', 'host.verify', 'host.resolve', 'host.lost', 'toString']) {
    await assert.rejects(f.execute({ message: { ...f.dispatch.message, op } }, tools), { code: 'INVALID_HOST_OP' })
  }
  const mismatch = structuredClone(f.dispatch)
  mismatch.destination.project.id = 'different'
  await assert.rejects(f.execute(mismatch, tools))
  f.db.exec('BEGIN')
  try { await assert.rejects(f.execute(f.dispatch, tools), { code: 'HOST_TRANSACTION' }) }
  finally { f.db.exec('ROLLBACK') }
  assert.equal(calls, 0)
  assert.deepEqual(f.status(), before)
})

test('发送异常、缺少回执或服务错误均只记录失联，未知副作用不得重发', async t => {
  for (const callback of [
    () => { throw new Error(hidden) },
    async () => { throw new Error(hidden) },
    () => undefined, () => null, () => ({}),
    () => ({ isError: true, content: [{ text: hidden }], structuredContent: example.receipt }),
    () => ({ structuredContent: null, ...example.receipt }),
    () => Object.defineProperty({}, 'structuredContent', { get() { throw new Error(hidden) } }),
  ]) {
    const f = fixture(t)
    let count = 0
    const tools = { delegate_task() { count++; return callback() } }
    const result = await f.execute(f.dispatch, tools)
    assert.equal(result.receipt.op, 'host.lost')
    assert.equal(result.next, 'verify')
    assert.equal(f.status().attempts[0].state, 'unknown')
    assert.equal(f.recover().attempts[0].next, 'verify_effect')
    assert.equal((await f.execute(f.dispatch, tools)).invoked, false)
    assert.equal(count, 1)
    redacted(f, result)
  }
})

test('回执不匹配时不冒认身份或执行其他动作，错误及授权范围保持本地', async t => {
  const f = fixture(t)
  const result = await f.execute(f.dispatch, { delegate_task: () => ({
    ...f.ack, providerInstanceId: 'wrong', childThreadId: hidden, summary: hidden,
  }) })
  assert.equal(result.next, 'recover')
  assert.equal(result.receipt, null)
  assert.equal(result.recovery, null)
  assert.equal(f.status().attempts[0].state, 'reserved')
  redacted(f, result)
})

test('旧回合的回复不能进入恢复索引，重试时也不再发送', async t => {
  const f = fixture(t, 'thread')
  Object.assign(f.destination.thread, { runCount: 2, itemCount: 4, latestRunId: f.ack.runId })
  let sent = 0
  const tools = { t3_thread_send() { sent++; return f.ack } }
  const response = await f.execute(f.dispatch, tools)
  assert.equal(response.issue, 'HOST_RECEIPT_UNSAVED')
  assert.equal(response.next, 'recover')
  assert.equal(response.recovery, null)
  assert.equal(f.status().attempts[0].taskId, null)
  await f.execute(f.dispatch, tools)
  assert.equal(sent, 1)
})

test('外部命令与权限变更不能通过工具参数注入，取消响应中的敏感原文不外泄', async t => {
  const f = fixture(t)
  const sent = await f.execute(f.dispatch, { delegate_task: args => {
    assert.equal(Object.hasOwn(args, 'runtimeMode'), false)
    return { ...f.ack, pendingApproval: { kind: 'command', requestId: hidden } }
  } })
  assert.equal(sent.receipt.attemptState, 'running')
  const request = { message: f.message('host.cancel', 'stop', { dispatchId: 'send' }) }
  const result = await f.execute(request, { task_cancel: args =>
    ({ ...args, status: 'cancel_requested', detail: hidden, summary: hidden }) })
  assert.equal(result.receipt.op, 'host.cancelAck')
  assert.equal(result.next, 'cancel_pending')
  redacted(f, result)
})

test('完整终态可直接关联，回调修改外部引用不能改写原任务身份', async t => {
  const f = fixture(t)
  const result = await f.execute(f.dispatch, { delegate_task: () => {
    f.policy.threadId = 'changed-after-commit'
    f.dispatch.message.operationId = 'changed-after-commit'
    return { ...f.final, summary: '机密' }
  }, t3_thread_read({ threadId }) {
    const { childRunId, providerInstanceId, model } = f.final
    return { thread: { threadId, parentThreadId: f.ctx.owner, projectId: f.policy.projectId,
      relationshipToParent: 'subagent', providerInstanceId, model, worktreePath: null, archived: false,
      settled: true, status: 'completed', pendingRequestCount: 0, runCount: 1,
      latestRunId: childRunId, activeRunId: null },
    recentRuns: [{ runId: childRunId, ordinal: 1, status: 'completed', providerInstanceId, model, executedModel: model }] }
  } })
  assert.equal(result.receipt.attemptState, 'succeeded')
  assert.equal(result.receipt.verification, 'confirmed')
  assert.equal(result.next, 'settled')
  redacted(f, result)
})

test('取消丢回执时只核实停止情况，不释放任务、不重复停止', async t => {
  const f = fixture(t)
  await f.execute(f.dispatch, { delegate_task: () => f.ack })
  const request = { message: f.message('host.cancel', 'stop', { dispatchId: 'send' }) }
  const result = await f.execute(request, { task_cancel: () => { throw new Error(hidden) } })
  assert.equal(result.next, 'verify_stopped')
  assert.equal(result.receipt, null)
  assert.equal(f.status().attempts[0].state, 'running')
  assert.equal((await f.execute(request, { task_cancel: () => assert.fail('重复停止') })).invoked, false)
  redacted(f, result)
})

test('单步派工必须保留指定偏好，改选、清空或目录丢失后重试不改动首次尝试', async t => {
  const parent = realpathSync.native(tmpdir())
  const dir = mkdtempSync(path.join(parent, 'bot-driver-local-'))
  const info = lstatSync(dir, { bigint: true })
  const original = process.env.T3CODE_THREAD_ID
  t.after(() => {
    if (original === undefined) delete process.env.T3CODE_THREAD_ID
    else process.env.T3CODE_THREAD_ID = original
    const entry = lstatSync(dir, { bigint: true })
    assert.equal(realpathSync.native(dir), dir)
    assert.equal(path.dirname(dir), parent)
    assert.ok(entry.isDirectory() && entry.dev === info.dev && entry.ino === info.ino)
    rmSync(dir, { recursive: true, maxRetries: 3 })
  })
  const home = path.join(dir, '偏好')
  const root = path.join(dir, '工程')
  mkdirSync(home)
  mkdirSync(path.join(root, 'examples'), { recursive: true })
  writeFileSync(path.join(root, 'examples/host-fixture.json'), '{}')
  const f = fixture(t, 'delegate', root)
  process.env.T3CODE_THREAD_ID = f.ctx.owner
  delete f.snapshot.prompt
  f.ctx.preferenceHome = home
  let calls = 0
  let chosen
  const tools = { delegate_task(args) {
    calls++
    chosen = args.target
    return f.ack
  } }
  await assert.rejects(f.execute(f.dispatch, tools), { code: 'PREFERENCE_NOT_FOUND' })
  const { context } = loadPreferences(home, root, f.policy.environmentId)
  const set = (rule, expectedRevision) => writePreference(home, context, {
    scope: 'thread', role: 'review', rule, expectedRevision,
  })
  set(f.snapshot.selected, 0)
  const approved = f.policy.approvedModels
  f.policy.approvedModels = approved.slice(0, 1)
  await assert.rejects(f.execute(f.dispatch, tools), { code: 'MODEL_NOT_APPROVED' })
  f.policy.approvedModels = approved
  assert.equal(calls, 0)
  assert.deepEqual(f.status().attempts, [])
  const result = await f.execute(f.dispatch, tools)
  assert.equal(result.receipt.attemptState, 'running')
  assert.deepEqual(chosen, { providerInstanceId: f.snapshot.selected.instanceId,
    model: f.snapshot.selected.model, options: f.snapshot.selected.options })
  set(f.snapshot.thread.modelSelection, 1)
  assert.equal((await f.execute(f.dispatch, tools)).invoked, false)
  set(null, 2)
  assert.equal((await f.execute(f.dispatch, tools)).invoked, false)
  f.ctx.preferenceHome = path.join(dir, '不存在')
  assert.equal((await f.execute(f.dispatch, tools)).invoked, false)
  assert.deepEqual(f.recover().attempts.map(a => a.requested), [f.snapshot.selected])
  assert.equal(calls, 1)
  redacted(f, result)
})

test('换模回调超时时不发第二次配置，不用首次写入响应证明成功，手工改选后保留新值', async t => {
  const f = fixture(t)
  f.checkpoint()
  f.policy.allowHistory = f.policy.allowSwitch = true
  const destination = { ...structuredClone(f.destination), capabilities: structuredClone(f.snapshot.capabilities) }
  Object.assign(destination.thread, { status: 'idle', activeRunId: null })
  const target = f.snapshot.selected
  const request = { destination, message: f.message('host.switch', 'plan', { target }) }
  let calls = 0
  const tools = { async t3_thread_configure() {
    calls++
    throw Object.assign(new Error(hidden), { code: 'ETIMEDOUT' })
  } }
  const result = await f.execute(request, tools)
  assert.equal(result.issue, 'HOST_CALLBACK_FAILED')
  assert.equal(result.next, 'verify')
  assert.equal(result.receipt, null)
  assert.equal(f.status().pendingSwitch.planId, 'plan')
  assert.equal((await f.execute(request, tools)).invoked, false)
  await assert.rejects(f.execute({ ...request, message: f.message('host.switch', 'again', { target }) }, tools),
    { code: 'SWITCH_PENDING' })
  const latest = structuredClone(destination)
  latest.capabilities.providers[1].models.push({ id: 'manual', options: [] })
  Object.assign(latest.thread, { providerInstanceId: target.instanceId, model: 'manual' })
  latest.selection.modelSelection = { ...target, model: 'manual' }
  const verified = f.record({ destination: latest, message: f.message('host.verify', 'read', { planId: 'plan' }) })
  assert.equal(verified.check.state, 'superseded')
  assert.equal(verified.action, null)
  assert.equal(f.status().pendingSwitch.planId, 'plan')
  assert.equal(f.recover().handoff.state, 'superseded')
  assert.equal(calls, 1)
  redacted(f, result)
})

test('配置写入回执不是独立读回，切换后须等待主控重新核对', async t => {
  const f = fixture(t)
  f.checkpoint()
  f.policy.allowHistory = true
  f.policy.allowSwitch = true
  const destination = { ...f.destination, capabilities: f.snapshot.capabilities }
  const target = f.snapshot.selected
  const request = { destination, message: f.message('host.switch', 'switch', { target }) }
  let count = 0
  const tools = { t3_thread_configure(args) {
    count++
    assert.equal(f.db.isTransaction, false)
    assert.deepEqual(args, { threadId: f.policy.threadId, modelSelection: target })
    return { structuredContent: { ...f.destination.selection, modelSelection: target, detail: hidden } }
  } }
  const waiting = await f.execute(request, tools)
  assert.equal(waiting.invoked, false)
  assert.equal(waiting.next, 'wait')
  Object.assign(destination.thread, { status: 'idle', activeRunId: null })
  request.message = f.message('host.switch', 'switch-ready', { target })
  const ready = await f.execute(request, tools)
  assert.equal(ready.invoked, true)
  assert.equal(ready.receipt, null)
  assert.equal(ready.next, 'verify')
  assert.equal(f.recover().handoff.state, 'ready')
  assert.equal((await f.execute(request, tools)).invoked, false)
  assert.equal(count, 1)
  Object.assign(destination.thread, { providerInstanceId: target.instanceId, model: target.model })
  destination.selection.modelSelection = target
  const verified = f.record({ destination, message: f.message('host.verify', 'verify', { planId: 'switch-ready' }) })
  assert.equal(verified.check.state, 'confirmed')
  redacted(f, ready)
})

test('共享委派缺少模型、实际执行者或线程核实时，成功和停止终态均不能结算', async t => {
  for (const status of ['completed', 'cancelled', 'failed']) {
    for (const invalid of [{ model: null }, { childThreadId: null }, { childRunId: null }, {}]) {
      const f = fixture(t)
      const result = await f.execute(f.dispatch, { delegate_task: () => ({
        ...f.final, status, latestTerminalStatus: status, ...invalid,
      }) })
      assert.equal(result.receipt.attemptState, 'unknown')
      assert.equal(f.recover().attempts[0].next, 'verify_effect')
    }
  }
})

test('共享委派首次回执缺失后续线程核实时，原始回执不得单独关闭执行', async t => {
  const f = fixture(t)
  await f.execute(f.dispatch, { delegate_task: () => f.ack })
  assert.throws(() => f.record({ message: f.message('host.observe', 'end', { dispatchId: 'send' }), receipt: f.final }),
    { code: 'T3_METADATA_INVALID' })
  assert.equal(f.status().attempts[0].state, 'running')
})
