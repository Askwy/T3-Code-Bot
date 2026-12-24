import assert from 'node:assert/strict'
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { compareDeployment, withVerifiedCutover } from '../src/deployment.mjs'
import { learn } from '../src/memory.mjs'
import { identify } from '../src/projects.mjs'
import { change, start } from '../src/queue.mjs'
import { openStore } from '../src/store.mjs'
import { prepareTaskHome } from '../src/task-migration.mjs'
import { installTaskSchema } from '../src/task-store.mjs'

const file = home => path.join(home, 'state.sqlite')
const bytes = home => readdirSync(home).sort().map(name => [name, readFileSync(path.join(home, name))])
const safe = result => assert.doesNotMatch(JSON.stringify(result), /PRIVATE|[0-9a-f]{48}|state\.sqlite/)
const bad = (f, code) => assert.throws(f, e => {
  assert.equal(e.code, 'DEPLOYMENT_' + code)
  assert.match(e.message, /\p{Script=Han}/u)
  safe([e.message, e])
  return true
})

function temporary(t) {
  const parent = realpathSync.native(tmpdir())
  const root = mkdtempSync(path.join(parent, 'bot-deployment-PRIVATE-'))
  const before = lstatSync(root, { bigint: true })
  t.after(() => {
    assert.equal(realpathSync.native(root), root)
    assert.equal(path.dirname(root), parent)
    const after = lstatSync(root, { bigint: true })
    assert.ok(after.isDirectory() && after.dev === before.dev && after.ino === before.ino)
    rmSync(root, { recursive: true, maxRetries: 3 })
  })
  return { root, from: path.join(root, 'PRIVATE-版本三 #'), to: path.join(root, 'PRIVATE-版本四 %') }
}

function update(home, sql) {
  const db = new DatabaseSync(file(home), { timeout: 0 })
  try { db.exec(sql) } finally { db.close() }
}

function populate(db, root) {
  const project = identify(db, { root, identity: 'PRIVATE-id', repository: null }).tag
  const first = start(db, project, 'one', { goal: 'PRIVATE-任务' }, [root])
  const held = change(db, project, 'one', first.id, 'hold', { reason: 'PRIVATE-待答' })
  change(db, project, 'two', first.id, 'takeover', { revision: held.revision, checked: '已确认', stopped: true })
  change(db, project, 'two', first.id, 'resume', { checked: '已确认' })
  change(db, project, 'two', first.id, 'finish', { stopped: true, result: 'PRIVATE-交付', verified: ['验证'] })
  learn(db, project, { title: 'PRIVATE-经验', tags: ['样例'], conditions: '升级', practice: '保留证据',
    evidence: 'PRIVATE-证据', source: 'PRIVATE-来源' })
  db.prepare('INSERT INTO managed_trees VALUES (?,?)').run(root, root)
  db.prepare('INSERT INTO tree_exclusions VALUES (?,?,?)').run(root, root + '/old', 'PRIVATE-例外')
  // This value cannot be represented as a JavaScript Number.
  db.exec("UPDATE sqlite_sequence SET seq=9007199254740993 WHERE name='requests'")
  return project
}

async function pair(t) {
  const data = temporary(t)
  const db = openStore(data.from)
  try { data.project = populate(db, data.root) } finally { db.close() }
  const migration = await prepareTaskHome(data.to, { from: data.from, install: installTaskSchema })
  return { ...data, counts: migration.counts }
}

function both(from, to, code) {
  let called = false
  bad(() => compareDeployment(from, to), code)
  bad(() => withVerifiedCutover(from, to, () => { called = true }), code)
  assert.equal(called, false)
}

test('部署 · 只读比对九张原表、转交记录及高水位，报告只含统计且未建旁文件', async t => {
  const { from, to, counts } = await pair(t)
  const before = [bytes(from), bytes(to)]
  const result = compareDeployment(from, to)
  assert.deepEqual(result, { ok: true, sourceVersion: 3, targetVersion: 4, counts, unfinished: 0 })
  assert.equal(Object.keys(counts).length, 9)
  assert.equal(counts.requests, 1)
  assert.ok(counts.transfers && counts.activity && counts.lesson_events)
  safe(result)
  assert.deepEqual([bytes(from), bytes(to)], before)
  let attempts = 0
  assert.deepEqual(withVerifiedCutover(from, to, () => { attempts++ }), result)
  assert.equal(attempts, 1)
  assert.deepEqual([bytes(from), bytes(to)], before)
})

test('部署 · 每张历史表即使行数相同也逐值核对，序列差一及应用编号变化均拒绝', async t => {
  const { from, to, root } = await pair(t)
  const backup = path.join(root, 'pristine')
  copyFileSync(file(to), backup)
  for (const sql of [
    "UPDATE projects SET overview='PRIVATE-更正'", "UPDATE locations SET repository='PRIVATE-其他仓库'",
    "UPDATE requests SET goal=goal || char(0) || 'PRIVATE-隐藏'", "UPDATE transfers SET reason='PRIVATE-其他原因'",
    "UPDATE activity SET label='PRIVATE-已变化'", "UPDATE lessons SET practice='PRIVATE-已变化'",
    "UPDATE lesson_events SET details='PRIVATE-已变化'", "UPDATE managed_trees SET root='PRIVATE-其他地址'",
    "UPDATE tree_exclusions SET root='PRIVATE-其他例外'", "UPDATE sqlite_sequence SET seq=9007199254740992",
    'PRAGMA application_id=1492', 'DELETE FROM tree_exclusions',
    "INSERT INTO bot_requests SELECT id,'PRIVATE-user','PRIVATE-root','[]','[]','today' FROM requests",
  ]) {
    update(to, sql)
    both(from, to, 'MISMATCH')
    copyFileSync(backup, file(to))
  }
})

test('部署 · 相同的未结状态允许只读计数，激活时任一库存在待办即拒绝', async t => {
  const { from, to } = await pair(t)
  for (const state of ['active', 'queued', 'waiting']) {
    update(from, "UPDATE requests SET state='" + state + "'")
    bad(() => withVerifiedCutover(from, to, () => {}), 'ACTIVE')
    update(to, "UPDATE requests SET state='" + state + "'")
    assert.equal(compareDeployment(from, to).unfinished, 1)
    bad(() => withVerifiedCutover(from, to, () => {}), 'ACTIVE')
  }
  update(from, "UPDATE requests SET state='completed'")
  bad(() => withVerifiedCutover(from, to, () => {}), 'ACTIVE')
})

test('部署 · 回调只在双库已锁时执行，任一侧的既有写锁都阻止切换', async t => {
  const { from, to } = await pair(t)
  for (const home of [from, to]) {
    const writer = new DatabaseSync(file(home), { timeout: 0 })
    try {
      writer.exec("BEGIN IMMEDIATE; UPDATE projects SET overview='PRIVATE-未提交'")
      assert.equal(compareDeployment(from, to).ok, true)
      let called = false
      bad(() => withVerifiedCutover(from, to, () => { called = true }), 'BUSY')
      assert.equal(called, false)
      writer.exec('ROLLBACK')
    } finally { writer.close() }
  }
  const errors = []
  withVerifiedCutover(from, to, () => {
    for (const home of [from, to]) {
      try { update(home, 'BEGIN IMMEDIATE; ROLLBACK') } catch (error) { errors.push(error.errcode & 255) }
    }
  })
  assert.deepEqual(errors, [5, 5])
  for (const home of [from, to]) update(home, 'BEGIN IMMEDIATE; ROLLBACK')
})

test('部署 · 同步入口报错、明确失败和异步回调均不会遗留锁或暴露原文', async t => {
  const { from, to } = await pair(t)
  let entered = false
  for (const fn of [null, () => { throw new Error('PRIVATE-启动器异常') }, () => false,
    async () => { entered = true }, function* () { entered = true }, () => Promise.resolve(false)]) {
    bad(() => withVerifiedCutover(from, to, fn), 'ACTIVATION_FAILED')
    for (const home of [from, to]) update(home, 'BEGIN IMMEDIATE; ROLLBACK')
  }
  assert.equal(entered, false)
  assert.equal(compareDeployment(from, to).ok, true)
})

test('部署 · 只读比对采纳在线 WAL 最新提交，遗留 WAL 无 SHM 时也不改动来源', async t => {
  const { root, from, to } = temporary(t)
  const live = path.join(root, 'PRIVATE-在线')
  const db = openStore(live)
  try {
    populate(db, root)
    await prepareTaskHome(to, { from: live, install: installTaskSchema })
    mkdirSync(from)
    for (const suffix of ['', '-wal']) copyFileSync(file(live) + suffix, file(from) + suffix)
    assert.ok(!existsSync(file(from) + '-shm'))
    const before = [bytes(from), bytes(to), bytes(live)]
    assert.equal(compareDeployment(from, to).ok, true)
    assert.equal(compareDeployment(live, to).ok, true)
    assert.deepEqual([bytes(from), bytes(to), bytes(live)], before)
    const current = new DatabaseSync(file(to))
    try {
      current.exec("UPDATE projects SET overview='PRIVATE-WAL'")
      const changed = [bytes(to), bytes(live)]
      bad(() => compareDeployment(live, to), 'MISMATCH')
      assert.deepEqual([bytes(to), bytes(live)], changed)
      db.exec("UPDATE projects SET overview='PRIVATE-WAL'")
      assert.equal(compareDeployment(live, to).ok, true)
      assert.equal(withVerifiedCutover(live, to, () => {}).ok, true)
    } finally { current.close() }
  } finally { db.close() }
})

test('部署 · 拒绝版本错误、额外对象、外键损坏和索引缺失，不调用切换', async t => {
  const { from, to, root } = await pair(t)
  const backup = path.join(root, 'source')
  copyFileSync(file(to), backup)
  both(to, from, 'VERSION')
  for (const sql of ['CREATE TABLE unexpected(x)', 'DROP INDEX requests_history',
    "PRAGMA foreign_keys=OFF;UPDATE locations SET project='PRIVATE-orphan'"]) {
    update(to, sql)
    both(from, to, 'INVALID')
    copyFileSync(backup, file(to))
  }
  update(from, 'PRAGMA user_version=2')
  both(from, to, 'VERSION')
})

test('部署 · WAL 头或最新提交损坏时禁止把过期主文件视作一致，保留原日志', async t => {
  const { from, to, root } = await pair(t)
  const copy = path.join(root, 'copy.sqlite')
  copyFileSync(file(from), copy)
  let wal
  const writer = new DatabaseSync(copy)
  try {
    writer.exec("UPDATE projects SET overview='PRIVATE-latest'")
    wal = readFileSync(copy + '-wal')
  } finally { writer.close() }
  assert.ok(wal.length > 32)
  const damaged = Buffer.from(wal)
  damaged[damaged.length - 1] ^= 1
  const log = file(from) + '-wal'
  for (const content of [Buffer.alloc(32, 1), wal.subarray(0, -1), damaged]) {
    writeFileSync(log, content)
    const before = [bytes(from), bytes(to)]
    both(from, to, 'BUSY')
    assert.deepEqual([bytes(from), bytes(to)], before)
  }
  writeFileSync(log, wal)
  both(from, to, 'MISMATCH')
  assert.deepEqual(readFileSync(log), wal)
})

test('部署 · 回收使用的 WAL 保留上代旧帧时，按当前有效快照比对', async t => {
  const { from, to, root } = temporary(t)
  const db = openStore(from)
  try {
    populate(db, root)
    const { log } = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()
    assert.ok(log > 1)
    const fileName = file(from) + '-wal'
    const prior = readFileSync(fileName)
    db.exec("UPDATE projects SET overview='PRIVATE-新代'")
    const current = readFileSync(fileName)
    assert.equal(current.length, prior.length)
    assert.notDeepEqual(current.subarray(16, 24), prior.subarray(16, 24))
    await prepareTaskHome(to, { from, install: installTaskSchema })
    assert.equal(compareDeployment(from, to).ok, true)
    assert.equal(withVerifiedCutover(from, to, () => {}).ok, true)
  } finally { db.close() }
})

test('部署 · 拒绝重叠、目录别名、主文件或旁文件的硬链接和异常事务日志', async t => {
  const { from, to, root } = await pair(t)
  both(from, from, 'UNSAFE')
  both(from, path.join(from, 'nested'), 'UNSAFE')
  both(from, ':memory:', 'UNSAFE')
  const alias = path.join(root, 'PRIVATE-alias')
  symlinkSync(from, alias, process.platform === 'win32' ? 'junction' : 'dir')
  try { both(alias, to, 'UNSAFE') } finally { unlinkSync(alias) }
  const other = path.join(root, 'PRIVATE-other')
  linkSync(file(from), other)
  both(from, to, 'UNSAFE')
  unlinkSync(other)
  writeFileSync(other, 'PRIVATE-data')
  for (const suffix of ['-wal', '-shm', '-journal']) {
    linkSync(other, file(to) + suffix)
    both(from, to, 'UNSAFE')
    unlinkSync(file(to) + suffix)
  }
  writeFileSync(file(from) + '-journal', 'PRIVATE-test')
  both(from, to, 'BUSY')
})

test('部署 · 文件在检查和加锁之间被相同内容替换，也必须拒绝激活', async t => {
  const { from, to, root } = await pair(t)
  const copy = path.join(root, 'replacement')
  copyFileSync(file(from), copy)
  const prepare = DatabaseSync.prototype.prepare
  let replaced = false, called = false
  const hook = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...args) {
    if (!replaced && sql.startsWith('ATTACH DATABASE')) {
      replaced = true
      renameSync(copy, file(from))
    }
    return prepare.call(this, sql, ...args)
  })
  try { bad(() => withVerifiedCutover(from, to, () => { called = true }), 'BUSY') }
  finally { hook.mock.restore() }
  assert.equal(replaced, true)
  assert.equal(called, false)
  assert.equal(compareDeployment(from, to).ok, true)
})
