import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { openStore, write } from '../src/store.mjs'
import { installTaskSchema } from '../src/task-store.mjs'
import { runTask } from '../src/tasks.mjs'

const criterion = '旧数据可读'
const tool = { kind: 'tool', command: 'node --test', exitCode: 0, location: 'checks.txt', summary: '通过兼容测试' }
const gap = { kind: 'gap', summary: '旧设备尚未实测' }
const expected = code => e => e.code === code

function fixture(t, risk = 'normal', criteria = [criterion]) {
  const base = fs.realpathSync.native(tmpdir())
  const root = fs.mkdtempSync(path.join(base, 'bot-delivery-'))
  const initial = fs.lstatSync(root, { bigint: true })
  function verifyRoot() {
    const actual = fs.lstatSync(root, { bigint: true })
    assert.ok(actual.isDirectory() && !actual.isSymbolicLink())
    assert.equal(actual.dev, initial.dev)
    assert.equal(actual.ino, initial.ino)
    assert.equal(fs.realpathSync.native(root), root)
    assert.equal(path.dirname(root), base)
    assert.match(path.basename(root), /^bot-delivery-[\w-]+$/)
  }
  verifyRoot()
  const file = path.join(root, 'data.txt')
  const log = path.join(root, 'checks.txt')
  t.after(() => {
    verifyRoot()
    for (const target of [file, log]) {
      assert.equal(fs.realpathSync.native(target), target)
      fs.unlinkSync(target)
    }
    fs.rmdirSync(root)
  })
  fs.writeFileSync(file, 'version-a')
  fs.writeFileSync(log, 'fixture only')

  const db = openStore(':memory:')
  t.after(() => db.close())
  const ctx = { root, project: 'local', owner: 'lead', userId: 'owner-user' }
  write(db, () => {
    installTaskSchema(db)
    db.exec('PRAGMA user_version=4')
    db.prepare('INSERT INTO projects(tag,root,created) VALUES (?,?,?)').run(ctx.project, root, 'test')
  })
  const start = (name, who = ctx) => runTask(db, who, {
    v: 1, op: 'request.start', operationId: name,
    input: { goal: name, risk, paths: ['data.txt'], criteria },
  })
  const first = start('保存兼容性')
  const { requestId } = first
  let revision = first.revision
  let n = 0
  const status = (id = requestId, who = ctx) => runTask(db, who, { v: 1, op: 'request.status', requestId: id })
  const check = () => runTask(db, ctx, { v: 1, op: 'delivery.check', requestId }).delivery
  function send(op, input, who = ctx) {
    const result = runTask(db, who, {
      v: 1, op, operationId: 'delivery-' + (++n), requestId, expectedRevision: revision, input,
    })
    revision = result.revision
    return result
  }
  function worker(artifact, workerId, attempt = 1, role = 'review', step = role) {
    const receipt = send('attempt.reserve', { artifact, step, role, attempt })
    const attemptId = receipt.attempt.id
    send('attempt.record', { attemptId, state: 'succeeded', workerId })
    return attemptId
  }
  const add = (artifact, record) => send('evidence.add', { criterion, artifact, ...record })
  const review = (artifact, attemptId, item = criterion) => add(artifact, {
    kind: 'review', criterion: item, attemptId, summary: '独立核对样本', passed: true,
  })
  const finish = (artifact, extra = {}) => send('request.finish', {
    artifact, stopped: true, result: '完成', ...extra,
  })
  const ask = (artifact, item = criterion) => send('decision.open', {
    purpose: 'gap', question: '接受此版本旧设备未验证的缺口吗？', criterion: item, artifact,
  }).decision.id
  return { file, ctx, first, start, send, add, check, finish, status, worker, review, ask }
}

test('B07 · 文件改动使先前测试和审查失效，保持写入权直到同一版本重新验收', t => {
  const { file, ctx, first, start, status, check, finish, add, review, worker } = fixture(t, 'high')
  const original = first.artifact
  const other = { ...ctx, owner: 'other' }
  const queued = start('第二项', other)
  assert.equal(queued.state, 'queued')
  add(original, tool)
  const before = worker(original, 'reviewer-a')
  review(original, before)
  assert.equal(check().ready, true)

  fs.writeFileSync(file, 'version-b') // Same byte count, different contents.
  const after = status()
  assert.notEqual(after.artifact, original)
  assert.equal(after.evidence.length, 2)
  assert.ok(after.evidence.every(record => record.artifact === original))
  const current = check()
  assert.equal(current.ready, false)
  assert.deepEqual(current.verified, [])
  assert.equal(current.review, null)
  assert.throws(() => finish(original), expected('ARTIFACT_CHANGED'))
  assert.throws(() => add(original, tool), expected('ARTIFACT_CHANGED'))
  assert.throws(() => finish(after.artifact), expected('DELIVERY_BLOCKED'))
  assert.equal(status().revision, after.revision)
  assert.equal(status().state, 'active')
  assert.equal(status().mine, true)
  assert.equal(status(queued.requestId, other).state, 'queued')

  const retest = add(after.artifact, tool).evidence
  assert.equal(check().ready, false)
  assert.throws(() => review(after.artifact, before), expected('ATTEMPT_MISMATCH'))
  const reviewed = review(after.artifact, worker(after.artifact, 'reviewer-b', 2)).evidence
  assert.equal(check().ready, true)
  const completed = finish(after.artifact)
  assert.equal(completed.state, 'completed')
  assert.equal(completed.outcome.review.by, 'reviewer-b')
  assert.equal(completed.outcome.verified.length, 1)
  assert.equal(completed.outcome.artifact, after.artifact)
  assert.equal(completed.outcome.items[0].evidenceId, retest.id)
  assert.equal(completed.outcome.items[0].reviewEvidenceId, reviewed.id)
  assert.deepEqual(completed.outcome.evidenceIds, [retest.id, reviewed.id])
  assert.equal(status().changedSinceDelivery, false)
  assert.equal(status(queued.requestId, other).state, 'active')
  assert.equal(fs.readFileSync(file, 'utf8'), 'version-b')
  fs.writeFileSync(file, 'version-c') // The next request now owns the project.
  const later = status()
  assert.equal(later.state, 'completed')
  assert.equal(later.changedSinceDelivery, true)
  assert.notEqual(later.artifact, completed.outcome.artifact)
  assert.deepEqual(later.outcome, completed.outcome)
})

test('B07 · 自述或伪造交付字段不能替代实测，主控和实施者均不得自审', t => {
  const { first: { artifact }, ctx, add, send, status, finish, check, worker, review } = fixture(t, 'high')
  add(artifact, { kind: 'note', summary: '自述已全部通过' })
  assert.throws(() => finish(artifact), expected('DELIVERY_BLOCKED'))
  for (const extra of [{ verified: ['自述'] }, { review: { independent: true, by: 'someone' } },
    { gaps: [criterion], userDecision: '同意' }]) {
    assert.throws(() => finish(artifact, extra), expected('INVALID_REQUEST'))
  }
  assert.throws(() => send('evidence.add', { ...tool, artifact, criterion },
    { ...ctx, owner: 'other' }), expected('NOT_OWNER'))
  assert.equal(status().evidence.length, 1)
  const implementation = worker(artifact, 'coder', 1, 'implement')
  add(artifact, { ...tool, attemptId: implementation })
  assert.throws(() => review(artifact, implementation), expected('REVIEW_NOT_INDEPENDENT'))
  for (const [i, person] of [ctx.owner, 'coder'].entries()) {
    assert.throws(() => review(artifact, worker(artifact, person, i + 1)), expected('REVIEW_NOT_INDEPENDENT'))
  }
  assert.equal(check().ready, false)
  assert.equal(status().state, 'active')
  review(artifact, worker(artifact, 'independent-reviewer', 3))
  assert.equal(finish(artifact).state, 'completed')
})

test('B07 · 移交后原主控仍不能充当独立审查者', t => {
  const { first: { artifact }, ctx, send, add, check, review, worker, finish } = fixture(t, 'weak')
  add(artifact, tool)
  const former = ctx.owner
  const next = { ...ctx, owner: 'new-lead', previousOwner: former, previousState: 'inactive' }
  const handover = send('request.takeover', { stopped: true, checked: '原主控已停止并核对成果' }, next)
  assert.equal(handover.mine, true)
  ctx.owner = next.owner
  assert.throws(() => review(artifact, worker(artifact, former)), expected('REVIEW_NOT_INDEPENDENT'))
  assert.equal(check().ready, false)
  review(artifact, worker(artifact, 'independent-reviewer', 2))
  assert.equal(finish(artifact).state, 'completed')
})

test('B07 · 验收缺口需要本次问题的明确接受，接受后仍须独立复核', t => {
  const { first: { artifact }, ask, add, send, check, finish, status, worker, review } = fixture(t)
  assert.throws(() => ask(artifact), expected('GAP_REQUIRED'))
  add(artifact, gap)
  const rejected = ask(artifact)
  assert.equal(status().state, 'waiting')
  assert.throws(() => finish(artifact), expected('DECISION_PENDING'))
  send('decision.answer', { decisionId: rejected, answer: 'reject' })
  assert.equal(check().items[0].status, 'pending_gap')
  assert.throws(() => finish(artifact), expected('DELIVERY_BLOCKED'))
  const accepted = ask(artifact)
  send('decision.answer', { decisionId: accepted, answer: 'accept' })
  assert.equal(check().items[0].decisionId, accepted)
  assert.equal(check().ready, false)
  assert.throws(() => finish(artifact), expected('DELIVERY_BLOCKED'))
  review(artifact, worker(artifact, 'reviewer'))
  assert.equal(check().ready, true)
  const final = finish(artifact)
  assert.equal(final.state, 'completed')
  assert.deepEqual(final.outcome.verified, [])
  assert.equal(final.outcome.gaps.length, 1)
  assert.ok(final.outcome.userDecision.includes(accepted))
  assert.equal(final.outcome.review.by, 'reviewer')
})

test('B07 · 等待期间成果变化，旧答复不能消费问题或恢复写入', t => {
  const { file, first: { artifact }, ask, add, status, send } = fixture(t)
  add(artifact, gap)
  const decisionId = ask(artifact)
  const before = status()
  fs.writeFileSync(file, 'external change')
  assert.throws(() => send('decision.answer', { decisionId, answer: 'accept' }), expected('ARTIFACT_CHANGED'))
  const after = status()
  assert.equal(after.state, 'waiting')
  assert.equal(after.mine, true)
  assert.equal(after.revision, before.revision)
  assert.deepEqual(after.decisions, before.decisions)
  assert.equal(after.decisions[0].state, 'open')
})

for (const reason of ['工具失败', '拒绝缺口']) {
  test('B07 · ' + reason + '之后不能补录旧结论，须真正重新尝试', t => {
    const { first: { artifact }, ask, add, send, check, finish, status, worker } = fixture(t)
    const early = worker(artifact, 'tester', 1, 'other', '第一次检查')
    if (reason === '工具失败') {
      add(artifact, { ...tool, exitCode: 1 })
    } else {
      add(artifact, gap)
      send('decision.answer', { decisionId: ask(artifact), answer: 'reject' })
    }
    const before = status()
    assert.throws(() => add(artifact, { ...tool, attemptId: early }), expected('ATTEMPT_STALE'))
    assert.throws(() => add(artifact, tool), expected('NEW_ATTEMPT_REQUIRED'))
    assert.throws(() => finish(artifact), expected('DELIVERY_BLOCKED'))
    assert.equal(check().ready, false)
    assert.equal(status().revision, before.revision)
    assert.deepEqual(status().evidence, before.evidence)
    const later = worker(artifact, 'tester', 1, 'other', '另一检查步骤')
    add(artifact, { ...tool, attemptId: later })
    assert.equal(check().ready, true)
    assert.equal(finish(artifact).state, 'completed')
  })
}

test('B07 · 未绑定执行号的失败与在途通过冲突，重测必须在全部冲突结束后再启动', t => {
  const { artifact, reserve, settle, submit, submitOrStale, check, add, finish } = orderFixture(t, 'tool')
  reserve('A')
  add(artifact, { ...tool, exitCode: 1 })
  reserve('C')
  settle('A')
  settle('C')
  submit('A', true)
  submitOrStale('C', true)
  assert.equal(check().ready, false)
  assert.throws(() => finish(artifact), expected('DELIVERY_BLOCKED'))
  reserve('D')
  settle('D')
  const fresh = submit('D', true)
  assert.equal(check().ready, true)
  assert.deepEqual(finish(artifact).outcome.evidenceIds, [fresh.id])
})

test('B07 · 验收缺口不能掩盖延后才收到的同版本已知失败', t => {
  const { artifact, reserve, settle, submit, check, add, ask, send, finish } = orderFixture(t, 'tool')
  reserve('A')
  settle('A')
  add(artifact, gap)
  send('decision.answer', { decisionId: ask(artifact), answer: 'accept' })
  submit('A', false)
  assert.ok(check().blockers.some(b => b.code === 'TOOL_FAILED'))
  assert.throws(() => finish(artifact), expected('DELIVERY_BLOCKED'))
})

test('B07 · 另一项的审查与缺口前的旧审查均不能覆盖新增缺口', t => {
  const second = '旧设备'
  const { first: { artifact }, ask, add, review, send, check, finish, worker } =
    fixture(t, 'normal', [criterion, second])
  add(artifact, tool)
  const original = worker(artifact, 'reviewer')
  const prior = review(artifact, original).evidence
  add(artifact, { ...gap, criterion: second })
  send('decision.answer', { decisionId: ask(artifact, second), answer: 'accept' })
  const before = check()
  assert.equal(before.ready, false)
  assert.ok(before.blockers.some(item => item.code === 'REVIEW_MISSING' && item.criterion === second))
  assert.throws(() => review(artifact, original, second), expected('REVIEW_STALE'))
  assert.throws(() => finish(artifact), expected('DELIVERY_BLOCKED'))
  const fresh = worker(artifact, 'another', 1, 'review', '缺口补审')
  const newer = review(artifact, fresh, second).evidence
  const approved = check()
  assert.equal(approved.ready, true)
  assert.deepEqual(approved.items.map(item => item.reviewEvidenceId), [prior.id, newer.id])
  assert.equal(finish(artifact).state, 'completed')
})

test('证据命令仅作记录，拒绝未知脚本和凭据字段，不生成子进程', t => {
  const { first: { artifact }, add, finish, status } = fixture(t)
  const blocked = ['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork'].map(method =>
    t.mock.method(childProcess, method, () => assert.fail('证据不能触发进程执行')))
  syncBuiltinESMExports()
  try {
    for (const key of ['script', 'token', 'apiKey', 'credentials']) {
      assert.throws(() => add(artifact, { ...tool, [key]: 'synthetic-private' }), e =>
        e.code === 'INVALID_EVIDENCE' && !e.message.includes('synthetic-private'))
    }
    add(artifact, { ...tool, command: 'node --version' })
    assert.equal(finish(artifact).state, 'completed')
    assert.ok(!JSON.stringify(status()).includes('synthetic-private'))
    assert.equal(status().evidence[0].command, 'node --version')
    for (const fn of blocked) assert.equal(fn.mock.callCount(), 0)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

// The worker can finish successfully and report a negative test or review.
// Use separate steps so comparisons must use request revisions, not a shared
// per-step attempt counter. No clock or artificial delays are involved.
function orderFixture(t, kind) {
  const current = fixture(t, kind === 'review' ? 'high' : 'normal')
  const { first: { artifact }, add, send } = current
  if (kind === 'review') add(artifact, tool)
  const attempts = new Map()
  const role = kind === 'review' ? 'review' : 'other'
  function reserve(step) {
    const result = send('attempt.reserve', { artifact, role, step, attempt: 1 })
    attempts.set(step, result.attempt.id)
  }
  function settle(step, commandFailed = false) {
    const receipt = kind === 'tool' && commandFailed
      ? { state: 'failed', checked: '已核对测试命令退出码' } : { state: 'succeeded' }
    return send('attempt.record', {
      attemptId: attempts.get(step), workerId: 'worker-' + step, ...receipt,
    }).attempt
  }
  function submit(step, passed) {
    const record = kind === 'review' ? { kind, passed } : { ...tool, exitCode: passed ? 0 : 1 }
    return add(artifact, {
      ...record, attemptId: attempts.get(step), summary: step + (passed ? ' 通过' : ' 失败'),
    }).evidence
  }
  function submitOrStale(step, passed) {
    try {
      return submit(step, passed)
    } catch (error) {
      assert.equal(error.code, 'ATTEMPT_STALE', error.message)
    }
  }
  return { ...current, artifact, attempts, reserve, settle, submit, submitOrStale,
    evidenceKey: kind === 'review' ? 'reviewEvidenceId' : 'evidenceId' }
}

for (const kind of ['tool', 'review']) {
  for (const failed of ['A', 'B']) {
    for (const done of ['AB', 'BA']) {
      for (const recorded of ['AB', 'BA']) {
        test(`B07 · ${kind} 并行冲突 · ${failed} 失败，完成 ${done}，登记 ${recorded}`, t => {
          const { artifact, attempts, reserve, settle, submit, submitOrStale, check, status, finish, evidenceKey } =
            orderFixture(t, kind)
          reserve('A')
          reserve('B')
          for (const step of done) settle(step)
          for (const step of recorded) {
            if (step === failed) submit(step, false)
            else submitOrStale(step, true)
          }
          assert.ok(status().evidence.some(e => e.attemptId === attempts.get(failed) && e.passed === false))
          assert.equal(check().ready, false)
          assert.throws(() => finish(artifact), expected('DELIVERY_BLOCKED'))
          assert.equal(status().state, 'active')

          // This older negative result will arrive only after a fresh rerun.
          reserve('late')
          settle('late', true)
          reserve('rerun')
          settle('rerun')
          const clean = submit('rerun', true)
          assert.equal(check().ready, true)
          submitOrStale('late', false)
          const result = check()
          assert.equal(result.ready, true)
          assert.equal(result.items[0][evidenceKey], clean.id)
          assert.equal(finish(artifact).state, 'completed')
        })
      }
    }
  }

  test(`B07 · ${kind} 在两项冲突检查全部结束之前预留的补查不能解除冲突`, t => {
    const { artifact, reserve, settle, submit, submitOrStale, check, finish } = orderFixture(t, kind)
    reserve('A')
    reserve('B')
    const failed = settle('B', true)
    reserve('C')
    const positive = settle('A')
    const overlap = settle('C')
    assert.ok(failed.settledRevision <= overlap.reservedRevision)
    assert.ok(overlap.reservedRevision < positive.settledRevision)
    assert.ok(overlap.settledRevision > positive.settledRevision)
    submit('A', true)
    submit('B', false)
    submitOrStale('C', true)
    assert.equal(check().ready, false)
    assert.throws(() => finish(artifact), expected('DELIVERY_BLOCKED'))
    reserve('D')
    settle('D')
    submit('D', true)
    assert.equal(check().ready, true)
    assert.equal(finish(artifact).state, 'completed')
  })
}
