import assert from 'node:assert/strict'
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { learn, updateLesson } from '../src/memory.mjs'
import { identify } from '../src/projects.mjs'
import { change, start } from '../src/queue.mjs'
import { openStore } from '../src/store.mjs'
import { prepareTaskHome } from '../src/task-migration.mjs'

function temporary(t) {
  const parent = realpathSync.native(os.tmpdir())
  const root = mkdtempSync(path.join(parent, 'bot-task-migration-'))
  const initial = lstatSync(root, { bigint: true })
  t.after(() => {
    const real = realpathSync.native(root)
    assert.equal(path.dirname(real), parent)
    assert.equal(real, root)
    const current = lstatSync(root, { bigint: true })
    assert.ok(current.isDirectory() && !current.isSymbolicLink())
    assert.equal(current.dev, initial.dev)
    assert.equal(current.ino, initial.ino)
    rmSync(real, { recursive: true, maxRetries: 3 })
  })
  return { root, from: path.join(root, 'PRIVATE-旧库'), home: path.join(root, 'PRIVATE-新库') }
}

const file = home => path.join(home, 'state.sqlite')
const version = db => db.prepare('PRAGMA user_version').get().user_version

function install(db) {
  assert.equal(db.isTransaction, true)
  assert.equal(version(db), 3)
  db.exec('CREATE TABLE fake_tasks (id TEXT PRIMARY KEY, request TEXT REFERENCES requests(id)) STRICT')
}

function inspect(home, check) {
  const db = new DatabaseSync(file(home), { readOnly: true })
  try {
    assert.equal(version(db), 4)
    assert.equal(db.prepare('SELECT count(*) AS n FROM fake_tasks').get().n, 0)
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    check?.(db)
  } finally {
    db.close()
  }
}

function rejects(promise, code) {
  return assert.rejects(promise, error => {
    assert.equal(error.code, code)
    assert.match(error.message, /[\u4e00-\u9fff]/u)
    assert.doesNotMatch(error.message + JSON.stringify(error), /PRIVATE-/)
    return true
  })
}

function populate(db, root) {
  db.exec('PRAGMA wal_autocheckpoint=0')
  const a = path.join(root, 'a')
  const b = path.join(root, 'b')
  const first = identify(db, { root: a, identity: 'PRIVATE-a', repository: null }).tag
  const second = identify(db, { root: b, identity: 'PRIVATE-b', repository: null }).tag
  const history = start(db, first, 'owner', { goal: 'PRIVATE-已交付' }, [a])
  change(db, first, 'owner', history.id, 'finish', { stopped: true, result: '已交付', verified: ['证据'] })
  const active = start(db, first, 'owner', { goal: 'PRIVATE-处理中' }, [a])
  change(db, first, 'owner', active.id, 'report', { stage: '检查', agents: [] })
  start(db, first, 'another', { goal: '排队中' }, [a])
  const item = start(db, second, 'old', { goal: '等待' }, [b])
  const held = change(db, second, 'old', item.id, 'hold', { reason: '等待确认' })
  change(db, second, 'new', item.id, 'takeover', { stopped: true, checked: '已核实', revision: held.revision })
  const lesson = learn(db, second, { title: '经验', tags: ['迁移'], conditions: '跨版本', practice: '保留原库',
    evidence: 'PRIVATE-证据', source: '原案例' })
  updateLesson(db, second, lesson.id, 'assess', { revision: lesson.revision, source: '新案例',
    useful: true, qualityHeld: true, outcome: '成功', rework: '无', missed: '无' })
  db.prepare('INSERT INTO managed_trees VALUES (?,?)').run(root, root)
  db.prepare('INSERT INTO tree_exclusions VALUES (?,?,?)').run(root, a, a)
}

function records(db) {
  const tables = ['projects', 'locations', 'requests', 'transfers', 'activity', 'lessons', 'lesson_events',
    'managed_trees', 'tree_exclusions', 'sqlite_sequence']
  return Object.fromEntries(tables.map(name => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]))
}

test('显式初始化新目录，先在事务中建表，再发布完整 v4 库', async t => {
  const { root, home } = temporary(t)
  const target = path.join(home, '新目录')
  const result = await prepareTaskHome(target, { install })
  assert.equal(result.schema, 4)
  assert.equal(result.migrated, false)
  assert.equal(result.counts.requests, 0)
  assert.deepEqual(readdirSync(root), [path.basename(home)])
  assert.deepEqual(readdirSync(target), ['state.sqlite'])
  inspect(target)
})

test('未显式给出有效路径时拒绝操作，不读取默认数据目录', async t => {
  const { root, home } = temporary(t)
  for (const invalid of [undefined, null, '', '  ', ':memory:', home + '\0']) {
    await rejects(prepareTaskHome(invalid, { install }), 'INVALID_TASK_HOME')
  }
  for (const invalid of [null, '', '  ', ':memory:', home + '\0']) {
    await rejects(prepareTaskHome(home, { from: invalid, install }), 'INVALID_TASK_SOURCE')
  }
  if (process.platform === 'win32') {
    for (const name of ['aux', 'new.', 'new ', 'new:stream']) {
      await rejects(prepareTaskHome(path.join(root, name), { install }), 'TASK_HOME_UNSAFE')
    }
  }
  assert.deepEqual(readdirSync(root), [])
})

test('在线 v3 迁移包括 WAL，保留活动、等待、排队、经验及全部历史，不复制未提交写入', async t => {
  const { root, from, home } = temporary(t)
  const source = openStore(from)
  try {
    populate(source, root)
    const before = records(source)
    assert.deepEqual(before.requests.map(row => row.state), ['completed', 'active', 'queued', 'waiting'])
    assert.ok(before.activity.some(row => row.report))
    const main = readFileSync(file(from))
    const wal = readFileSync(file(from) + '-wal')
    assert.ok(wal.length > 0)
    source.exec("BEGIN IMMEDIATE; UPDATE projects SET overview='PRIVATE-未提交'")
    const result = await prepareTaskHome(home, { from, install })
    assert.equal(result.schema, 4)
    assert.equal(result.migrated, true)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE-/)
    for (const [name, count] of Object.entries(result.counts)) assert.equal(count, before[name].length)
    inspect(home, db => assert.deepEqual(records(db), before))
    assert.equal(version(source), 3)
    assert.deepEqual(readFileSync(file(from)), main)
    assert.deepEqual(readFileSync(file(from) + '-wal'), wal)
    source.exec('ROLLBACK')
    assert.deepEqual(records(source), before)
  } finally {
    source.close()
  }
})

test('在线备份期间源库继续提交，新库与校验清单使用同一个读快照', async t => {
  const { root, from, home } = temporary(t)
  const source = openStore(from)
  try {
    populate(source, root)
    source.exec("UPDATE projects SET overview=hex(zeroblob(300000))")
    const pending = prepareTaskHome(home, { from, install })
    source.exec("UPDATE projects SET overview='下一次提交'")
    await pending
    inspect(home, db => assert.equal(db.prepare('SELECT length(overview) AS n FROM projects').get().n, 600000))
    assert.equal(source.prepare('SELECT overview FROM projects').get().overview, '下一次提交')
  } finally {
    source.close()
  }
})

test('已关闭的源库在复制期间被重新写入时放弃副本，等待下一次显式重试', async t => {
  const { root, from, home } = temporary(t)
  openStore(from).close()
  const pending = prepareTaskHome(home, { from, install })
  const writer = openStore(from)
  try {
    writer.exec("INSERT INTO projects(tag,root,created) VALUES('later','local','now')")
    await rejects(pending, 'TASK_SOURCE_BUSY')
    assert.deepEqual(readdirSync(root), [path.basename(from)])
    assert.equal((await prepareTaskHome(home, { from, install })).counts.projects, 1)
  } finally {
    writer.close()
  }
})

test('已关闭的源库不产生新的 WAL 或 SHM，失败后清除副本并能原路径重试', async t => {
  const { root, from, home } = temporary(t)
  const db = openStore(from)
  try { populate(db, root) } finally { db.close() }
  const main = readFileSync(file(from))
  const names = readdirSync(from)
  await rejects(prepareTaskHome(home, { from, install(db) {
    install(db)
    throw new Error('PRIVATE-安装失败')
  } }), 'TASK_INSTALL_FAILED')
  assert.deepEqual(readdirSync(root), [path.basename(from)])
  assert.deepEqual(readdirSync(from), names)
  assert.deepEqual(readFileSync(file(from)), main)
  const retry = await prepareTaskHome(home, { from, install })
  assert.equal(retry.counts.requests, 4)
  assert.deepEqual(readdirSync(from), names)
  assert.deepEqual(readFileSync(file(from)), main)
  inspect(home)
  const original = openStore(from)
  try {
    assert.equal(version(original), 3)
    original.exec("UPDATE projects SET overview='独立可写'")
  } finally {
    original.close()
  }
})

test('只有主文件和未合并 WAL 时，在私有副本恢复，不改动源文件', async t => {
  const { root, from, home } = temporary(t)
  const other = path.join(root, 'other')
  const live = openStore(other)
  try {
    populate(live, root)
    mkdirSync(from)
    for (const suffix of ['', '-wal']) copyFileSync(file(other) + suffix, file(from) + suffix)
  } finally {
    live.close()
  }
  const files = () => readdirSync(from).map(name => [name, readFileSync(path.join(from, name))])
  const before = files()
  assert.equal((await prepareTaskHome(home, { from, install })).counts.requests, 4)
  assert.deepEqual(files(), before)
  inspect(home)
})

test('拒绝原位、源内子目录、已有目录和文件，原数据保持不变', async t => {
  const { root, from, home } = temporary(t)
  openStore(from).close()
  const bytes = readFileSync(file(from))
  const existing = path.join(root, 'file')
  writeFileSync(existing, 'PRIVATE-文件')
  mkdirSync(home)
  for (const target of [from, path.join(from, 'nested', 'out')]) {
    await rejects(prepareTaskHome(target, { from, install }), 'TASK_HOME_INSIDE_SOURCE')
  }
  for (const target of [existing, home]) {
    await rejects(prepareTaskHome(target, { from, install }), 'TASK_HOME_EXISTS')
  }
  assert.deepEqual(readdirSync(home), [])
  assert.equal(readFileSync(existing, 'utf8'), 'PRIVATE-文件')
  assert.deepEqual(readdirSync(from), ['state.sqlite'])
  assert.deepEqual(readFileSync(file(from)), bytes)
})

test('拒绝缺失、空目录、非数据库和 v4 源，不能隐式回退到新建库', async t => {
  const { root, from, home } = temporary(t)
  await rejects(prepareTaskHome(home, { from, install }), 'INVALID_TASK_SOURCE')
  assert.deepEqual(readdirSync(root), [])
  mkdirSync(from)
  await rejects(prepareTaskHome(home, { from, install }), 'INVALID_TASK_SOURCE')
  assert.deepEqual(readdirSync(from), [])
  writeFileSync(file(from), 'PRIVATE-非数据库')
  await rejects(prepareTaskHome(home, { from, install }), 'TASK_COPY_FAILED')
  assert.equal(readFileSync(file(from), 'utf8'), 'PRIVATE-非数据库')
  const v4 = path.join(root, 'v4')
  await prepareTaskHome(v4, { install })
  const bytes = readFileSync(file(v4))
  await rejects(prepareTaskHome(home, { from: v4, install }), 'TASK_SOURCE_VERSION')
  assert.equal(existsSync(home), false)
  assert.deepEqual(readFileSync(file(v4)), bytes)
  inspect(v4)
})

test('安装器越权改版本、开事务、异步返回或修改旧记录均不发布目标', async t => {
  const { root, from, home } = temporary(t)
  const source = openStore(from)
  try { populate(source, root) } finally { source.close() }
  for (const invalid of [undefined, () => {}, db => db.exec('PRAGMA user_version=4'), db => db.exec('BEGIN'),
    db => db.exec('COMMIT'), db => { install(db); db.exec('COMMIT; BEGIN IMMEDIATE') },
    async () => { throw new Error('PRIVATE-异步') }]) {
    await rejects(prepareTaskHome(home, { from, install: invalid }), 'TASK_INSTALL_FAILED')
  }
  await rejects(prepareTaskHome(home, { from, install(db) {
    install(db)
    db.exec("UPDATE requests SET goal='替换' WHERE state='active'")
  } }), 'TASK_VERIFY_FAILED')
  await rejects(prepareTaskHome(home, { from, install(db) {
    install(db)
    db.exec("INSERT INTO fake_tasks VALUES ('PRIVATE-非建表操作', NULL)")
  } }), 'TASK_VERIFY_FAILED')
  assert.deepEqual(readdirSync(root), [path.basename(from)])
})

test('初始化失败时只移除本次新建的空父目录，保留并发写入的文件', async t => {
  const { root, home } = temporary(t)
  const target = path.join(home, 'child', 'new')
  await rejects(prepareTaskHome(target, { install() { throw new Error() } }), 'TASK_INSTALL_FAILED')
  assert.deepEqual(readdirSync(root), [])
  await rejects(prepareTaskHome(target, { install() {
    writeFileSync(path.join(home, 'other'), 'PRIVATE-并发数据')
    throw new Error()
  } }), 'TASK_INSTALL_FAILED')
  assert.deepEqual(readdirSync(home), ['other'])
  assert.equal(readFileSync(path.join(home, 'other'), 'utf8'), 'PRIVATE-并发数据')
})

test('即使源库标记为 v3，外键损坏仍阻止发布新库', async t => {
  const { root, from, home } = temporary(t)
  const source = openStore(from)
  try {
    source.exec("PRAGMA foreign_keys=OFF; INSERT INTO locations VALUES ('missing','folder',NULL)")
  } finally {
    source.close()
  }
  await rejects(prepareTaskHome(home, { from, install }), 'TASK_VERIFY_FAILED')
  assert.deepEqual(readdirSync(root), [path.basename(from)])
})

test('两个迁移并发竞争一个目标，仅一次成功，保留胜者且没有临时残留', async t => {
  const { root, from, home } = temporary(t)
  openStore(from).close()
  const results = await Promise.allSettled([1, 2].map(() => prepareTaskHome(home, { from, install })))
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'TASK_HOME_EXISTS')
  inspect(home)
  assert.equal(readdirSync(root).length, 2)
})

test('迁移中途其他进程抢先建立的目标及同名文件不被覆盖或清理', async t => {
  const { root, home } = temporary(t)
  await rejects(prepareTaskHome(home, { install(db) {
    install(db)
    mkdirSync(home)
    writeFileSync(file(home), 'PRIVATE-已有目标')
  } }), 'TASK_HOME_EXISTS')
  assert.equal(readFileSync(file(home), 'utf8'), 'PRIVATE-已有目标')
  assert.deepEqual(readdirSync(root), [path.basename(home)])
})

test('拒绝通过 Windows 目录联接或符号链接进入源目录和外部目录', async t => {
  const { root, from, home } = temporary(t)
  openStore(from).close()
  const alias = path.join(root, 'alias')
  symlinkSync(from, alias, process.platform === 'win32' ? 'junction' : 'dir')
  try {
    await rejects(prepareTaskHome(path.join(alias, 'child', 'new'), { from, install }), 'TASK_HOME_UNSAFE')
    await rejects(prepareTaskHome(home, { from: alias, install }), 'TASK_HOME_UNSAFE')
    await rejects(prepareTaskHome(path.join(alias, 'child'), { install }), 'TASK_HOME_UNSAFE')
    assert.deepEqual(readdirSync(from), ['state.sqlite'])
    assert.equal(existsSync(home), false)
  } finally {
    unlinkSync(alias)
  }
  const wal = file(from) + '-wal'
  symlinkSync(root, wal, process.platform === 'win32' ? 'junction' : 'dir')
  try {
    await rejects(prepareTaskHome(home, { from, install }), 'TASK_HOME_UNSAFE')
    assert.equal(existsSync(home), false)
  } finally {
    unlinkSync(wal)
  }
})
