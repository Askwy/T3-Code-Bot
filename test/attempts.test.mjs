import test from 'node:test'
import assert from 'node:assert/strict'
import { openStore, write } from '../src/store.mjs'
import { attemptsFor, installAttempts, recordAttempt, reserveAttempt } from '../src/attempts.mjs'

const first = { step: 'build', attempt: 1, artifact: 'A' }
const model = { instanceId: 'test-one', model: 'worker', options: { strict: false, effort: 'high' } }
const checked = '已核对宿主记录与工作目录'

function setup(t) {
  const db = openStore(':memory:')
  t.after(() => db.close())
  write(db, () => {
    installAttempts(db)
    db.exec(`INSERT INTO projects(tag,root,created) VALUES ('p','app','now');
      INSERT INTO requests(id,project,owner,goal,roots,state,risk,created,updated)
      VALUES ('req','p','main','用例','[]','active','normal','now','now'),
             ('other','p','other','另一个用例','[]','queued','normal','now','now');`)
  })
  const row = { id: 'req', owner: 'main', revision: 1 }
  return {
    db, row, all: () => attemptsFor(db, row.id),
    reserve: (input = first) => write(db, () => reserveAttempt(db, row, input)),
    record: (attemptId, state, data) => write(db, () => recordAttempt(db, row, { attemptId, state, ...data })),
  }
}

test('B01 · 同一步骤重复预留只授权一次，参数顺序不影响幂等性', t => {
  const { reserve, record, all } = setup(t)
  const saved = reserve({ ...first, requested: model })
  assert.equal(saved.state, 'reserved')
  assert.equal(saved.mayDispatch, true)
  assert.equal(saved.reused, false)
  assert.equal(saved.actual, null)
  const reordered = { ...model, options: { effort: 'high', strict: false } }
  for (let i = 0; i < 10; i++) {
    const replay = reserve({ ...first, requested: reordered, channel: 'local', role: 'other' })
    assert.equal(replay.id, saved.id)
    assert.equal(replay.mayDispatch, false)
    assert.equal(replay.reused, true)
  }
  for (const patch of [{ role: 'review' }, { channel: 't3' }, { artifact: 'B' }, { requested: { ...model, options: {} } }]) {
    assert.throws(() => reserve({ ...first, requested: model, ...patch }), { code: 'ATTEMPT_CONFLICT' })
  }
  const update = record(saved.id, 'running', { workerId: 'worker', actual: { ...model, model: 'real' } })
  assert.equal(update.revision, 2)
  assert.equal(update.mayDispatch, false)
  assert.equal(update.requested.model, 'worker')
  assert.equal(update.actual.model, 'real')
  assert.equal(reserve({ ...first, requested: model }).state, 'running')
  assert.equal(all().length, 1)
})

test('跨步骤完成顺序以需求版本为准，预留和回执重放均不改变版本', t => {
  const { reserve, record, all, row } = setup(t)
  row.revision = 10
  const a = reserve()
  assert.equal(a.reservedRevision, 10)
  assert.equal(a.settledRevision, null)
  row.revision = 12
  const b = reserve({ ...first, step: 'parallel' })
  row.revision = 13
  assert.equal(record(a.id, 'running', { workerId: 'a' }).settledRevision, null)
  row.revision = 14
  assert.equal(record(a.id, 'unknown').settledRevision, null)
  row.revision = 15
  assert.equal(record(b.id, 'failed', { checked }).settledRevision, 16)
  row.revision = 17
  assert.equal(record(a.id, 'succeeded', { checked }).settledRevision, 18)
  row.revision = 23
  assert.equal(reserve().reservedRevision, 10)
  assert.equal(record(a.id, 'succeeded', { checked }).settledRevision, 18)
  assert.equal(record(b.id, 'failed', { checked }).settledRevision, 16)
  assert.deepEqual(all().map(x => [x.reservedRevision, x.settledRevision]), [[10, 18], [12, 16]])
})

test('B04 · 发出后丢失回执，未核实前不能重派或标为成功', t => {
  const { reserve, record, all } = setup(t)
  const original = reserve()
  const second = { ...first, attempt: 2 }
  assert.throws(() => reserve(second), { code: 'ATTEMPT_PENDING' })
  record(original.id, 'unknown', { checked: '上次断线', summary: '没有回执' })
  assert.equal(reserve().mayDispatch, false)
  assert.throws(() => reserve(second), { code: 'EFFECT_UNKNOWN' })
  for (const state of ['running', 'succeeded', 'stopped', 'failed', 'not_sent']) {
    assert.throws(() => record(original.id, state, { workerId: 'w' }), { code: 'ATTEMPT_CHECK_REQUIRED' })
  }
  assert.equal(all()[0].state, 'unknown')
  const completed = record(original.id, 'succeeded', { workerId: 'w', checked })
  assert.equal(completed.summary, null)
  assert.equal(completed.checked, checked)
  assert.equal(completed.revision, 3)
  assert.equal(record(original.id, 'succeeded', { workerId: 'w' }).reused, true)
  assert.equal(all()[0].revision, 3)
})

test('派工身份和绑定的实际模型不可替换，保留原任务、执行者及布尔选项', t => {
  const { reserve, record, all } = setup(t)
  const { id } = reserve({ ...first, channel: 't3' })
  assert.throws(() => record(id, 'running'), { code: 'INVALID_ATTEMPT' })
  assert.throws(() => record(id, 'running', { workerId: 'w' }), { code: 'INVALID_ATTEMPT' })
  record(id, 'running', { taskId: 'work' })
  assert.throws(() => record(id, 'succeeded'), { code: 'INVALID_ATTEMPT' })
  record(id, 'running', { workerId: 'w', actual: model })
  for (const patch of [{ workerId: 'other' }, { taskId: 'other' }, { actual: { ...model, options: {} } }]) {
    assert.throws(() => record(id, 'succeeded', patch), { code: 'ATTEMPT_IDENTITY' })
  }
  record(id, 'unknown')
  assert.throws(() => record(id, 'not_sent', { checked }), { code: 'ATTEMPT_TRANSITION' })
  record(id, 'running', { checked })
  const result = record(id, 'succeeded')
  assert.equal(result.workerId, 'w')
  assert.equal(result.taskId, 'work')
  assert.deepEqual(result.actual, model)
  assert.equal(result.requested, null)
  const second = reserve({ ...first, attempt: 2, channel: 'native' })
  assert.throws(() => record(second.id, 'running', { taskId: 'work' }), { code: 'ATTEMPT_IDENTITY' })
  assert.equal(all()[1].state, 'reserved')
})

test('执行代次连续，终态不可改写，旧代回执不污染新代或其他步骤', t => {
  const { db, row, reserve, record, all } = setup(t)
  assert.throws(() => reserve({ ...first, attempt: 2 }), { code: 'ATTEMPT_SEQUENCE' })
  const build = reserve()
  const review = reserve({ ...first, step: 'review', role: 'review' })
  record(build.id, 'not_sent', { checked })
  assert.throws(() => reserve({ ...first, attempt: 3 }), { code: 'ATTEMPT_SEQUENCE' })
  assert.throws(() => reserve({ ...first, attempt: 2, role: 'review' }), { code: 'ATTEMPT_CONFLICT' })
  const retry = reserve({ ...first, attempt: 2, artifact: 'B' })
  record(retry.id, 'failed', { checked, summary: '已失败且停止' })
  const next = reserve({ ...first, attempt: 3, artifact: 'C' })
  const before = all()
  assert.deepEqual(before.map(item => item.id), [build.id, review.id, retry.id, next.id])
  assert.equal(reserve().mayDispatch, false)
  assert.throws(() => record(build.id, 'succeeded', { workerId: 'w' }), { code: 'ATTEMPT_CLOSED' })
  assert.throws(() => record(retry.id, 'failed', { checked: '替换旧结果' }), { code: 'ATTEMPT_CLOSED' })
  assert.throws(() => record('missing', 'unknown'), { code: 'ATTEMPT_NOT_FOUND' })
  assert.throws(() => write(db, () => recordAttempt(db, { ...row, id: 'other' },
    { attemptId: next.id, state: 'unknown' })), { code: 'ATTEMPT_NOT_FOUND' })
  assert.deepEqual(attemptsFor(db, 'other'), [])
  assert.deepEqual(all(), before)
})

test('B06 · 移交后不能冒认原主控的结果，主控换回旧名字也仍需现场核实', t => {
  const { db, row, reserve, record } = setup(t)
  const begun = reserve()
  const lost = reserve({ ...first, step: 'pending' })
  record(begun.id, 'running', { taskId: 't' })
  record(lost.id, 'unknown')
  row.owner = 'new'
  assert.throws(() => record(begun.id, 'succeeded', { workerId: 'w', checked }), { code: 'ATTEMPT_OWNER_CHANGED' })
  assert.throws(() => record(begun.id, 'not_sent', { checked }), { code: 'ATTEMPT_TRANSITION' })
  assert.throws(() => record(begun.id, 'stopped'), { code: 'ATTEMPT_CHECK_REQUIRED' })
  assert.equal(record(begun.id, 'stopped', { checked }).owner, 'main')
  db.exec(`INSERT INTO transfers VALUES ('req',1,'main','new','check','now'),('req',2,'new','main','check','now')`)
  row.owner = 'main'
  row.revision = 3
  assert.throws(() => record(lost.id, 'succeeded', { workerId: 'w', checked }), { code: 'ATTEMPT_OWNER_CHANGED' })
  record(lost.id, 'not_sent', { checked })
  const newRun = reserve({ ...first, attempt: 2 })
  assert.equal(record(newRun.id, 'succeeded', { workerId: 'w' }).state, 'succeeded')
})

test('不保存额外字段、控制字符、空白标识、非法代次或格式错误的模型', t => {
  const { reserve, record, all } = setup(t)
  const secret = 'do-not-print'
  for (const patch of [{ attempt: true }, { attempt: 0 }, { attempt: 1.1 }, { attempt: '1' },
    { attempt: Number.MAX_SAFE_INTEGER + 1 }, { step: ' x' }, { step: 'x\nx' }, { artifact: ' ' },
    { step: '\ud800' }, { requested: { ...model, options: { 'api_key': secret } } },
    { requested: { ...model, options: { 'accessToken': secret } } },
    { channel: null }, { role: 'execute' }, { requested: { ...model, token: secret } },
    { requested: { instanceId: 'x' } }, { requested: { ...model, options: [] } },
    { requested: { ...model, options: { foo: 1 } } }, { command: secret }]) {
    assert.throws(() => reserve({ ...first, ...patch }),
      error => error.code === 'INVALID_ATTEMPT' && !error.message.includes(secret))
  }
  assert.equal(all().length, 0)
  const run = reserve()
  for (const patch of [{ workerId: '' }, { workerId: null }, { taskId: 'x\u0000' }, { checked: false },
    { checked: '  ' }, { summary: 12 }, { unknownField: true }, { actual: { ...model, model: '' } }]) {
    assert.throws(() => record(run.id, 'unknown', patch), { code: 'INVALID_ATTEMPT' })
  }
  assert.throws(() => record(run.id, 'reserved'), { code: 'INVALID_ATTEMPT' })
  assert.equal(all()[0].revision, 1)
})

test('预留和回执都随调用方事务回滚，需求与数据库版本保持原值', t => {
  const { db, row, reserve, all } = setup(t)
  const initial = db.prepare('SELECT * FROM requests WHERE id=?').get(row.id)
  const version = db.prepare('PRAGMA user_version').get()
  assert.throws(() => write(db, () => {
    reserveAttempt(db, row, first)
    throw new Error('回滚')
  }), /回滚/)
  assert.deepEqual(all(), [])
  const run = reserve()
  assert.throws(() => write(db, () => {
    recordAttempt(db, row, { attemptId: run.id, state: 'unknown' })
    throw new Error('回滚')
  }), /回滚/)
  assert.equal(all()[0].state, 'reserved')
  assert.deepEqual(db.prepare('SELECT * FROM requests WHERE id=?').get(row.id), initial)
  assert.deepEqual(db.prepare('PRAGMA user_version').get(), version)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('所有状态与回执组合只走允许的路径，终态除原样重放外一律拒绝', t => {
  const { reserve, record } = setup(t)
  const receipts = {
    running: { workerId: 'w', checked },
    unknown: {},
    succeeded: { workerId: 'w', checked },
    failed: { checked },
    stopped: { checked },
    not_sent: { checked },
  }
  for (const from of ['reserved', ...Object.keys(receipts)]) {
    for (const [to, receipt] of Object.entries(receipts)) {
      const run = reserve({ ...first, step: from + '-' + to })
      if (from !== 'reserved') record(run.id, from, receipts[from])
      const update = () => record(run.id, to, receipt)
      if (from === 'running' && to === 'not_sent') {
        assert.throws(update, { code: 'ATTEMPT_TRANSITION' })
      } else if (from === to) {
        assert.equal(update().reused, true)
      } else if (['reserved', 'running', 'unknown'].includes(from)) {
        const result = update()
        assert.equal(result.state, to)
        assert.equal(result.settledRevision, ['running', 'unknown'].includes(to) ? null : 2)
        assert.equal(result.mayDispatch, false)
      } else {
        assert.throws(update, { code: 'ATTEMPT_CLOSED' })
      }
    }
  }
})
