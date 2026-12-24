import { mkdirSync, mkdtempSync, realpathSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import test from 'node:test'
import { identify } from '../src/projects.mjs'
import { openStore, write } from '../src/store.mjs'
import { installTaskSchema, fingerprint } from '../src/task-store.mjs'
import { runTask } from '../src/tasks.mjs'

const root = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)))
const site = identity => ({ root, identity, repository: null })
const context = identity => ({ site: site(identity), owner: 'current', userId: 'local' })
const create = {
  v: 1, op: 'request.start', operationId: 'enroll',
  input: { goal: '核对项目绑定', paths: ['package.json'], criteria: ['检查'] },
}
function fixture(t) {
  const db = openStore(':memory:')
  t.after(() => db.close())
  write(db, () => {
    installTaskSchema(db)
    db.exec('PRAGMA user_version=4')
  })
  return db
}

test('已绑定项目拒绝错身份和普通终端的登记，不留下无法释放的写入权', t => {
  const db = fixture(t)
  const project = identify(db, site('t3-one')).tag
  for (const who of [null, 't3-two']) {
    assert.throws(() => runTask(db, context(who), create))
    assert.equal(db.prepare('SELECT count(*) AS n FROM requests').get().n, 0)
  }
  const first = runTask(db, context('t3-one'), create)
  assert.equal(first.state, 'active')
  const user = { project, root, owner: 'current', userId: 'local' }
  const query = { v: 1, requestId: first.requestId, op: 'request.status' }
  assert.equal(runTask(db, user, query).mine, true)
  const end = runTask(db, user, { ...query, op: 'request.cancel', operationId: 'cancel',
    expectedRevision: first.revision, input: { reason: '验收结束', stopped: true } })
  assert.equal(end.state, 'cancelled')
})

test('错误的首次登记回滚项目、位置、身份、需求和回执', t => {
  const db = fixture(t)
  const bad = { ...create, input: { ...create.input, paths: ['../outside'] } }
  assert.throws(() => runTask(db, context('new'), bad))
  for (const name of ['projects', 'locations', 'requests', 'bot_requests', 'bot_operations']) {
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + name).get().n, 0)
  }
  const { tag } = identify(db, site(null))
  assert.throws(() => runTask(db, context('new'), bad))
  assert.equal(db.prepare('SELECT identity FROM projects WHERE tag=?').get(tag).identity, null)
  assert.equal(runTask(db, context(null), create).state, 'active')
})

test('宿主项目曾登记在另一目录，不能隐式接入目标目录已有的其他项目标签', t => {
  const db = fixture(t)
  identify(db, { ...site('t3-one'), root: root + '-another' })
  identify(db, site('t3-two'))
  assert.throws(() => runTask(db, context('t3-one'), create), { code: 'PROJECT_MISMATCH' })
  assert.equal(db.prepare('SELECT count(*) AS n FROM requests').get().n, 0)
})

test('登记后未写完回执时回滚全部内容，再投递一次即可正常登记', t => {
  const db = fixture(t)
  db.exec(`CREATE TRIGGER stop_receipt BEFORE INSERT ON bot_operations
    BEGIN SELECT RAISE(ABORT, 'injected failure'); END`)
  assert.throws(() => runTask(db, context(null), create), /injected failure/)
  assert.equal(db.prepare('SELECT count(*) AS n FROM activity').get().n, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM projects').get().n, 0)
  db.exec('DROP TRIGGER stop_receipt')
  const saved = runTask(db, context(null), create)
  assert.equal(saved.reused, false)
  assert.equal(runTask(db, context(null), create).reused, true)
})

test('登记时文件尚未创建，恢复时文件变成目录，仍可定位和核实未结操作', t => {
  const db = fixture(t)
  const parent = realpathSync.native(tmpdir())
  const dir = mkdtempSync(path.join(parent, 'bot-unreadable-'))
  const file = path.join(dir, 'result')
  t.after(() => {
    assert.equal(realpathSync.native(dir), dir)
    assert.equal(path.dirname(dir), parent)
    assert.equal(realpathSync.native(file), file)
    rmdirSync(file)
    rmdirSync(dir)
  })
  const tag = identify(db, { root: dir, identity: null, repository: null }).tag
  const ctx = { root: dir, project: tag, owner: 'user', userId: 'local' }
  const first = runTask(db, ctx, { ...create, input: { ...create.input, paths: ['result'] } })
  const key = { v: 1, requestId: first.requestId }
  const reserved = runTask(db, ctx, { ...key, op: 'attempt.reserve', expectedRevision: first.revision,
    operationId: 'reserve', input: { step: 'build', attempt: 1, artifact: first.artifact } })
  mkdirSync(file)
  const info = runTask(db, ctx, { ...key, op: 'request.status' })
  assert.equal(info.artifact, null)
  assert.equal(info.artifactError, 'INVALID_ARTIFACT_PATH')
  assert.equal(info.recovery[0].attemptId, reserved.attempt.id)
  assert.equal(info.recovery[0].mayDispatch, false)
  const stopped = runTask(db, ctx, { ...key, op: 'attempt.record', expectedRevision: info.revision,
    operationId: 'stop', input: { attemptId: reserved.attempt.id, state: 'not_sent', checked: '未提交到宿主' } })
  assert.equal(runTask(db, ctx, { ...key, op: 'request.cancel', expectedRevision: stopped.revision,
    operationId: 'cancel', input: { reason: '保留现场', stopped: true } }).state, 'cancelled')
})

test('操作摘要不依赖 JSON 字段顺序，避免非 JSON 值和危险字段造成歧义', () => {
  assert.equal(fingerprint({ a: 1, b: { c: true, d: 0 } }), fingerprint({ b: { d: 0, c: true }, a: 1 }))
  assert.notEqual(fingerprint({ a: 1 }), fingerprint({ a: '1' }))
  for (const value of [NaN, Infinity, undefined, JSON.parse('{"__proto__":1}'), { a: undefined },
    Array.from({ length: 14 }).reduce(prev => [prev], null)]) {
    assert.throws(() => fingerprint(value), { code: 'INVALID_REQUEST' })
  }
})
