import assert from 'node:assert/strict'
import {
  copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openStore, write } from '../src/store.mjs'
import { prepareTaskHome } from '../src/task-migration.mjs'
import { installTaskSchema, openTaskHome } from '../src/task-store.mjs'

const install = installTaskSchema
const file = home => path.join(home, 'state.sqlite')
const sidecars = ['-wal', '-shm', '-journal']

function fixture(t) {
  const base = realpathSync.native(tmpdir())
  const root = mkdtempSync(path.join(base, 'bot-store-guard-'))
  const original = lstatSync(root, { bigint: true })
  t.after(() => {
    assert.equal(realpathSync.native(root), root)
    assert.equal(path.dirname(root), base)
    const current = lstatSync(root, { bigint: true })
    assert.ok(current.isDirectory() && !current.isSymbolicLink())
    assert.equal(current.dev, original.dev)
    assert.equal(current.ino, original.ino)
    rmSync(root, { recursive: true, maxRetries: 3 })
  })
  return { root, from: path.join(root, 'PRIVATE-旧库'), home: path.join(root, 'PRIVATE-任务库') }
}

function snapshot(home) {
  return readdirSync(home).sort().map(name => [name, readFileSync(path.join(home, name))])
}

function assertUnchanged(home, before) {
  assert.deepEqual(readdirSync(home).sort(), before.map(([name]) => name))
  for (const [name, data] of before) assert.ok(readFileSync(path.join(home, name)).equals(data), name)
}

function rejectOpen(home, code) {
  for (const readOnly of [true, false]) {
    assert.throws(() => openTaskHome(home, { readOnly }).close(), error => {
      assert.equal(error.code, code)
      assert.doesNotMatch(error.message, /PRIVATE-/)
      return true
    })
  }
}

function copyLive(from, home, withShm = true) {
  mkdirSync(home)
  for (const suffix of withShm ? ['', '-wal', '-shm'] : ['', '-wal']) {
    copyFileSync(file(from) + suffix, file(home) + suffix)
  }
}

test('误把已关闭、在线或遗留 WAL 的 v3 当作任务库时，主文件和旁文件均逐字节不变', t => {
  const { root, from } = fixture(t)
  const source = openStore(from)
  try {
    for (const checkpoint of [false, true]) {
      if (checkpoint) source.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      source.exec("INSERT INTO projects(tag,root,created) VALUES(hex(randomblob(8)), 'local', 'today')")
      assert.equal(readFileSync(file(from)).readUInt32BE(60), checkpoint ? 3 : 0)
      assert.ok(readFileSync(file(from) + '-wal').length > 32)
      for (const withShm of [true, false]) {
        const copy = path.join(root, 'copy-' + checkpoint + '-' + withShm)
        copyLive(from, copy, withShm)
        const before = snapshot(copy)
        rejectOpen(copy, 'TASK_STORE_REQUIRED')
        assertUnchanged(copy, before)
      }
      const before = snapshot(from)
      rejectOpen(from, 'TASK_STORE_REQUIRED')
      assertUnchanged(from, before)
    }
  } finally { source.close() }
  const closed = snapshot(from)
  rejectOpen(from, 'TASK_STORE_REQUIRED')
  assertUnchanged(from, closed)
})

test('缺失、截断、伪造版本号或非法路径均不触发 SQLite 初始化和恢复', t => {
  const { root, home } = fixture(t)
  for (const bad of [undefined, null, '', '   ', ':memory:', home + '\0', home]) {
    rejectOpen(bad, 'TASK_STORE_REQUIRED')
  }
  assert.deepEqual(readdirSync(root), [])
  mkdirSync(home)
  rejectOpen(home, 'TASK_STORE_REQUIRED')
  const forged = Buffer.alloc(4096)
  forged.writeUInt32BE(4, 60)
  for (const data of [Buffer.alloc(0), Buffer.from('SQLite format 3\0'), forged]) {
    writeFileSync(file(home), data)
    writeFileSync(file(home) + '-wal', 'PRIVATE-不能改写')
    const before = snapshot(home)
    rejectOpen(home, 'TASK_STORE_REQUIRED')
    assertUnchanged(home, before)
  }
})

test('主库目录及祖先联接、主文件和旁文件的联接、目录和硬链接均不能被打开', async t => {
  const { root, home, from } = fixture(t)
  mkdirSync(from)
  const real = path.join(from, 'real')
  await prepareTaskHome(real, { install })
  const before = snapshot(real)
  const junction = process.platform === 'win32' ? 'junction' : 'dir'
  for (const target of [from, real]) {
    symlinkSync(target, home, junction)
    try {
      rejectOpen(target === from ? path.join(home, 'real') : home, 'TASK_HOME_UNSAFE')
    } finally { unlinkSync(home) }
  }
  mkdirSync(home)
  for (const suffix of ['', ...sidecars]) {
    const unsafe = file(home) + suffix
    if (suffix && !existsSync(file(home))) copyFileSync(file(real), file(home))
    for (const makeLink of [() => symlinkSync(real, unsafe, junction), () => linkSync(file(real), unsafe)]) {
      makeLink()
      try {
        rejectOpen(home, 'TASK_HOME_UNSAFE')
        await assert.rejects(prepareTaskHome(path.join(root, 'out'), { from: home, install }),
          { code: 'TASK_HOME_UNSAFE' })
      } finally { unlinkSync(unsafe) }
      assertUnchanged(real, before)
      assert.equal(existsSync(path.join(root, 'out')), false)
    }
    mkdirSync(unsafe)
    try { rejectOpen(home, 'TASK_HOME_UNSAFE') } finally { rmdirSync(unsafe) }
  }
})

test('解析旁文件时发生删除可重查，替换为硬链接或稳定的别名仍会拒绝', async t => {
  const { root, home } = fixture(t)
  await prepareTaskHome(home, { install })
  const outside = path.join(root, 'outside')
  writeFileSync(outside, 'PRIVATE-目标')
  const native = realpathSync.native
  for (const suffix of ['-wal', '-shm']) {
    for (const action of ['remove', 'closed', 'stableError', 'link', 'alias']) {
      const target = file(home) + suffix
      writeFileSync(target, '')
      let hit = false
      const mock = t.mock.method(realpathSync, 'native', (name, ...args) => {
        if (name !== target || hit) return native(name, ...args)
        hit = true
        if (!['alias', 'stableError'].includes(action)) unlinkSync(target)
        if (action === 'closed' || action === 'stableError') {
          throw Object.assign(new Error('模拟 Windows 旁文件句柄已关闭'), { code: 'EBADF' })
        }
        if (action === 'link') linkSync(outside, target)
        return outside
      })
      try {
        if (action === 'remove' || action === 'closed') openTaskHome(home).close()
        else if (action === 'stableError') assert.throws(() => openTaskHome(home).close(), { code: 'EBADF' })
        else assert.throws(() => openTaskHome(home).close(), { code: 'TASK_HOME_UNSAFE' })
        assert.equal(hit, true)
        assert.equal(readFileSync(outside, 'utf8'), 'PRIVATE-目标')
      } finally {
        mock.mock.restore()
        if (existsSync(target)) unlinkSync(target)
      }
    }
  }
})

test('版本 3 中预占 bot_ 名称的表、视图、索引、触发器一律在安装前拒绝', async t => {
  const { root, home, from } = fixture(t)
  const source = openStore(from)
  try {
    source.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    for (const [kind, sql] of [
      ['TABLE', 'CREATE TABLE bot_attempts (request TEXT, position INTEGER)'],
      ['VIEW', 'CREATE VIEW bOt_attempts AS SELECT id FROM requests'],
      ['INDEX', 'CREATE INDEX BOT_attempts ON requests(id)'],
      ['TRIGGER', 'CREATE TRIGGER bot_attempts AFTER INSERT ON requests BEGIN SELECT 1; END'],
    ]) {
      source.exec(sql)
      const before = snapshot(from)
      let called = false
      await assert.rejects(prepareTaskHome(home, { from, install(db) {
        called = true
        install(db)
      } }), { code: 'TASK_INSTALL_FAILED' })
      assert.equal(called, false)
      assertUnchanged(from, before)
      assert.deepEqual(readdirSync(root), [path.basename(from)])
      source.exec('DROP ' + kind + ' bot_attempts')
    }
    source.exec('CREATE TABLE bot_unused (id TEXT)')
    const copy = path.join(root, 'offline')
    copyLive(from, copy)
    const before = snapshot(copy)
    await assert.rejects(prepareTaskHome(home, { from: copy, install }), { code: 'TASK_INSTALL_FAILED' })
    assertUnchanged(copy, before)
    assert.equal(existsSync(home), false)
  } finally { source.close() }
})

test('正式安装器拒绝已有同名表，回滚后 v3 可继续使用', t => {
  const { from } = fixture(t)
  const db = openStore(from)
  try {
    db.exec('CREATE TABLE bot_attempts (request TEXT, position INTEGER)')
    assert.throws(() => write(db, () => install(db)))
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3)
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'bot_*'").all()
      .map(row => row.name), ['bot_attempts'])
  } finally { db.close() }
})

test('安装后破坏任务表或必要索引不得发布，旧库和已有目标保持原样', async t => {
  const { from, home, root } = fixture(t)
  openStore(from).close()
  const before = snapshot(from)
  for (const sql of [
    'DROP INDEX bot_decisions_open',
    'DROP TABLE bot_attempts; CREATE TABLE bot_attempts(request TEXT, position INTEGER)',
    'DROP INDEX bot_evidence_verdict; CREATE INDEX bot_evidence_verdict ON bot_evidence(request)',
    'CREATE TRIGGER extra AFTER INSERT ON bot_requests BEGIN DELETE FROM requests; END',
  ]) {
    await assert.rejects(prepareTaskHome(home, { from, install(db) {
      install(db)
      db.exec(sql)
    } }))
    assertUnchanged(from, before)
    assert.deepEqual(readdirSync(root), [path.basename(from)])
  }
  mkdirSync(home)
  writeFileSync(file(home), 'PRIVATE-已有目标')
  const existing = snapshot(home)
  await assert.rejects(prepareTaskHome(home, { from, install }), { code: 'TASK_HOME_EXISTS' })
  assertUnchanged(home, existing)
  assertUnchanged(from, before)
})

test('即使版本为 4 也拒绝缺列、约束变化、索引定义错误或核心旧表残缺的库', async t => {
  const { root } = fixture(t)
  const damage = [
    'ALTER TABLE bot_attempts RENAME COLUMN settled_revision TO missing',
    'DROP TABLE bot_operations; CREATE TABLE bot_operations AS SELECT 1 AS request',
    'DROP INDEX bot_decisions_open; CREATE INDEX bot_decisions_open ON bot_decisions(request)',
    "DROP INDEX bot_decisions_open; CREATE UNIQUE INDEX bot_decisions_open ON bot_decisions(request) WHERE state='answered'",
    'DROP INDEX bot_attempts_by_request',
    'ALTER TABLE requests RENAME COLUMN goal TO missing',
    'CREATE TRIGGER extra AFTER INSERT ON bot_attempts BEGIN DELETE FROM bot_requests; END',
  ]
  for (const [i, sql] of damage.entries()) {
    const home = path.join(root, 'damage-' + i)
    await prepareTaskHome(home, { install })
    const db = new DatabaseSync(file(home))
    try { db.exec(sql) } finally { db.close() }
    const before = snapshot(home)
    rejectOpen(home, 'TASK_STORE_INCOMPLETE')
    assertUnchanged(home, before)
  }
})

test('列名和索引均在时也核对 CHECK、唯一约束、外键和 STRICT 声明', async t => {
  const { root } = fixture(t)
  for (const [i, fragment] of [
    'CHECK(attempt >= 1)', ', UNIQUE(request, task_id)', 'REFERENCES requests(id)', ' STRICT',
  ].entries()) {
    const home = path.join(root, 'constraint-' + i)
    await prepareTaskHome(home, { install })
    const db = new DatabaseSync(file(home))
    try {
      const sql = db.prepare('SELECT sql FROM sqlite_schema WHERE name=?')
      const table = sql.get('bot_attempts').sql
      const index = sql.get('bot_attempts_by_request').sql
      assert.ok(table.includes(fragment))
      db.exec('DROP TABLE bot_attempts')
      db.exec(table.replace(fragment, ''))
      db.exec(index)
    } finally { db.close() }
    const before = snapshot(home)
    rejectOpen(home, 'TASK_STORE_INCOMPLETE')
    assertUnchanged(home, before)
  }
})

test('正常创建、在线迁移及故障遗留的 v4 WAL 均可直接使用，不改动 v3 主文件及旁文件', async t => {
  const { from, home, root } = fixture(t)
  const source = openStore(from)
  try {
    source.exec("INSERT INTO projects(tag,root,created) VALUES('one', 'local', 'today')")
    const before = snapshot(from)
    assert.equal((await prepareTaskHome(home, { from, install })).counts.projects, 1)
    assertUnchanged(from, before)
  } finally { source.close() }
  assert.equal(readFileSync(file(home)).readUInt32BE(60), 4)
  const writer = openTaskHome(home)
  const copy = path.join(root, 'copy')
  try {
    assert.ok(writer.prepare('PRAGMA table_info(bot_attempts)').all().some(c => c.name === 'settled_revision'))
    writer.exec("INSERT INTO projects(tag,root,created) VALUES('two', 'local', 'today')")
    copyLive(home, copy, false)
    const reader = openTaskHome(home, { readOnly: true })
    try {
      assert.equal(reader.prepare('SELECT count(*) n FROM projects').get().n, 2)
      assert.throws(() => reader.exec('DELETE FROM projects'), /readonly/i)
    } finally { reader.close() }
  } finally { writer.close() }
  const reopened = openTaskHome(copy)
  try {
    assert.equal(reopened.prepare('SELECT count(*) n FROM projects').get().n, 2)
  } finally { reopened.close() }
})

test('主文件仍是 v4 而 WAL 已提交降级或破坏索引，拒绝时也不能合并 WAL', async t => {
  const { root } = fixture(t)
  for (const [sql, code] of [
    ['PRAGMA user_version=3', 'TASK_STORE_REQUIRED'],
    ['DROP INDEX bot_decisions_open', 'TASK_STORE_INCOMPLETE'],
  ]) {
    const home = path.join(root, code)
    await prepareTaskHome(home, { install })
    const writer = new DatabaseSync(file(home))
    try {
      writer.exec(sql)
      assert.equal(readFileSync(file(home)).readUInt32BE(60), 4)
      for (const withShm of [true, false]) {
        const orphan = path.join(root, code + '-' + withShm)
        copyLive(home, orphan, withShm)
        const before = snapshot(orphan)
        rejectOpen(orphan, code)
        assertUnchanged(orphan, before)
      }
    } finally { writer.close() }
  }
})
