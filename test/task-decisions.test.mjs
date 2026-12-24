import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { board } from '../src/board.mjs'
import { identify } from '../src/projects.mjs'
import { change, start, status } from '../src/queue.mjs'
import { openStore, write } from '../src/store.mjs'
import { installTaskSchema } from '../src/task-store.mjs'
import { runTask } from '../src/tasks.mjs'

const root = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)))
const question = { question: '需要兼容旧格式吗？', choices: ['兼容', '不兼容'] }
const approval = decisionId => ({ decisionId, answer: '兼容' })

function setup(t) {
  const db = openStore(':memory:')
  t.after(() => db.close())
  write(db, () => {
    installTaskSchema(db)
    db.exec('PRAGMA user_version=4')
  })
  const { tag } = identify(db, { root, identity: null, repository: null })
  const ctx = { project: tag, root, userId: 'user', owner: 'lead' }
  const apply = (message, override = {}) => runTask(db, { ...ctx, ...override }, message)
  const first = apply({
    v: 1, op: 'request.start', operationId: 'new',
    input: { goal: '验证确认绑定', paths: ['package.json'], criteria: ['兼容'] },
  })
  const read = override => apply({ v: 1, op: 'request.status', requestId: first.requestId }, override)
  const request = (prior, operationId, op, input) => ({
    v: 1, op, operationId, requestId: first.requestId, expectedRevision: prior.revision, input,
  })
  return { db, ctx, apply, first, read, request }
}

test('B03 · 替换后迟到回复即使带新版本也不能通过，身份与选项校验失败不消耗问题', t => {
  const { first, apply, read, request } = setup(t)
  const a = apply(request(first, 'ask-a', 'decision.open', question))
  const b = apply(request(a, 'ask-b', 'decision.open', { ...question, question: '需要兼容另一种格式吗？' }))
  assert.equal(b.state, 'waiting')
  assert.equal(b.decision.revision, b.revision)
  assert.notEqual(a.decision.id, b.decision.id)
  const waiting = read()
  assert.deepEqual(waiting.decisions.map(d => d.state), ['invalidated', 'open'])
  const late = request(a, 'answer', 'decision.answer', approval(a.decision.id))
  assert.throws(() => apply(late), { code: 'REVISION_CONFLICT' })
  assert.throws(() => apply({ ...late, expectedRevision: b.revision }), { code: 'DECISION_STALE' })
  const correct = request(b, 'answer', 'decision.answer', approval(b.decision.id))
  for (const override of [{ userId: 'other' }, { project: 'other' }]) {
    assert.throws(() => apply(correct, override), { code: 'REQUEST_NOT_FOUND' })
  }
  assert.throws(() => apply(correct, { owner: 'other' }), { code: 'NOT_OWNER' })
  for (const extra of [{ answer: '随便' }, { userId: 'user' }]) {
    assert.throws(() => apply({ ...correct, input: { ...correct.input, ...extra } }), { code: 'DECISION_INVALID' })
  }
  assert.deepEqual(read(), waiting)
  const result = apply(correct)
  assert.equal(result.state, 'active')
  assert.equal(result.revision, b.revision + 1)
  assert.equal(result.decision.answer, '兼容')
})

test('B03 · 同一答复可重取回执，不重复推进，也不能恢复下一轮等待', t => {
  const { first, apply, request, read } = setup(t)
  const a = apply(request(first, 'ask', 'decision.open', question))
  const msg = request(a, 'answer', 'decision.answer', approval(a.decision.id))
  const result = apply(msg)
  const replay = apply(msg)
  assert.equal(replay.reused, true)
  assert.equal(replay.revision, result.revision)
  assert.deepEqual(replay.decision, result.decision)
  assert.throws(() => apply({ ...msg, input: { ...msg.input, answer: '不兼容' } }), { code: 'OPERATION_CONFLICT' })
  const b = apply(request(result, 'second', 'decision.open', question))
  const before = read()
  const retry = apply(msg)
  assert.equal(retry.reused, true)
  assert.equal(retry.appliedRevision, result.revision)
  assert.equal(retry.state, 'waiting')
  assert.equal(retry.revision, b.revision)
  assert.throws(() => apply(request(b, 'duplicate', 'decision.answer', msg.input)), { code: 'DECISION_STALE' })
  assert.deepEqual(read(), before)
  assert.deepEqual(before.decisions.map(d => d.state), ['answered', 'open'])
})

test('B06 · 未核对的移交不影响旧等待，接管后旧问题和旧主控失效，须重提', t => {
  const { db, ctx, first, apply, request, read } = setup(t)
  const view = () => board(db, { root, selected: ctx.project }).data.tasks.find(t => t.id === first.requestId)
  const oldReport = request(first, 'plan', 'request.report', { stage: '旧分工', agents: [] })
  const a = apply(request(apply(oldReport), 'ask', 'decision.open', question))
  assert.deepEqual(view().next.to, ['user'])
  assert.equal(view().next.task, question.question)
  const next = { owner: 'new-lead', previousOwner: 'lead', previousState: 'inactive' }
  const transfer = request(a, 'transfer', 'request.takeover', { stopped: true, checked: '原主控和写入者已停' })
  const waiting = read()
  assert.throws(() => apply(transfer, { ...next, previousOwner: 'other' }), { code: 'OWNER_UNVERIFIED' })
  assert.throws(() => apply(transfer, { ...next, previousState: 'unknown' }), { code: 'OWNER_UNVERIFIED' })
  assert.throws(() => apply({ ...transfer, input: { ...transfer.input, stopped: false } }, next), /停止/)
  assert.deepEqual(read(), waiting)
  const moved = apply(transfer, next)
  assert.equal(moved.state, 'waiting')
  assert.equal(moved.needsNewDecision, true)
  const state = read(next)
  assert.equal(state.mine, true)
  assert.equal(state.report, null)
  assert.equal(state.decisions[0].state, 'invalidated')
  assert.equal(state.waitingFor, '主控已移交，请重新提问')
  const panel = view()
  assert.equal(panel.state, 'waiting')
  assert.equal(panel.needsNewDecision, true)
  assert.match(panel.stage, /新主控/)
  assert.deepEqual(panel.next.to, ['main'])
  assert.match(panel.next.task, /重新提问/)
  assert.match(panel.agents.find(a => a.id === 'main').work, /重新提问/)
  assert.doesNotMatch(panel.owners.join(''), /答复|等待你/)
  assert.equal(read().mine, false)
  const oldAnswer = request(moved, 'old-answer', 'decision.answer', approval(a.decision.id))
  assert.throws(() => apply(oldAnswer), { code: 'NOT_OWNER' })
  assert.throws(() => apply(oldAnswer, next), { code: 'DECISION_STALE' })
  assert.throws(() => apply(oldReport), { code: 'NOT_OWNER' })
  const report = request(moved, 'more', 'request.report', { stage: '不能绕过等待' })
  assert.throws(() => apply(report), { code: 'NOT_OWNER' })
  assert.throws(() => apply(report, next), { code: 'DECISION_PENDING' })
  assert.deepEqual(read(next), state)
  const newQuestion = { ...question, question: '新版本需要继续兼容吗？' }
  const fresh = apply(request(moved, 'fresh', 'decision.open', newQuestion), next)
  assert.equal(fresh.decision.owner, next.owner)
  assert.equal(read(next).needsNewDecision, false)
  assert.notEqual(view().needsNewDecision, true)
  assert.deepEqual(view().next.to, ['user'])
  assert.equal(view().next.task, newQuestion.question)
  const accepted = apply(request(fresh, 'new-answer', 'decision.answer', approval(fresh.decision.id)), next)
  assert.equal(accepted.state, 'active')
  assert.equal(accepted.mine, true)
})

test('旧队列变更不能绕过任务绑定，取消使问题失效后仍能交接给未绑定的普通需求', t => {
  const { db, ctx, first, apply, request, read } = setup(t)
  const legacy = start(db, ctx.project, ctx.owner, { goal: '旧版需求' }, [root])
  const legacyState = () => status(db, ctx.project, ctx.owner, legacy.id).state
  assert.equal(legacyState(), 'queued')
  const finish = { result: '保留旧版验证规则', verified: ['已核对'], stopped: true }
  const cancel = { reason: '保留改动，停止任务', stopped: true }
  const bypass = (action, input) =>
    assert.throws(() => change(db, ctx.project, ctx.owner, first.requestId, action, input), /bot task/)
  bypass('hold', { reason: '手工等待' })
  bypass('finish', finish)
  const a = apply(request(first, 'ask', 'decision.open', question))
  bypass('hold', { reason: '覆盖问题' })
  bypass('resume', { checked: '一条无绑定的迟到回复' })
  bypass('cancel', cancel)
  assert.equal(read().revision, a.revision)
  assert.equal(legacyState(), 'queued')
  const closed = apply(request(a, 'cancel', 'request.cancel', cancel))
  assert.equal(closed.state, 'cancelled')
  assert.equal(read().decisions[0].state, 'invalidated')
  assert.throws(() => apply(request(closed, 'late', 'decision.answer', approval(a.decision.id))),
    { code: 'REQUEST_CLOSED' })
  assert.equal(legacyState(), 'active')
  const ordinary = (action, input) => change(db, ctx.project, ctx.owner, legacy.id, action, input).state
  // A legacy hold with the same text is still a real question for the user.
  assert.equal(ordinary('hold', { reason: '主控已移交，请重新提问' }), 'waiting')
  const panel = board(db, { root, selected: ctx.project }).data.tasks.find(t => t.id === legacy.id)
  assert.notEqual(panel.needsNewDecision, true)
  assert.deepEqual(panel.next.to, ['user'])
  assert.equal(panel.stage, '等待你确认')
  assert.equal(ordinary('resume', { checked: '用户确认' }), 'active')
  assert.equal(ordinary('finish', finish), 'completed')
})
