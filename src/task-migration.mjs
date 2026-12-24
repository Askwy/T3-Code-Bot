import { createHash } from 'node:crypto'
import {
  constants, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  rmdirSync, unlinkSync,
} from 'node:fs'
import path from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { openStore, write } from './store.mjs'
import { hasTaskObjects, taskHomePath, taskPathStat, verifyTaskSchema } from './task-store.mjs'
import { contains } from './workspace.mjs'

const filename = 'state.sqlite'
const legacy = ['projects', 'locations', 'requests', 'transfers', 'activity',
  'lessons', 'lesson_events', 'managed_trees', 'tree_exclusions']

const messages = {
  INVALID_TASK_HOME: '请明确指定新的独立数据目录',
  TASK_HOME_EXISTS: '目标已存在，请选择尚未创建的独立目录',
  TASK_HOME_UNSAFE: '数据路径不安全，请避开链接、重解析点和特殊路径',
  TASK_HOME_INSIDE_SOURCE: '目标不能是源目录或其子目录',
  INVALID_TASK_SOURCE: '请指定完整可读的原版数据目录',
  TASK_SOURCE_VERSION: '只支持从版本 3 的数据库迁移',
  TASK_SOURCE_BUSY: '源库正在变化或需要恢复，请稍后重试',
  TASK_COPY_FAILED: '无法获取源库的一致性副本，请检查源库和可用空间',
  TASK_INSTALL_FAILED: '任务表安装失败，请检查同步建表步骤',
  TASK_VERIFY_FAILED: '数据完整性、外键或原有记录校验失败',
  TASK_HOME_FAILED: '无法创建独立数据目录，请检查路径、权限和可用空间',
  TASK_CLEANUP_FAILED: '临时目录发生变化或被占用，已停止清理，请核对现场',
}

class MigrationError extends Error {
  constructor(code) {
    super(messages[code])
    this.code = code
  }
}

function fail(code) {
  throw new MigrationError(code)
}

function resolveHome(value, code) {
  const name = taskHomePath(value)
  if (!name) fail(code)
  return name
}

const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino
const sourceFile = file => taskPathStat(file, { file: true })

// Check every ancestor, including junctions that lead back into the source.
function directory(name, created) {
  const parent = path.dirname(name)
  if (parent !== name) directory(parent, created)
  let info = taskPathStat(name)
  if (!info && created) {
    try {
      mkdirSync(name, { mode: 0o700 })
      info = taskPathStat(name)
      created.push({ name, info })
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      info = taskPathStat(name)
    }
  }
  if (!info) fail('INVALID_TASK_SOURCE')
  if (!info.isDirectory()) fail(created ? 'INVALID_TASK_HOME' : 'INVALID_TASK_SOURCE')
  return info
}

function privateFile(file) {
  const info = sourceFile(file)
  if (!info) fail('TASK_HOME_UNSAFE')
  return info
}

function version(db) {
  return db.prepare('PRAGMA main.user_version').get().user_version
}

// Stream a private fingerprint, including history and the AUTOINCREMENT high
// water mark. Neither record contents nor fingerprints leave this module.
function inventory(db) {
  const hash = createHash('sha256')
  const counts = {}
  const schema = db.prepare("SELECT sql FROM main.sqlite_schema WHERE type='table' AND name=?")
  for (const table of [...legacy, 'sqlite_sequence']) {
    const definition = schema.get(table)
    if (!definition) fail('TASK_VERIFY_FAILED')
    hash.update(definition.sql)
    const where = table === 'sqlite_sequence' ? "WHERE name='requests'" : ''
    const rows = db.prepare(`SELECT * FROM main.${table} ${where} ORDER BY rowid`)
    rows.setReadBigInts(true)
    let count = 0
    for (const row of rows.iterate()) {
      hash.update(JSON.stringify(row, (_, v) => typeof v === 'bigint' ? [String(v)] : v))
      count++
    }
    if (table !== 'sqlite_sequence') counts[table] = count
  }
  return { counts, digest: hash.digest('hex') }
}

async function copySource(from, stage) {
  const file = path.join(from, filename)
  const main = sourceFile(file)
  if (!main) fail('INVALID_TASK_SOURCE')
  const wal = sourceFile(file + '-wal')
  const shm = sourceFile(file + '-shm')
  if (sourceFile(file + '-journal')?.size) fail('TASK_SOURCE_BUSY')

  function checkSnapshot() {
    const changed = (name, old) => {
      const now = sourceFile(name)
      return old || now ? !same(old, now) || old.size !== now.size ||
        old.mtimeNs !== now.mtimeNs || old.ctimeNs !== now.ctimeNs : false
    }
    if (changed(file, main) || changed(file + '-wal', wal) || sourceFile(file + '-journal')?.size ||
        (!shm && sourceFile(file + '-shm'))) fail('TASK_SOURCE_BUSY')
  }

  // Even a read-only SQLite connection can update an existing SHM. Recover
  // every WAL in private, with a fresh index. Reject changes during the copy;
  // once captured, a live writer can keep committing during the backup.
  let input = pathToFileURL(file).href + '?immutable=1'
  if (wal) {
    input = path.join(stage, 'source.sqlite')
    copyFileSync(file, input, constants.COPYFILE_EXCL)
    copyFileSync(file + '-wal', input + '-wal', constants.COPYFILE_EXCL)
    checkSnapshot()
  }
  const reader = new DatabaseSync(input, { readOnly: true, timeout: 10000 })
  try {
    // Pin the same committed snapshot for both the fingerprint and backup.
    reader.exec('PRAGMA query_only=ON; BEGIN')
    if (version(reader) !== 3) fail('TASK_SOURCE_VERSION')
    if (hasTaskObjects(reader)) fail('TASK_INSTALL_FAILED')
    const before = inventory(reader)
    await backup(reader, path.join(stage, filename))
    if (!wal || !shm) checkSnapshot()
    return before
  } finally {
    reader.close()
  }
}

function upgrade(db, install, before) {
  db.exec('PRAGMA foreign_keys=ON')
  const result = write(db, () => {
    if (version(db) !== 3) fail('TASK_SOURCE_VERSION')
    const original = before ?? inventory(db)
    const tables = db.prepare("SELECT count(*) AS n FROM main.sqlite_schema WHERE type='table'")
    const initial = tables.get().n
    const changes = db.prepare('SELECT total_changes() AS n')
    const priorChanges = changes.get().n
    try {
      // A COMMIT followed by a new BEGIN also sets isTransaction, but loses
      // this savepoint. Only the caller may finish the outer transaction.
      db.exec('SAVEPOINT task_install')
      const result = install(db)
      if (typeof result?.then === 'function') {
        Promise.resolve(result).catch(() => {})
        fail('TASK_INSTALL_FAILED')
      }
      db.exec('RELEASE task_install')
      if (!db.isTransaction || version(db) !== 3 || tables.get().n <= initial) fail('TASK_INSTALL_FAILED')
      // Preserve the generic installer callback for isolated migrations.
      // Any installer using the reserved namespace must supply the full schema.
      if (hasTaskObjects(db)) verifyTaskSchema(db)
    } catch {
      fail('TASK_INSTALL_FAILED')
    }
    db.exec('PRAGMA user_version=4')
    if (version(db) !== 4 || db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get() || inventory(db).digest !== original.digest ||
      changes.get().n !== priorChanges) {
      fail('TASK_VERIFY_FAILED')
    }
    return { schema: 4, migrated: Boolean(before), counts: original.counts }
  })
  // Only the main file will be published. Never publish an uncheckpointed WAL.
  const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
  if (checkpoint.busy || checkpoint.log !== checkpoint.checkpointed) fail('TASK_VERIFY_FAILED')
  return result
}

function owned({ name, info }) {
  if (!same(info, directory(name))) fail('TASK_HOME_UNSAFE')
}

function cleanup(stage, created) {
  if (stage) {
    owned(stage)
    // Never recursively remove a tree, even one created by this invocation.
    for (const base of [filename, 'source.sqlite']) {
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        const file = path.join(stage.name, base + suffix)
        const info = taskPathStat(file, { file: true, published: stage.published && base === filename && !suffix })
        if (!info) continue
        if (base === filename && !suffix && stage.database && !same(info, stage.database)) fail('TASK_HOME_UNSAFE')
        unlinkSync(file)
      }
    }
    rmdirSync(stage.name)
  }
  for (const item of created.reverse()) {
    owned(item)
    try {
      rmdirSync(item.name)
    } catch (error) {
      if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error
    }
  }
}

export async function prepareTaskHome(home, options = {}) {
  const created = []
  let stage
  let phase = 'TASK_HOME_FAILED'
  try {
    const { from, install } = options ?? {}
    if (typeof install !== 'function') fail('TASK_INSTALL_FAILED')
    const target = resolveHome(home, 'INVALID_TASK_HOME')
    const source = from === undefined ? null : resolveHome(from, 'INVALID_TASK_SOURCE')
    if (source && contains(source, target)) fail('TASK_HOME_INSIDE_SOURCE')
    if (lstatSync(target, { throwIfNoEntry: false })) fail('TASK_HOME_EXISTS')
    if (source) directory(source)
    const parent = path.dirname(target)
    directory(parent, created)
    const name = mkdtempSync(path.join(parent, '.bot-migrate-'))
    stage = { name, info: directory(name) }
    const file = path.join(name, filename)
    phase = 'TASK_COPY_FAILED'
    const before = source && await copySource(source, name)
    owned(stage)
    if (before) stage.database = privateFile(file)
    phase = 'TASK_INSTALL_FAILED'
    const db = before ? new DatabaseSync(file, { timeout: 10000 }) : openStore(name)
    let result
    try {
      stage.database ??= privateFile(file)
      result = upgrade(db, install, before)
    } finally {
      db.close()
    }
    phase = 'TASK_HOME_FAILED'
    owned(stage)
    if (!same(stage.database, privateFile(file))) fail('TASK_HOME_UNSAFE')
    // mkdir claims the directory atomically. link also refuses an intervening
    // file, unlike rename which may replace an existing destination.
    try {
      mkdirSync(target, { mode: 0o700 })
      const output = { name: target, info: directory(target) }
      created.push(output)
      linkSync(file, path.join(target, filename))
      stage.published = true
    } catch (error) {
      if (error.code === 'EEXIST') fail('TASK_HOME_EXISTS')
      throw error
    }
    created.length = 0
    return result
  } catch (error) {
    if (error instanceof MigrationError) throw error
    if (error.code === 'TASK_HOME_UNSAFE') fail(error.code)
    fail(phase)
  } finally {
    try {
      cleanup(stage, created)
    } catch {
      fail('TASK_CLEANUP_FAILED')
    }
  }
}
