import assert from 'node:assert/strict'
import test from 'node:test'
import { openStore, write } from '../src/store.mjs'
import { addEvidence, deliveryCheck, evidenceFor, installEvidence } from '../src/evidence.mjs'

function example(t, risk = 'normal') {
  const db = openStore(':memory:')
  t.after(() => db.close())
  installEvidence(db)
  db.exec(`INSERT INTO projects(tag,root,created) VALUES ('project','work','test');
    INSERT INTO requests(id,project,owner,goal,roots,state,risk,created,updated)
    VALUES ('job','project','lead','test','[]','active','normal','test','test')`)
  const row = { id: 'job', project: 'project', owner: 'lead', state: 'active', risk, revision: 1 }
  const context = { artifact: 'a', criteria: ['兼容'], attempts: [], decisions: [], implementers: ['previous'] }
  const add = patch => {
    const value = addEvidence(db, row, {
      artifact: context.artifact, criterion: '兼容', summary: '可读取样本', ...patch,
    }, context)
    row.revision++
    return value
  }
  const review = (extra = {}) => {
    const reservedRevision = row.revision
    row.revision += 2
    const attempt = {
      id: 'attempt-' + context.attempts.length, requestId: row.id, step: '检查',
      role: 'review', attempt: context.attempts.length + 1, state: 'succeeded',
      reservedRevision, settledRevision: row.revision,
      artifact: context.artifact, owner: row.owner, workerId: 'reviewer', ...extra,
    }
    context.attempts.push(attempt)
    return attempt.id
  }
  const decide = (extra = {}) => {
    context.decisions.push({
      id: 'decision-' + context.decisions.length, requestId: row.id, project: row.project,
      purpose: 'gap', state: 'answered', owner: row.owner, userId: 'user',
      answer: 'accept', revision: ++row.revision, artifact: context.artifact, criterion: '兼容', ...extra,
    })
    row.revision++ // consuming a question is a separate request transition
  }
  return { db, row, context, add, review, decide, check: () => deliveryCheck(db, row, context) }
}

const tool = { kind: 'tool', command: 'node --test', exitCode: 0, location: 'results.txt' }
const verdict = { kind: 'review', passed: true, summary: '已复核样本' }
const gap = { kind: 'gap', summary: '缺少旧设备实测' }
const expectCode = code => error => error.code === code
const hasBlock = (result, code) => result.blockers.some(item => item.code === code)

test('验收逐项检查，摘要与自述不算工具实测，版本变化保留历史', t => {
  const { db, row, context, add, check } = example(t)
  context.criteria.push('损坏文件')
  assert.equal(check().ready, false)
  add({ kind: 'note', summary: '已经测试' })
  assert.equal(check().verified.length, 0)
  const recorded = add(tool)
  assert.equal(recorded.revision, row.revision)
  assert.equal(check().ready, false)
  add({ ...tool, criterion: '损坏文件', summary: '原文件未写入' })
  assert.deepEqual(check().blockers, [])
  assert.equal(check().verified.length, 2)
  context.artifact = 'b'
  assert.equal(check().ready, false)
  assert.equal(check().verified.length, 0)
  assert.equal(evidenceFor(db, row.id).length, 3)
  assert.deepEqual(evidenceFor(db, row.id)[1], recorded)
  assert.deepEqual(evidenceFor(db, 'other'), [])
})

test('已知失败必须重新验证，不能覆盖失败为缺口、注释或伪造的成功', t => {
  const { add, check, review } = example(t)
  add(tool)
  const id = review({ role: 'other', workerId: 'test' })
  add({ ...tool, exitCode: 2, attemptId: id })
  assert.throws(() => add({ ...tool, attemptId: id }), expectCode('VERDICT_EXISTS'))
  assert.throws(() => add(gap), expectCode('KNOWN_FAILURE'))
  add({ kind: 'note' })
  assert.equal(hasBlock(check(), 'TOOL_FAILED'), true)
  add({ ...tool, passed: false })
  assert.equal(check().ready, false)
  assert.throws(() => add(tool), expectCode('NEW_ATTEMPT_REQUIRED'))
  add({ ...tool, attemptId: review({ role: 'other', step: '重新测试' }) })
  assert.equal(check().ready, true)
})

test('拒绝未知字段、条件和版本，工具记录需要完整命令、定位及正确退出码', t => {
  const { db, row, add } = example(t)
  for (const patch of [
    { ...tool, artifact: '旧' }, { ...tool, criterion: '新' }, { ...tool, extra: true },
    { ...tool, exitCode: '0' }, { ...tool, exitCode: 1, passed: true },
    { ...tool, command: '  ' }, { ...tool, location: null }, { ...tool, passed: 1 },
    { kind: 'note', passed: true }, { kind: 'unknown' }, { ...gap, attemptId: 'missing' },
    { ...tool, attemptId: 'missing' }, { ...verdict, attemptId: 'missing' }, { ...verdict, passed: 'true' },
  ]) assert.throws(() => add(patch), e => Boolean(e.code))
  assert.deepEqual(evidenceFor(db, row.id), [])
  assert.throws(() => write(db, () => { add(tool); throw new Error('回滚') }), /回滚/)
  assert.deepEqual(evidenceFor(db, row.id), [])
})

test('高风险需求只能引用当前版本和最新代次的真实独立审查尝试', t => {
  const { add, review, context, check } = example(t, 'high')
  add(tool)
  assert.equal(hasBlock(check(), 'REVIEW_MISSING'), true)
  review({ role: 'implement', step: '实现', workerId: 'coder' })
  for (const invalid of [
    { workerId: 'lead' }, { workerId: 'previous' }, { workerId: 'coder' },
    { workerId: '' }, { artifact: 'old' }, { role: 'other' },
    { requestId: 'other' }, { state: 'failed' }, { state: 'running' },
  ]) assert.throws(() => add({ ...verdict, attemptId: review(invalid) }), e => Boolean(e.code))
  const attemptId = review()
  add({ ...verdict, attemptId })
  assert.equal(check().ready, true)
  assert.deepEqual(check().review, { by: 'reviewer', independent: true, conclusion: verdict.summary })
  const newer = review()
  assert.equal(check().ready, false)
  assert.throws(() => add({ ...verdict, attemptId }))
  add({ ...verdict, attemptId: newer })
  assert.equal(check().ready, true)
  context.implementers.push('reviewer')
  assert.equal(check().ready, false)
  context.artifact = 'b'
  add(tool)
  assert.equal(check().ready, false)
})

test('否定审查不能被其他项、同次尝试或一条新注释冲掉，重审通过才继续', t => {
  const { add, review, context, check } = example(t)
  context.criteria.push('稳定')
  add(tool)
  add({ ...tool, criterion: '稳定' })
  const failed = review()
  add({ ...verdict, attemptId: failed, passed: false })
  assert.throws(() => add({ ...verdict, attemptId: failed }), expectCode('VERDICT_EXISTS'))
  add({ ...verdict, criterion: '稳定', attemptId: review({ step: '其他检查', workerId: 'other' }) })
  add({ kind: 'note' })
  assert.equal(hasBlock(check(), 'REVIEW_FAILED'), true)
  add({ ...verdict, attemptId: review() })
  assert.equal(check().ready, true)
})

test('关键缺口必须有对应的新答复和独立审查，接受仍作为缺口记录', t => {
  const { add, review, decide, check } = example(t)
  decide()
  add(gap)
  add({ ...verdict, attemptId: review() })
  assert.equal(check().ready, false)
  for (const mismatch of [
    { requestId: 'old' }, { owner: 'previous' }, { purpose: 'question' }, { criterion: '其他' },
    { artifact: 'b' }, { project: 'other' }, { state: 'open' }, { answer: 'reject' },
  ]) {
    decide(mismatch)
    assert.equal(check().ready, false)
  }
  decide()
  const accepted = check()
  assert.equal(accepted.ready, true)
  assert.equal(accepted.gaps.length, 1)
  assert.ok(accepted.userDecision)
  assert.deepEqual(accepted.verified, [])
  decide({ answer: 'reject' })
  assert.equal(check().ready, false)
  decide()
  add({ ...gap, summary: '新增缺口说明' })
  assert.equal(check().ready, false)
  assert.throws(() => add(tool), expectCode('NEW_ATTEMPT_REQUIRED'))
  add({ ...tool, attemptId: review({ role: 'other', step: '补测' }) })
  assert.equal(check().ready, true)
  assert.deepEqual(check().gaps, [])
})

test('弱证据、补充风险及有接受决定的缺口均要求独立审查', t => {
  const { context, row, add, decide, check } = example(t)
  add(tool)
  for (const key of ['highRisk', 'weakEvidence']) {
    context[key] = true
    assert.equal(check().ready, false)
    delete context[key]
  }
  row.risk = 'weak'
  assert.equal(check().ready, false)
  row.risk = 'normal'
  add(gap)
  decide()
  assert.equal(hasBlock(check(), 'REVIEW_MISSING'), true)
})

test('先前主控重新接手后仍须确认缺口，用户身份不匹配也不能放行', t => {
  const { db, row, context, add, decide, review, check } = example(t)
  context.userId = 'user'
  add(gap)
  add({ ...verdict, attemptId: review() })
  decide({ userId: 'other' })
  assert.equal(check().ready, false)
  decide()
  assert.equal(check().ready, true)
  for (const owner of ['second', 'lead']) {
    db.prepare('INSERT INTO transfers VALUES (?, ?, ?, ?, ?, ?)').run(row.id, row.revision++, row.owner, owner, '交接', 'test')
    row.owner = owner
    assert.equal(check().ready, false)
  }
  decide()
  assert.equal(check().ready, true)
})

test('不同步骤交错时，旧尝试未登记的迟到通过不能覆盖较新的失败', t => {
  const { add, review, check } = example(t, 'high')
  const early = review({ step: '先前审查' })
  const late = review({ step: '最近复核', workerId: 'another' })
  add(tool)
  add({ ...verdict, attemptId: late, passed: false })
  assert.throws(() => add({ ...verdict, attemptId: early }), expectCode('ATTEMPT_STALE'))
  assert.equal(check().ready, false)
})

test('工具尝试被替换后须重新验证，审查和失败尝试不能成为通过的工具依据', t => {
  const { add, review, check, context } = example(t)
  assert.throws(() => add({ ...tool, attemptId: review() }), expectCode('ATTEMPT_MISMATCH'))
  const failed = review({ role: 'other', state: 'failed', step: '测试' })
  assert.throws(() => add({ ...tool, attemptId: failed }), expectCode('ATTEMPT_MISMATCH'))
  add({ ...tool, attemptId: failed, exitCode: 1 })
  const good = review({ role: 'other', step: '测试', workerId: 'tester' })
  add({ ...tool, attemptId: good })
  assert.equal(check().ready, true)
  review({ role: 'other', step: '测试', workerId: 'tester' })
  assert.equal(check().ready, false)
  assert.equal(check().items[0].status, 'stale')
  assert.deepEqual(check().verified, [])
  context.criteria = []
  assert.throws(() => check(), expectCode('INVALID_EVIDENCE'))
})

test('未绑定的工具失败不能被提前发起、延迟登记的成功或未绑定声明覆盖', t => {
  const { add, review, check, context, row } = example(t)
  const old = review({ role: 'other', step: '早期验证' })
  const overlapping = review({ role: 'other', step: '交错验证' })
  add({ ...tool, exitCode: 1 })
  context.attempts.at(-1).settledRevision = ++row.revision
  assert.throws(() => add({ ...tool, attemptId: old }), expectCode('ATTEMPT_STALE'))
  // A positive check that was still running at the time of the failure
  // stays in history to establish when both sides of the conflict settled.
  add({ ...tool, attemptId: overlapping })
  assert.ok(hasBlock(check(), 'TOOL_FAILED'))
  assert.throws(() => add(tool), expectCode('NEW_ATTEMPT_REQUIRED'))
  assert.equal(check().ready, false)
  add({ ...tool, attemptId: review({ role: 'other', step: '复测' }) })
  assert.equal(check().ready, true)
})

test('验收检查会重新核对实际执行版本，不信任登记时间或数组次序', t => {
  const { add, review, check, context } = example(t)
  add({ ...tool, exitCode: 1 })
  const current = review({ role: 'other', step: '重测' })
  add({ ...tool, attemptId: current })
  assert.equal(check().ready, true)
  const attempt = context.attempts.at(-1)
  const revision = attempt.settledRevision
  attempt.settledRevision = null
  assert.ok(hasBlock(check(), 'ATTEMPT_STALE'))
  attempt.settledRevision = revision
  attempt.reservedRevision = 1
  assert.ok(hasBlock(check(), 'ATTEMPT_STALE'))
})

test('拒绝缺口之后，提问前完成的补测无法冒充新尝试', t => {
  const { add, review, decide, check } = example(t)
  add(gap)
  const prior = review({ role: 'other', step: '陈旧结果' })
  decide({ answer: 'reject' })
  assert.throws(() => add({ ...tool, attemptId: prior }), expectCode('ATTEMPT_STALE'))
  assert.throws(() => add(tool), expectCode('NEW_ATTEMPT_REQUIRED'))
  assert.equal(check().ready, false)
  add({ ...tool, attemptId: review({ role: 'other', step: '重测' }) })
  assert.equal(check().ready, true)
})

test('用户拒绝后补录两份历史结果也不能绕过拒绝时点', t => {
  const { add, review, decide, check } = example(t)
  add(gap)
  const older = review({ role: 'other', step: '首次核实' })
  const later = review({ role: 'other', step: '历史复测' })
  decide({ answer: 'reject' })
  assert.throws(() => add({ ...tool, attemptId: older, exitCode: 1 }), expectCode('ATTEMPT_STALE'))
  assert.throws(() => add({ ...tool, attemptId: later }), expectCode('ATTEMPT_STALE'))
  assert.equal(check().ready, false)
})

test('已变更的缺口需要重新审查，较旧的审查尝试不能补录', t => {
  const { add, review, decide, check } = example(t)
  const early = review({ step: '以前复核' })
  add(gap)
  assert.throws(() => add({ ...verdict, attemptId: early }), expectCode('REVIEW_STALE'))
  add({ ...verdict, attemptId: review() })
  decide()
  assert.equal(check().ready, true)
  add({ ...gap, summary: '增加未测试的目标设备' })
  decide()
  assert.equal(check().ready, false)
  assert.ok(hasBlock(check(), 'REVIEW_STALE'))
  const latest = add({ ...verdict, attemptId: review() })
  assert.equal(check().items[0].reviewEvidenceId, latest.id)
  assert.equal(check().ready, true)
})

test('高风险与弱证据按验收项要求覆盖，可用同一次成功审查逐项登记', t => {
  const { row, context, add, review, check } = example(t)
  context.criteria.push('完整性')
  add(tool)
  add({ ...tool, criterion: '完整性' })
  const attemptId = review()
  const first = add({ ...verdict, attemptId })
  assert.equal(check().ready, true)
  for (const flag of ['highRisk', 'weakEvidence']) {
    context[flag] = true
    assert.ok(check().blockers.some(b => b.code === 'REVIEW_MISSING' && b.criterion === '完整性'))
    delete context[flag]
  }
  for (const risk of ['high', 'weak']) {
    row.risk = risk
    assert.equal(check().ready, false)
  }
  const second = add({ ...verdict, attemptId, criterion: '完整性' })
  assert.equal(check().ready, true)
  assert.deepEqual(check().items.map(i => i.reviewEvidenceId), [first.id, second.id])
})
