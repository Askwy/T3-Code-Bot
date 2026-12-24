import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runHost } from '../src/host.mjs'
import { identify } from '../src/projects.mjs'
import { openStore, write } from '../src/store.mjs'
import { installTaskSchema } from '../src/task-store.mjs'
import { runTask } from '../src/tasks.mjs'

const root = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)))
const path = 'examples/host-fixture.json'
const sample = JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'))

function setup(t, route = 'thread') {
  const db = openStore(':memory:')
  t.after(() => db.close())
  write(db, () => {
    installTaskSchema(db)
    db.exec('PRAGMA user_version=4')
  })
  const project = identify(db, { root, identity: null, repository: null }).tag
  const ctx = { project, root, userId: 'local', owner: sample.policy.controllerId }
  const task = message => runTask(db, ctx, message)
  return function start(key = 'first') {
    const { policy, snapshot, destination, brief } = structuredClone(sample)
    const { requestId, artifact } = task({ v: 1, op: 'request.start', operationId: key,
      input: { goal: key, criteria: ['检查执行归属'], paths: [path] } })
    const { instanceId: providerInstanceId, model } = snapshot.selected
    const threadId = 'independent'
    destination.project.workspaceRoot = root
    policy.requestId = requestId
    if (route === 'thread') {
      Object.assign(policy, { route, threadId, runtimeMode: 'approval-required' })
      Object.assign(destination.thread, { threadId, providerInstanceId, model,
        status: 'idle', activeRunId: null, runCount: 2, itemCount: 4, latestRunId: 'prior' })
      Object.assign(destination.selection, { threadId, modelSelection: snapshot.selected })
    }
    const status = () => task({ v: 1, op: 'request.status', requestId })
    const msg = (op, operationId, input) =>
      ({ v: 1, op, operationId, requestId, input, expectedRevision: status().revision })
    const host = envelope => runHost(db, ctx, policy, envelope)
    const dispatchId = 'dispatch'
    const dispatch = () => host({ snapshot, destination, message: msg('host.dispatch', dispatchId,
      { role: 'review', step: 'review', attempt: 1, brief, artifact }) })
    const bind = (ticket, receipt) => host({ message: msg('host.bind', 'bind', {
      dispatchId, clientRequestId: ticket.clientRequestId,
    }), receipt })
    const sent = (runId = 'new') => ({ threadId, runId, delivery: 'started', status: 'starting' })
    const observe = (thread, run) => host({
      message: msg('host.observe', 'observe', { dispatchId }),
      receipt: {
        thread: { ...destination.thread, status: 'completed', latestRunId: 'new', ...thread },
        recentRuns: [{ threadId, runId: 'new', status: 'completed', providerInstanceId, model,
          executedModel: model, ...run }],
      },
    })
    function reject(fn) {
      const before = status()
      const count = () => db.prepare('SELECT count(*) n FROM bot_operations').get().n
      const n = count()
      assert.throws(fn)
      assert.deepEqual(status(), before)
      assert.equal(count(), n)
    }
    const close = () => task(msg('request.cancel', 'end', { reason: '结束测试', stopped: true }))
    return { dispatch, bind, sent, observe, close, reject, status, snapshot, destination, policy }
  }
}

test('独立线程不能把派工前的最后一个回合当作本次发送回执', t => {
  const f = setup(t)()
  const ticket = f.dispatch()
  assert.equal(ticket.action.args.freshContext, true)
  f.reject(() => f.bind(ticket, f.sent('prior')))
  assert.equal(f.bind(ticket, f.sent()).attempt.taskId, 'new')
  f.reject(() => f.observe({ runCount: 3, latestRunId: 'prior' }, { runId: 'prior', ordinal: 3 }))
  assert.equal(f.observe({ runCount: 3 }, { ordinal: 3 }).attempt.state, 'succeeded')
})

for (const [name, thread, run] of [
  ['回合数没有增长', { runCount: 2 }, { ordinal: 3 }],
  ['回合序号早于本次操作', { runCount: 3 }, { ordinal: 2 }],
  ['回合数和序号都缺失', {}, {}],
]) {
  test('独立线程拒绝无法确认是新回合的结果 · ' + name, t => {
    const f = setup(t)()
    const bound = f.bind(f.dispatch(), f.sent())
    assert.equal(bound.attempt.state, 'running')
    if (!Object.hasOwn(thread, 'runCount')) delete f.destination.thread.runCount
    f.reject(() => f.observe(thread, run))
    assert.equal(f.observe({ runCount: 3 }, { ordinal: 3 }).attempt.state, 'succeeded')
  })
}

for (const mode of ['both', 'ordinal', 'count']) {
  test('独立线程可核对下一回合 · ' + mode, t => {
    const f = setup(t)()
    f.bind(f.dispatch(), f.sent())
    if (mode === 'ordinal') delete f.destination.thread.runCount
    const result = f.observe(mode === 'ordinal' ? {} : { runCount: 3 }, mode === 'count' ? {} : { ordinal: 3 })
    assert.equal(result.attempt.state, 'succeeded')
    assert.equal(result.verification, 'confirmed')
    assert.equal(result.action, null)
  })
}

test('同一数据库的另一个需求不可认领已结算的委派任务与回合', t => {
  const start = setup(t, 'delegate')
  const a = start('one')
  const first = a.dispatch()
  assert.equal(a.bind(first, sample.final).attempt.state, 'succeeded')
  assert.equal(a.close().state, 'cancelled')
  const b = start('two')
  const second = b.dispatch()
  assert.notEqual(second.clientRequestId, first.clientRequestId)
  b.reject(() => b.bind(second, sample.final))
  assert.equal(b.status().attempts[0].state, 'reserved')
})

function permissions(f, controllerMode, targetMode, targetModes, permitted = targetMode) {
  f.snapshot.thread.runtimeMode = controllerMode
  f.snapshot.capabilities.runtimeMode = controllerMode
  const [lead, target] = f.snapshot.capabilities.providers
  lead.runtimeModes = [controllerMode]
  target.runtimeModes = targetModes
  f.destination.thread.runtimeMode = f.destination.selection.runtimeMode = targetMode
  f.policy.runtimeMode = permitted
}

test('主控与受限线程分别按各自权限核对可用模型', t => {
  const f = setup(t)()
  permissions(f, 'full-access', 'approval-required', ['approval-required'])
  const grant = f.dispatch()
  assert.equal(grant.action.method, 't3_thread_send')
  assert.equal(grant.mayDispatch, true)
  assert.ok(!Object.hasOwn(grant.action.args, 'runtimeMode'))
  assert.equal(f.destination.thread.runtimeMode, 'approval-required')
})

test('目标线程不能超出用户明确授权的权限范围', t => {
  const f = setup(t)()
  permissions(f, 'full-access', 'full-access', ['full-access'], 'approval-required')
  f.reject(f.dispatch)
})

test('目标服务商只支持主控的模式而不支持目标线程时，不生成派工动作', t => {
  const f = setup(t)()
  permissions(f, 'full-access', 'approval-required', ['full-access'])
  f.reject(f.dispatch)
})

test('目标线程权限不能超过主控，即使目录中存在该模式', t => {
  const f = setup(t)()
  permissions(f, 'approval-required', 'full-access', ['approval-required', 'full-access'])
  f.reject(f.dispatch)
})
