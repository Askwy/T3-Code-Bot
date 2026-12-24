import { closeSync, constants, copyFileSync, mkdtempSync, openSync, readSync,
  realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual, types } from 'node:util'
import { openStore } from './store.mjs'
import { taskHomePath, taskPathStat, verifyTaskSchema } from './task-store.mjs'
import { contains } from './workspace.mjs'

const messages = {
  DEPLOYMENT_UNSAFE: '请使用两个独立的本地库目录，避免重叠目录、链接和特殊文件。',
  DEPLOYMENT_INVALID: '无法核实数据库的结构、完整性或外键，请检查原库与迁移副本。',
  DEPLOYMENT_VERSION: '切换需要版本 3 的原库和版本 4 的迁移副本。',
  DEPLOYMENT_MISMATCH: '两份历史记录不一致或新版已经写入新任务。请保留两个库并核实差异。',
  DEPLOYMENT_BUSY: '数据库正在写入、文件已变动或日志需要恢复。请停写后重新核对。',
  DEPLOYMENT_ACTIVE: '仍有正在进行、等待或排队的需求。请先核实全部执行者并结清任务。',
  DEPLOYMENT_ACTIVATION_FAILED: '同步切换入口失败。请保留两份数据并确认当前使用的启动器。',
}

class DeploymentError extends Error {
  constructor(code) {
    super(messages[code])
    this.code = code
  }
}

function fail(code) { throw new DeploymentError(code) }
const unsafe = () => fail('DEPLOYMENT_UNSAFE')
const busy = () => fail('DEPLOYMENT_BUSY')
const invalid = () => fail('DEPLOYMENT_INVALID')
const mismatch = () => fail('DEPLOYMENT_MISMATCH')
const ordinary = file => taskPathStat(file, { file: true })
const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs
const unchanged = (a, b) => same(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

function directory(name) {
  const parent = path.dirname(name)
  if (parent !== name && (!process.permission || process.permission.has('fs.read', parent))) directory(parent)
  const info = taskPathStat(name)
  if (!info?.isDirectory()) unsafe()
  return info
}

function inspect(home) {
  const folder = directory(home)
  const file = path.join(home, 'state.sqlite')
  const main = ordinary(file)
  if (!main || main.size < 100n) invalid()
  const wal = ordinary(file + '-wal')
  const shm = ordinary(file + '-shm')
  if (ordinary(file + '-journal')?.size || (wal?.size && wal.size < 32n)) busy()
  return { home, folder, file, main, wal, shm }
}

// A new writer connection can create an empty WAL and its shared index. At
// every other boundary the observed files must still be the ones we checked.
function recheck(before, opening = false) {
  const after = inspect(before.home)
  if (!same(before.folder, after.folder) || !unchanged(before.main, after.main)) busy()
  if (before.wal ? !unchanged(before.wal, after.wal) : after.wal && (!opening || after.wal.size)) busy()
  if (before.shm ? !same(before.shm, after.shm) : after.shm && !opening) busy()
  return after
}

function scope(source, target) {
  const from = taskHomePath(source), to = taskHomePath(target)
  if (!from || !to || contains(from, to) || contains(to, from)) unsafe()
  const pair = [inspect(to), inspect(from)]
  if (same(pair[0].main, pair[1].main) || same(pair[0].folder, pair[1].folder)) unsafe()
  return pair
}

// SQLite may quietly discard damaged final frames on recovery. Ask SQLite to
// recover and checkpoint only a private copy, then account for the physical
// tail. A recycled WAL can have old frames with a previous salt after the
// committed range. Current-generation leftovers require operator attention.
function recoverSnapshot(copy) {
  const wal = copy + '-wal'
  const size = Number(ordinary(wal)?.size)
  const fd = openSync(wal, 'r')
  try {
    const header = Buffer.alloc(32)
    if (readSync(fd, header, 0, 32, 0) !== 32 ||
        ![0x377f0682, 0x377f0683].includes(header.readUInt32BE(0)) || header.readUInt32BE(4) !== 3007000) busy()
    const page = header.readUInt32BE(8)
    const frames = (size - 32) / (page + 24)
    if (page < 512 || page > 65536 || (page & (page - 1)) || !Number.isSafeInteger(frames) || frames < 1) busy()
    const db = new DatabaseSync(copy)
    try {
      db.exec('PRAGMA trusted_schema=OFF')
      db.prepare('PRAGMA main.user_version').get()
      const info = db.prepare('PRAGMA main.wal_checkpoint(PASSIVE)').get()
      if (info.busy || info.log < 1 || info.log > frames || info.log !== info.checkpointed) busy()
      if (info.log < frames) {
        const next = Buffer.alloc(8)
        if (readSync(fd, next, 0, 8, 32 + info.log * (page + 24) + 8) !== 8 ||
            header.subarray(16, 24).equals(next)) busy()
      }
    } finally { db.close() }
  } finally { closeSync(fd) }
}

// Read-only SQLite can update the shared WAL index. Use immutable files when
// checkpointed and reconstruct a private WAL index otherwise. Never copy SHM.
function readView(input, pair, fn) {
  if (!input.wal?.size) return fn(pathToFileURL(input.file).href + '?immutable=1')
  const parent = realpathSync.native(tmpdir())
  if (pair.some(item => contains(item.home, parent))) unsafe()
  const scratch = mkdtempSync(path.join(parent, 'bot-deployment-'))
  const original = directory(scratch)
  const copy = path.join(scratch, 'state.sqlite')
  try {
    for (const suffix of ['', '-wal']) copyFileSync(input.file + suffix, copy + suffix, constants.COPYFILE_EXCL)
    recheck(input)
    recoverSnapshot(copy)
    return fn(pathToFileURL(copy).href + '?immutable=1')
  } finally {
    if (!same(original, directory(scratch))) unsafe()
    for (const suffix of ['-shm', '-wal', '']) {
      if (ordinary(copy + suffix)) unlinkSync(copy + suffix)
    }
    rmdirSync(scratch)
  }
}

const definitions = 'SELECT type,name,tbl_name,sql FROM main.sqlite_schema ORDER BY type,name'
let legacy
function checkSchema(db) {
  if (db.prepare('PRAGMA legacy.user_version').get().user_version !== 3 ||
      db.prepare('PRAGMA main.user_version').get().user_version !== 4) fail('DEPLOYMENT_VERSION')
  if (!legacy) {
    const clean = openStore(':memory:')
    try { legacy = clean.prepare(definitions).all() } finally { clean.close() }
  }
  // Do not silently omit unrecognized tables, triggers or indexes. Identify
  // all names from the validated schema before using them in queries.
  verifyTaskSchema(db)
  const old = db.prepare(definitions.replace('main.', 'legacy.')).all()
  const current = db.prepare(definitions).all()
  if (!isDeepStrictEqual(old, legacy) ||
      !isDeepStrictEqual(current.filter(row => !row.tbl_name.startsWith('bot_')), legacy)) invalid()
  for (const schema of ['main', 'legacy']) {
    if (db.prepare('PRAGMA ' + schema + '.integrity_check').get().integrity_check !== 'ok' ||
        db.prepare('PRAGMA ' + schema + '.foreign_key_check').get()) invalid()
  }
  if (db.prepare('PRAGMA main.application_id').get().application_id !==
      db.prepare('PRAGMA legacy.application_id').get().application_id) mismatch()
  return current.filter(row => row.type === 'table').map(row => row.name)
}

function compare(db, activating) {
  const tables = checkSchema(db)
  const unfinished = schema => db.prepare(
    `SELECT count(*) AS n FROM ${schema}.requests WHERE state IN ('active','waiting','queued')`).get().n
  const pending = unfinished('main')
  if (activating && (pending || unfinished('legacy'))) fail('DEPLOYMENT_ACTIVE')
  const counts = {}
  for (const name of tables) {
    const rows = db.prepare('SELECT count(*) AS n FROM main.' + name).get().n
    if (name.startsWith('bot_')) {
      if (rows) mismatch()
      continue
    }
    // Equal cardinality + a subset of unique (rowid, *) tuples implies
    // equality. Compare in SQLite to keep exact integers, NULs and raw values
    // out of JS. sqlite_sequence includes the AUTOINCREMENT high-water mark.
    if (rows !== db.prepare('SELECT count(*) AS n FROM legacy.' + name).get().n ||
        db.prepare(`SELECT 1 FROM (SELECT rowid,* FROM main.${name} EXCEPT SELECT rowid,* FROM legacy.${name}) LIMIT 1`).get()) mismatch()
    if (name !== 'sqlite_sequence') counts[name] = rows
  }
  return { ok: true, sourceVersion: 3, targetVersion: 4, counts, unfinished: pending }
}

function switchEntry(fn) {
  try {
    const result = fn()
    if (typeof result?.then === 'function') {
      Promise.resolve(result).catch(() => {})
      fail('DEPLOYMENT_ACTIVATION_FAILED')
    }
    if (result === false) fail('DEPLOYMENT_ACTIVATION_FAILED')
  } catch { fail('DEPLOYMENT_ACTIVATION_FAILED') }
}

function verify(pair, targetUrl, sourceUrl, requireIdle, activate) {
  const db = new DatabaseSync(targetUrl, { readOnly: !activate, timeout: 0 })
  try {
    // Always lock v4 first and v3 second on one connection. No network,
    // subprocess or asynchronous work belongs inside the activation callback.
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=0')
    db.prepare('ATTACH DATABASE ? AS legacy').run(sourceUrl)
    db.exec(activate ? 'BEGIN IMMEDIATE' : 'BEGIN')
    db.exec('PRAGMA query_only=ON')
    const held = pair.map(item => recheck(item, !!activate))
    const result = compare(db, requireIdle)
    for (const item of held) recheck(item)
    if (activate) {
      switchEntry(activate)
      for (const item of held) recheck(item)
    }
    return result
  } finally {
    // We never persist SQL changes. Closing rolls back both reservations.
    db.close()
  }
}

function snapshot(pair, requireIdle) {
  return readView(pair[0], pair, to => readView(pair[1], pair, from => verify(pair, to, from, requireIdle)))
}

function guarded(fn) {
  try { return fn() } catch (error) {
    if (error instanceof DeploymentError) throw error
    if (['TASK_HOME_UNSAFE', 'ELOOP', 'ENOTDIR'].includes(error?.code)) unsafe()
    if ([5, 6].includes(error?.errcode & 255) || ['EBUSY', 'EAGAIN'].includes(error?.code)) busy()
    invalid()
  }
}

/** Historical snapshot check. This result alone never authorizes activation. */
export function compareDeployment(sourceHome, targetHome) {
  return guarded(() => snapshot(scope(sourceHome, targetHome), false))
}

/** For both cutover and an unchanged rollback. Arguments remain (v3, v4). */
export function withVerifiedCutover(sourceHome, targetHome, activate) {
  return guarded(() => {
    if (typeof activate !== 'function' || types.isAsyncFunction(activate) || types.isGeneratorFunction(activate)) {
      fail('DEPLOYMENT_ACTIVATION_FAILED')
    }
    const pair = scope(sourceHome, targetHome)
    // Validate any log before a writable open could recover or remove it.
    // Only the locked comparison below authorizes an actual switch.
    if (pair.some(item => item.wal?.size)) snapshot(pair, true)
    const [to, from] = pair.map(item => pathToFileURL(item.file).href + '?mode=rw')
    return verify(pair, to, from, true, activate)
  })
}
